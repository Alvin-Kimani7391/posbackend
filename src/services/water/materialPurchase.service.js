/**
 * Material purchases. Stock moves ONLY when goods are received (never when the order is made); partial deliveries are supported.
 * transport + other charges are landed on the received materials pro rata to value (the last delivery takes the rounding remainder), so stock value = full landed cost.
 * Flow: DRAFT/PENDING_APPROVAL -> APPROVED -> PARTIALLY_RECEIVED -> RECEIVED   (or CANCELLED while nothing is received).
 */
const mongoose = require('mongoose');
const MaterialPurchase = require('../../models/MaterialPurchase');
const WaterMaterial = require('../../models/WaterMaterial');
const Supplier = require('../../models/Supplier');
const Branch = require('../../models/Branch');
const ApiError = require('../../utils/ApiError');
const withTx = require('../../utils/withTx');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { nextNo, audit } = require('./ledger.service');
const { postMaterialMovement, fmtQ } = require('./materialLedger.service');
const settingsSvc = require('./settings.service');
const { branchScope, paged, pageOut } = require('./tank.service');
const { lineCents, mToQty } = require('../../utils/waterMaterialUnits');
const dto = require('./materialDto');

const FUTURE_SKEW_MS = 5 * 60 * 1000;
const stockOf = (purchaseQtyM, conversionM) => Math.round(purchaseQtyM * conversionM / 1000);
const rx = (s) => new RegExp(String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

async function loadPurchase(businessId, user, id, session) {
  const p = await MaterialPurchase.findOne({ _id: id, businessId }).session(session || null);
  if (!p) throw ApiError.notFound('Purchase not found', 'PURCHASE_NOT_FOUND');
  assertBranchAccess(user, p.branchId);
  return p;
}

async function create(businessId, user, input) {
  assertBranchAccess(user, input.branchId);
  if (!(await Branch.exists({ _id: input.branchId, businessId }))) throw ApiError.badRequest('Branch not found', 'BRANCH_NOT_FOUND');
  const orderedAt = input.orderedAt || new Date();
  if (orderedAt.getTime() > Date.now() + FUTURE_SKEW_MS) throw ApiError.badRequest('The purchase date cannot be in the future', 'FUTURE_PURCHASE');
  let supplierName = input.supplierName; let supplierId = null;
  if (input.supplierId) {
    const s = await Supplier.findOne({ _id: input.supplierId, businessId }).select('name').lean();
    if (!s) throw ApiError.badRequest('Supplier not found', 'SUPPLIER_NOT_FOUND');
    supplierId = s._id; supplierName = s.name;
  }
  if (!supplierName) throw ApiError.badRequest('Enter the supplier name or choose a supplier', 'SUPPLIER_REQUIRED');
  const ids = [...new Set(input.lines.map((l) => String(l.materialId)))];
  if (ids.length !== input.lines.length) throw ApiError.badRequest('Each material can appear only once on a purchase. Add the quantities together.', 'DUPLICATE_LINE');
  const mats = await WaterMaterial.find({ _id: { $in: ids }, businessId, branchId: input.branchId }).lean();
  const byId = new Map(mats.map((m) => [String(m._id), m]));
  const lines = input.lines.map((l) => {
    const m = byId.get(String(l.materialId));
    if (!m) throw ApiError.badRequest('A material on this purchase was not found in this branch', 'MATERIAL_NOT_FOUND');
    if (m.status !== 'active') throw ApiError.badRequest(`Material "${m.name}" is inactive`, 'MATERIAL_INACTIVE');
    return {
      materialId: m._id, name: m.name, sku: m.sku, purchaseUnit: m.purchaseUnit, stockUnit: m.stockUnit, conversionM: m.conversionM,
      orderedPurchaseQtyM: l.quantityM, unitCostCents: l.unitCostCents, lineCents: lineCents(l.quantityM, l.unitCostCents),
    };
  });
  const subtotalCents = lines.reduce((a, l) => a + l.lineCents, 0);
  const totalCents = subtotalCents + input.transportCents + input.otherChargesCents;
  const settings = await settingsSvc.getDoc(businessId);
  const threshold = (settings.materials && settings.materials.approvalThresholdCents) || 0;
  const needsApproval = !!input.submitForApproval || (threshold > 0 && totalCents >= threshold);
  const status = needsApproval ? 'PENDING_APPROVAL' : 'APPROVED';
  let p;
  try {
    p = await withTx(async (session) => {
      const purchaseNo = await nextNo(businessId, 'MP', 'materialPurchase', session);
      const [doc] = await MaterialPurchase.create([{
        businessId, branchId: input.branchId, purchaseNo, supplierId, supplierName, supplierKey: supplierId ? String(supplierId) : supplierName.toLowerCase(),
        invoiceNo: input.invoiceNo || undefined,
        invoiceKey: input.invoiceNo ? `${supplierId ? String(supplierId) : supplierName.toLowerCase()}|${input.invoiceNo.toLowerCase()}` : undefined, orderedAt, expectedAt: input.expectedAt, lines, subtotalCents, transportCents: input.transportCents,
        otherChargesCents: input.otherChargesCents, totalCents, status, approval: needsApproval ? { required: true } : { required: false }, notes: input.notes, createdBy: user._id,
      }], { session });
      return doc;
    });
  } catch (e) { if (e.code === 11000) throw ApiError.conflict('This supplier invoice has already been recorded', 'DUPLICATE_INVOICE'); throw e; }
  await audit(businessId, user, 'water.materialPurchase.create', 'MaterialPurchase', p._id, { purchaseNo: p.purchaseNo, total: totalCents / 100, status }, null, p.branchId);
  // an upfront payment (optional) is booked as a normal payment so the supplier balance is always payments-driven
  if (input.payment && input.payment.amountCents > 0) await pay(businessId, user, p._id, input.payment);
  return get(businessId, user, p._id);
}

async function get(businessId, user, id) {
  const p = await MaterialPurchase.findOne({ _id: id, businessId }).populate('createdBy', 'name').lean();
  if (!p) throw ApiError.notFound('Purchase not found', 'PURCHASE_NOT_FOUND');
  assertBranchAccess(user, p.branchId);
  return dto.purchaseDto(p);
}

async function list(businessId, user, q) {
  const filter = { businessId, ...branchScope(user, q.branchId) };
  if (q.status) filter.status = q.status;
  if (q.supplierId) filter.supplierId = new mongoose.Types.ObjectId(String(q.supplierId));
  if (q.outstanding) filter.$expr = { $gt: ['$totalCents', '$paidCents'] };
  if (q.from || q.to) { filter.orderedAt = {}; if (q.from) filter.orderedAt.$gte = q.from; if (q.to) filter.orderedAt.$lt = q.to; }
  if (q.search) { const r = rx(q.search); filter.$or = [{ purchaseNo: r }, { invoiceNo: r }, { supplierName: r }]; }
  const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([
    MaterialPurchase.find(filter).sort({ orderedAt: -1, _id: -1 }).skip(skip).limit(limit).populate('createdBy', 'name').lean(),
    MaterialPurchase.countDocuments(filter),
  ]);
  return pageOut(items.map(dto.purchaseDto), total, page, limit);
}

async function approve(businessId, user, id, { approve: yes, note }) {
  const p = await loadPurchase(businessId, user, id);
  if (p.status !== 'PENDING_APPROVAL') throw ApiError.conflict('This purchase is not waiting for approval', 'NOT_PENDING_APPROVAL');
  const update = yes
    ? { status: 'APPROVED', approval: { required: true, by: user._id, at: new Date(), note } }
    : { status: 'CANCELLED', approval: { required: true, by: user._id, at: new Date(), rejectedReason: note }, cancel: { at: new Date(), by: user._id, reason: `Rejected: ${note}` } };
  const op = yes ? { $set: update } : { $set: update, $unset: { invoiceKey: '' } };
  const r = await MaterialPurchase.updateOne({ _id: id, businessId, status: 'PENDING_APPROVAL' }, op);
  if (r.modifiedCount !== 1) throw ApiError.conflict('This purchase was already actioned', 'ALREADY_ACTIONED');
  await audit(businessId, user, yes ? 'water.materialPurchase.approve' : 'water.materialPurchase.reject', 'MaterialPurchase', p._id, { purchaseNo: p.purchaseNo, note }, null, p.branchId);
  return get(businessId, user, id);
}

async function cancel(businessId, user, id, reason) {
  const p = await loadPurchase(businessId, user, id);
  if (p.receipts.some((r) => r.status === 'POSTED')) throw ApiError.conflict('Goods were already received on this purchase. Reverse the receipts first, or return the goods to the supplier.', 'HAS_RECEIPTS');
  if (p.paidCents > 0) throw ApiError.conflict('This purchase already has payments recorded', 'HAS_PAYMENTS');
  const r = await MaterialPurchase.updateOne(
    { _id: id, businessId, status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] }, 'receipts.status': { $ne: 'POSTED' } },
    { $set: { status: 'CANCELLED', cancel: { at: new Date(), by: user._id, reason } }, $unset: { invoiceKey: '' } }
  );
  if (r.modifiedCount !== 1) throw ApiError.conflict('This purchase can no longer be cancelled', 'CANNOT_CANCEL');
  await audit(businessId, user, 'water.materialPurchase.cancel', 'MaterialPurchase', p._id, { purchaseNo: p.purchaseNo, reason }, null, p.branchId);
  return get(businessId, user, id);
}

function recomputeStatus(p) {
  const all = p.lines.every((l) => l.receivedPurchaseQtyM >= l.orderedPurchaseQtyM);
  const any = p.lines.some((l) => l.receivedPurchaseQtyM > 0);
  p.status = all ? 'RECEIVED' : any ? 'PARTIALLY_RECEIVED' : 'APPROVED';
}

/**
 * Receive goods (all or part of the order). input.lines: [{lineId, quantityM (purchase units)}]. One transaction: stock rows + purchase document, or nothing.
 */
async function receive(businessId, user, id, input) {
  const receivedAt = input.receivedAt || new Date();
  if (receivedAt.getTime() > Date.now() + FUTURE_SKEW_MS) throw ApiError.badRequest('The receiving time cannot be in the future', 'FUTURE_RECEIPT');
  const out = await withTx(async (session) => {
    const p = await loadPurchase(businessId, user, id, session);
    if (p.status === 'CANCELLED') throw ApiError.conflict('This purchase was cancelled', 'PURCHASE_CANCELLED');
    if (p.status === 'DRAFT' || p.status === 'PENDING_APPROVAL') throw ApiError.conflict('This purchase must be approved before goods can be received', 'APPROVAL_REQUIRED');
    if (p.status === 'RECEIVED') throw ApiError.conflict('Everything on this purchase has already been received', 'ALREADY_RECEIVED');
    if (input.deliveryNote && p.receipts.some((r) => r.status === 'POSTED' && r.deliveryNote && r.deliveryNote.toLowerCase() === input.deliveryNote.toLowerCase())) {
      throw ApiError.conflict('This delivery note has already been received on this purchase', 'DUPLICATE_DELIVERY_NOTE');
    }
    const seen = new Set(); const picked = [];
    for (const it of input.lines) {
      if (seen.has(String(it.lineId))) throw ApiError.badRequest('A line appears twice in this delivery', 'DUPLICATE_LINE');
      seen.add(String(it.lineId));
      const line = p.lines.id(it.lineId);
      if (!line) throw ApiError.badRequest('A line does not belong to this purchase', 'LINE_NOT_FOUND');
      const outstanding = line.orderedPurchaseQtyM - line.receivedPurchaseQtyM;
      if (it.quantityM > outstanding) {
        throw ApiError.badRequest(`Cannot receive ${mToQty(it.quantityM)} ${line.purchaseUnit} of ${line.name}: only ${mToQty(outstanding)} ${line.purchaseUnit} still outstanding`, 'OVER_RECEIVING');
      }
      picked.push({ line, qM: it.quantityM, value: lineCents(it.quantityM, line.unitCostCents) });
    }
    // landed charges: the delivery that completes the order takes whatever is left, earlier ones their pro-rata share
    const charges = p.transportCents + p.otherChargesCents;
    const willBeComplete = p.lines.every((l) => { const pk = picked.find((x) => String(x.line._id) === String(l._id)); return l.receivedPurchaseQtyM + (pk ? pk.qM : 0) >= l.orderedPurchaseQtyM; });
    const goodsValue = picked.reduce((a, x) => a + x.value, 0);
    let chargeShare = willBeComplete ? charges - p.chargesAllocatedCents : (p.subtotalCents > 0 ? Math.round(charges * goodsValue / p.subtotalCents) : 0);
    chargeShare = Math.max(0, Math.min(chargeShare, charges - p.chargesAllocatedCents));
    let left = chargeShare;
    picked.forEach((x, i) => { x.charge = i === picked.length - 1 ? left : (goodsValue > 0 ? Math.round(chargeShare * x.value / goodsValue) : 0); left -= x.charge; });

    const receiptNo = await nextNo(businessId, 'MR', 'materialReceipt', session);
    const receiptLines = [];
    for (const x of picked) {
      const stockQtyM = stockOf(x.qM, x.line.conversionM);
      if (stockQtyM <= 0) throw ApiError.badRequest(`The quantity of ${x.line.name} is too small to receive`, 'INVALID_QUANTITY');
      const { movement } = await postMaterialMovement({
        businessId, materialId: x.line.materialId, type: 'PURCHASE_RECEIPT', quantityM: stockQtyM, valueCents: x.value + x.charge,
        source: { type: 'MaterialPurchase', id: p._id, ref: `${p.purchaseNo}/${receiptNo}` }, reason: `Purchase from ${p.supplierName}`, userId: user._id, occurredAt: receivedAt,
      }, session);
      x.line.receivedPurchaseQtyM += x.qM;
      x.line.receivedValueCents = (x.line.receivedValueCents || 0) + x.value + x.charge;
      receiptLines.push({ lineId: x.line._id, materialId: x.line.materialId, purchaseQtyM: x.qM, stockQtyM, valueCents: x.value, chargeCents: x.charge, movementId: movement._id });
    }
    p.chargesAllocatedCents += chargeShare;
    p.receipts.push({ receiptNo, receivedAt, receivedBy: user._id, deliveryNote: input.deliveryNote, notes: input.notes, chargesCents: chargeShare, lines: receiptLines });
    recomputeStatus(p);
    await p.save({ session });
    return { p, receiptNo, chargeShare };
  });
  await audit(businessId, user, 'water.materialPurchase.receive', 'MaterialPurchase', out.p._id,
    { purchaseNo: out.p.purchaseNo, receiptNo: out.receiptNo, status: out.p.status, lines: input.lines.length }, null, out.p.branchId);
  return get(businessId, user, id);
}

/** Undo one goods receipt entered in error. Refused when the stock has already been used (then use a supplier return / adjustment). */
async function reverseReceipt(businessId, user, id, receiptNo, reason) {
  const out = await withTx(async (session) => {
    const p = await loadPurchase(businessId, user, id, session);
    const rc = p.receipts.find((r) => r.receiptNo === receiptNo);
    if (!rc) throw ApiError.notFound('Receipt not found', 'RECEIPT_NOT_FOUND');
    if (rc.status === 'REVERSED') throw ApiError.conflict('This receipt has already been reversed', 'ALREADY_REVERSED');
    for (const l of rc.lines) {
      try {
        await postMaterialMovement({
          businessId, materialId: l.materialId, type: 'PURCHASE_RECEIPT_REVERSAL', quantityM: l.stockQtyM, valueCents: l.valueCents + (l.chargeCents || 0), reverses: l.movementId,
          source: { type: 'MaterialPurchase', id: p._id, ref: `${p.purchaseNo}/${rc.receiptNo}` }, reason: `Reversal: ${reason}`, userId: user._id, allowInactive: true,
        }, session);
      } catch (e) {
        if (e.code === 'INSUFFICIENT_MATERIAL') throw ApiError.conflict(`Part of this delivery has already been used: ${e.message} Record a supplier return or a stock adjustment instead.`, 'MATERIAL_ALREADY_USED');
        throw e;
      }
      const line = p.lines.id(l.lineId);
      line.receivedPurchaseQtyM -= l.purchaseQtyM;
      line.receivedValueCents = Math.max(0, (line.receivedValueCents || 0) - l.valueCents - (l.chargeCents || 0));
    }
    p.chargesAllocatedCents -= rc.chargesCents || 0;
    rc.status = 'REVERSED'; rc.reversal = { at: new Date(), by: user._id, reason };
    if (p.status !== 'CANCELLED') recomputeStatus(p);
    await p.save({ session });
    return p;
  });
  await audit(businessId, user, 'water.materialPurchase.reverseReceipt', 'MaterialPurchase', out._id, { purchaseNo: out.purchaseNo, receiptNo, reason }, null, out.branchId);
  return get(businessId, user, id);
}

/** Pay the supplier (any number of part payments). Cannot pay more than is owed. */
async function pay(businessId, user, id, { amountCents, method, reference, paidAt }) {
  const at = paidAt || new Date();
  if (at.getTime() > Date.now() + FUTURE_SKEW_MS) throw ApiError.badRequest('The payment date cannot be in the future', 'FUTURE_PAYMENT');
  const p = await loadPurchase(businessId, user, id);
  if (p.status === 'CANCELLED') throw ApiError.conflict('This purchase was cancelled', 'PURCHASE_CANCELLED');
  if (method === 'CREDIT') throw ApiError.badRequest('Credit is not a payment. Leave the balance outstanding instead.', 'INVALID_METHOD');
  const paymentNo = await nextNo(businessId, 'SP', 'materialPayment');
  // guarded update: paidCents + amount can never exceed the total, even with two payments racing
  const r = await MaterialPurchase.updateOne(
    { _id: id, businessId, status: { $ne: 'CANCELLED' }, $expr: { $lte: [{ $add: ['$paidCents', amountCents] }, '$totalCents'] } },
    { $inc: { paidCents: amountCents }, $push: { payments: { paymentNo, amountCents, method, reference, paidAt: at, paidBy: user._id } } }
  );
  if (r.modifiedCount !== 1) {
    const fresh = await MaterialPurchase.findById(id).select('totalCents paidCents').lean();
    throw ApiError.conflict(`That is more than is owed. Outstanding balance: ${((fresh.totalCents - fresh.paidCents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`, 'OVERPAYMENT');
  }
  await audit(businessId, user, 'water.materialPurchase.pay', 'MaterialPurchase', p._id, { purchaseNo: p.purchaseNo, paymentNo, amount: amountCents / 100, method }, null, p.branchId);
  return get(businessId, user, id);
}

/** What the business owes each supplier for material purchases (feeds the supplier statement and the phase 10 payables). */
async function supplierBalances(businessId, user, q) {
  const match = { businessId, status: { $ne: 'CANCELLED' }, ...branchScope(user, q.branchId) };
  const rows = await MaterialPurchase.aggregate([
    { $match: match },
    { $group: { _id: { id: '$supplierId', name: '$supplierName' }, purchases: { $sum: 1 }, total: { $sum: '$totalCents' }, paid: { $sum: '$paidCents' } } },
    { $project: { _id: 0, supplierId: '$_id.id', supplierName: '$_id.name', purchases: 1, total: 1, paid: 1, outstanding: { $subtract: ['$total', '$paid'] } } },
    { $sort: { outstanding: -1 } },
  ]);
  return rows.map((r) => ({ ...r, total: r.total / 100, paid: r.paid / 100, outstanding: r.outstanding / 100 }));
}

module.exports = { create, get, list, approve, cancel, receive, reverseReceipt, pay, supplierBalances, fmtQ };

/**
 * Untreated-water deliveries.
 *   accepted = delivered - delivery loss         (the tank rises by ACCEPTED, never by delivered)
 *   cost     = water price + transport           (all carried by the accepted litres: 3000 / 5500 = 0.5455 per usable litre)
 * Receiving is one transaction: receipt + ledger movement + tank balance, or nothing.
 */
const WaterReceipt = require('../../models/WaterReceipt');
const WaterTank = require('../../models/WaterTank');
const Supplier = require('../../models/Supplier');
const ApiError = require('../../utils/ApiError');
const { assertBranchAccess } = require('../../utils/branchAccess');
const withTx = require('../../utils/withTx');
const { mlToLitres } = require('../../utils/waterUnits');
const { postMovement, nextNo, audit, fmtL } = require('./ledger.service');
const { loadTank, branchScope, paged, pageOut } = require('./tank.service');
const settingsSvc = require('./settings.service');
const dto = require('./dto');

const FUTURE_SKEW_MS = 5 * 60 * 1000;

/** loss the configured allowance permits for a delivery of `deliveredMl`; null when no allowance is configured. */
function allowedLoss(settings, deliveredMl) {
  const d = settings.deliveryLoss || {};
  if (!(d.perDeliveryMl > 0)) return null;
  return Math.round(deliveredMl * d.allowanceMl / d.perDeliveryMl);
}

async function receive(businessId, user, input) {
  const settings = await settingsSvc.getDoc(businessId);
  const deliveredAt = input.deliveredAt || new Date();
  if (deliveredAt.getTime() > Date.now() + FUTURE_SKEW_MS) throw ApiError.badRequest('The delivery time cannot be in the future', 'FUTURE_DELIVERY');
  if (input.deliveryLossMl >= input.deliveredMl) throw ApiError.badRequest('Delivery loss must be less than the quantity delivered', 'INVALID_LOSS');
  const acceptedMl = input.deliveredMl - input.deliveryLossMl;

  let supplierName = input.supplierName; let supplierId = null;
  if (input.supplierId) {
    const sup = await Supplier.findOne({ _id: input.supplierId, businessId }).select('name status').lean();
    if (!sup) throw ApiError.badRequest('Supplier not found', 'SUPPLIER_NOT_FOUND');
    supplierId = sup._id; supplierName = sup.name;
  }
  if (!supplierName) throw ApiError.badRequest('Enter the supplier name or choose a supplier', 'SUPPLIER_REQUIRED');

  const allowed = allowedLoss(settings, input.deliveredMl);
  const exceeds = allowed !== null && input.deliveryLossMl > allowed;
  if (exceeds && settings.deliveryLoss.requireReasonWhenExceeded !== false && !input.lossReason) {
    throw ApiError.badRequest(
      `The loss of ${fmtL(input.deliveryLossMl)} is more than the allowed ${fmtL(allowed)} for a ${fmtL(input.deliveredMl)} delivery. Enter the reason for the extra loss.`,
      'LOSS_REASON_REQUIRED'
    );
  }

  const totalCostCents = input.purchaseCostCents + input.transportCostCents;
  let result;
  try {
    result = await withTx(async (session) => {
      const tank = await loadTank(businessId, user, input.tankId, session);
      if (tank.kind !== 'RAW') throw ApiError.badRequest('Deliveries can only be received into a raw (untreated) water tank', 'NOT_A_RAW_TANK');
      const receiptNo = await nextNo(businessId, 'WR', 'receipt', session);
      const receipt = new WaterReceipt({
        businessId, branchId: tank.branchId, receiptNo, tankId: tank._id, supplierId, supplierName,
        supplierKey: supplierId ? String(supplierId) : supplierName.toLowerCase(), invoiceNo: input.invoiceNo || undefined,
        deliveredAt, deliveredMl: input.deliveredMl, deliveryLossMl: input.deliveryLossMl, acceptedMl,
        allowedLossMl: allowed || 0, lossExceedsAllowance: exceeds, lossReason: input.lossReason,
        purchaseCostCents: input.purchaseCostCents, transportCostCents: input.transportCostCents, totalCostCents,
        receivedBy: user._id, notes: input.notes, attachments: input.attachments || [],
      });
      const { movement } = await postMovement({
        businessId, tankId: tank._id, type: 'RECEIPT', quantityMl: acceptedMl, valueCents: totalCostCents,
        source: { type: 'WaterReceipt', id: receipt._id, ref: receiptNo }, reason: `Delivery from ${supplierName}`, userId: user._id, occurredAt: deliveredAt,
      }, session);
      receipt.movementId = movement._id;
      await receipt.save({ session });
      return { receipt, tank };
    });
  } catch (e) {
    if (e.code === 11000) throw ApiError.conflict('This invoice / delivery note has already been recorded for this supplier', 'DUPLICATE_DELIVERY_NOTE');
    throw e;
  }
  await audit(businessId, user, 'water.receipt.create', 'WaterReceipt', result.receipt._id,
    { receiptNo: result.receipt.receiptNo, deliveredLitres: mlToLitres(input.deliveredMl), acceptedLitres: mlToLitres(acceptedMl), lossExceedsAllowance: exceeds }, null, result.receipt.branchId);
  return dto.receiptDto({ ...result.receipt.toObject(), tankId: { _id: result.tank._id, name: result.tank.name, code: result.tank.code } });
}

async function list(businessId, user, q) {
  const filter = { businessId, ...branchScope(user, q.branchId) };
  if (q.tankId) filter.tankId = q.tankId;
  if (q.status) filter.status = q.status;
  if (q.supplierId) filter.supplierId = q.supplierId;
  if (q.from || q.to) { filter.deliveredAt = {}; if (q.from) filter.deliveredAt.$gte = q.from; if (q.to) filter.deliveredAt.$lt = q.to; }
  if (q.search) { const rx = new RegExp(q.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); filter.$or = [{ receiptNo: rx }, { invoiceNo: rx }, { supplierName: rx }]; }
  const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([
    WaterReceipt.find(filter).sort({ deliveredAt: -1, _id: -1 }).skip(skip).limit(limit).populate('tankId', 'name code').populate('receivedBy', 'name').lean(),
    WaterReceipt.countDocuments(filter),
  ]);
  return pageOut(items.map(dto.receiptDto), total, page, limit);
}

async function get(businessId, user, id) {
  const r = await WaterReceipt.findOne({ _id: id, businessId }).populate('tankId', 'name code').populate('receivedBy', 'name').lean();
  if (!r) throw ApiError.notFound('Delivery record not found', 'RECEIPT_NOT_FOUND');
  assertBranchAccess(user, r.branchId);
  return dto.receiptDto(r);
}

/**
 * Reverse a delivery entered in error. Writes an OUT movement for the same litres and cost, marks the receipt REVERSED and keeps both rows.
 * Refused when that water has already been used or moved: use a tank adjustment (with a reason) for that instead.
 */
async function reverse(businessId, user, id, reason) {
  const out = await withTx(async (session) => {
    const existing = await WaterReceipt.findOne({ _id: id, businessId }).session(session);
    if (!existing) throw ApiError.notFound('Delivery record not found', 'RECEIPT_NOT_FOUND');
    assertBranchAccess(user, existing.branchId);
    const receipt = await WaterReceipt.findOneAndUpdate(
      { _id: id, businessId, status: 'POSTED' },
      { $set: { status: 'REVERSED', reversal: { at: new Date(), by: user._id, reason } } },
      { new: true, session }
    );
    if (!receipt) throw ApiError.conflict('This delivery has already been reversed', 'ALREADY_REVERSED');
    let mv;
    try {
      mv = await postMovement({
        businessId, tankId: receipt.tankId, type: 'RECEIPT_REVERSAL', quantityMl: receipt.acceptedMl, valueCents: receipt.totalCostCents,
        source: { type: 'WaterReceipt', id: receipt._id, ref: receipt.receiptNo }, reverses: receipt.movementId, reason: `Reversal: ${reason}`, userId: user._id,
      }, session);
    } catch (e) {
      if (e.code === 'INSUFFICIENT_WATER') {
        const t = await WaterTank.findById(receipt.tankId).session(session).select('currentMl').lean();
        throw ApiError.conflict(
          `Part of this delivery has already been used or moved: ${fmtL(t ? t.currentMl : 0)} is left in the tank but ${fmtL(receipt.acceptedMl)} would have to be removed. Record a tank adjustment instead.`,
          'WATER_ALREADY_USED'
        );
      }
      throw e;
    }
    receipt.reversal.movementId = mv.movement._id;
    await receipt.save({ session });
    return receipt;
  });
  await audit(businessId, user, 'water.receipt.reverse', 'WaterReceipt', out._id, { receiptNo: out.receiptNo, reason }, null, out.branchId);
  return get(businessId, user, out._id);
}

module.exports = { receive, list, get, reverse, allowedLoss };

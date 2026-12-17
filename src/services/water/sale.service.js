/**
 * PHASE 9 - sales. Two workflows in one receipt:
 *  REFILL  : takes purified water from the branch's purified tank(s) (REFILL_ISSUE, at the tank's average cost). Never touches bottles.
 *  BOTTLED : converts cartons to single units and takes them FIFO from SHOP_FLOOR lots (SALE_ISSUE). NEVER touches the water tank (already deducted at production).
 * Everything (water, stock, customer credit, the sale itself) is ONE transaction: a failure leaves nothing half-posted. Prices come from the server, never the client,
 * unless the cashier holds `water.sales.discount`. Cost of sales is a snapshot of the real ledger cost at the moment of sale and is never recomputed.
 */
const mongoose = require('mongoose');
const WaterSale = require('../../models/WaterSale');
const WaterProduct = require('../../models/WaterProduct');
const WaterRefillSize = require('../../models/WaterRefillSize');
const WaterCustomer = require('../../models/WaterCustomer');
const WaterTank = require('../../models/WaterTank');
const FinishedLot = require('../../models/FinishedLot');
const ApiError = require('../../utils/ApiError');
const withTx = require('../../utils/withTx');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { userHasPermission } = require('../../utils/permissionResolver');
const { fromCents } = require('../../utils/money');
const { mlToLitres } = require('../../utils/waterUnits');
const { toUnits, cartonSplit } = require('../../utils/waterFinished');
const { SALES_LOCATION } = require('../../constants/waterSales');
const { postMovement, nextNo, audit } = require('./ledger.service');
const { postLotMovement, issueFifo } = require('./finishedLedger.service');
const { branchScope, paged, pageOut } = require('./tank.service');
const { allocateProportional, splitPayments } = require('../../utils/waterSales');
const mpesaService = require('../mpesa.service'); // existing PayHero flow: STK push, Buy Goods till, status polling, claim-by-code

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const showCost = (u) => userHasPermission(u, 'water.costs.view');
const src = (s) => ({ type: 'WaterSale', id: s._id, ref: s.saleNo });

function saleDto(s, show) {
  const o = s.toObject ? s.toObject() : s; const m = (c) => fromCents(c);
  return {
    id: o._id, saleNo: o.saleNo, status: o.status, branchId: o.branchId, customer: o.customerId ? { id: o.customerId, name: o.customerName } : null, soldAt: o.soldAt, note: o.note || '',
    lines: o.lines.map((l) => ({ id: l._id, kind: l.kind, name: l.name, quantity: l.quantity, cartons: l.cartons, looseUnits: l.looseUnits, litres: mlToLitres(l.waterMl), unitPrice: m(l.unitPriceCents), discount: m(l.discountCents), total: m(l.lineTotalCents), returnedUnits: l.returnedUnits, cost: show ? m(l.costCents) : undefined, batches: (l.lots || []).map((x) => ({ batchNo: x.batchNo, units: x.units })) })),
    gross: m(o.grossCents), discount: m(o.discountCents), total: m(o.totalCents), returns: m(o.returnsCents), netTotal: m(o.totalCents - o.returnsCents),
    payments: o.payments.map((p) => ({ method: p.method, amount: m(p.amountCents), reference: p.reference || '' })), paid: m(o.paidCents), onCredit: m(o.creditCents),
    refillRevenue: m(o.refillRevenueCents), bottledRevenue: m(o.bottledRevenueCents), refillLitres: mlToLitres(o.refillLitresMl),
    cost: show ? m(o.costCents) : undefined, grossProfit: show ? m(o.totalCents - o.returnsCents - (o.costCents - o.returnsCostCents)) : undefined,
    voided: o.voided && o.voided.at ? { at: o.voided.at, reason: o.voided.reason, waterRestored: o.voided.waterRestored } : null, createdBy: o.createdBy,
  };
}

async function loadCustomer(businessId, user, id, branchId, session) {
  const c = await WaterCustomer.findOne({ _id: id, businessId }).session(session || null);
  if (!c) throw ApiError.notFound('Customer not found', 'CUSTOMER_NOT_FOUND');
  assertBranchAccess(user, c.branchId); if (String(c.branchId) !== String(branchId)) throw ApiError.badRequest('This customer belongs to another branch', 'CUSTOMER_BRANCH_MISMATCH');
  if (c.status !== 'active') throw ApiError.conflict('This customer is inactive', 'CUSTOMER_INACTIVE');
  return c;
}

/** Offline sales keep the real time of the sale: accepted only if not in the future and not older than 45 days. */
function saleTime(t) { const now = Date.now(); const x = t ? new Date(t).getTime() : NaN; return Number.isFinite(x) && x <= now + 300000 && x >= now - 45 * 864e5 ? new Date(Math.min(x, now)) : new Date(now); }

async function createSale(businessId, user, input) {
  assertBranchAccess(user, input.branchId);
  const mayDiscount = userHasPermission(user, 'water.sales.discount');
  const out = await withTx(async (session) => {
    const customer = input.customerId ? await loadCustomer(businessId, user, input.customerId, input.branchId, session) : null;
    const wholesale = customer && customer.priceLevel === 'WHOLESALE';
    const lines = []; const refillIdx = [];
    for (const raw of input.lines) {
      let discount = raw.discountCents || 0;
      if (discount > 0 && !mayDiscount) throw ApiError.forbidden('You are not allowed to give discounts', 'DISCOUNT_NOT_ALLOWED');
      if (raw.kind === 'REFILL') {
        let name; let unit; let ml; let dispensing = 0; let sizeId;
        if (raw.refillSizeId) {
          const s = await WaterRefillSize.findOne({ _id: raw.refillSizeId, businessId, branchId: input.branchId, status: 'active' }).session(session);
          if (!s) throw ApiError.notFound('Refill size not found or inactive', 'REFILL_SIZE_NOT_FOUND');
          name = `Refill ${s.label}`; ml = s.volumeMl * raw.quantity; dispensing = s.dispensingCostCents * raw.quantity; sizeId = s._id;
          unit = wholesale && s.wholesalePriceCents > 0 ? s.wholesalePriceCents : s.priceCents;
          if (raw.unitPriceCents != null && raw.unitPriceCents !== unit) { if (!mayDiscount) throw ApiError.forbidden('You are not allowed to change a price', 'PRICE_OVERRIDE_NOT_ALLOWED'); unit = raw.unitPriceCents; }
        } else { // custom quantity: litres per container x containers, price must be supplied by someone allowed to set it
          if (!mayDiscount) throw ApiError.forbidden('Custom-quantity refills need a price override permission', 'PRICE_OVERRIDE_NOT_ALLOWED');
          if (!raw.customMl || raw.unitPriceCents == null) throw ApiError.badRequest('A custom refill needs litres and a price', 'INVALID_LINE');
          name = `Refill ${mlToLitres(raw.customMl)} L`; ml = raw.customMl * raw.quantity; unit = raw.unitPriceCents;
        }
        const gross = unit * raw.quantity; if (discount > gross) throw ApiError.badRequest('Discount is more than the line total', 'INVALID_DISCOUNT');
        lines.push({ kind: 'REFILL', refillSizeId: sizeId, name, quantity: raw.quantity, waterMl: ml, unitPriceCents: unit, discountCents: discount, lineTotalCents: gross - discount, dispensing });
        refillIdx.push(lines.length - 1);
      } else {
        const p = await WaterProduct.findOne({ _id: raw.productId, businessId, branchId: input.branchId }).session(session);
        if (!p || p.status !== 'active') throw ApiError.notFound('Product not found or inactive', 'PRODUCT_NOT_FOUND');
        let size = 0;
        if (raw.cartons) {
          const list = (p.cartons || []).filter((c) => c.active !== false);
          const c = raw.cartonId ? list.find((x) => String(x._id) === String(raw.cartonId)) : (list.find((x) => x.isDefault) || list[0]);
          if (!c) throw ApiError.badRequest(`${p.name} has no carton size configured`, 'NO_CARTON_SIZE'); size = c.quantity;
        }
        const units = toUnits({ units: raw.units || 0, cartons: raw.cartons || 0 }, size); if (!units || units < 1) throw ApiError.badRequest('Enter at least one unit or carton', 'INVALID_QUANTITY');
        // A carton / wholesale pack is priced at the wholesale unit price (carton price = wholesale price x bottles in carton), exactly as the Sales screen shows it.
        // Before: a carton sold to a normal customer used the retail price, so the server total (720) differed from the screen (330) -> PAYMENT_MISMATCH.
        const packOnly = (raw.cartons || 0) > 0 && !(raw.units || 0) && p.wholesalePriceCents > 0;
        let unit = (wholesale || packOnly) && p.wholesalePriceCents > 0 ? p.wholesalePriceCents : p.sellingPriceCents;
        if (raw.unitPriceCents != null && raw.unitPriceCents !== unit) { if (!mayDiscount) throw ApiError.forbidden('You are not allowed to change a price', 'PRICE_OVERRIDE_NOT_ALLOWED'); unit = raw.unitPriceCents; }
        const gross = unit * units; if (discount > gross) throw ApiError.badRequest('Discount is more than the line total', 'INVALID_DISCOUNT');
        lines.push({ kind: 'BOTTLED', productId: p._id, name: p.name, quantity: units, cartons: raw.cartons || 0, looseUnits: raw.units || 0, unitPriceCents: unit, discountCents: discount, lineTotalCents: gross - discount });
      }
    }
    const gross = lines.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0); const discount = lines.reduce((s, l) => s + l.discountCents, 0); const total = gross - discount;
    const pay = splitPayments(input.payments, total);
    if (pay.creditCents > 0) {
      if (!customer) throw ApiError.badRequest('A credit sale needs a customer', 'CREDIT_NEEDS_CUSTOMER');
      if (customer.balanceCents + pay.creditCents > customer.creditLimitCents) throw ApiError.conflict(`Credit limit exceeded: ${customer.name} may owe KSh ${fromCents(customer.creditLimitCents)} and already owes KSh ${fromCents(customer.balanceCents)}.`, 'CREDIT_LIMIT_EXCEEDED');
    }
    const sale = new WaterSale({ businessId, branchId: input.branchId, saleNo: await nextNo(businessId, 'WS', 'sale', session), customerId: customer && customer._id, customerName: customer && customer.name, note: input.note, createdBy: user._id, soldAt: saleTime(input.soldAt) });

    // ---- M-Pesa: the reference must be a PayHero transaction that is already SUCCESS, unused and for exactly this amount. consumeForSale marks it used
    // (sets MpesaTransaction.saleId, which every other module also checks, so one payment can never pay two things). It runs inside this transaction:
    // if the sale then fails (e.g. no stock) the claim rolls back, the customer's money stays a confirmed unused payment and the cashier retries with the same reference.
    pay.payments = pay.payments.map((p) => ({ ...p }));
    for (const p of pay.payments) {
      if (p.method !== 'MPESA') continue;
      const c = await mpesaService.consumeForSale(businessId, p.reference, p.amountCents, sale._id, session);
      p.receiptCode = c.externalTransactionId || undefined; p.channel = c.channel;
    }
    // ---- refill water: aggregate to ONE movement per tank (the ledger allows one movement per source+tank+type)
    const totalMl = refillIdx.reduce((s, i) => s + lines[i].waterMl, 0);
    if (totalMl > 0) {
      const tanks = await WaterTank.find({ businessId, branchId: input.branchId, kind: 'PURIFIED', status: 'active' }).sort({ name: 1 }).session(session);
      const avail = tanks.reduce((s, t) => s + Math.max(0, t.currentMl - (t.heldMl || 0)), 0);
      if (totalMl > avail) throw ApiError.conflict(`Not enough released purified water: ${mlToLitres(avail)} L available, ${mlToLitres(totalMl)} L needed for the refills.`, 'INSUFFICIENT_WATER');
      let left = totalMl; let waterCost = 0; sale.waterMoves = [];
      for (const t of tanks) {
        if (left === 0) break; const take = Math.min(left, Math.max(0, t.currentMl - (t.heldMl || 0))); if (take === 0) continue;
        const r = await postMovement({ businessId, tankId: t._id, type: 'REFILL_ISSUE', quantityMl: take, source: src(sale), reason: `Refill sale ${sale.saleNo}`, userId: user._id }, session);
        sale.waterMoves.push({ tankId: t._id, ml: take, valueCents: r.movement.valueCents }); waterCost += r.movement.valueCents; left -= take;
      }
      const shares = allocateProportional(waterCost, refillIdx.map((i) => lines[i].waterMl));
      refillIdx.forEach((i, k) => { lines[i].costCents = shares[k] + lines[i].dispensing; });
    }
    // ---- bottled stock (FIFO from the shop floor, skipping expired)
    for (const l of lines) {
      if (l.kind !== 'BOTTLED') continue;
      const allocs = await issueFifo({ businessId, branchId: input.branchId, productId: l.productId, location: SALES_LOCATION, quantity: l.quantity, type: 'SALE_ISSUE', source: src(sale), reason: `Sale ${sale.saleNo}`, userId: user._id, skipExpired: true }, session);
      l.lots = allocs.map((a) => ({ lotId: a.lot._id, batchNo: a.lot.batchNo, units: a.quantity, valueCents: a.valueCents })); l.costCents = allocs.reduce((s, a) => s + a.valueCents, 0);
    }
    for (const l of lines) delete l.dispensing;
    sale.lines = lines; sale.grossCents = gross; sale.discountCents = discount; sale.totalCents = total; sale.payments = pay.payments; sale.paidCents = pay.paidCents; sale.creditCents = pay.creditCents;
    const sum = (k, f) => lines.filter((l) => l.kind === k).reduce((s, l) => s + f(l), 0);
    sale.refillRevenueCents = sum('REFILL', (l) => l.lineTotalCents); sale.bottledRevenueCents = sum('BOTTLED', (l) => l.lineTotalCents);
    sale.refillCostCents = sum('REFILL', (l) => l.costCents); sale.bottledCostCents = sum('BOTTLED', (l) => l.costCents); sale.costCents = sale.refillCostCents + sale.bottledCostCents; sale.refillLitresMl = totalMl;
    if (pay.creditCents > 0) {
      const u = await WaterCustomer.updateOne({ _id: customer._id, rev: customer.rev }, { $inc: { balanceCents: pay.creditCents, rev: 1 } }, { session });
      if (u.modifiedCount !== 1) throw ApiError.conflict('This customer was changed by someone else. Please try again.', 'CUSTOMER_BUSY');
    }
    await sale.save({ session }); return sale;
  });
  await audit(businessId, user, 'water.sale.create', 'WaterSale', out._id, { saleNo: out.saleNo, totalCents: out.totalCents }, null, out.branchId);
  return saleDto(out, showCost(user));
}

function restoreFromLine(line, units) { // units go back to the lots they came from; value is proportional, the last piece takes the rounding remainder
  const parts = []; let left = units;
  for (const lot of line.lots) {
    const room = lot.units - (lot.returned || 0); if (room <= 0 || left === 0) continue;
    const q = Math.min(room, left); const isLast = q === room;
    const val = isLast ? lot.valueCents - (lot.returnedValueCents || 0) : Math.round(lot.valueCents * q / lot.units);
    parts.push({ lot, q, val }); left -= q;
  }
  if (left > 0) throw ApiError.conflict('More units than were sold on this line', 'RETURN_EXCEEDS_SOLD');
  return parts;
}
async function applyReturn(sale, line, units, user, session, why) {
  let value = 0; const parts = restoreFromLine(line, units);
  for (const p of parts) {
    await postLotMovement({ businessId: sale.businessId, lotId: p.lot.lotId, type: 'SALE_RETURN', quantity: p.q, valueCents: p.val, source: src(sale), reason: why, userId: user._id }, session);
    p.lot.returned = (p.lot.returned || 0) + p.q; p.lot.returnedValueCents = (p.lot.returnedValueCents || 0) + p.val; value += p.val;
  }
  const rev = Math.round(line.lineTotalCents * units / line.quantity); // revenue refunded for these units (after the line discount)
  line.returnedUnits += units; line.returnedCostCents += value; line.returnedValueCents += rev; sale.markModified('lines');
  return { costCents: value, revenueCents: rev };
}
/** customer returns sealed bottles to stock. Water is never returned to a tank. */
async function returnSale(businessId, user, id, input) {
  const out = await withTx(async (session) => {
    const sale = await WaterSale.findOne({ _id: id, businessId }).session(session); if (!sale) throw ApiError.notFound('Sale not found', 'SALE_NOT_FOUND');
    assertBranchAccess(user, sale.branchId); if (sale.status !== 'COMPLETED') throw ApiError.conflict('This sale has been voided', 'SALE_VOIDED');
    let rev = 0; let cost = 0; let units = 0;
    for (const r of input.lines) {
      const line = sale.lines.id(r.lineId); if (!line || line.kind !== 'BOTTLED') throw ApiError.badRequest('Only bottled-water lines can be returned', 'NOT_RETURNABLE');
      if (r.units > line.quantity - line.returnedUnits) throw ApiError.conflict(`Only ${line.quantity - line.returnedUnits} unit(s) of ${line.name} can still be returned`, 'RETURN_EXCEEDS_SOLD');
      const x = await applyReturn(sale, line, r.units, user, session, `Return on ${sale.saleNo}: ${input.reason}`); rev += x.revenueCents; cost += x.costCents; units += r.units;
    }
    if (input.refundMethod === 'CREDIT_NOTE') {
      if (!sale.customerId) throw ApiError.badRequest('A credit note needs a customer', 'CREDIT_NEEDS_CUSTOMER');
      const c = await WaterCustomer.findOne({ _id: sale.customerId, businessId }).session(session);
      const u = await WaterCustomer.updateOne({ _id: c._id, rev: c.rev }, { $inc: { balanceCents: -rev, rev: 1 } }, { session });
      if (u.modifiedCount !== 1) throw ApiError.conflict('This customer was changed by someone else. Please try again.', 'CUSTOMER_BUSY');
    }
    sale.returnsCents += rev; sale.returnsCostCents += cost; sale.returns.push({ at: new Date(), by: user._id, reason: input.reason, units, valueCents: rev, refundMethod: input.refundMethod });
    await sale.save({ session }); return sale;
  });
  await audit(businessId, user, 'water.sale.return', 'WaterSale', out._id, { saleNo: out.saleNo, reason: input.reason }, null, out.branchId);
  return saleDto(out, showCost(user));
}
/** void a whole sale. Bottles go back to their lots. Refill water goes back to the tank ONLY if `restoreWater` (it was never dispensed); otherwise its cost is written off. */
async function voidSale(businessId, user, id, input) {
  const out = await withTx(async (session) => {
    const claimed = await WaterSale.findOneAndUpdate({ _id: id, businessId, status: 'COMPLETED' }, { $set: { status: 'VOIDED', 'voided.at': new Date(), 'voided.by': user._id, 'voided.reason': input.reason, 'voided.waterRestored': !!input.restoreWater, 'voided.refundMethod': input.refundMethod } }, { new: true, session });
    if (!claimed) { const cur = await WaterSale.findOne({ _id: id, businessId }).session(session); if (!cur) throw ApiError.notFound('Sale not found', 'SALE_NOT_FOUND'); assertBranchAccess(user, cur.branchId); throw ApiError.conflict('This sale is already voided', 'ALREADY_VOIDED'); }
    const sale = claimed; assertBranchAccess(user, sale.branchId); const why = `Void of ${sale.saleNo}: ${input.reason}`;
    for (const line of sale.lines) if (line.kind === 'BOTTLED') { const left = line.quantity - line.returnedUnits; if (left > 0) await applyReturn(sale, line, left, user, session, why); }
    if (sale.refillLitresMl > 0) {
      if (input.restoreWater) for (const m of sale.waterMoves) await postMovement({ businessId, tankId: m.tankId, type: 'REFILL_REVERSAL', quantityMl: m.ml, valueCents: m.valueCents, source: src(sale), reason: why, userId: user._id }, session);
      else sale.writeOffCostCents = sale.refillCostCents;
    }
    const notes = (sale.returns || []).filter((r) => r.refundMethod === 'CREDIT_NOTE').reduce((a, r) => a + r.valueCents, 0); // credit notes already given are undone: the sale never happened
    if (sale.customerId && (sale.creditCents > 0 || notes > 0)) {
      const c = await WaterCustomer.findOne({ _id: sale.customerId, businessId }).session(session);
      const u = await WaterCustomer.updateOne({ _id: c._id, rev: c.rev }, { $inc: { balanceCents: -sale.creditCents + notes, rev: 1 } }, { session });
      if (u.modifiedCount !== 1) throw ApiError.conflict('This customer was changed by someone else. Please try again.', 'CUSTOMER_BUSY');
    }
    sale.returnsCents = sale.totalCents; sale.returnsCostCents = sale.costCents - sale.writeOffCostCents;
    await sale.save({ session }); return sale;
  });
  await audit(businessId, user, 'water.sale.void', 'WaterSale', out._id, { saleNo: out.saleNo, reason: input.reason, waterRestored: !!input.restoreWater }, null, out.branchId);
  return saleDto(out, showCost(user));
}

async function listSales(businessId, user, q) {
  const f = { businessId, ...branchScope(user, q.branchId) };
  if (q.status) f.status = q.status; if (q.customerId) f.customerId = oid(q.customerId); if (q.createdBy) f.createdBy = oid(q.createdBy);
  if (q.kind === 'REFILL') f.refillRevenueCents = { $gt: 0 }; if (q.kind === 'BOTTLED') f.bottledRevenueCents = { $gt: 0 };
  if (q.from || q.to) { f.soldAt = {}; if (q.from) f.soldAt.$gte = q.from; if (q.to) f.soldAt.$lt = q.to; }
  if (q.paymentStatus === 'PAID') f.creditCents = 0; else if (q.paymentStatus === 'CREDIT') f.creditCents = { $gt: 0 };
  if (q.method) f['payments.method'] = q.method;
  if (q.search) { const r = new RegExp(String(q.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); f.$or = [{ saleNo: r }, { customerName: r }, { 'lines.name': r }, { note: r }]; }
  const { page, limit, skip } = paged(q); const show = showCost(user);
  const [items, total, agg] = await Promise.all([WaterSale.find(f).sort({ soldAt: -1, _id: -1 }).skip(skip).limit(limit), WaterSale.countDocuments(f),
    WaterSale.aggregate([{ $match: { ...f, status: 'COMPLETED' } }, { $group: { _id: null, n: { $sum: 1 }, total: { $sum: '$totalCents' }, paid: { $sum: '$paidCents' }, credit: { $sum: '$creditCents' }, refill: { $sum: '$refillRevenueCents' }, bottled: { $sum: '$bottledRevenueCents' } } }])]);
  const a = agg[0] || {};
  return { ...pageOut(items.map((s) => saleDto(s, show)), total, page, limit), summary: { count: a.n || 0, total: fromCents(a.total || 0), paid: fromCents(a.paid || 0), onCredit: fromCents(a.credit || 0), refill: fromCents(a.refill || 0), bottled: fromCents(a.bottled || 0) } };
}
async function getSale(businessId, user, id) {
  const s = await WaterSale.findOne({ _id: id, businessId }); if (!s) throw ApiError.notFound('Sale not found', 'SALE_NOT_FOUND');
  assertBranchAccess(user, s.branchId); return saleDto(s, showCost(user));
}
/** everything the sales screen needs in one call: refill sizes + prices, bottled products with shop-floor stock (cartons + loose), purified water available */
async function catalog(businessId, user, q) {
  assertBranchAccess(user, q.branchId); const branchId = oid(q.branchId); const now = Date.now();
  const [sizes, products, lots, tanks] = await Promise.all([
    WaterRefillSize.find({ businessId, branchId, status: 'active' }).sort({ volumeMl: 1 }).lean(), WaterProduct.find({ businessId, branchId, status: 'active' }).sort({ volumeMl: 1, name: 1 }).lean(),
    FinishedLot.find({ businessId, branchId, location: SALES_LOCATION, qtyUnits: { $gt: 0 } }).lean(), WaterTank.find({ businessId, branchId, kind: 'PURIFIED', status: 'active' }).lean(),
  ]);
  const stock = new Map(); for (const l of lots) if (!(l.expiryDate && l.expiryDate.getTime() < now)) stock.set(String(l.productId), (stock.get(String(l.productId)) || 0) + l.qtyUnits);
  const availMl = tanks.reduce((s, t) => s + Math.max(0, t.currentMl - (t.heldMl || 0)), 0);
  return {
    purifiedAvailableLitres: mlToLitres(availMl),
    refillSizes: sizes.map((s) => ({ id: s._id, key: s.key, label: s.label, volumeLitres: mlToLitres(s.volumeMl), price: fromCents(s.priceCents), wholesalePrice: fromCents(s.wholesalePriceCents), canServe: Math.floor(availMl / s.volumeMl) })),
    products: products.map((p) => { const u = stock.get(String(p._id)) || 0; const cs = (p.cartons || []).filter((c) => c.active !== false); const def = cs.find((c) => c.isDefault) || cs[0];
      return { id: p._id, name: p.name, sku: p.sku, barcode: p.barcode || '', price: fromCents(p.sellingPriceCents), wholesalePrice: fromCents(p.wholesalePriceCents), shopFloorUnits: u, cartonSizes: cs.map((c) => ({ id: c._id, name: c.name, size: c.quantity, isDefault: c.isDefault })), ...(def ? (({ cartons, loose }) => ({ fullCartons: cartons, loose }))(cartonSplit(u, def.quantity)) : {}) }; }),
  };
}
module.exports = { createSale, returnSale, voidSale, listSales, getSale, catalog, saleDto };

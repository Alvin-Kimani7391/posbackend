/**
 * THE ONLY PLACE a finished-goods balance may change (mirror of materialLedger / ledger for tanks).
 * Stock lives in lots (batch x location). Each posting runs inside the caller's transaction, is guarded by the lot's `rev`, and writes an
 * immutable FinishedMovement. issueFifo() takes units from the oldest-expiring / oldest-produced lots first.
 */
const FinishedLot = require('../../models/FinishedLot');
const FinishedMovement = require('../../models/FinishedMovement');
const ApiError = require('../../utils/ApiError');
const { FINISHED_DIRECTION, FINISHED_SOURCE_TYPES } = require('../../constants/waterFinished');
const { shareOf } = require('../../utils/waterMaterialUnits');

async function postLotMovement(opts, session) {
  const { businessId, lotId, type, quantity, source, reason, userId, reverses } = opts;
  const direction = FINISHED_DIRECTION[type];
  if (!direction) throw ApiError.internal(`Unknown finished-goods movement type ${type}`);
  if (!source || !FINISHED_SOURCE_TYPES.includes(source.type) || !source.id) throw ApiError.internal('A finished-goods movement needs a source transaction');
  if (!Number.isInteger(quantity) || quantity <= 0) throw ApiError.badRequest('Quantity must be at least one unit', 'INVALID_QUANTITY');
  const lot = await FinishedLot.findOne({ _id: lotId, businessId }).session(session);
  if (!lot) throw ApiError.notFound('Stock lot not found', 'LOT_NOT_FOUND');
  const before = lot.qtyUnits; let after; let delta; let valueAfter;
  if (direction === 'IN') {
    after = before + quantity; delta = opts.valueCents != null ? opts.valueCents : quantity * lot.unitCostCents; valueAfter = lot.valueCents + delta;
  } else {
    if (quantity > before) throw ApiError.conflict(`Only ${before} unit(s) of batch ${lot.batchNo} at this location; ${quantity} requested.`, 'INSUFFICIENT_FINISHED_STOCK');
    after = before - quantity;
    delta = after === 0 ? lot.valueCents : Math.min(lot.valueCents, opts.valueCents != null ? opts.valueCents : shareOf(lot.valueCents, quantity, before));
    valueAfter = lot.valueCents - delta;
  }
  const upd = await FinishedLot.updateOne({ _id: lot._id, rev: lot.rev }, { $set: { qtyUnits: after, valueCents: valueAfter }, $inc: { rev: 1 } }, { session });
  if (upd.modifiedCount !== 1) throw ApiError.conflict('This stock was changed by someone else. Please try again.', 'STOCK_BUSY');
  const [movement] = await FinishedMovement.create([{
    businessId, branchId: lot.branchId, productId: lot.productId, lotId: lot._id, location: lot.location, batchId: lot.batchId, batchNo: lot.batchNo,
    type, direction, quantityUnits: quantity, balanceBefore: before, balanceAfter: after, valueCents: delta, valueAfterCents: valueAfter,
    sourceType: source.type, sourceId: source.id, sourceRef: source.ref, reverses, reason, occurredAt: opts.occurredAt || new Date(), createdBy: userId,
  }], { session });
  return { movement, lot, valueCents: delta };
}

/** the lot for (product, location, batch); created empty when it does not exist yet */
async function findOrCreateLot({ businessId, branchId, productId, location, batch }, session) {
  const key = { businessId, branchId, productId, location, batchId: batch.batchId };
  const find = () => FinishedLot.findOne(key).session(session);
  let lot = await find();
  if (lot) return lot;
  try {
    [lot] = await FinishedLot.create([{ ...key, batchNo: batch.batchNo, producedAt: batch.producedAt, expiryDate: batch.expiryDate, unitCostCents: batch.unitCostCents, qtyUnits: 0, valueCents: 0 }], { session });
    return lot;
  } catch (e) {
    if (e && e.code === 11000) { lot = await find(); if (lot) return lot; }
    throw e;
  }
}

const expiryKey = (l) => (l.expiryDate ? l.expiryDate.getTime() : Number.MAX_SAFE_INTEGER);
/** take `quantity` units FIFO (earliest expiry, then oldest batch). Returns one allocation per lot touched. */
async function issueFifo(opts, session) {
  const { businessId, branchId, productId, location, quantity, skipExpired } = opts;
  let lots = await FinishedLot.find({ businessId, branchId, productId, location, qtyUnits: { $gt: 0 } }).session(session);
  if (skipExpired) lots = lots.filter((l) => !l.expiryDate || l.expiryDate.getTime() >= Date.now());
  lots.sort((a, b) => expiryKey(a) - expiryKey(b) || a.producedAt - b.producedAt || String(a._id).localeCompare(String(b._id)));
  const available = lots.reduce((s, l) => s + l.qtyUnits, 0);
  if (quantity > available) throw ApiError.conflict(`Only ${available} unit(s) available${skipExpired ? ' (excluding expired)' : ''}; ${quantity} requested.`, 'INSUFFICIENT_FINISHED_STOCK');
  const out = []; let left = quantity;
  for (const l of lots) {
    if (left === 0) break;
    const q = Math.min(l.qtyUnits, left);
    const r = await postLotMovement({ ...opts, lotId: l._id, quantity: q }, session);
    out.push({ lot: l, movement: r.movement, quantity: q, valueCents: r.valueCents }); left -= q;
  }
  return out;
}

module.exports = { postLotMovement, findOrCreateLot, issueFifo };

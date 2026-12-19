'use strict';
/**
 * Batch-specific MANUAL stock adjustments (Stage 2).
 *
 * For a batch-tracked product, every manual adjustment names ONE batch and moves that batch's quantity by exactly the
 * same amount as the aggregate inventory (the caller, inventory.service#adjustStock, applies the aggregate change in the
 * same transaction right after this runs). Nothing here ever falls back to another batch.
 *
 *  - removal (ADJUSTMENT_OUT / DAMAGE / EXPIRED / LOST): deduct ONLY from the selected batch, atomically, never below 0.
 *  - addition (ADJUSTMENT_IN): add to an existing batch (batchId) or to a batch given by batchNumber (+ expiry where the
 *    product tracks expiry); a new batch is created when the number is new.
 *  - `unbatched: true` (removal only): explicit opt-in to take legacy stock that was never put in a batch. It is
 *    limited to (inventory - active batches) so it can never eat into a batch's units.
 * Products that are not batch-tracked are untouched (returns null) and reject batch fields.
 */
const Batch = require('../models/Batch');
const ApiError = require('../utils/ApiError');

const OUTBOUND = ['ADJUSTMENT_OUT', 'DAMAGE', 'EXPIRED', 'LOST'];
const round3 = (n) => Math.round(n * 1000) / 1000;
const locQuery = (location = 'RETAIL') => (location === 'WAREHOUSE' ? 'WAREHOUSE' : { $ne: 'WAREHOUSE' });
const isBatchTracked = (p) => !!(p && (p.trackBatch || p.trackExpiry));
const startOfToday = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
const isExpiredBatch = (b) => !!b.expiryDate && new Date(b.expiryDate) < startOfToday();
const withSession = (q, session) => (session ? q.session(session) : q);

const summary = (batch, previousQuantity, newQuantity) => ({
  batchId: batch._id, batchNumber: batch.batchNumber, expiryDate: batch.expiryDate || null,
  previousQuantity: round3(previousQuantity), newQuantity: round3(newQuantity), status: batch.status,
});

function scopeOf({ businessId, branchId, product, variantId, location }) {
  return { businessId, branchId, productId: product._id, variantId: variantId || null, location: locQuery(location) };
}

async function loadSelected(ctx, batchId, session) {
  const batch = await withSession(Batch.findOne({ _id: batchId, ...scopeOf(ctx) }), session);
  if (!batch) throw ApiError.notFound('That batch was not found for this product, branch and stock location', 'BATCH_NOT_FOUND');
  return batch;
}

async function removeFromBatch(ctx, { type, qty, input, onHand, userId, session }) {
  const { product } = ctx;
  if (input.unbatched) {
    if (input.batchId) throw ApiError.badRequest('Choose either a batch or "no batch", not both', 'BATCH_CONFLICT');
    if (ctx.location === 'WAREHOUSE' || onHand == null) throw ApiError.badRequest('Stock without a batch can only be adjusted in retail stock', 'UNBATCHED_NOT_SUPPORTED');
    const rows = await withSession(Batch.aggregate([
      { $match: { ...scopeOf(ctx), status: 'active' } },
      { $group: { _id: null, qty: { $sum: '$quantity' } } },
    ]), session);
    const unbatched = round3(onHand - (rows[0]?.qty || 0));
    if (qty > unbatched) throw ApiError.badRequest(`${product.name}: only ${Math.max(0, unbatched)} unit(s) are on hand without a batch. Select the batch to remove from.`, 'INSUFFICIENT_UNBATCHED_STOCK');
    return null; // aggregate-only, explicitly requested
  }
  if (!input.batchId) throw ApiError.badRequest(`${product.name} is batch-tracked: select the batch to remove from`, 'BATCH_REQUIRED');

  const batch = await loadSelected(ctx, input.batchId, session);
  if (batch.status !== 'active') throw ApiError.conflict(`Batch ${batch.batchNumber} is ${batch.status}; stock cannot be removed from it here`, 'BATCH_NOT_ACTIVE');
  if (!(batch.quantity > 0)) throw ApiError.badRequest(`Batch ${batch.batchNumber} has no stock left to remove`, 'BATCH_EMPTY');
  if (type === 'EXPIRED' && batch.expiryDate && !isExpiredBatch(batch)) throw ApiError.badRequest(`Batch ${batch.batchNumber} has not expired yet (expires ${new Date(batch.expiryDate).toISOString().slice(0, 10)}). Use Damaged, Lost or Remove instead.`, 'BATCH_NOT_EXPIRED');
  if (round3(batch.quantity) < qty) throw ApiError.badRequest(`Batch ${batch.batchNumber} only has ${round3(batch.quantity)} unit(s); you asked to remove ${qty}`, 'INSUFFICIENT_BATCH_STOCK');

  // Atomic: the quantity guard is part of the filter, so two concurrent removals can never take it below zero.
  const updated = await Batch.findOneAndUpdate(
    { _id: batch._id, ...scopeOf(ctx), status: 'active', quantity: { $gte: qty } },
    { $inc: { quantity: -qty } },
    { new: true, session }
  );
  if (!updated) throw ApiError.badRequest(`Batch ${batch.batchNumber} no longer has ${qty} unit(s) available`, 'INSUFFICIENT_BATCH_STOCK');
  const before = round3(updated.quantity + qty);
  let after = round3(updated.quantity);
  if (after <= 0) {
    after = 0;
    await Batch.updateOne({ _id: updated._id }, { $set: { quantity: 0, status: 'depleted', statusReason: 'Fully removed by stock adjustment', statusChangedAt: new Date(), statusChangedBy: userId } }, { session });
    updated.status = 'depleted';
  }
  return summary(updated, before, after);
}

async function addToBatch(ctx, { qty, input, session }) {
  const { product, businessId, branchId, variantId, location } = ctx;
  // lazy: batch.service requires inventory.service, which requires this module lazily
  const batchService = require('./batch.service');
  let batchNumber; let expiryDate; let manufacturingDate; let before = 0;

  if (input.batchId) {
    if (input.batchNumber) throw ApiError.badRequest('Choose an existing batch or enter new batch details, not both', 'BATCH_CONFLICT');
    const existing = await loadSelected(ctx, input.batchId, session);
    if (['quarantined', 'recalled', 'expired'].includes(existing.status)) throw ApiError.conflict(`Batch ${existing.batchNumber} is ${existing.status}; stock cannot be added to it`, 'BATCH_NOT_RECEIVABLE');
    if (isExpiredBatch(existing)) throw ApiError.badRequest(`Batch ${existing.batchNumber} has expired; stock cannot be added to it`, 'BATCH_EXPIRED');
    ({ batchNumber, expiryDate, manufacturingDate } = existing);
    before = existing.quantity || 0;
  } else {
    batchNumber = input.batchNumber && String(input.batchNumber).trim();
    if (!batchNumber) throw ApiError.badRequest(`${product.name} is batch-tracked: select an existing batch or enter a batch number${product.trackExpiry ? ' and expiry date' : ''}`, 'BATCH_DETAILS_REQUIRED');
    ({ expiryDate, manufacturingDate } = input);
    if (product.trackExpiry && !expiryDate) throw ApiError.badRequest(`${product.name}: expiry date is required for a new batch`, 'EXPIRY_REQUIRED');
    const found = await withSession(Batch.findOne({ ...scopeOf(ctx), batchNumber }), session);
    before = found?.quantity || 0;
  }

  const batch = await batchService.receiveIntoBatch({
    businessId, branchId, product, variantId: variantId || null, quantity: qty, batchNumber, expiryDate, manufacturingDate,
    costPrice: input.costPrice, session, location, legacy: !product.trackExpiry,
  });
  return summary(batch, before, batch.quantity);
}

/** Returns the batch summary (for the ledger / audit log), or null when no batch is involved. Throws on any invalid request. */
async function applyBatchAdjustment({ businessId, branchId, product, variantId = null, type, quantity, location = 'RETAIL', input = {}, onHand = null, userId, session }) {
  const qty = round3(Math.abs(quantity));
  if (!isBatchTracked(product)) {
    if (input.batchId || input.batchNumber || input.unbatched) throw ApiError.badRequest(`${product.name} is not batch-tracked, so a batch cannot be specified`, 'BATCH_NOT_TRACKED');
    return null;
  }
  const ctx = { businessId, branchId, product, variantId, location };
  if (OUTBOUND.includes(type)) return removeFromBatch(ctx, { type, qty, input, onHand, userId, session });
  if (input.unbatched) throw ApiError.badRequest('Stock cannot be added without a batch for a batch-tracked product', 'BATCH_DETAILS_REQUIRED');
  return addToBatch(ctx, { qty, input, session });
}

module.exports = { applyBatchAdjustment, isBatchTracked, OUTBOUND };

'use strict';
/**
 * Stage 3: authoritative batch allocation for OFFLINE (synced) sales of batch-tracked products.
 *
 * The till's cached quantities are never trusted. Inside the sync transaction this reads the CURRENT batches and
 * takes the sold base-unit quantity FIFO (oldest actual receipt first) from eligible batches only:
 * same business / branch-or-warehouse pool / product / variant, status 'active', in date, quantity > 0.
 * Expired, depleted, quarantined, recalled batches are never used. Every decrement is an atomic conditional update
 * ({ quantity: { $gte: qty } }) so a batch can never go below zero, even with concurrent syncs.
 * Everything runs in the caller's session: any later failure rolls the batch changes back with the sale.
 *
 * Returns { allocations, uncovered, unbatchedUsed }:
 *  - allocations: [{ batchId, batchNumber, expiryDate, manufacturingDate, unitCostCents, quantity (base units),
 *                    quantityBefore, quantityAfter, productId, variantId, saleId }]  (stored on the sale line for refunds/cancellations)
 *  - unbatchedUsed: units taken from legacy un-batched stock (only when allowUnbatched, limited to onHand - active batches)
 *  - uncovered: units no eligible batch (or allowed unbatched stock) could supply. The caller must reject / hold the sale
 *    (or, for an owner-forced release, record the shortfall) - this function never invents stock.
 */
const Batch = require('../models/Batch');
const BranchInventory = require('../models/BranchInventory');
const WarehouseInventory = require('../models/WarehouseInventory');
const batchService = require('./batch.service');

const round3 = (n) => Math.round(n * 1000) / 1000;
const byReceipt = (a, b) => {
  const ra = new Date(a.receivedAt || a.createdAt).getTime();
  const rb = new Date(b.receivedAt || b.createdAt).getTime();
  return ra - rb || new Date(a.createdAt) - new Date(b.createdAt) || String(a._id).localeCompare(String(b._id));
};

async function allocateOfflineSale({
  businessId, branchId, warehouseId = null, location = 'RETAIL', productId, variantId = null, baseQuantity,
  pickedBatchId = null, allowUnbatched = false, saleId, session,
}) {
  if (!session) throw new Error('allocateOfflineSale requires a session');
  const need = round3(baseQuantity);
  const scope = { businessId, branchId, productId, variantId: variantId || null, location };
  const allocations = [];
  const notes = [];
  let remaining = need;

  const take = async (batch, qty) => {
    const updated = await Batch.findOneAndUpdate(
      { _id: batch._id, businessId, status: 'active', quantity: { $gte: qty } },
      { $inc: { quantity: -qty } },
      { new: true, session }
    );
    if (!updated) return false;
    if (updated.quantity <= 0) { updated.quantity = 0; updated.status = 'depleted'; await updated.save({ session }); }
    allocations.push({
      batchId: updated._id, batchNumber: updated.batchNumber, expiryDate: updated.expiryDate, manufacturingDate: updated.manufacturingDate,
      unitCostCents: updated.costPrice || 0, quantity: qty,
      quantityBefore: round3(updated.quantity + qty), quantityAfter: round3(updated.quantity),
      productId, variantId: variantId || null, saleId,
    });
    remaining = round3(remaining - qty);
    return true;
  };

  // 1) the batch the cashier physically picked, only if it is still eligible on the server's current data
  if (pickedBatchId) {
    const picked = await Batch.findOne({ ...batchService.eligibleFilter(scope), _id: pickedBatchId }).session(session);
    if (picked) { const q = round3(Math.min(remaining, picked.quantity)); if (q > 0) await take(picked, q); }
    else notes.push('PICKED_BATCH_INELIGIBLE');
  }

  // 2) FIFO over the remaining eligible batches. Re-read after a lost race (bounded).
  for (let attempt = 0; attempt < 5 && remaining > 0; attempt += 1) {
    const rows = (await Batch.find(batchService.eligibleFilter(scope)).session(session)).sort(byReceipt);
    if (!rows.length) break;
    let progressed = false;
    for (const b of rows) {
      if (remaining <= 0) break;
      const q = round3(Math.min(remaining, b.quantity));
      if (q > 0 && await take(b, q)) progressed = true;
    }
    if (!progressed) break;
  }

  // 3) legacy un-batched stock (never put in a batch), non-regulated businesses only, never more than what exists unbatched
  let unbatchedUsed = 0;
  if (remaining > 0 && allowUnbatched) {
    const Inv = location === 'WAREHOUSE' ? WarehouseInventory : BranchInventory;
    const invFilter = location === 'WAREHOUSE' ? { businessId, warehouseId, productId, variantId: variantId || null } : { businessId, branchId, productId, variantId: variantId || null };
    const inv = await Inv.findOne(invFilter).session(session).lean();
    const held = await Batch.aggregate([
      { $match: { businessId, branchId, productId, variantId: variantId || null, location: batchService.locQuery(location), status: 'active' } },
      { $group: { _id: null, q: { $sum: '$quantity' } } },
    ]).session(session);
    const takenNow = round3(allocations.reduce((a, x) => a + x.quantity, 0)); // already out of the batches but not yet out of the aggregate
    const unbatched = Math.max(0, round3((inv?.quantity || 0) - (inv?.reservedQuantity || 0) - ((held[0]?.q || 0) + takenNow)));
    unbatchedUsed = round3(Math.min(remaining, unbatched));
    remaining = round3(remaining - unbatchedUsed);
  }

  return { allocations, uncovered: remaining, unbatchedUsed, notes, covered: round3(need - remaining) };
}

module.exports = { allocateOfflineSale };

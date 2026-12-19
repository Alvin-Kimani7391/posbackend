'use strict';
/**
 * Stage 5: put sold units back into the EXACT batches they were taken from (refunds and cancellations).
 *  - Uses the sale line's saved batchAllocations (base units). Never selects a new batch, never guesses.
 *  - Tracks `restoredQuantity` per allocation, so partial refunds / a refund + a cancellation can never restore more than was taken.
 *  - A batch that is expired (by date or status), quarantined, recalled, or closed by a write-off is NOT topped up:
 *    nothing is added to it or to sellable stock, and the units are reported in `blocked` for an explicit, audited decision.
 *    (A batch that merely sold out - 'depleted' with no write-off - goes active again, as the sale being reversed emptied it.)
 *  - Missing / insufficient allocation data -> `unallocated` (flag for review). No batch is guessed.
 * Runs in the caller's session; the caller adds `restoredSellable` to aggregate inventory in the same transaction and saves the sale.
 */
const Batch = require('../models/Batch');
const round3 = (n) => Math.round(n * 1000) / 1000;
const todayUtc = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate())); };

function restorable(b) {
  if (!b) return 'batch not found';
  if (b.expiryDate && new Date(b.expiryDate) < todayUtc()) return 'batch has expired';
  if (b.status === 'active') return null;
  if (b.status === 'depleted' && !(b.writeOff && b.writeOff.at)) return null;
  return `batch is ${b.writeOff && b.writeOff.at ? 'written off' : b.status}`;
}

async function restoreSaleItem({ businessId, saleItem, baseQty, session }) {
  let need = round3(baseQty);
  const out = { restoredSellable: 0, blocked: [], unallocated: 0, restored: [] };
  const allocs = saleItem.batchAllocations || [];
  for (const a of allocs) {
    if (need <= 0) break;
    const avail = round3((a.quantity || 0) - (a.restoredQuantity || 0));
    if (avail <= 0) continue;
    const take = round3(Math.min(avail, need));
    const batch = await Batch.findOne({ _id: a.batchId, businessId }).session(session);
    const why = restorable(batch);
    if (why) {
      out.blocked.push({ batchId: a.batchId, batchNumber: a.batchNumber, quantity: take, reason: why });
    } else {
      const upd = await Batch.findOneAndUpdate({ _id: batch._id, businessId, status: { $in: ['active', 'depleted'] } }, { $inc: { quantity: take } }, { new: true, session });
      if (!upd) { out.blocked.push({ batchId: a.batchId, batchNumber: a.batchNumber, quantity: take, reason: 'batch changed state' }); }
      else {
        if (upd.status === 'depleted') { upd.status = 'active'; await upd.save({ session }); }
        out.restoredSellable = round3(out.restoredSellable + take);
        out.restored.push({ batchId: a.batchId, batchNumber: a.batchNumber, quantity: take });
      }
    }
    a.restoredQuantity = round3((a.restoredQuantity || 0) + take); // handled either way: never retried
    need = round3(need - take);
  }
  out.unallocated = need > 0 ? need : 0;
  return out;
}

module.exports = { restoreSaleItem };

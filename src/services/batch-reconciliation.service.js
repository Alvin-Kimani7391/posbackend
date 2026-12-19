'use strict';
/**
 * Read-only batch reconciliation report (flag=true only MARKS batches needsReconciliation; it never changes a quantity).
 *  BATCHES_EXCEED_STOCK : active batches hold more than the pool's aggregate -> unexplained difference, flagged
 *  UNBATCHED_STOCK      : aggregate exceeds active batches -> genuinely unbatched stock (reported, NOT an error, not flagged)
 *  ACTIVE_BUT_EMPTY / DEPLETED_WITH_STOCK / INVALID_QUANTITY : status/quantity contradictions, flagged
 */
const mongoose = require('mongoose');
const Batch = require('../models/Batch');
const { inventoryModel } = require('./inventory.service');
const round3 = (n) => Math.round(n * 1000) / 1000;
const locQuery = (l) => (l === 'WAREHOUSE' ? 'WAREHOUSE' : { $ne: 'WAREHOUSE' });

async function reconcile(businessId, { branchId, location = 'RETAIL', flag = false } = {}) {
  const biz = new mongoose.Types.ObjectId(String(businessId));
  const match = { businessId: biz, location: locQuery(location) };
  if (branchId) match.branchId = new mongoose.Types.ObjectId(String(branchId));
  const out = { location, discrepancies: [], unbatched: [], statusProblems: [] };
  const mark = async (ids, note) => { if (flag && ids.length) await Batch.updateMany({ _id: { $in: ids } }, { $set: { needsReconciliation: true, reconciliationNote: note } }); };

  const bad = await Batch.find({ ...match, $or: [{ status: 'active', quantity: { $lte: 0 } }, { status: 'depleted', quantity: { $gt: 0 } }, { quantity: { $lt: 0 } }] }).select('batchNumber status quantity productId').lean();
  for (const b of bad) {
    const kind = b.quantity < 0 ? 'INVALID_QUANTITY' : b.status === 'active' ? 'ACTIVE_BUT_EMPTY' : 'DEPLETED_WITH_STOCK';
    out.statusProblems.push({ batchId: b._id, productId: b.productId, batchNumber: b.batchNumber, status: b.status, quantity: b.quantity, kind });
    await mark([b._id], `${kind}: needs physical verification`);
  }
  const groups = await Batch.aggregate([{ $match: { ...match, status: 'active', quantity: { $gt: 0 } } }, { $group: { _id: { b: '$branchId', p: '$productId', v: '$variantId' }, batched: { $sum: '$quantity' }, ids: { $push: '$_id' } } }]);
  const Inv = inventoryModel(location);
  for (const g of groups) {
    const rows = await Inv.find({ businessId, branchId: g._id.b, productId: g._id.p, variantId: g._id.v || null }).select('quantity').lean();
    const onHand = round3(rows.reduce((s, r) => s + (r.quantity || 0), 0));
    const diff = round3(onHand - g.batched);
    const row = { branchId: g._id.b, productId: g._id.p, variantId: g._id.v || null, onHand, batched: round3(g.batched), difference: diff, batchIds: g.ids };
    if (diff < 0) { out.discrepancies.push({ ...row, kind: 'BATCHES_EXCEED_STOCK' }); await mark(g.ids, `Batches hold ${row.batched} but stock shows ${onHand} (${diff}). Count physically; no automatic correction.`); }
    else if (diff > 0) out.unbatched.push({ ...row, kind: 'UNBATCHED_STOCK' });
  }
  return out;
}
module.exports = { reconcile };

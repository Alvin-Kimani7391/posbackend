/** Supplier payments for untreated-water deliveries: what we owe per delivery / supplier, and recording payments. A delivery with no payment rows is unpaid. */
const WaterReceipt = require('../../models/WaterReceipt');
const WaterReceiptPayment = require('../../models/WaterReceiptPayment');
const ApiError = require('../../utils/ApiError');
const withTx = require('../../utils/withTx');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { fromCents } = require('../../utils/money');
const { nextNo, audit } = require('./ledger.service');
const { branchScope, paged, pageOut } = require('./tank.service');

async function pay(businessId, user, id, b) {
  const out = await withTx(async (session) => {
    const r = await WaterReceipt.findOne({ _id: id, businessId }).session(session); if (!r) throw ApiError.notFound('Delivery not found', 'RECEIPT_NOT_FOUND');
    assertBranchAccess(user, r.branchId); if (r.status !== 'POSTED') throw ApiError.conflict('This delivery was reversed', 'RECEIPT_REVERSED');
    const paid = (await WaterReceiptPayment.aggregate([{ $match: { businessId, receiptId: r._id } }, { $group: { _id: null, c: { $sum: '$amountCents' } } }]).session(session))[0];
    const owing = r.totalCostCents - ((paid && paid.c) || 0);
    if (b.amountCents > owing) throw ApiError.conflict(`Only KSh ${fromCents(owing)} is still owed on ${r.receiptNo}`, 'OVERPAYMENT');
    // the delivery row is touched so two simultaneous payments cannot both pass the check above (write conflict -> retry on the new total)
    await WaterReceipt.updateOne({ _id: r._id }, { $inc: { __payTick: 1 } }, { session, strict: false });
    const [p] = await WaterReceiptPayment.create([{ businessId, branchId: r.branchId, paymentNo: await nextNo(businessId, 'SP', 'receiptPayment', session), receiptId: r._id, supplierId: r.supplierId, supplierName: r.supplierName, method: b.method, amountCents: b.amountCents, reference: b.reference, note: b.note, paidAt: b.paidAt || new Date(), createdBy: user._id }], { session });
    return p;
  });
  await audit(businessId, user, 'water.receipt.payment', 'WaterReceiptPayment', out._id, { paymentNo: out.paymentNo, amountCents: out.amountCents }, null, out.branchId);
  return { id: out._id, paymentNo: out.paymentNo, amount: fromCents(out.amountCents), method: out.method };
}
async function payables(businessId, user, q) {
  const f = { businessId, status: 'POSTED', ...branchScope(user, q.branchId) }; const { page, limit, skip } = paged(q);
  const rows = await WaterReceipt.aggregate([{ $match: f }, { $lookup: { from: 'waterreceiptpayments', localField: '_id', foreignField: 'receiptId', as: 'pays' } },
    { $addFields: { paidCents: { $sum: '$pays.amountCents' } } }, { $addFields: { owingCents: { $subtract: ['$totalCostCents', '$paidCents'] } } },
    ...(q.outstandingOnly ? [{ $match: { owingCents: { $gt: 0 } } }] : []), { $sort: { deliveredAt: -1 } },
    { $facet: { items: [{ $skip: skip }, { $limit: limit }, { $project: { receiptNo: 1, supplierName: 1, invoiceNo: 1, deliveredAt: 1, totalCostCents: 1, paidCents: 1, owingCents: 1, pays: 1 } }], total: [{ $count: 'n' }], sums: [{ $group: { _id: null, owing: { $sum: '$owingCents' }, cost: { $sum: '$totalCostCents' } } }] } }]);
  const x = rows[0] || { items: [], total: [], sums: [] };
  const s = x.sums[0] || { owing: 0, cost: 0 };
  return { ...pageOut(x.items.map((r) => ({ id: r._id, receiptNo: r.receiptNo, supplier: r.supplierName, invoiceNo: r.invoiceNo || '', deliveredAt: r.deliveredAt, total: fromCents(r.totalCostCents), paid: fromCents(r.paidCents), owing: fromCents(r.owingCents), payments: (r.pays || []).map((p) => ({ paymentNo: p.paymentNo, method: p.method, amount: fromCents(p.amountCents), paidAt: p.paidAt, reference: p.reference || '' })) })), (x.total[0] || { n: 0 }).n, page, limit), totals: { cost: fromCents(s.cost), outstanding: fromCents(s.owing) } };
}
/** outstanding per supplier (used by the balances report) */
async function owingBySupplier(businessId, scope) {
  const rows = await WaterReceipt.aggregate([{ $match: { businessId, status: 'POSTED', ...scope } }, { $lookup: { from: 'waterreceiptpayments', localField: '_id', foreignField: 'receiptId', as: 'pays' } },
    { $group: { _id: '$supplierName', total: { $sum: '$totalCostCents' }, paid: { $sum: { $sum: '$pays.amountCents' } }, deliveries: { $sum: 1 } } }, { $addFields: { owing: { $subtract: ['$total', '$paid'] } } }, { $sort: { owing: -1 } }]);
  return rows.map((r) => ({ supplierName: r._id, deliveries: r.deliveries, total: fromCents(r.total), paid: fromCents(r.paid), outstanding: fromCents(r.owing) }));
}
module.exports = { pay, payables, owingBySupplier };

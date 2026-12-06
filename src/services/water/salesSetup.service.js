/** Customers, refill sizes (with prices) and customer payments. Customer balances change only inside a transaction (sale / payment / void / return). */
const mongoose = require('mongoose');
const WaterCustomer = require('../../models/WaterCustomer');
const WaterRefillSize = require('../../models/WaterRefillSize');
const WaterCustomerPayment = require('../../models/WaterCustomerPayment');
const WaterSale = require('../../models/WaterSale');
const ApiError = require('../../utils/ApiError');
const withTx = require('../../utils/withTx');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { fromCents } = require('../../utils/money');
const { mlToLitres } = require('../../utils/waterUnits');
const { nextNo, audit } = require('./ledger.service');
const { branchScope, paged, pageOut } = require('./tank.service');

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const custDto = (c) => ({ id: c._id, branchId: c.branchId, name: c.name, phone: c.phone || '', company: c.company || '', category: c.category, priceLevel: c.priceLevel, creditLimit: fromCents(c.creditLimitCents), balance: fromCents(c.balanceCents), availableCredit: fromCents(Math.max(0, c.creditLimitCents - c.balanceCents)), status: c.status });
const sizeDto = (s) => ({ id: s._id, branchId: s.branchId, key: s.key, label: s.label, volumeLitres: mlToLitres(s.volumeMl), price: fromCents(s.priceCents), wholesalePrice: fromCents(s.wholesalePriceCents), dispensingCost: fromCents(s.dispensingCostCents), status: s.status });

// ---- refill sizes
async function listSizes(businessId, user, q) {
  const f = { businessId, ...branchScope(user, q.branchId) }; if (q.status) f.status = q.status;
  return (await WaterRefillSize.find(f).sort({ volumeMl: 1 })).map(sizeDto);
}
async function createSize(businessId, user, b) {
  assertBranchAccess(user, b.branchId);
  try { const s = await WaterRefillSize.create({ businessId, ...b }); await audit(businessId, user, 'water.refill.create', 'WaterRefillSize', s._id, { key: s.key, priceCents: s.priceCents }, null, s.branchId); return sizeDto(s); }
  catch (e) { if (e.code === 11000) throw ApiError.conflict('A refill size with this key already exists for the branch', 'DUPLICATE_REFILL_SIZE'); throw e; }
}
async function updateSize(businessId, user, id, b) {
  const s = await WaterRefillSize.findOne({ _id: id, businessId }); if (!s) throw ApiError.notFound('Refill size not found', 'REFILL_SIZE_NOT_FOUND');
  assertBranchAccess(user, s.branchId); const old = sizeDto(s); Object.assign(s, b); await s.save();
  await audit(businessId, user, 'water.refill.update', 'WaterRefillSize', s._id, sizeDto(s), old, s.branchId); return sizeDto(s);
}
// ---- customers
async function listCustomers(businessId, user, q) {
  const f = { businessId, ...branchScope(user, q.branchId) };
  if (q.status) f.status = q.status; if (q.category) f.category = q.category; if (q.owing) f.balanceCents = { $gt: 0 };
  if (q.search) { const r = new RegExp(String(q.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); f.$or = [{ name: r }, { phone: r }, { company: r }]; }
  const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([WaterCustomer.find(f).sort({ name: 1 }).skip(skip).limit(limit), WaterCustomer.countDocuments(f)]);
  return pageOut(items.map(custDto), total, page, limit);
}
async function createCustomer(businessId, user, b) {
  assertBranchAccess(user, b.branchId); const c = await WaterCustomer.create({ businessId, ...b });
  await audit(businessId, user, 'water.customer.create', 'WaterCustomer', c._id, { name: c.name }, null, c.branchId); return custDto(c);
}
async function updateCustomer(businessId, user, id, b) {
  const c = await WaterCustomer.findOne({ _id: id, businessId }); if (!c) throw ApiError.notFound('Customer not found', 'CUSTOMER_NOT_FOUND');
  assertBranchAccess(user, c.branchId); const old = custDto(c); Object.assign(c, b); await c.save();
  await audit(businessId, user, 'water.customer.update', 'WaterCustomer', c._id, custDto(c), old, c.branchId); return custDto(c);
}
async function customerStatement(businessId, user, id, q) {
  const c = await WaterCustomer.findOne({ _id: id, businessId }); if (!c) throw ApiError.notFound('Customer not found', 'CUSTOMER_NOT_FOUND');
  assertBranchAccess(user, c.branchId);
  const [sales, pays] = await Promise.all([
    WaterSale.find({ businessId, customerId: c._id }).sort({ soldAt: -1 }).limit(q.limit || 100).lean(),
    WaterCustomerPayment.find({ businessId, customerId: c._id }).sort({ paidAt: -1 }).limit(q.limit || 100).lean(),
  ]);
  return {
    customer: custDto(c),
    purchases: sales.map((s) => ({ id: s._id, saleNo: s.saleNo, status: s.status, soldAt: s.soldAt, total: fromCents(s.totalCents), paid: fromCents(s.paidCents), onCredit: fromCents(s.creditCents) })),
    payments: pays.map((p) => ({ id: p._id, paymentNo: p.paymentNo, method: p.method, amount: fromCents(p.amountCents), paidAt: p.paidAt, reference: p.reference || '' })),
  };
}
/** customer pays off credit. Guarded by `rev` so two payments cannot both apply to the same balance snapshot. */
async function takePayment(businessId, user, id, b) {
  const out = await withTx(async (session) => {
    const c = await WaterCustomer.findOne({ _id: id, businessId }).session(session); if (!c) throw ApiError.notFound('Customer not found', 'CUSTOMER_NOT_FOUND');
    assertBranchAccess(user, c.branchId);
    if (b.amountCents > c.balanceCents) throw ApiError.conflict(`${c.name} owes only KSh ${fromCents(c.balanceCents)}; payment of KSh ${fromCents(b.amountCents)} is more than the balance.`, 'OVERPAYMENT');
    const u = await WaterCustomer.updateOne({ _id: c._id, rev: c.rev }, { $inc: { balanceCents: -b.amountCents, rev: 1 } }, { session });
    if (u.modifiedCount !== 1) throw ApiError.conflict('This customer was changed by someone else. Please try again.', 'CUSTOMER_BUSY');
    const [p] = await WaterCustomerPayment.create([{ businessId, branchId: c.branchId, paymentNo: await nextNo(businessId, 'CP', 'customerPayment', session), customerId: c._id, method: b.method, amountCents: b.amountCents, reference: b.reference, paidAt: b.paidAt || new Date(), createdBy: user._id }], { session });
    return p;
  });
  await audit(businessId, user, 'water.customer.payment', 'WaterCustomerPayment', out._id, { paymentNo: out.paymentNo, amountCents: out.amountCents }, null, out.branchId);
  return { id: out._id, paymentNo: out.paymentNo, amount: fromCents(out.amountCents), method: out.method };
}
module.exports = { listSizes, createSize, updateSize, listCustomers, createCustomer, updateCustomer, customerStatement, takePayment, custDto, sizeDto, oid };

/** PHASE 10 - expenses. An expense can enter the profit and loss only ONE way (see EXPENSE_TREATMENTS), so nothing is ever counted twice. Posted expenses are never edited: void them. */
const mongoose = require('mongoose');
const WaterExpense = require('../../models/WaterExpense');
const PurificationBatch = require('../../models/PurificationBatch');
const ProductionBatch = require('../../models/ProductionBatch');
const ApiError = require('../../utils/ApiError');
const withTx = require('../../utils/withTx');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { userHasPermission } = require('../../utils/permissionResolver');
const { fromCents } = require('../../utils/money');
const { nextNo, audit } = require('./ledger.service');
const { branchScope, paged, pageOut } = require('./tank.service');

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const dto = (e) => ({ id: e._id, expenseNo: e.expenseNo, branchId: e.branchId, category: e.category, description: e.description, amount: fromCents(e.amountCents), incurredAt: e.incurredAt, payee: e.payee || '', paymentMethod: e.paymentMethod, department: e.department || '', treatment: e.treatment, allocation: e.allocation, receiptRef: e.receiptRef || '', status: e.status, decision: e.decision || null, createdBy: e.createdBy });

async function create(businessId, user, b) {
  assertBranchAccess(user, b.branchId);
  let allocation = { basis: 'NONE' };
  if (b.treatment === 'ALLOCATED_TO_BATCH') {
    if (!b.allocation || !b.allocation.targetId || !b.allocation.targetType) throw ApiError.badRequest('Choose the purification or production batch this cost was allocated to', 'ALLOCATION_TARGET_REQUIRED');
    const M = b.allocation.targetType === 'PurificationBatch' ? PurificationBatch : ProductionBatch;
    const t = await M.findOne({ _id: b.allocation.targetId, businessId, branchId: b.branchId }).select('_id').lean();
    if (!t) throw ApiError.notFound('The batch for this allocation was not found in this branch', 'ALLOCATION_TARGET_NOT_FOUND');
    allocation = { ...b.allocation };
  }
  const auto = userHasPermission(user, 'water.expenses.approve'); // an approver's own entries need no second approval
  const e = await withTx(async (session) => {
    const [x] = await WaterExpense.create([{ businessId, branchId: b.branchId, expenseNo: await nextNo(businessId, 'EX', 'expense', session), category: b.category, description: b.description, amountCents: b.amountCents, incurredAt: b.incurredAt || new Date(), payee: b.payee, paymentMethod: b.paymentMethod, department: b.department, treatment: b.treatment, allocation, receiptRef: b.receiptRef, status: auto ? 'APPROVED' : 'PENDING', decision: auto ? { at: new Date(), by: user._id, reason: 'Entered by an approver' } : undefined, createdBy: user._id }], { session });
    return x;
  });
  await audit(businessId, user, 'water.expense.create', 'WaterExpense', e._id, { expenseNo: e.expenseNo, amountCents: e.amountCents, treatment: e.treatment }, null, e.branchId);
  return dto(e);
}
async function decide(businessId, user, id, action, reason) {
  const to = { APPROVE: 'APPROVED', REJECT: 'REJECTED', VOID: 'VOIDED' }[action]; const from = action === 'VOID' ? ['APPROVED', 'PENDING'] : ['PENDING'];
  const e = await WaterExpense.findOneAndUpdate({ _id: id, businessId, status: { $in: from } }, { $set: { status: to, decision: { at: new Date(), by: user._id, reason } } }, { new: true });
  if (!e) { const cur = await WaterExpense.findOne({ _id: id, businessId }); if (!cur) throw ApiError.notFound('Expense not found', 'EXPENSE_NOT_FOUND'); assertBranchAccess(user, cur.branchId); throw ApiError.conflict(`This expense is already ${cur.status}`, 'EXPENSE_NOT_PENDING'); }
  assertBranchAccess(user, e.branchId);
  await audit(businessId, user, `water.expense.${action.toLowerCase()}`, 'WaterExpense', e._id, { expenseNo: e.expenseNo, reason }, null, e.branchId);
  return dto(e);
}
async function list(businessId, user, q) {
  const f = { businessId, ...branchScope(user, q.branchId) };
  for (const k of ['category', 'status', 'treatment']) if (q[k]) f[k] = q[k];
  if (q.from || q.to) { f.incurredAt = {}; if (q.from) f.incurredAt.$gte = q.from; if (q.to) f.incurredAt.$lt = q.to; }
  const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([WaterExpense.find(f).sort({ incurredAt: -1, _id: -1 }).skip(skip).limit(limit), WaterExpense.countDocuments(f)]);
  return pageOut(items.map(dto), total, page, limit);
}
async function get(businessId, user, id) { const e = await WaterExpense.findOne({ _id: id, businessId }); if (!e) throw ApiError.notFound('Expense not found', 'EXPENSE_NOT_FOUND'); assertBranchAccess(user, e.branchId); return dto(e); }
module.exports = { create, decide, list, get, oid };

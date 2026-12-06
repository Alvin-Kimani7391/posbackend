/**
 * Purification lines (machines / process lines). A business may run several; each can carry its own yield, and batches are reported per line.
 * A line with no yield of its own uses the business-wide purification settings. Once a branch has at least one ACTIVE line, every batch in
 * that branch must say which line ran it (so per-line efficiency is never guessed).
 */
const PurificationLine = require('../../models/PurificationLine');
const PurificationBatch = require('../../models/PurificationBatch');
const Branch = require('../../models/Branch');
const { nextSequence } = require('../../models/Counter');
const ApiError = require('../../utils/ApiError');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { fromCents } = require('../../utils/money');
const { mlToLitres, percentOf, costPerLitre } = require('../../utils/waterUnits');
const { branchScope } = require('./tank.service');
const { audit } = require('./ledger.service');

const idOf = (v) => (v && v._id ? v._id : v) || null;

function lineDto(l, settingsYield) {
  const own = l.yield && l.yield.inputMl && l.yield.outputMl;
  const eff = effectiveYield(settingsYield, l);
  return {
    id: l._id, branchId: idOf(l.branchId), branchName: l.branchId && l.branchId.name, name: l.name, code: l.code, notes: l.notes || '', status: l.status,
    hasOwnYield: !!own,
    yield: l.yield ? {
      inputLitres: l.yield.inputMl ? mlToLitres(l.yield.inputMl) : null, outputLitres: l.yield.outputMl ? mlToLitres(l.yield.outputMl) : null,
      maxVariancePercent: l.yield.maxVariancePercent ?? null, costPerBatch: l.yield.costPerBatchCents != null ? fromCents(l.yield.costPerBatchCents) : null,
    } : null,
    effectiveYield: eff ? {
      inputLitres: mlToLitres(eff.inputMl), outputLitres: mlToLitres(eff.outputMl), yieldPercent: percentOf(eff.outputMl, eff.inputMl, 2),
      maxVariancePercent: eff.maxVariancePercent, costPerBatch: fromCents(eff.costPerBatchCents),
    } : null,
    createdAt: l.createdAt, updatedAt: l.updatedAt,
  };
}

/** The yield a batch on `line` must use: the line's own numbers where set, otherwise the business settings. Pure. */
function effectiveYield(p, line) {
  if (!p) return null;
  const y = (line && line.yield) || {};
  const own = !!(y.inputMl && y.outputMl);
  return {
    inputMl: own ? y.inputMl : p.inputMl, outputMl: own ? y.outputMl : p.outputMl,
    maxVariancePercent: y.maxVariancePercent != null ? y.maxVariancePercent : p.maxVariancePercent,
    costPerBatchCents: y.costPerBatchCents != null ? y.costPerBatchCents : (p.costPerBatchCents || 0),
  };
}

function checkYield(y) {
  if (y && ((y.inputMl && !y.outputMl) || (!y.inputMl && y.outputMl))) throw ApiError.badRequest('Give both the water in and the clean water out for the line yield, or neither', 'INVALID_YIELD');
  if (y && y.inputMl && y.outputMl > y.inputMl) throw ApiError.badRequest('Clean output cannot be larger than the untreated water put in', 'INVALID_YIELD');
}

async function list(businessId, user, q, settingsYield) {
  const filter = { businessId, ...branchScope(user, q.branchId) };
  if (q.status && q.status !== 'all') filter.status = q.status;
  const rows = await PurificationLine.find(filter).populate('branchId', 'name').sort({ status: 1, name: 1 }).lean();
  return rows.map((l) => lineDto(l, settingsYield));
}

async function create(businessId, user, input, settingsYield) {
  assertBranchAccess(user, input.branchId);
  const branch = await Branch.findOne({ _id: input.branchId, businessId }).select('_id').lean();
  if (!branch) throw ApiError.notFound('Branch not found', 'BRANCH_NOT_FOUND');
  checkYield(input.yield);
  let code = input.code;
  if (!code) { const n = await nextSequence(businessId, 'water:line'); code = `PL-${String(n).padStart(2, '0')}`; }
  try {
    const l = await PurificationLine.create({ businessId, branchId: input.branchId, name: input.name, code, notes: input.notes, yield: input.yield, createdBy: user._id });
    await audit(businessId, user, 'water.line.create', 'PurificationLine', l._id, { name: l.name, code: l.code }, null, l.branchId);
    return lineDto(l.toObject(), settingsYield);
  } catch (e) {
    if (e.code === 11000) throw ApiError.conflict(`A purification line with code ${code} already exists in this branch`, 'DUPLICATE_LINE_CODE');
    throw e;
  }
}

async function update(businessId, user, id, input, settingsYield) {
  const l = await PurificationLine.findOne({ _id: id, businessId });
  if (!l) throw ApiError.notFound('Purification line not found', 'LINE_NOT_FOUND');
  assertBranchAccess(user, l.branchId);
  const before = { name: l.name, status: l.status, yield: l.yield };
  if (input.name !== undefined) l.name = input.name;
  if (input.notes !== undefined) l.notes = input.notes;
  if (input.status !== undefined) l.status = input.status;
  if (input.yield !== undefined) {
    if (input.yield === null) l.yield = undefined; // back to the business-wide yield
    else { checkYield(input.yield); l.yield = input.yield; }
  }
  l.updatedBy = user._id;
  await l.save();
  await audit(businessId, user, 'water.line.update', 'PurificationLine', l._id, input, before, l.branchId);
  return lineDto(l.toObject(), settingsYield);
}

/** Resolve the line for a batch. Returns null when the branch has no active lines (and none was asked for). */
async function resolveForBatch(businessId, branchId, lineId, session) {
  if (lineId) {
    const l = await PurificationLine.findOne({ _id: lineId, businessId }).session(session || null);
    if (!l) throw ApiError.notFound('Purification line not found', 'LINE_NOT_FOUND');
    if (String(l.branchId) !== String(branchId)) throw ApiError.badRequest('This purification line belongs to a different branch than the tanks', 'DIFFERENT_BRANCH');
    if (l.status !== 'active') throw ApiError.conflict(`Purification line "${l.name}" is inactive`, 'LINE_INACTIVE');
    return l;
  }
  const active = await PurificationLine.countDocuments({ businessId, branchId, status: 'active' }).session(session || null);
  if (active > 0) throw ApiError.badRequest('Choose the purification line (machine) that ran this batch', 'LINE_REQUIRED');
  return null;
}

/** Per-line efficiency for a period (POSTED batches only). Batches with no line are grouped as "No line". */
async function efficiency(businessId, scope, from, to) {
  const rows = await PurificationBatch.aggregate([
    { $match: { businessId, ...scope, status: 'POSTED', purifiedAt: { $gte: from, $lt: to } } },
    { $group: {
      _id: '$lineId', lineName: { $first: '$lineName' }, batches: { $sum: 1 }, input: { $sum: '$inputMl' }, expected: { $sum: '$expectedOutputMl' }, actual: { $sum: '$actualOutputMl' },
      excessLoss: { $sum: '$excessLossMl' }, abnormal: { $sum: { $cond: ['$exceedsTolerance', 1, 0] } }, total: { $sum: '$totalCostCents' }, process: { $sum: '$processCostCents' },
      rejected: { $sum: { $cond: [{ $eq: ['$quality.approvalStatus', 'REJECTED'] }, '$actualOutputMl', 0] } },
    } },
    { $sort: { input: -1 } },
  ]);
  return rows.map((r) => ({
    lineId: r._id || null, lineName: r.lineName || (r._id ? 'Unnamed line' : 'No line'), batches: r.batches, abnormalBatches: r.abnormal,
    inputLitres: mlToLitres(r.input), expectedOutputLitres: mlToLitres(r.expected), actualOutputLitres: mlToLitres(r.actual), excessLossLitres: mlToLitres(r.excessLoss),
    qualityRejectedLitres: mlToLitres(r.rejected),
    yieldPercent: percentOf(r.actual, r.input, 2), expectedYieldPercent: percentOf(r.expected, r.input, 2),
    // how close the line gets to what its yield promises: 100% = exactly as expected
    efficiencyPercent: percentOf(r.actual, r.expected, 2),
    processCost: fromCents(r.process), totalCost: fromCents(r.total),
    costPerPurifiedLitre: costPerLitre(r.total, r.actual),
  }));
}

module.exports = { lineDto, effectiveYield, list, create, update, resolveForBatch, efficiency };

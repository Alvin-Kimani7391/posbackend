/**
 * Quality release for purification batches (phase 4).
 *
 * With Water Business Settings > qualityControl.required, every new batch starts PENDING and its clean water is HELD in the purified tank
 * (WaterTank.heldMl): it counts in the tank's level but cannot be sold, used in production or moved. The plant operator records a water-quality
 * test (reference + PASSED/FAILED; retests are added, never overwritten). An approver (water.quality.approve) then RELEASES the batch
 * (the hold is lifted, no water moves) or REJECTS it (the water leaves the tank as PURIFICATION_QC_REJECT, a recorded loss).
 *
 * The software keeps the quality RECORDS and enforces the release workflow. It does not certify that water is safe: testing and
 * regulatory compliance stay the responsibility of the business.
 */
const PurificationBatch = require('../../models/PurificationBatch');
const WaterTank = require('../../models/WaterTank');
const ApiError = require('../../utils/ApiError');
const { assertBranchAccess } = require('../../utils/branchAccess');
const withTx = require('../../utils/withTx');
const { mlToLitres } = require('../../utils/waterUnits');
const { postMovement, releaseHold, audit, fmtL } = require('./ledger.service');
const settingsSvc = require('./settings.service');
const purification = require('./purification.service');

const FUTURE_SKEW_MS = 5 * 60 * 1000;
const PENDING = { status: 'POSTED', 'quality.approvalStatus': 'PENDING' };

async function loadForAccess(businessId, user, id) {
  const b = await PurificationBatch.findOne({ _id: id, businessId }).lean();
  if (!b) throw ApiError.notFound('Purification batch not found', 'BATCH_NOT_FOUND');
  assertBranchAccess(user, b.branchId);
  return b;
}

/** Why a batch is not awaiting quality release (so the message says something useful). */
function notPending(b) {
  const a = b.quality && b.quality.approvalStatus;
  if (b.status === 'REVERSED') return ApiError.conflict('This purification batch has been reversed', 'ALREADY_REVERSED');
  if (!a || a === 'NOT_REQUIRED') return ApiError.conflict('This batch did not need quality release', 'QC_NOT_REQUIRED');
  if (a === 'APPROVED') return ApiError.conflict('This batch has already been released', 'QC_ALREADY_DECIDED');
  return ApiError.conflict('This batch was already rejected', 'QC_ALREADY_DECIDED');
}

/** Record a water-quality test against a batch that is still awaiting release. A new test (retest) replaces the current result but keeps the old ones. */
async function recordTest(businessId, user, id, { ref, result, testedAt, notes }) {
  const existing = await loadForAccess(businessId, user, id);
  const when = testedAt || new Date();
  if (when.getTime() > Date.now() + FUTURE_SKEW_MS) throw ApiError.badRequest('The test time cannot be in the future', 'FUTURE_TEST');
  if (when.getTime() < new Date(existing.purifiedAt).getTime() - FUTURE_SKEW_MS) throw ApiError.badRequest('The test cannot be dated before the batch was purified', 'TEST_BEFORE_BATCH');
  const upd = await PurificationBatch.findOneAndUpdate(
    { _id: id, businessId, ...PENDING },
    { $push: { 'quality.tests': { ref, result, testedAt: when, by: user._id, notes: notes || undefined } }, $set: { 'quality.testStatus': result, 'quality.latestTestRef': ref } },
    { new: true }
  );
  if (!upd) throw notPending(existing);
  await audit(businessId, user, 'water.quality.test', 'PurificationBatch', upd._id, { batchNo: upd.batchNo, ref, result, notes }, { testStatus: existing.quality && existing.quality.testStatus }, upd.branchId);
  return purification.get(businessId, user, id);
}

/** Lift the quality hold: the water becomes usable. Needs a PASSED test (unless the business turned that requirement off). */
async function release(businessId, user, id, note) {
  const existing = await loadForAccess(businessId, user, id);
  const settings = await settingsSvc.getDoc(businessId);
  const needTest = settings.qualityControl.requireTestBeforeRelease !== false;
  if (existing.status === 'POSTED' && existing.quality && existing.quality.approvalStatus === 'PENDING' && needTest && existing.quality.testStatus !== 'PASSED') {
    throw existing.quality.testStatus === 'FAILED'
      ? ApiError.conflict('The latest water-quality test FAILED. Record a passing retest to release this batch, or reject it.', 'TEST_FAILED')
      : ApiError.conflict('Record a passed water-quality test (with its test reference) before releasing this batch.', 'TEST_REQUIRED');
  }
  const out = await withTx(async (session) => {
    const before = await PurificationBatch.findOneAndUpdate(
      { _id: id, businessId, ...PENDING, ...(needTest ? { 'quality.testStatus': 'PASSED' } : {}) },
      { $set: { 'quality.approvalStatus': 'APPROVED', 'quality.decidedAt': new Date(), 'quality.decidedBy': user._id, 'quality.decisionNote': note || undefined, 'quality.heldMl': 0 } },
      { new: false, session }
    );
    if (!before) throw notPending(existing);
    await releaseHold(businessId, before.toTankId, before.quality.heldMl, session);
    return before;
  });
  await audit(businessId, user, 'water.quality.release', 'PurificationBatch', out._id, { batchNo: out.batchNo, litres: mlToLitres(out.quality.heldMl), testRef: out.quality.latestTestRef, note }, null, out.branchId);
  return purification.get(businessId, user, id);
}

/** Refuse the batch: its clean water (and the cost it carries) leaves the purified tank as a recorded quality-control loss. Final. */
async function reject(businessId, user, id, reason) {
  const existing = await loadForAccess(businessId, user, id);
  const out = await withTx(async (session) => {
    const before = await PurificationBatch.findOneAndUpdate(
      { _id: id, businessId, ...PENDING },
      { $set: { 'quality.approvalStatus': 'REJECTED', 'quality.decidedAt': new Date(), 'quality.decidedBy': user._id, 'quality.decisionNote': reason, 'quality.heldMl': 0 } },
      { new: false, session }
    );
    if (!before) throw notPending(existing);
    const mv = await postMovement({
      businessId, tankId: before.toTankId, type: 'PURIFICATION_QC_REJECT', quantityMl: before.actualOutputMl, valueCents: before.totalCostCents,
      fromHeldMl: before.quality.heldMl, reverses: before.inMovementId, source: { type: 'PurificationBatch', id: before._id, ref: before.batchNo },
      reason: `Quality control rejected ${before.batchNo}: ${reason}`, userId: user._id,
    }, session);
    await PurificationBatch.updateOne({ _id: before._id }, { $set: { 'quality.rejectMovementId': mv.movement._id } }, { session });
    return before;
  });
  await audit(businessId, user, 'water.quality.reject', 'PurificationBatch', out._id, { batchNo: out.batchNo, litres: mlToLitres(out.actualOutputMl), reason }, null, out.branchId);
  return purification.get(businessId, user, id);
}

/**
 * Quality figures: batches waiting for release (right now), and batches released / rejected within the period.
 * `scope` comes from tank.service.branchScope.
 */
async function qcStats(businessId, scope, from, to) {
  const [pend, dec] = await Promise.all([
    PurificationBatch.aggregate([
      { $match: { businessId, ...scope, ...PENDING } },
      { $group: { _id: null, batches: { $sum: 1 }, ml: { $sum: '$quality.heldMl' }, untested: { $sum: { $cond: [{ $eq: ['$quality.testStatus', 'NOT_TESTED'] }, 1, 0] } }, failed: { $sum: { $cond: [{ $eq: ['$quality.testStatus', 'FAILED'] }, 1, 0] } } } },
    ]),
    PurificationBatch.aggregate([
      { $match: { businessId, ...scope, status: 'POSTED', 'quality.approvalStatus': { $in: ['APPROVED', 'REJECTED'] }, 'quality.decidedAt': { $gte: from, $lt: to } } },
      { $group: { _id: '$quality.approvalStatus', batches: { $sum: 1 }, ml: { $sum: '$actualOutputMl' }, value: { $sum: '$totalCostCents' } } },
    ]),
  ]);
  const p = pend[0] || {};
  const get = (k) => dec.find((x) => x._id === k) || {};
  return {
    pendingBatches: p.batches || 0, pendingMl: p.ml || 0, untestedBatches: p.untested || 0, failedTestBatches: p.failed || 0,
    approvedBatches: get('APPROVED').batches || 0, approvedMl: get('APPROVED').ml || 0,
    rejectedBatches: get('REJECTED').batches || 0, rejectedMl: get('REJECTED').ml || 0, rejectedValueCents: get('REJECTED').value || 0,
  };
}

/** Litres each tank should be holding according to its pending batches: used to prove WaterTank.heldMl is right. */
async function expectedHoldByTank(businessId, scope) {
  const rows = await PurificationBatch.aggregate([
    { $match: { businessId, ...scope, ...PENDING } },
    { $group: { _id: '$toTankId', ml: { $sum: '$quality.heldMl' } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.ml]));
}

module.exports = { recordTest, release, reject, qcStats, expectedHoldByTank };

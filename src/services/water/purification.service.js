/**
 * Purification: untreated water (RAW tank) -> clean water (PURIFIED tank).
 *   expected output = input x configured yield (3 L -> 2 L by default, editable in Water Business Settings)
 *   actual output   = entered by the operator; the difference is the variance
 *   cost            = raw water cost + process cost, all carried by the ACTUAL clean litres
 * One transaction: batch + raw OUT movement + purified IN movement + both balances, or nothing.
 * A variance beyond the configured tolerance (either direction) needs a reason.
 * Phase 4: batches run on a purification LINE (own yield optional), the process cost is itemised (processing + electricity + consumables), and
 * when quality control is required the clean water is HELD in its tank until a passed test is recorded and an approver releases it
 * (or rejects it, which writes the water off). Held water cannot be sold, used in production or moved.
 */
const PurificationBatch = require('../../models/PurificationBatch');
const WaterTank = require('../../models/WaterTank');
const ApiError = require('../../utils/ApiError');
const { assertBranchAccess } = require('../../utils/branchAccess');
const withTx = require('../../utils/withTx');
const { fromCents } = require('../../utils/money');
const { mlToLitres, costPerLitre, shareOf, percentOf } = require('../../utils/waterUnits');
const { evaluateBatch } = require('../../utils/waterPurification');
const { postMovement, releaseHold, nextNo, audit, fmtL } = require('./ledger.service');
const lines = require('./purificationLine.service');
const { loadTank, branchScope, paged, pageOut } = require('./tank.service');
const settingsSvc = require('./settings.service');
const dto = require('./dto');

const FUTURE_SKEW_MS = 5 * 60 * 1000;

function assertPair(from, to) {
  if (String(from._id) === String(to._id)) throw ApiError.badRequest('Choose two different tanks', 'SAME_TANK');
  if (from.kind !== 'RAW') throw ApiError.badRequest('Purification takes water from a raw (untreated) tank', 'NOT_A_RAW_TANK');
  if (to.kind !== 'PURIFIED') throw ApiError.badRequest('Purified water goes into a purified-water tank', 'NOT_A_PURIFIED_TANK');
  if (String(from.branchId) !== String(to.branchId)) throw ApiError.badRequest('Both tanks must be in the same branch', 'DIFFERENT_BRANCH');
}

/** What would happen for this input: expected output, acceptable range, cost, and anything that would block it. Read-only. */
async function preview(businessId, user, { fromTankId, toTankId, inputMl, lineId }) {
  const settings = await settingsSvc.getDoc(businessId);
  const from = await loadTank(businessId, user, fromTankId);
  let line = null;
  const lineWarnings = [];
  try { line = await lines.resolveForBatch(businessId, from.branchId, lineId); } catch (e) { if (!e.code || !['LINE_REQUIRED', 'LINE_INACTIVE', 'LINE_NOT_FOUND', 'DIFFERENT_BRANCH'].includes(e.code)) throw e; lineWarnings.push({ code: e.code, message: e.message }); }
  const p = lines.effectiveYield(settings.purification, line);
  if (from.kind !== 'RAW') throw ApiError.badRequest('Purification takes water from a raw (untreated) tank', 'NOT_A_RAW_TANK');
  let to = null;
  if (toTankId) { to = await loadTank(businessId, user, toTankId); assertPair(from, to); }

  const ev = evaluateBatch({ inputMl, actualOutputMl: 0, stdInputMl: p.inputMl, stdOutputMl: p.outputMl, maxVariancePercent: p.maxVariancePercent });
  const rawCostCents = inputMl <= from.currentMl ? (inputMl === from.currentMl ? from.valueCents : shareOf(from.valueCents, inputMl, from.currentMl)) : null;
  const processCostCents = p.costPerBatchCents || 0;
  const warnings = [...lineWarnings];
  if (from.status !== 'active') warnings.push({ code: 'TANK_INACTIVE', message: `${from.name} is inactive` });
  if (inputMl > from.currentMl) warnings.push({ code: 'INSUFFICIENT_WATER', message: `${from.name} holds only ${fmtL(from.currentMl)}` });
  if (to) {
    if (to.status !== 'active') warnings.push({ code: 'TANK_INACTIVE', message: `${to.name} is inactive` });
    if (ev.expectedOutputMl > to.capacityMl - to.currentMl) warnings.push({ code: 'TANK_CAPACITY_EXCEEDED', message: `${to.name} has only ${fmtL(to.capacityMl - to.currentMl)} free; about ${fmtL(ev.expectedOutputMl)} will come out` });
  }
  return {
    yield: { inputLitres: mlToLitres(p.inputMl), outputLitres: mlToLitres(p.outputMl), percent: percentOf(p.outputMl, p.inputMl, 2), maxVariancePercent: p.maxVariancePercent },
    inputLitres: mlToLitres(inputMl),
    expectedOutputLitres: mlToLitres(ev.expectedOutputMl),
    acceptableOutputLitres: { min: mlToLitres(Math.max(0, ev.expectedOutputMl - ev.toleranceMl)), max: mlToLitres(Math.min(inputMl, ev.expectedOutputMl + ev.toleranceMl)) },
    standardLossLitres: mlToLitres(ev.standardLossMl),
    rawTank: { id: from._id, name: from.name, availableLitres: mlToLitres(from.currentMl), costPerLitre: costPerLitre(from.valueCents, from.currentMl) },
    purifiedTank: to ? { id: to._id, name: to.name, freeLitres: mlToLitres(to.capacityMl - to.currentMl), currentLitres: mlToLitres(to.currentMl) } : null,
    rawCost: rawCostCents === null ? null : fromCents(rawCostCents),
    processCost: fromCents(processCostCents),
    estimatedCostPerPurifiedLitre: rawCostCents === null ? null : costPerLitre(rawCostCents + processCostCents, ev.expectedOutputMl),
    line: line ? { id: line._id, name: line.name, code: line.code } : null,
    quality: { required: !!settings.qualityControl.required, holdsWater: !!settings.qualityControl.required, note: settings.qualityControl.required ? 'The clean water stays on hold until a passed test is recorded and an approver releases it' : null },
    canRun: warnings.length === 0, warnings,
  };
}

async function create(businessId, user, input) {
  const settings = await settingsSvc.getDoc(businessId);
  const purifiedAt = input.purifiedAt || new Date();
  if (purifiedAt.getTime() > Date.now() + FUTURE_SKEW_MS) throw ApiError.badRequest('The purification time cannot be in the future', 'FUTURE_BATCH');
  if (input.actualOutputMl > input.inputMl) throw ApiError.badRequest('The clean water that came out cannot be more than the untreated water put in', 'OUTPUT_EXCEEDS_INPUT');

  const qcRequired = !!settings.qualityControl.required;

  const out = await withTx(async (session) => {
    const from = await loadTank(businessId, user, input.fromTankId, session);
    const to = await loadTank(businessId, user, input.toTankId, session);
    assertPair(from, to);
    const line = await lines.resolveForBatch(businessId, from.branchId, input.lineId, session);
    const p = lines.effectiveYield(settings.purification, line); // the line's own yield where it has one
    const ev = evaluateBatch({ inputMl: input.inputMl, actualOutputMl: input.actualOutputMl, stdInputMl: p.inputMl, stdOutputMl: p.outputMl, maxVariancePercent: p.maxVariancePercent });
    if (ev.exceedsTolerance && !(input.varianceReason && input.varianceReason.length >= 5)) {
      throw ApiError.badRequest(
        `Output of ${fmtL(input.actualOutputMl)} is ${ev.variancePercent > 0 ? '+' : ''}${ev.variancePercent}% from the expected ${fmtL(ev.expectedOutputMl)} (allowed ${p.maxVariancePercent}%). Enter the reason for the difference.`,
        'VARIANCE_REASON_REQUIRED'
      );
    }
    // process cost = processing + electricity + consumables. Omitting `processCost` uses the "cost per batch" default; send 0 to override it.
    const consumables = input.consumables || [];
    const consumablesCents = consumables.reduce((s, c) => s + c.costCents, 0);
    const processingCents = input.processCostCents != null ? input.processCostCents : (p.costPerBatchCents || 0);
    const electricityCents = input.electricityCostCents || 0;
    const processCostCents = processingCents + electricityCents + consumablesCents;
    const batchNo = await nextNo(businessId, 'PB', 'purification', session);
    const batch = new PurificationBatch({
      businessId, branchId: from.branchId, batchNo, fromTankId: from._id, toTankId: to._id, purifiedAt,
      inputMl: input.inputMl, actualOutputMl: input.actualOutputMl, expectedOutputMl: ev.expectedOutputMl,
      varianceMl: ev.varianceMl, variancePercent: ev.variancePercent, toleranceMl: ev.toleranceMl, exceedsTolerance: ev.exceedsTolerance,
      varianceReason: input.varianceReason || undefined, lossMl: ev.lossMl, standardLossMl: ev.standardLossMl, excessLossMl: ev.excessLossMl, gainMl: ev.gainMl,
      yieldSnapshot: { inputMl: p.inputMl, outputMl: p.outputMl, maxVariancePercent: p.maxVariancePercent },
      processCostCents, costBreakdown: { processingCents, electricityCents, consumablesCents }, consumables: consumables.length ? consumables : undefined,
      lineId: line ? line._id : undefined, lineName: line ? line.name : undefined,
      quality: {
        required: qcRequired, approvalStatus: qcRequired ? 'PENDING' : 'NOT_REQUIRED', testStatus: qcRequired ? 'NOT_TESTED' : 'NOT_REQUIRED',
        heldMl: qcRequired ? input.actualOutputMl : 0,
      },
      operatorId: user._id, notes: input.notes,
    });
    const source = { type: 'PurificationBatch', id: batch._id, ref: batchNo };
    // raw water leaves, carrying its cost at the tank's weighted-average price
    const outMv = await postMovement({
      businessId, tankId: from._id, type: 'PURIFICATION_OUT', quantityMl: input.inputMl, source,
      reason: `Purification ${batchNo} to ${to.name}`, userId: user._id, occurredAt: purifiedAt,
    }, session);
    batch.rawCostCents = outMv.movement.valueCents;
    batch.totalCostCents = batch.rawCostCents + processCostCents;
    // clean water arrives carrying raw cost + process cost
    const inMv = await postMovement({
      businessId, tankId: to._id, type: 'PURIFICATION_IN', quantityMl: input.actualOutputMl, valueCents: batch.totalCostCents, holdMl: batch.quality.heldMl, source,
      reason: `Purification ${batchNo} from ${from.name}`, userId: user._id, occurredAt: purifiedAt,
    }, session);
    batch.outMovementId = outMv.movement._id; batch.inMovementId = inMv.movement._id;
    await batch.save({ session });
    return { batch, from, to };
  });
  await audit(businessId, user, 'water.purification.create', 'PurificationBatch', out.batch._id, {
    batchNo: out.batch.batchNo, inputLitres: mlToLitres(out.batch.inputMl), actualOutputLitres: mlToLitres(out.batch.actualOutputMl),
    expectedOutputLitres: mlToLitres(out.batch.expectedOutputMl), exceedsTolerance: out.batch.exceedsTolerance, varianceReason: out.batch.varianceReason,
    line: out.batch.lineName, processCost: fromCents(out.batch.processCostCents), qualityStatus: out.batch.quality.approvalStatus,
  }, null, out.batch.branchId);
  return dto.batchDto({
    ...out.batch.toObject(), fromTankId: { _id: out.from._id, name: out.from.name }, toTankId: { _id: out.to._id, name: out.to.name },
    operatorId: { _id: user._id, name: user.name },
  });
}

async function list(businessId, user, q) {
  const filter = { businessId, ...branchScope(user, q.branchId) };
  if (q.fromTankId) filter.fromTankId = q.fromTankId;
  if (q.toTankId) filter.toTankId = q.toTankId;
  if (q.status) filter.status = q.status;
  if (q.abnormal) filter.exceedsTolerance = true;
  if (q.lineId) filter.lineId = q.lineId;
  if (q.quality) { filter['quality.approvalStatus'] = q.quality; if (q.quality === 'PENDING' && !q.status) filter.status = 'POSTED'; } // a reversed batch is not waiting for anything
  if (q.from || q.to) { filter.purifiedAt = {}; if (q.from) filter.purifiedAt.$gte = q.from; if (q.to) filter.purifiedAt.$lt = q.to; }
  if (q.search) { const rx = new RegExp(q.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); filter.batchNo = rx; }
  const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([
    PurificationBatch.find(filter).sort({ purifiedAt: -1, _id: -1 }).skip(skip).limit(limit)
      .populate('fromTankId', 'name').populate('toTankId', 'name').populate('operatorId', 'name').lean(),
    PurificationBatch.countDocuments(filter),
  ]);
  return pageOut(items.map(dto.batchDto), total, page, limit);
}

async function get(businessId, user, id) {
  const b = await PurificationBatch.findOne({ _id: id, businessId }).populate('fromTankId', 'name').populate('toTankId', 'name').populate('operatorId', 'name').lean();
  if (!b) throw ApiError.notFound('Purification batch not found', 'BATCH_NOT_FOUND');
  assertBranchAccess(user, b.branchId);
  return dto.batchDto(b);
}

/**
 * Undo a batch entered in error: the raw water (and its cost) goes back into the raw tank, the clean water (and its cost) comes out of
 * the purified tank. Both rows are kept. Refused when the clean water has already been used or moved (use an adjustment then), or when
 * the raw tank no longer has room for the water that would go back.
 */
async function reverse(businessId, user, id, reason) {
  const out = await withTx(async (session) => {
    const existing = await PurificationBatch.findOne({ _id: id, businessId }).session(session);
    if (!existing) throw ApiError.notFound('Purification batch not found', 'BATCH_NOT_FOUND');
    assertBranchAccess(user, existing.branchId);
    if (existing.quality && existing.quality.approvalStatus === 'REJECTED') {
      throw ApiError.conflict('This batch was rejected by quality control and its clean water has already been written off. There is nothing left to reverse.', 'BATCH_REJECTED');
    }
    const batch = await PurificationBatch.findOneAndUpdate(
      { _id: id, businessId, status: 'POSTED', 'quality.approvalStatus': { $ne: 'REJECTED' } },
      { $set: { status: 'REVERSED', reversal: { at: new Date(), by: user._id, reason } } },
      { new: true, session }
    );
    if (!batch) throw ApiError.conflict('This purification batch has already been reversed', 'ALREADY_REVERSED');
    const source = { type: 'PurificationBatch', id: batch._id, ref: batch.batchNo };
    let outMv; let inMv;
    try {
      outMv = await postMovement({
        businessId, tankId: batch.toTankId, type: 'PURIFICATION_REVERSAL_OUT', quantityMl: batch.actualOutputMl, valueCents: batch.totalCostCents,
        source, reverses: batch.inMovementId, reason: `Reversal of ${batch.batchNo}: ${reason}`, userId: user._id,
        // a batch that is still waiting for quality release takes its own held litres with it
        fromHeldMl: batch.quality && batch.quality.approvalStatus === 'PENDING' ? batch.quality.heldMl : 0,
      }, session);
    } catch (e) {
      if (e.code === 'INSUFFICIENT_WATER' || e.code === 'WATER_ON_QUALITY_HOLD') {
        const t = await WaterTank.findById(batch.toTankId).session(session).select('currentMl').lean();
        throw ApiError.conflict(
          `Part of this clean water has already been used or moved: ${fmtL(t ? t.currentMl : 0)} is left in the purified tank but ${fmtL(batch.actualOutputMl)} would have to be removed. Record a tank adjustment instead.`,
          'WATER_ALREADY_USED'
        );
      }
      throw e;
    }
    try {
      inMv = await postMovement({
        businessId, tankId: batch.fromTankId, type: 'PURIFICATION_REVERSAL_IN', quantityMl: batch.inputMl, valueCents: batch.rawCostCents,
        source, reverses: batch.outMovementId, reason: `Reversal of ${batch.batchNo}: ${reason}`, userId: user._id,
      }, session);
    } catch (e) {
      if (e.code === 'TANK_CAPACITY_EXCEEDED') throw ApiError.conflict(`The raw tank no longer has room for the ${fmtL(batch.inputMl)} that would go back. ${e.message}`, 'RAW_TANK_NO_ROOM');
      throw e;
    }
    batch.reversal.outMovementId = outMv.movement._id; batch.reversal.inMovementId = inMv.movement._id;
    if (batch.quality && batch.quality.heldMl) batch.quality.heldMl = 0;
    await batch.save({ session });
    return batch;
  });
  await audit(businessId, user, 'water.purification.reverse', 'PurificationBatch', out._id, { batchNo: out.batchNo, reason }, null, out.branchId);
  return get(businessId, user, out._id);
}

/** Period figures from POSTED batches (dashboard + reconciliation). `scope` comes from tank.service.branchScope. */
async function batchStats(businessId, scope, from, to) {
  const [r] = await PurificationBatch.aggregate([
    { $match: { businessId, ...scope, status: 'POSTED', purifiedAt: { $gte: from, $lt: to } } },
    { $group: {
      _id: null, batches: { $sum: 1 }, input: { $sum: '$inputMl' }, expected: { $sum: '$expectedOutputMl' }, actual: { $sum: '$actualOutputMl' },
      standardLoss: { $sum: '$standardLossMl' }, loss: { $sum: '$lossMl' }, excessLoss: { $sum: '$excessLossMl' }, gain: { $sum: '$gainMl' },
      raw: { $sum: '$rawCostCents' }, process: { $sum: '$processCostCents' }, total: { $sum: '$totalCostCents' },
      abnormal: { $sum: { $cond: ['$exceedsTolerance', 1, 0] } },
    } },
  ]);
  const x = r || {};
  return {
    batches: x.batches || 0, abnormalBatches: x.abnormal || 0,
    inputMl: x.input || 0, expectedMl: x.expected || 0, actualMl: x.actual || 0, standardLossMl: x.standardLoss || 0, lossMl: x.loss || 0,
    excessLossMl: x.excessLoss || 0, gainMl: x.gain || 0, rawCostCents: x.raw || 0, processCostCents: x.process || 0, totalCostCents: x.total || 0,
  };
}

module.exports = { preview, create, list, get, reverse, batchStats };

/** Water dashboard: live tank levels + period figures + alerts. Reads only: animations in the UI visualise THESE numbers, never the reverse. */
const mongoose = require('mongoose');
const WaterTank = require('../../models/WaterTank');
const WaterMovement = require('../../models/WaterMovement');
const WaterReceipt = require('../../models/WaterReceipt');
const WaterReading = require('../../models/WaterReading');
const { getBusinessContext } = require('../../utils/businessContext');
const { fromCents } = require('../../utils/money');
const { mlToLitres, costPerLitre, percentOf } = require('../../utils/waterUnits');
const { resolvePeriod, previousPeriod } = require('./period');
const { branchScope } = require('./tank.service');
const { batchStats } = require('./purification.service');
const { qcStats } = require('./purificationQuality.service');
const dto = require('./dto');

const sumType = (rows, ...types) => rows.filter((r) => types.includes(r._id)).reduce((a, r) => a + r.ml, 0);

async function periodStats(businessId, scope, from, to) {
  const [rec, mov, pur, qc] = await Promise.all([
    WaterReceipt.aggregate([
      { $match: { businessId, ...scope, status: 'POSTED', deliveredAt: { $gte: from, $lt: to } } },
      { $group: {
        _id: null, deliveries: { $sum: 1 }, delivered: { $sum: '$deliveredMl' }, loss: { $sum: '$deliveryLossMl' }, accepted: { $sum: '$acceptedMl' },
        purchase: { $sum: '$purchaseCostCents' }, transport: { $sum: '$transportCostCents' }, total: { $sum: '$totalCostCents' },
        abnormal: { $sum: { $cond: ['$lossExceedsAllowance', 1, 0] } },
      } },
    ]),
    WaterMovement.aggregate([
      { $match: { businessId, ...scope, occurredAt: { $gte: from, $lt: to } } },
      { $group: { _id: '$type', ml: { $sum: '$quantityMl' } } },
    ]),
    batchStats(businessId, scope, from, to),
    qcStats(businessId, scope, from, to),
  ]);
  const r = rec[0] || {};
  const adjIn = sumType(mov, 'ADJUSTMENT_IN'); const adjOut = sumType(mov, 'ADJUSTMENT_OUT');
  return {
    deliveries: r.deliveries || 0, abnormalLossDeliveries: r.abnormal || 0,
    deliveredLitres: mlToLitres(r.delivered), deliveryLossLitres: mlToLitres(r.loss), receivedLitres: mlToLitres(r.accepted),
    waterCost: fromCents(r.purchase), transportCost: fromCents(r.transport), totalReceivingCost: fromCents(r.total),
    // purification comes from POSTED batches, so a reversed batch drops out of the figures
    purifiedLitres: mlToLitres(pur.actualMl), rawUsedForPurificationLitres: mlToLitres(pur.inputMl),
    purificationBatches: pur.batches, abnormalPurificationBatches: pur.abnormalBatches,
    purificationLossLitres: mlToLitres(pur.lossMl), purificationExcessLossLitres: mlToLitres(pur.excessLossMl),
    purificationYieldPercent: percentOf(pur.actualMl, pur.inputMl, 2),
    purificationCost: fromCents(pur.totalCostCents), purifiedCostPerLitre: costPerLitre(pur.totalCostCents, pur.actualMl),
    // quality release: pending is "right now"; approved / rejected are decisions made in the period
    qcPendingBatches: qc.pendingBatches, qcHeldLitres: mlToLitres(qc.pendingMl), qcUntestedBatches: qc.untestedBatches, qcFailedTestBatches: qc.failedTestBatches,
    qcApprovedBatches: qc.approvedBatches, qcApprovedLitres: mlToLitres(qc.approvedMl),
    qcRejectedBatches: qc.rejectedBatches, qcRejectedLitres: mlToLitres(qc.rejectedMl), qcRejectedValue: fromCents(qc.rejectedValueCents),
    refillLitres: mlToLitres(sumType(mov, 'REFILL_ISSUE')), productionLitres: mlToLitres(sumType(mov, 'PRODUCTION_ISSUE') - sumType(mov, 'PRODUCTION_REVERSAL')),
    adjustmentsInLitres: mlToLitres(adjIn), adjustmentsOutLitres: mlToLitres(adjOut), netAdjustmentLitres: mlToLitres(adjIn - adjOut),
    // delivery loss + purification loss (tank adjustments are shown separately above)
    waterLossLitres: mlToLitres((r.loss || 0) + pur.lossMl),
  };
}

function alertsFor(tanks, openVariances, stats) {
  const out = [];
  for (const t of tanks) {
    const base = { tankId: t.id, tankName: t.name, kind: t.kind, state: t.state };
    if (t.state === 'EMPTY') out.push({ ...base, severity: 'critical', code: 'TANK_EMPTY', message: `${t.name} is empty` });
    else if (t.state === 'CRITICAL') out.push({ ...base, severity: 'critical', code: 'TANK_CRITICAL', message: `${t.name} is critically low (${t.currentLitres} L left)` });
    else if (t.state === 'LOW') out.push({ ...base, severity: 'warning', code: 'TANK_LOW', message: `${t.name} is running low (${t.currentLitres} L left)` });
    else if (t.state === 'FULL') out.push({ ...base, severity: 'warning', code: 'TANK_FULL', message: `${t.name} is full` });
    else if (t.state === 'NEAR_FULL') out.push({ ...base, severity: 'info', code: 'TANK_NEAR_FULL', message: `${t.name} is nearly full (${t.percentFull}%)` });
  }
  if (openVariances > 0) out.push({ severity: 'warning', code: 'OPEN_VARIANCES', message: `${openVariances} tank reading${openVariances > 1 ? 's' : ''} with a variance need review` });
  if (stats && stats.abnormalPurificationBatches > 0) {
    const n = stats.abnormalPurificationBatches;
    out.push({ severity: 'warning', code: 'PURIFICATION_VARIANCE', message: `${n} purification batch${n > 1 ? 'es' : ''} came out outside the allowed yield in this period` });
  }
  if (stats && stats.qcPendingBatches > 0) {
    const n = stats.qcPendingBatches;
    out.push({ severity: stats.qcFailedTestBatches > 0 ? 'critical' : 'warning', code: 'QUALITY_PENDING', message: `${n} purification batch${n > 1 ? 'es are' : ' is'} waiting for quality release (${stats.qcHeldLitres} L on hold${stats.qcFailedTestBatches ? `, ${stats.qcFailedTestBatches} with a failed test` : ''})` });
  }
  return out;
}

async function dashboard(businessId, user, q) {
  const ctx = await getBusinessContext(businessId);
  const tz = ctx.timezone;
  const scope = branchScope(user, q.branchId);
  const period = resolvePeriod(q, tz);

  const [tankDocs, openVariances] = await Promise.all([
    WaterTank.find({ businessId, ...scope, status: 'active' }).populate('branchId', 'name').sort({ kind: 1, name: 1 }).lean(),
    WaterReading.countDocuments({ businessId, ...scope, status: 'OPEN' }),
  ]);
  const tanks = tankDocs.map(dto.tankDto);

  const sumKind = (kind, f) => tankDocs.filter((t) => t.kind === kind).reduce((a, t) => a + (t[f] || 0), 0);
  const totals = {
    rawLitres: mlToLitres(sumKind('RAW', 'currentMl')), rawCapacityLitres: mlToLitres(sumKind('RAW', 'capacityMl')), rawValue: fromCents(sumKind('RAW', 'valueCents')),
    purifiedHeldLitres: mlToLitres(sumKind('PURIFIED', 'heldMl')), purifiedAvailableLitres: mlToLitres(sumKind('PURIFIED', 'currentMl') - sumKind('PURIFIED', 'heldMl')),
    purifiedLitres: mlToLitres(sumKind('PURIFIED', 'currentMl')), purifiedCapacityLitres: mlToLitres(sumKind('PURIFIED', 'capacityMl')), purifiedValue: fromCents(sumKind('PURIFIED', 'valueCents')),
    holdingLitres: mlToLitres(sumKind('HOLDING', 'currentMl')),
  };

  const current = await periodStats(businessId, scope, period.from, period.to);
  current.production = await require('./production.service').periodSummary(businessId, scope, period.from, period.to);
  current.finishedGoods = await require('./finishedGoods.service').summary(businessId, scope);
  const out = {
    period: { key: period.key, label: period.label, from: period.from, to: period.to, fromDate: period.fromDate, toDate: period.toDate, timezone: tz },
    branchId: q.branchId || null,
    tanks, totals, stats: current,
    alerts: alertsFor(tanks, openVariances, current), openVariances,
    // Which parts of the plant workflow are live, so the app can hide cards for modules not built yet.
    modules: { tanks: true, receiving: true, purification: true, purificationLines: true, qualityControl: true, rawMaterials: true, products: true, production: true, finishedGoods: true, sales: true, customers: true, expenses: true, finance: true, closing: true, reports: true },
  };

  if (q.compare) {
    const prev = previousPeriod(period);
    const before = await periodStats(businessId, scope, prev.from, prev.to);
    const delta = (k) => Math.round((current[k] - before[k]) * 1000) / 1000;
    out.compare = {
      period: { from: prev.from, to: prev.to }, stats: before,
      change: { receivedLitres: delta('receivedLitres'), deliveryLossLitres: delta('deliveryLossLitres'), purifiedLitres: delta('purifiedLitres'), purificationLossLitres: delta('purificationLossLitres'), waterLossLitres: delta('waterLossLitres'), totalReceivingCost: delta('totalReceivingCost') },
    };
  }
  return out;
}

module.exports = { dashboard, periodStats };

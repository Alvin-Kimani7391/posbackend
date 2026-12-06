/**
 * Water reconciliation report: where did every litre go?
 *
 *   opening stock + water in - water out = closing stock          (per stage: RAW / PURIFIED / HOLDING, per tank)
 *
 * Built ONLY from the immutable ledger (WaterMovement), so it cannot disagree with what the tanks did. It then proves the ledger against the
 * tank balances (cache check) and breaks every loss into NORMAL (the allowance / yield already expects it), EXPLAINED (a reason or category
 * was recorded) and UNEXPLAINED (an adjustment filed as OTHER / CORRECTION, or a physical-reading shortage nobody has resolved yet).
 * Period boundaries use the business time zone, like the dashboard. Read-only.
 */
const WaterTank = require('../../models/WaterTank');
const WaterMovement = require('../../models/WaterMovement');
const WaterReceipt = require('../../models/WaterReceipt');
const WaterAdjustment = require('../../models/WaterAdjustment');
const WaterReading = require('../../models/WaterReading');
const { getBusinessContext } = require('../../utils/businessContext');
const { fromCents } = require('../../utils/money');
const { mlToLitres, costPerLitre, percentOf } = require('../../utils/waterUnits');
const { resolvePeriod } = require('./period');
const { branchScope } = require('./tank.service');
const { batchStats } = require('./purification.service');
const { qcStats, expectedHoldByTank } = require('./purificationQuality.service');

const STAGES = ['RAW', 'PURIFIED', 'HOLDING'];
const STAGE_LABEL = { RAW: 'Untreated water', PURIFIED: 'Purified water', HOLDING: 'Holding tanks' };
const MOVEMENT_LABEL = {
  OPENING: 'Opening stock added', RECEIPT: 'Deliveries received', RECEIPT_REVERSAL: 'Deliveries reversed', TRANSFER_IN: 'Transferred in', TRANSFER_OUT: 'Transferred out',
  ADJUSTMENT_IN: 'Adjusted up', ADJUSTMENT_OUT: 'Adjusted down', PURIFICATION_OUT: 'Sent to purification', PURIFICATION_IN: 'Received from purification',
  PURIFICATION_REVERSAL_IN: 'Returned from a reversed purification', PURIFICATION_REVERSAL_OUT: 'Taken back by a reversed purification',
  PURIFICATION_QC_REJECT: 'Rejected by quality control',
  REFILL_ISSUE: 'Used for refills', PRODUCTION_ISSUE: 'Used for bottling', PRODUCTION_REVERSAL: 'Returned from a reversed production batch',
};
const EXPLAINED_CATEGORIES = new Set(['SPILLAGE', 'LEAK', 'EVAPORATION', 'THEFT', 'METER_ERROR']); // a cause was named
const CATEGORY_LABEL = { SPILLAGE: 'Spillage', LEAK: 'Leak', EVAPORATION: 'Evaporation', THEFT: 'Theft', METER_ERROR: 'Meter error', CORRECTION: 'Correction (found by a count)', OTHER: 'Other' };

const signed = (f) => ({ $cond: [{ $eq: ['$direction', 'IN'] }, f, { $multiply: [f, -1] }] });

async function ledgerByTank(businessId, scope, from, to) {
  const inPeriod = { $and: [{ $gte: ['$occurredAt', from] }, { $lt: ['$occurredAt', to] }] };
  const rows = await WaterMovement.aggregate([
    { $match: { businessId, ...scope } },
    { $group: {
      _id: { tankId: '$tankId', type: '$type', direction: '$direction' },
      before: { $sum: { $cond: [{ $lt: ['$occurredAt', from] }, signed('$quantityMl'), 0] } },
      beforeVal: { $sum: { $cond: [{ $lt: ['$occurredAt', from] }, signed('$valueCents'), 0] } },
      qty: { $sum: { $cond: [inPeriod, '$quantityMl', 0] } },
      val: { $sum: { $cond: [inPeriod, '$valueCents', 0] } },
      allQty: { $sum: signed('$quantityMl') }, allVal: { $sum: signed('$valueCents') },
    } },
  ]);
  const by = new Map();
  for (const r of rows) {
    const k = String(r._id.tankId);
    if (!by.has(k)) by.set(k, { before: 0, beforeVal: 0, allQty: 0, allVal: 0, types: [] });
    const t = by.get(k);
    t.before += r.before; t.beforeVal += r.beforeVal; t.allQty += r.allQty; t.allVal += r.allVal;
    if (r.qty > 0 || r.val > 0) t.types.push({ type: r._id.type, direction: r._id.direction, qty: r.qty, val: r.val });
  }
  return by;
}

async function reconciliation(businessId, user, q) {
  const ctx = await getBusinessContext(businessId);
  const tz = ctx.timezone;
  const scope = branchScope(user, q.branchId);
  const period = resolvePeriod(q, tz);
  const { from, to } = period;

  const [tankDocs, ledger, receiptAgg, adjAgg, readingAgg, batches, qc, holdExpected] = await Promise.all([
    WaterTank.find({ businessId, ...scope }).populate('branchId', 'name').sort({ kind: 1, name: 1 }).lean(),
    ledgerByTank(businessId, scope, from, to),
    WaterReceipt.aggregate([
      { $match: { businessId, ...scope, status: 'POSTED', deliveredAt: { $gte: from, $lt: to } } },
      { $group: {
        _id: null, deliveries: { $sum: 1 }, delivered: { $sum: '$deliveredMl' }, loss: { $sum: '$deliveryLossMl' }, accepted: { $sum: '$acceptedMl' },
        normalLoss: { $sum: { $cond: ['$lossExceedsAllowance', '$allowedLossMl', '$deliveryLossMl'] } },
        excessLoss: { $sum: { $cond: ['$lossExceedsAllowance', { $subtract: ['$deliveryLossMl', '$allowedLossMl'] }, 0] } },
        abnormal: { $sum: { $cond: ['$lossExceedsAllowance', 1, 0] } },
        purchase: { $sum: '$purchaseCostCents' }, transport: { $sum: '$transportCostCents' }, total: { $sum: '$totalCostCents' },
      } },
    ]),
    WaterAdjustment.aggregate([
      { $match: { businessId, ...scope, createdAt: { $gte: from, $lt: to } } },
      { $group: { _id: { tankId: '$tankId', category: '$category', dir: { $cond: [{ $gt: ['$deltaMl', 0] }, 'IN', 'OUT'] } }, ml: { $sum: { $abs: '$deltaMl' } } } },
    ]),
    WaterReading.aggregate([
      { $match: { businessId, ...scope, status: 'OPEN', readAt: { $gte: from, $lt: to } } },
      { $group: { _id: '$tankId', count: { $sum: 1 }, shortage: { $sum: { $cond: [{ $lt: ['$varianceMl', 0] }, { $abs: '$varianceMl' }, 0] } }, surplus: { $sum: { $cond: [{ $gt: ['$varianceMl', 0] }, '$varianceMl', 0] } } } },
    ]),
    batchStats(businessId, scope, from, to),
    qcStats(businessId, scope, from, to),
    expectedHoldByTank(businessId, scope),
  ]);

  const kindOf = new Map(tankDocs.map((t) => [String(t._id), t.kind]));

  // ---- stages & tanks (from the ledger) ----------------------------------------------------------------------------------------
  const stages = {};
  const mismatches = [];
  const holdMismatches = [];
  for (const kind of STAGES) {
    const tanks = tankDocs.filter((t) => t.kind === kind);
    if (!tanks.length) continue;
    const stage = { kind: kind, label: STAGE_LABEL[kind], openingMl: 0, inMl: 0, outMl: 0, openingVal: 0, inVal: 0, outVal: 0, flows: new Map(), tanks: [] };
    for (const t of tanks) {
      const l = ledger.get(String(t._id)) || { before: 0, beforeVal: 0, allQty: 0, allVal: 0, types: [] };
      let inMl = 0; let outMl = 0; let inVal = 0; let outVal = 0;
      for (const x of l.types) {
        if (x.direction === 'IN') { inMl += x.qty; inVal += x.val; } else { outMl += x.qty; outVal += x.val; }
        const key = `${x.type}`;
        const f = stage.flows.get(key) || { type: x.type, label: MOVEMENT_LABEL[x.type] || x.type, direction: x.direction, ml: 0, val: 0 };
        f.ml += x.qty; f.val += x.val; stage.flows.set(key, f);
      }
      const closingMl = l.before + inMl - outMl; const closingVal = l.beforeVal + inVal - outVal;
      stage.openingMl += l.before; stage.openingVal += l.beforeVal; stage.inMl += inMl; stage.outMl += outMl; stage.inVal += inVal; stage.outVal += outVal;
      // proof: the ledger's lifetime total must equal the tank's own balance
      const heldNow = t.heldMl || 0; const heldShould = holdExpected.get(String(t._id)) || 0;
      if (heldNow !== heldShould) holdMismatches.push({ tankId: t._id, tankName: t.name, heldLitres: mlToLitres(heldNow), pendingBatchesLitres: mlToLitres(heldShould) });
      const diffMl = l.allQty - t.currentMl; const diffVal = l.allVal - t.valueCents;
      if (diffMl !== 0 || diffVal !== 0) {
        mismatches.push({ tankId: t._id, tankName: t.name, ledgerLitres: mlToLitres(l.allQty), tankLitres: mlToLitres(t.currentMl), differenceLitres: mlToLitres(diffMl), ledgerValue: fromCents(l.allVal), tankValue: fromCents(t.valueCents), differenceValue: fromCents(diffVal) });
      }
      stage.tanks.push({
        id: t._id, name: t.name, code: t.code, status: t.status, branchId: t.branchId && t.branchId._id ? t.branchId._id : t.branchId,
        openingLitres: mlToLitres(l.before), inLitres: mlToLitres(inMl), outLitres: mlToLitres(outMl), closingLitres: mlToLitres(closingMl),
        openingValue: fromCents(l.beforeVal), closingValue: fromCents(closingVal), currentLitres: mlToLitres(t.currentMl), heldLitres: mlToLitres(heldNow), availableLitres: mlToLitres(t.currentMl - heldNow), ledgerMatchesTank: diffMl === 0 && diffVal === 0,
      });
    }
    stage.closingMl = stage.openingMl + stage.inMl - stage.outMl; stage.closingVal = stage.openingVal + stage.inVal - stage.outVal;
    stages[kind] = {
      kind, label: stage.label,
      openingLitres: mlToLitres(stage.openingMl), inLitres: mlToLitres(stage.inMl), outLitres: mlToLitres(stage.outMl), closingLitres: mlToLitres(stage.closingMl),
      openingValue: fromCents(stage.openingVal), closingValue: fromCents(stage.closingVal),
      closingCostPerLitre: costPerLitre(stage.closingVal, stage.closingMl),
      flows: [...stage.flows.values()].sort((a, b) => (a.direction === b.direction ? b.ml - a.ml : a.direction === 'IN' ? -1 : 1))
        .map((f) => ({ type: f.type, label: f.label, direction: f.direction, litres: mlToLitres(f.ml), value: fromCents(f.val) })),
      tanks: stage.tanks,
    };
  }

  // ---- receiving ---------------------------------------------------------------------------------------------------------------
  const r = receiptAgg[0] || {};
  const receiving = {
    deliveries: r.deliveries || 0, abnormalLossDeliveries: r.abnormal || 0,
    deliveredLitres: mlToLitres(r.delivered), deliveryLossLitres: mlToLitres(r.loss), acceptedLitres: mlToLitres(r.accepted),
    lossPercent: percentOf(r.loss || 0, r.delivered || 0, 2),
    waterCost: fromCents(r.purchase), transportCost: fromCents(r.transport), totalCost: fromCents(r.total),
    landedCostPerUsableLitre: costPerLitre(r.total || 0, r.accepted || 0),
  };

  // ---- purification (from POSTED batches) --------------------------------------------------------------------------------------
  const b = batches;
  const purification = {
    batches: b.batches, abnormalBatches: b.abnormalBatches,
    inputLitres: mlToLitres(b.inputMl), expectedOutputLitres: mlToLitres(b.expectedMl), actualOutputLitres: mlToLitres(b.actualMl),
    standardLossLitres: mlToLitres(b.standardLossMl), actualLossLitres: mlToLitres(b.lossMl), excessLossLitres: mlToLitres(b.excessLossMl), gainLitres: mlToLitres(b.gainMl),
    actualYieldPercent: percentOf(b.actualMl, b.inputMl, 2), expectedYieldPercent: percentOf(b.expectedMl, b.inputMl, 2),
    rawCost: fromCents(b.rawCostCents), processCost: fromCents(b.processCostCents), totalCost: fromCents(b.totalCostCents),
    averageCostPerPurifiedLitre: costPerLitre(b.totalCostCents, b.actualMl),
  };

  // ---- losses: NORMAL / EXPLAINED / UNEXPLAINED / GAIN -------------------------------------------------------------------------
  const rows = [];
  const push = (code, label, stage, cls, ml) => { if (ml) rows.push({ code, label, stage, class: cls, litres: mlToLitres(ml) }); };
  push('DELIVERY_ALLOWANCE', 'Delivery loss within the allowance', 'RAW', 'NORMAL', r.normalLoss || 0);
  push('DELIVERY_EXCESS', 'Delivery loss above the allowance (reason recorded)', 'RAW', 'EXPLAINED', r.excessLoss || 0);
  push('PURIFICATION_STANDARD', 'Purification loss expected by the yield', 'PURIFIED', 'NORMAL', b.standardLossMl);
  push('PURIFICATION_EXCESS', 'Purification shortfall below the expected output (reason recorded)', 'PURIFIED', 'EXPLAINED', b.excessLossMl);
  push('QC_REJECTED', 'Clean water rejected by quality control (reason recorded)', 'PURIFIED', 'EXPLAINED', qc.rejectedMl);
  push('PURIFICATION_GAIN', 'Purification output above the expected output', 'PURIFIED', 'GAIN', -b.gainMl);
  for (const a of adjAgg) {
    const stage = kindOf.get(String(a._id.tankId)) || 'RAW';
    const cat = a._id.category; const name = CATEGORY_LABEL[cat] || cat;
    if (a._id.dir === 'OUT') push(`ADJUST_${cat}`, `${name} (tank adjustment)`, stage, EXPLAINED_CATEGORIES.has(cat) ? 'EXPLAINED' : 'UNEXPLAINED', a.ml);
    else push(`ADJUST_UP_${cat}`, `${name} (tank adjusted up)`, stage, 'GAIN', -a.ml);
  }
  const sumClass = (cls, stage) => rows.filter((x) => x.class === cls && (!stage || x.stage === stage)).reduce((s, x) => s + x.litres, 0);
  const round3 = (n) => Math.round(n * 1000) / 1000;

  // physical-reading shortages nobody has resolved yet: not in the ledger, so reported beside it, never inside the totals
  const pendingBy = (kind) => readingAgg.filter((x) => kindOf.get(String(x._id)) === kind).reduce((s, x) => s + x.shortage, 0);
  const pending = {
    openReadings: readingAgg.reduce((s, x) => s + x.count, 0),
    shortageLitres: mlToLitres(readingAgg.reduce((s, x) => s + x.shortage, 0)),
    surplusLitres: mlToLitres(readingAgg.reduce((s, x) => s + x.surplus, 0)),
    purifiedShortageLitres: mlToLitres(pendingBy('PURIFIED')),
  };

  const totalLoss = round3(rows.reduce((s, x) => s + x.litres, 0));
  const losses = {
    rows,
    totals: {
      totalLossLitres: totalLoss, normalLitres: round3(sumClass('NORMAL')), explainedLitres: round3(sumClass('EXPLAINED')),
      unexplainedLitres: round3(sumClass('UNEXPLAINED')), gainLitres: round3(sumClass('GAIN')),
      lossPercentOfDelivered: percentOf(Math.round(totalLoss * 1000), r.delivered || 0, 2),
    },
    // the figure the owner asked for: clean water that went missing with no recorded cause (ledger + counts not yet resolved)
    unexplainedLossLitres: round3(sumClass('UNEXPLAINED') + pending.shortageLitres),
    purifiedUnexplainedLossLitres: round3(sumClass('UNEXPLAINED', 'PURIFIED') + pending.purifiedShortageLitres),
  };

  const trail = [
    { key: 'DELIVERED', label: 'Delivered by suppliers', litres: receiving.deliveredLitres },
    { key: 'DELIVERY_LOSS', label: 'Lost in delivery', litres: -receiving.deliveryLossLitres },
    { key: 'RECEIVED', label: 'Accepted into raw tanks', litres: receiving.acceptedLitres },
    { key: 'PURIFICATION_INPUT', label: 'Sent to purification', litres: purification.inputLitres },
    { key: 'PURIFICATION_LOSS', label: 'Lost in purification', litres: -purification.actualLossLitres },
    { key: 'PURIFIED', label: 'Clean water produced', litres: purification.actualOutputLitres },
  ];

  const allStages = Object.values(stages);
  const sum = (f) => round3(allStages.reduce((s, x) => s + x[f], 0));
  return {
    period: { key: period.key, label: period.label, from, to, fromDate: period.fromDate, toDate: period.toDate, timezone: tz },
    branchId: q.branchId || null, generatedAt: new Date(),
    summary: {
      openingLitres: sum('openingLitres'), closingLitres: sum('closingLitres'), openingValue: sum('openingValue'), closingValue: sum('closingValue'),
      deliveredLitres: receiving.deliveredLitres, purifiedLitres: purification.actualOutputLitres,
      totalLossLitres: losses.totals.totalLossLitres, unexplainedLossLitres: losses.unexplainedLossLitres,
      purifiedUnexplainedLossLitres: losses.purifiedUnexplainedLossLitres, averageCostPerPurifiedLitre: purification.averageCostPerPurifiedLitre,
    },
    trail, stages, receiving, purification, losses, pending,
    // the report proves itself: every tank's lifetime ledger must equal the balance the tank shows
    quality: {
      pendingBatches: qc.pendingBatches, heldLitres: mlToLitres(qc.pendingMl), approvedBatches: qc.approvedBatches, approvedLitres: mlToLitres(qc.approvedMl),
      rejectedBatches: qc.rejectedBatches, rejectedLitres: mlToLitres(qc.rejectedMl), rejectedValue: fromCents(qc.rejectedValueCents),
    },
    integrity: { ok: mismatches.length === 0 && holdMismatches.length === 0, tanksChecked: tankDocs.length, mismatches, holdMismatches },
  };
}

module.exports = { reconciliation };

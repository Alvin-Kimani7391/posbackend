/** API shapes. Water leaves the server in LITRES (3 dp = exact millilitres), money in decimal currency. Raw ml / cents never leave. */
const { fromCents } = require('../../utils/money');
const { mlToLitres, costPerLitre, percentOf } = require('../../utils/waterUnits');

const idOf = (v) => (v && v._id ? v._id : v) || null;
const nameOf = (v) => (v && typeof v === 'object' && v.name ? v.name : undefined);

/** EMPTY / CRITICAL / LOW / FULL / NEAR_FULL / OK for the tank animation + alerts. */
function tankState(t) {
  const cur = t.currentMl || 0;
  if (cur <= 0) return 'EMPTY';
  if (t.criticalMl > 0 && cur <= t.criticalMl) return 'CRITICAL';
  if (t.lowWarnMl > 0 && cur <= t.lowWarnMl) return 'LOW';
  if (cur >= t.capacityMl) return 'FULL';
  if (cur / t.capacityMl * 100 >= (t.nearFullPercent || 90)) return 'NEAR_FULL';
  return 'OK';
}

function tankDto(t) {
  return {
    id: t._id, branchId: idOf(t.branchId), branchName: nameOf(t.branchId), name: t.name, code: t.code, kind: t.kind,
    location: t.location || '', notes: t.notes || '', status: t.status,
    capacityLitres: mlToLitres(t.capacityMl), currentLitres: mlToLitres(t.currentMl), freeLitres: mlToLitres(t.capacityMl - t.currentMl),
    // clean water still waiting for quality release is in the tank but cannot be used
    heldLitres: mlToLitres(t.heldMl || 0), availableLitres: mlToLitres(t.currentMl - (t.heldMl || 0)),
    percentFull: percentOf(t.currentMl, t.capacityMl, 1), state: tankState(t),
    lowWarnLitres: mlToLitres(t.lowWarnMl), criticalLitres: mlToLitres(t.criticalMl), nearFullPercent: t.nearFullPercent,
    stockValue: fromCents(t.valueCents), costPerLitre: costPerLitre(t.valueCents, t.currentMl),
    createdAt: t.createdAt, updatedAt: t.updatedAt,
  };
}

function movementDto(m) {
  return {
    id: m._id, tankId: idOf(m.tankId), tankName: nameOf(m.tankId), tankCode: m.tankId && m.tankId.code, branchId: idOf(m.branchId),
    type: m.type, direction: m.direction, litres: mlToLitres(m.quantityMl),
    balanceBeforeLitres: mlToLitres(m.balanceBeforeMl), balanceAfterLitres: mlToLitres(m.balanceAfterMl),
    value: fromCents(m.valueCents), balanceValueAfter: fromCents(m.valueAfterCents),
    source: { type: m.sourceType, id: m.sourceId, ref: m.sourceRef || null }, reverses: m.reverses || null, reason: m.reason || '',
    occurredAt: m.occurredAt, by: idOf(m.createdBy), byName: nameOf(m.createdBy),
  };
}

function receiptDto(r) {
  const accL = mlToLitres(r.acceptedMl);
  return {
    id: r._id, receiptNo: r.receiptNo, status: r.status, branchId: idOf(r.branchId),
    tankId: idOf(r.tankId), tankName: nameOf(r.tankId), tankCode: r.tankId && r.tankId.code,
    supplierId: r.supplierId || null, supplierName: r.supplierName, invoiceNo: r.invoiceNo || '', deliveredAt: r.deliveredAt,
    deliveredLitres: mlToLitres(r.deliveredMl), deliveryLossLitres: mlToLitres(r.deliveryLossMl), acceptedLitres: accL,
    allowedLossLitres: mlToLitres(r.allowedLossMl), lossExceedsAllowance: !!r.lossExceedsAllowance, lossReason: r.lossReason || '',
    purchaseCost: fromCents(r.purchaseCostCents), transportCost: fromCents(r.transportCostCents), totalCost: fromCents(r.totalCostCents),
    // the cost of lost litres is carried by the usable litres: 3000 / 5500 = 0.5455
    waterCostPerUsableLitre: costPerLitre(r.purchaseCostCents, r.acceptedMl), landedCostPerUsableLitre: costPerLitre(r.totalCostCents, r.acceptedMl),
    receivedBy: idOf(r.receivedBy), receivedByName: nameOf(r.receivedBy), notes: r.notes || '', attachments: r.attachments || [],
    reversal: r.reversal ? { at: r.reversal.at, by: r.reversal.by, reason: r.reversal.reason } : null, createdAt: r.createdAt,
  };
}

function adjustmentDto(a) {
  return {
    id: a._id, adjustmentNo: a.adjustmentNo, branchId: idOf(a.branchId), tankId: idOf(a.tankId), tankName: nameOf(a.tankId),
    deltaLitres: mlToLitres(a.deltaMl), category: a.category, reason: a.reason, readingId: a.readingId || null,
    by: idOf(a.createdBy), byName: nameOf(a.createdBy), createdAt: a.createdAt,
  };
}

function readingDto(r) {
  return {
    id: r._id, readingNo: r.readingNo, branchId: idOf(r.branchId), tankId: idOf(r.tankId), tankName: nameOf(r.tankId), tankCode: r.tankId && r.tankId.code,
    systemLitres: mlToLitres(r.systemMl), measuredLitres: mlToLitres(r.measuredMl), varianceLitres: mlToLitres(r.varianceMl),
    toleranceLitres: mlToLitres(r.toleranceMl), status: r.status, note: r.note || '', readAt: r.readAt,
    readBy: idOf(r.readBy), readByName: nameOf(r.readBy),
    resolution: r.resolution ? { action: r.resolution.action, at: r.resolution.at, by: r.resolution.by, note: r.resolution.note, adjustmentId: r.resolution.adjustmentId || null } : null,
  };
}

function transferDto(t) {
  return {
    id: t._id, transferNo: t.transferNo, branchId: idOf(t.branchId),
    fromTankId: idOf(t.fromTankId), fromTankName: nameOf(t.fromTankId), toTankId: idOf(t.toTankId), toTankName: nameOf(t.toTankId),
    litres: mlToLitres(t.quantityMl), value: fromCents(t.valueCents), note: t.note || '',
    by: idOf(t.createdBy), byName: nameOf(t.createdBy), createdAt: t.createdAt,
  };
}

/** Batches saved before phase 4 have no quality record: they were never held, so they read as NOT_REQUIRED. */
function qualityDto(b) {
  const q = b.quality;
  if (!q) return { required: false, approvalStatus: 'NOT_REQUIRED', testStatus: 'NOT_REQUIRED', latestTestRef: null, heldLitres: 0, tests: [], decidedAt: null, decidedBy: null, decisionNote: '', canRelease: false };
  return {
    required: !!q.required, approvalStatus: q.approvalStatus, testStatus: q.testStatus, latestTestRef: q.latestTestRef || null,
    heldLitres: mlToLitres(q.heldMl || 0),
    tests: (q.tests || []).map((t) => ({ ref: t.ref, result: t.result, testedAt: t.testedAt, by: idOf(t.by), notes: t.notes || '' })),
    decidedAt: q.decidedAt || null, decidedBy: idOf(q.decidedBy), decisionNote: q.decisionNote || '',
    // true when an approver may release it now (a test passed); the server still re-checks the setting
    canRelease: b.status === 'POSTED' && q.approvalStatus === 'PENDING' && q.testStatus === 'PASSED',
  };
}

function batchDto(b) {
  const y = b.yieldSnapshot || {};
  return {
    id: b._id, batchNo: b.batchNo, status: b.status, branchId: idOf(b.branchId),
    fromTankId: idOf(b.fromTankId), fromTankName: nameOf(b.fromTankId), toTankId: idOf(b.toTankId), toTankName: nameOf(b.toTankId),
    purifiedAt: b.purifiedAt,
    inputLitres: mlToLitres(b.inputMl), expectedOutputLitres: mlToLitres(b.expectedOutputMl), actualOutputLitres: mlToLitres(b.actualOutputMl),
    varianceLitres: mlToLitres(b.varianceMl), variancePercent: b.variancePercent || 0, toleranceLitres: mlToLitres(b.toleranceMl),
    exceedsTolerance: !!b.exceedsTolerance, varianceReason: b.varianceReason || '',
    lossLitres: mlToLitres(b.lossMl), standardLossLitres: mlToLitres(b.standardLossMl), excessLossLitres: mlToLitres(b.excessLossMl), gainLitres: mlToLitres(b.gainMl),
    yield: {
      actualPercent: percentOf(b.actualOutputMl, b.inputMl, 2), standardPercent: percentOf(y.outputMl, y.inputMl, 2),
      standardInputLitres: mlToLitres(y.inputMl), standardOutputLitres: mlToLitres(y.outputMl), maxVariancePercent: y.maxVariancePercent,
    },
    rawCost: fromCents(b.rawCostCents), processCost: fromCents(b.processCostCents), totalCost: fromCents(b.totalCostCents),
    rawCostPerLitre: costPerLitre(b.rawCostCents, b.inputMl),                 // untreated water, per litre put in
    costPerPurifiedLitre: costPerLitre(b.totalCostCents, b.actualOutputMl),   // everything, per clean litre that came out
    line: b.lineId || b.lineName ? { id: idOf(b.lineId), name: b.lineName || nameOf(b.lineId) || null } : null,
    costBreakdown: {
      processing: fromCents(b.costBreakdown ? b.costBreakdown.processingCents : b.processCostCents),
      electricity: fromCents(b.costBreakdown ? b.costBreakdown.electricityCents : 0),
      consumables: fromCents(b.costBreakdown ? b.costBreakdown.consumablesCents : 0),
    },
    consumables: (b.consumables || []).map((c) => ({ name: c.name, quantity: c.quantity, unit: c.unit, cost: fromCents(c.costCents) })),
    quality: qualityDto(b),
    operatorId: idOf(b.operatorId), operatorName: nameOf(b.operatorId), notes: b.notes || '',
    reversal: b.reversal ? { at: b.reversal.at, by: b.reversal.by, reason: b.reversal.reason } : null, createdAt: b.createdAt,
  };
}

function settingsDto(s) {
  const o = s.toObject ? s.toObject() : s;
  const pIn = o.purification.inputMl; const pOut = o.purification.outputMl;
  const dl = o.deliveryLoss || {};
  return {
    setup: { completed: !!(o.setup && o.setup.completed), completedAt: o.setup && o.setup.completedAt || null },
    waterSource: o.waterSource,
    deliveryLoss: {
      allowanceLitres: mlToLitres(dl.allowanceMl), perDeliveryLitres: mlToLitres(dl.perDeliveryMl),
      allowancePercent: dl.perDeliveryMl > 0 ? percentOf(dl.allowanceMl, dl.perDeliveryMl, 2) : 0,
      enforced: dl.perDeliveryMl > 0, requireReasonWhenExceeded: dl.requireReasonWhenExceeded !== false,
    },
    purification: {
      inputLitres: mlToLitres(pIn), outputLitres: mlToLitres(pOut),
      yieldPercent: percentOf(pOut, pIn, 2), lossPercent: percentOf(pIn - pOut, pIn, 2),
      maxVariancePercent: o.purification.maxVariancePercent, costPerBatch: fromCents(o.purification.costPerBatchCents),
    },
    tanks: { readingTolerancePercent: o.tanks.readingTolerancePercent },
    costing: { method: o.costing.method },
    qualityControl: { required: o.qualityControl.required, maxRejectPercent: o.qualityControl.maxRejectPercent, requireTestBeforeRelease: o.qualityControl.requireTestBeforeRelease !== false },
    materials: { approvalThreshold: fromCents((o.materials && o.materials.approvalThresholdCents) || 0) },
    bottleSizes: (o.bottleSizes || []).map((b) => ({ key: b.key, label: b.label, volumeLitres: mlToLitres(b.volumeMl), volumeMl: b.volumeMl, cartonSize: b.cartonSize, active: b.active !== false })),
    updatedAt: o.updatedAt,
  };
}

module.exports = { qualityDto, tankState, tankDto, movementDto, receiptDto, adjustmentDto, readingDto, transferDto, batchDto, settingsDto };

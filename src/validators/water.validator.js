const { z } = require('zod');
const { objectId } = require('./common');
const { toCents } = require('../utils/money');
const { litresToMl, isWholeMl } = require('../utils/waterUnits');
const C = require('../constants/water');

// ---- primitives -------------------------------------------------------------------------------------------------------------
const litres = z.coerce.number().positive('Must be more than zero').max(C.MAX_LITRES).refine(isWholeMl, 'Use at most 3 decimal places').transform(litresToMl);
const litresOrZero = z.coerce.number().min(0).max(C.MAX_LITRES).refine(isWholeMl, 'Use at most 3 decimal places').transform(litresToMl);
const signedLitres = z.coerce.number().min(-C.MAX_LITRES).max(C.MAX_LITRES).refine(isWholeMl, 'Use at most 3 decimal places')
  .refine((n) => n !== 0, 'The change cannot be zero').transform(litresToMl);
const money = z.coerce.number().min(0).max(1_000_000_000).transform(toCents);
const text = (max) => z.string().trim().max(max);
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const pageQ = { page: z.coerce.number().int().min(1).optional().default(1), limit: z.coerce.number().int().min(1).max(200).optional().default(50) };
const emptyToUndef = (v) => (v === '' ? undefined : v);

const idParam = z.object({ id: objectId });

// ---- settings / setup -------------------------------------------------------------------------------------------------------
const bottleSize = z.object({
  key: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{1,30}$/, 'Use letters, numbers and underscores'),
  label: text(40).min(1),
  volumeMl: z.coerce.number().int().min(1).max(100000),
  cartonSize: z.coerce.number().int().min(1).max(1000).optional().default(1),
  active: z.boolean().optional().default(true),
});

const settingsBody = z.object({
  waterSource: z.enum(C.WATER_SOURCES).optional(),
  deliveryLoss: z.object({
    allowanceLitres: litresOrZero.optional(), perDeliveryLitres: litresOrZero.optional(), requireReasonWhenExceeded: z.boolean().optional(),
  }).optional().transform((v) => v && ({
    ...(v.allowanceLitres !== undefined && { allowanceMl: v.allowanceLitres }),
    ...(v.perDeliveryLitres !== undefined && { perDeliveryMl: v.perDeliveryLitres }),
    ...(v.requireReasonWhenExceeded !== undefined && { requireReasonWhenExceeded: v.requireReasonWhenExceeded }),
  })),
  purification: z.object({
    inputLitres: litres.optional(), outputLitres: litres.optional(), maxVariancePercent: z.coerce.number().min(0).max(100).optional(), costPerBatch: money.optional(),
  }).optional().transform((v) => v && ({
    ...(v.inputLitres !== undefined && { inputMl: v.inputLitres }),
    ...(v.outputLitres !== undefined && { outputMl: v.outputLitres }),
    ...(v.maxVariancePercent !== undefined && { maxVariancePercent: v.maxVariancePercent }),
    ...(v.costPerBatch !== undefined && { costPerBatchCents: v.costPerBatch }),
  })),
  tanks: z.object({ readingTolerancePercent: z.coerce.number().min(0).max(20) }).partial().optional(),
  costing: z.object({ method: z.enum(C.COSTING_METHODS) }).partial().optional(),
  qualityControl: z.object({ required: z.boolean(), maxRejectPercent: z.coerce.number().min(0).max(100), requireTestBeforeRelease: z.boolean() }).partial().optional(),
  materials: z.object({ approvalThreshold: money }).partial().optional().transform((v) => v && (v.approvalThreshold !== undefined ? { approvalThresholdCents: v.approvalThreshold } : {})),
  bottleSizes: z.array(bottleSize).min(1).max(20).optional().refine((a) => !a || new Set(a.map((b) => b.key)).size === a.length, 'Each bottle size needs a different key'),
}).strict();

const tankFields = {
  name: text(80).min(2),
  code: z.preprocess(emptyToUndef, text(20).toUpperCase().regex(/^[A-Z0-9_-]+$/, 'Use letters, numbers, - or _').optional()),
  kind: z.enum(C.TANK_KINDS),
  capacityLitres: litres,
  openingLitres: litresOrZero.optional().default(0),
  openingCost: money.optional().default(0),
  location: text(120).optional(), notes: text(400).optional(),
  lowWarnLitres: litresOrZero.optional(), criticalLitres: litresOrZero.optional(),
  nearFullPercent: z.coerce.number().min(50).max(100).optional(),
};
const mapTank = (t) => ({
  branchId: t.branchId, name: t.name, code: t.code, kind: t.kind, capacityMl: t.capacityLitres, openingMl: t.openingLitres, openingValueCents: t.openingCost,
  location: t.location, notes: t.notes, lowWarnMl: t.lowWarnLitres, criticalMl: t.criticalLitres, nearFullPercent: t.nearFullPercent,
});
const tankCreate = z.object({ branchId: objectId, ...tankFields }).strict().transform(mapTank);

const setupBody = z.object({
  branchId: objectId,
  settings: settingsBody.optional(),
  tanks: z.array(z.object({ branchId: objectId.optional(), ...tankFields }).strict().transform(mapTank)).min(2).max(20),
}).strict();

const tankUpdate = z.object({
  name: text(80).min(2), location: text(120), notes: text(400), capacityLitres: litres,
  lowWarnLitres: litresOrZero, criticalLitres: litresOrZero, nearFullPercent: z.coerce.number().min(50).max(100), status: z.enum(['active', 'inactive']),
}).partial().strict().refine((o) => Object.keys(o).length > 0, 'Nothing to update').transform((t) => ({
  ...(t.name !== undefined && { name: t.name }), ...(t.location !== undefined && { location: t.location }), ...(t.notes !== undefined && { notes: t.notes }),
  ...(t.capacityLitres !== undefined && { capacityMl: t.capacityLitres }), ...(t.lowWarnLitres !== undefined && { lowWarnMl: t.lowWarnLitres }),
  ...(t.criticalLitres !== undefined && { criticalMl: t.criticalLitres }), ...(t.nearFullPercent !== undefined && { nearFullPercent: t.nearFullPercent }),
  ...(t.status !== undefined && { status: t.status }),
}));

const tanksQuery = z.object({ branchId: objectId.optional(), kind: z.enum(C.TANK_KINDS).optional(), status: z.enum(['active', 'inactive', 'all']).optional() });

// ---- receiving --------------------------------------------------------------------------------------------------------------
const attachment = z.object({ url: z.string().trim().url().max(600).refine((u) => /^https:\/\//i.test(u), 'Use an https link'), name: text(120).optional() });
const receiptBody = z.object({
  tankId: objectId,
  supplierId: objectId.optional(), supplierName: text(120).optional(),
  invoiceNo: z.preprocess(emptyToUndef, text(60).optional()),
  deliveredAt: z.coerce.date().optional(),
  deliveredLitres: litres,
  deliveryLossLitres: litresOrZero.optional().default(0),
  lossReason: text(300).optional(),
  purchaseCost: money.optional().default(0),
  transportCost: money.optional().default(0),
  notes: text(500).optional(),
  attachments: z.array(attachment).max(5).optional(),
}).strict().transform((b) => ({
  tankId: b.tankId, supplierId: b.supplierId, supplierName: b.supplierName, invoiceNo: b.invoiceNo, deliveredAt: b.deliveredAt,
  deliveredMl: b.deliveredLitres, deliveryLossMl: b.deliveryLossLitres, lossReason: b.lossReason || undefined,
  purchaseCostCents: b.purchaseCost, transportCostCents: b.transportCost, notes: b.notes, attachments: b.attachments,
}));
const receiptReverseBody = z.object({ reason: text(300).min(5, 'Give the reason (at least 5 characters)') }).strict();
const receiptsQuery = z.object({
  branchId: objectId.optional(), tankId: objectId.optional(), supplierId: objectId.optional(), status: z.enum(C.RECEIPT_STATUSES).optional(),
  from: z.coerce.date().optional(), to: z.coerce.date().optional(), search: text(60).optional(), ...pageQ,
});

// ---- movements, adjustments, transfers, readings ----------------------------------------------------------------------------
const movementsQuery = z.object({
  branchId: objectId.optional(), tankId: objectId.optional(), type: z.enum(C.MOVEMENT_TYPES).optional(),
  from: z.coerce.date().optional(), to: z.coerce.date().optional(), ...pageQ,
});
const adjustBody = z.object({
  deltaLitres: signedLitres, category: z.enum(C.ADJUSTMENT_CATEGORIES).optional().default('OTHER'), reason: text(300).min(5, 'Give the reason (at least 5 characters)'),
}).strict().transform((b) => ({ deltaMl: b.deltaLitres, category: b.category, reason: b.reason }));
const transferBody = z.object({ fromTankId: objectId, toTankId: objectId, litres, note: text(300).optional() }).strict()
  .transform((b) => ({ fromTankId: b.fromTankId, toTankId: b.toTankId, quantityMl: b.litres, note: b.note }));
const transfersQuery = z.object({ branchId: objectId.optional(), ...pageQ });
const readingBody = z.object({ measuredLitres: litresOrZero, note: text(300).optional() }).strict().transform((b) => ({ measuredMl: b.measuredLitres, note: b.note }));
const readingsQuery = z.object({ branchId: objectId.optional(), tankId: objectId.optional(), status: z.enum(C.READING_STATUSES).optional(), ...pageQ });
const resolveBody = z.object({ action: z.enum(['ADJUST', 'DISMISS']), note: text(300).optional() }).strict()
  .refine((b) => b.action === 'ADJUST' || (b.note && b.note.length >= 5), { message: 'Explain why the variance is being dismissed (at least 5 characters)', path: ['note'] });

// ---- purification & reports -------------------------------------------------------------------------------------------------
const consumable = z.object({ name: text(80).min(1), quantity: z.coerce.number().min(0).max(1_000_000), unit: z.enum(C.CONSUMABLE_UNITS).optional().default('piece'), cost: money.optional().default(0) }).strict();
const purificationBody = z.object({
  fromTankId: objectId, toTankId: objectId,
  inputLitres: litres, actualOutputLitres: litres,
  lineId: objectId.optional(),                         // the purification line (machine); required once the branch has active lines
  processCost: money.optional(),                       // processing cost; omitted -> the "cost per batch" from settings / the line. Send 0 to override.
  electricityCost: money.optional(),                   // electricity used by this run
  consumables: z.array(consumable).max(30).optional(), // filters, chemicals, etc. used (name, quantity, cost)
  purifiedAt: z.coerce.date().optional(),
  varianceReason: text(300).optional(), notes: text(500).optional(),
}).strict().transform((b) => ({
  fromTankId: b.fromTankId, toTankId: b.toTankId, inputMl: b.inputLitres, actualOutputMl: b.actualOutputLitres, lineId: b.lineId,
  processCostCents: b.processCost, electricityCostCents: b.electricityCost,
  consumables: b.consumables && b.consumables.map((c) => ({ name: c.name, quantity: c.quantity, unit: c.unit, costCents: c.cost })),
  purifiedAt: b.purifiedAt, varianceReason: b.varianceReason || undefined, notes: b.notes || undefined,
}));
const purificationPreviewQuery = z.object({ fromTankId: objectId, toTankId: objectId.optional(), lineId: objectId.optional(), inputLitres: litres })
  .transform((q) => ({ fromTankId: q.fromTankId, toTankId: q.toTankId, lineId: q.lineId, inputMl: q.inputLitres }));
const purificationsQuery = z.object({
  branchId: objectId.optional(), fromTankId: objectId.optional(), toTankId: objectId.optional(), status: z.enum(C.BATCH_STATUSES).optional(),
  abnormal: z.preprocess((v) => v === true || v === 'true' || v === '1', z.boolean()).optional().default(false),
  lineId: objectId.optional(), quality: z.enum(C.QC_APPROVAL_STATUSES).optional(),
  from: z.coerce.date().optional(), to: z.coerce.date().optional(), search: text(60).optional(), ...pageQ,
});
// ---- phase 4: purification lines + quality release
const lineYield = z.object({
  inputLitres: litres.optional(), outputLitres: litres.optional(), maxVariancePercent: z.coerce.number().min(0).max(100).optional(), costPerBatch: money.optional(),
}).strict().transform((y) => ({
  ...(y.inputLitres !== undefined && { inputMl: y.inputLitres }), ...(y.outputLitres !== undefined && { outputMl: y.outputLitres }),
  ...(y.maxVariancePercent !== undefined && { maxVariancePercent: y.maxVariancePercent }), ...(y.costPerBatch !== undefined && { costPerBatchCents: y.costPerBatch }),
}));
const lineCreate = z.object({
  branchId: objectId, name: text(80).min(2),
  code: z.preprocess(emptyToUndef, text(20).toUpperCase().regex(/^[A-Z0-9_-]+$/, 'Use letters, numbers, - or _').optional()),
  notes: text(400).optional(), yield: lineYield.optional(),
}).strict();
const lineUpdate = z.object({
  name: text(80).min(2), notes: text(400), status: z.enum(C.LINE_STATUSES), yield: lineYield.nullable(),   // null = go back to the business-wide yield
}).partial().strict().refine((o) => Object.keys(o).length > 0, 'Nothing to update');
const linesQuery = z.object({ branchId: objectId.optional(), status: z.enum(['active', 'inactive', 'all']).optional() });
const qualityTestBody = z.object({
  ref: text(60).min(2, 'Enter the test reference'), result: z.enum(['PASSED', 'FAILED']),
  testedAt: z.coerce.date().optional(), notes: text(300).optional(),
}).strict();
const releaseBody = z.object({ note: text(300).optional() }).strict();
const lineReportQuery = z.object({
  period: z.enum(C.PERIODS).optional().default('month'),
  from: ymd.optional(), to: ymd.optional(), branchId: objectId.optional(),
}).refine((q) => q.period !== 'custom' || (q.from && q.to), { message: 'Choose a start and end date for a custom range', path: ['from'] });

const reportQuery = z.object({
  period: z.enum(C.PERIODS).optional().default('month'),
  from: ymd.optional(), to: ymd.optional(), branchId: objectId.optional(),
}).refine((q) => q.period !== 'custom' || (q.from && q.to), { message: 'Choose a start and end date for a custom range', path: ['from'] });

// ---- dashboard --------------------------------------------------------------------------------------------------------------
const dashboardQuery = z.object({
  period: z.enum(C.PERIODS).optional().default('today'),
  from: ymd.optional(), to: ymd.optional(), branchId: objectId.optional(),
  compare: z.preprocess((v) => v === true || v === 'true' || v === '1', z.boolean()).optional().default(false),
}).refine((q) => q.period !== 'custom' || (q.from && q.to), { message: 'Choose a start and end date for a custom range', path: ['from'] });

module.exports = {
  idParam, settingsBody, setupBody, tankCreate, tankUpdate, tanksQuery, receiptBody, receiptReverseBody, receiptsQuery,
  movementsQuery, adjustBody, transferBody, transfersQuery, readingBody, readingsQuery, resolveBody, dashboardQuery,
  purificationBody, purificationPreviewQuery, purificationsQuery, reportQuery,
  lineCreate, lineUpdate, linesQuery, qualityTestBody, releaseBody, lineReportQuery,
};

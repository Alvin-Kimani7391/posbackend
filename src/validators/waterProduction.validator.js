const { z } = require('zod');
const { objectId } = require('./common');
const { toCents } = require('../utils/money');
const { qtyToM, isWholeM } = require('../utils/waterMaterialUnits');
const { litresToMl, isWholeMl } = require('../utils/waterUnits');
const { BATCH_STATUSES, MAX_UNITS } = require('../constants/waterProduction');

const units = z.coerce.number().int().min(1).max(MAX_UNITS);
const units0 = z.coerce.number().int().min(0).max(MAX_UNITS);
const qty = z.coerce.number().positive().max(10_000_000).refine(isWholeM, 'Use at most 3 decimal places').transform(qtyToM);
const qty0 = z.coerce.number().min(0).max(10_000_000).refine(isWholeM, 'Use at most 3 decimal places').transform(qtyToM);
const litres = z.coerce.number().positive().max(10_000_000).refine(isWholeMl, 'Use at most 3 decimal places').transform(litresToMl);
const money = z.coerce.number().min(0).max(1_000_000_000).transform(toCents);
const text = (max) => z.string().trim().max(max);
const pageQ = { page: z.coerce.number().int().min(1).optional().default(1), limit: z.coerce.number().int().min(1).max(200).optional().default(50) };

const createBody = z.object({
  productId: objectId, plannedUnits: units, tankId: objectId, operatorId: objectId.optional(), supervisorId: objectId.optional(),
  line: text(60).optional(), plannedDate: z.coerce.date().optional(), notes: text(400).optional(),
}).strict();

const recordBody = z.object({
  startedUnits: units,
  waterUsedLitres: litres.optional(),
  materials: z.array(z.object({ materialId: objectId, used: qty, recovered: qty0.optional().default(0) }).strict()).max(40).optional()
    .refine((a) => !a || new Set(a.map((m) => m.materialId)).size === a.length, 'List each material once'),
  directCosts: z.array(z.object({ name: text(60).min(1), amount: money }).strict()).max(20).optional(),
  notes: text(400).optional(),
}).strict().transform((b) => ({
  startedUnits: b.startedUnits, waterMl: b.waterUsedLitres, notes: b.notes,
  materials: b.materials && b.materials.map((m) => ({ materialId: m.materialId, usedM: m.used, recoveredM: m.recovered })),
  directCosts: b.directCosts && b.directCosts.map((d) => ({ name: d.name, amountCents: d.amount })),
}));

const inspectBody = z.object({
  acceptedUnits: units0, rejectedUnits: units0,
  rejectReasons: z.array(z.object({ reason: text(120).min(2), units: units }).strict()).max(20).optional(),
  checklist: z.array(z.object({ item: text(120).min(1), passed: z.boolean(), note: text(200).optional() }).strict()).max(30).optional(),
  note: text(400).optional(),
}).strict();

const reasonBody = z.object({ reason: text(300).min(5, 'Give the reason (at least 5 characters)') }).strict();
const listQuery = z.object({
  branchId: objectId.optional(), status: z.enum(BATCH_STATUSES).optional(), productId: objectId.optional(),
  from: z.coerce.date().optional(), to: z.coerce.date().optional(), search: text(60).optional(), ...pageQ,
});
module.exports = { createBody, recordBody, inspectBody, reasonBody, listQuery };

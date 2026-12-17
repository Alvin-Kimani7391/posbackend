const { z } = require('zod');
const { objectId } = require('./common');
const { LOCATIONS, DOC_KINDS, DOC_STATUSES, FINISHED_MOVEMENT_TYPES, ADJUST_CATEGORIES, MAX_UNITS } = require('../constants/waterFinished');
const { PERIODS } = require('../constants/water');

const units = z.coerce.number().int().min(1).max(MAX_UNITS);
const units0 = z.coerce.number().int().min(0).max(MAX_UNITS);
const text = (max) => z.string().trim().max(max);
const reason = text(300).min(5, 'Give a reason (at least 5 characters)');
const loc = z.enum(LOCATIONS);
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const pageQ = { page: z.coerce.number().int().min(1).optional().default(1), limit: z.coerce.number().int().min(1).max(200).optional().default(50) };
const bool = z.preprocess((v) => v === true || v === 'true' || v === '1', z.boolean());
// ask for stock as units, cartons, or both (5 cartons + 10 loose); the carton size comes from the product's own configuration
const qtyFields = { units: units0.optional(), cartons: units0.optional(), cartonId: objectId.optional() };
const needQty = (b) => (b.units || 0) + (b.cartons || 0) > 0;
const QTY_MSG = { message: 'Enter at least one unit or carton', path: ['units'] };

const receiveBody = z.object({ batchId: objectId, units: units.optional(), location: loc.optional(), expiryDate: z.coerce.date().optional(), note: text(300).optional() }).strict();
const transferBody = z.object({ productId: objectId, fromLocation: loc, toLocation: loc, ...qtyFields, reason: text(300).optional() }).strict().refine(needQty, QTY_MSG);
const adjustBody = z.object({ productId: objectId, location: loc, category: z.enum(Object.keys(ADJUST_CATEGORIES)), units, lotId: objectId.optional(), reason }).strict();
const countBody = z.object({ productId: objectId, location: loc, countedUnits: units0, note: text(300).optional() }).strict();
const resolveBody = z.object({ action: z.enum(['ADJUST', 'DISMISS']), reason }).strict();
const reasonBody = z.object({ reason }).strict();
const availabilityQuery = z.object({ productId: objectId, location: loc.optional(), ...qtyFields }).refine(needQty, QTY_MSG);
const stockQuery = z.object({ branchId: objectId.optional(), productId: objectId.optional(), expiringWithinDays: z.coerce.number().int().min(1).max(365).optional(), includeInactive: bool.optional().default(false) });
const movementsQuery = z.object({ branchId: objectId.optional(), productId: objectId.optional(), batchId: objectId.optional(), location: loc.optional(), type: z.enum(FINISHED_MOVEMENT_TYPES).optional(), from: z.coerce.date().optional(), to: z.coerce.date().optional(), ...pageQ });
const docsQuery = z.object({ branchId: objectId.optional(), productId: objectId.optional(), batchId: objectId.optional(), kind: z.enum(DOC_KINDS).optional(), status: z.enum(DOC_STATUSES).optional(), from: z.coerce.date().optional(), to: z.coerce.date().optional(), ...pageQ });
const valuationQuery = z.object({ period: z.enum(PERIODS).optional().default('month'), from: ymd.optional(), to: ymd.optional(), branchId: objectId.optional() })
  .refine((q) => q.period !== 'custom' || (q.from && q.to), { message: 'Choose a start and end date for a custom range', path: ['from'] });

module.exports = { receiveBody, transferBody, adjustBody, countBody, resolveBody, reasonBody, availabilityQuery, stockQuery, movementsQuery, docsQuery, valuationQuery };

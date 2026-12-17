const { z } = require('zod');
const { objectId } = require('./common');
const { toCents } = require('../utils/money');
const { qtyToM, isWholeM } = require('../utils/waterMaterialUnits');
const C = require('../constants/waterMaterials');

const MAX_QTY = 100_000_000;
const qty = z.coerce.number().positive('Must be more than zero').max(MAX_QTY).refine(isWholeM, 'Use at most 3 decimal places').transform(qtyToM);
const qtyOrZero = z.coerce.number().min(0).max(MAX_QTY).refine(isWholeM, 'Use at most 3 decimal places').transform(qtyToM);
const money = z.coerce.number().min(0).max(1_000_000_000).transform(toCents);
const moneyPos = z.coerce.number().positive('Must be more than zero').max(1_000_000_000).transform(toCents);
const text = (max) => z.string().trim().max(max);
const unit = z.string().trim().toLowerCase().min(1).max(20);
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const date = z.coerce.date();
const pageQ = { page: z.coerce.number().int().min(1).optional().default(1), limit: z.coerce.number().int().min(1).max(200).optional().default(50) };
const boolQ = z.enum(['true', 'false']).transform((v) => v === 'true');

// ---- categories
const categoryCreate = z.object({ name: text(60).min(1), key: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{1,40}$/).optional(), examples: text(120).optional() }).strict();
const categoryUpdate = z.object({ name: text(60).min(1), examples: text(120), status: z.enum(['active', 'inactive']) }).partial().strict();
const categoriesQuery = z.object({ status: z.enum(['active', 'inactive']).optional() });

// ---- materials
const materialCreate = z.object({
  branchId: objectId, name: text(120).min(1), sku: z.string().trim().toUpperCase().min(1).max(40).optional(), categoryId: objectId,
  stockUnit: unit, purchaseUnit: unit.optional(),
  conversionFactor: qty.optional(),                               // stock units in ONE purchase unit (carton of 1000 pieces -> 1000)
  openingQty: qtyOrZero.optional().default(0), openingCost: money.optional().default(0),   // openingCost = TOTAL value of the opening stock
  minQty: qtyOrZero.optional(), reorderQty: qtyOrZero.optional(), preferredSupplierId: objectId.optional(), notes: text(400).optional(),
}).strict().refine((m) => m.purchaseUnit || m.conversionFactor === undefined || m.conversionFactor === 1000, { message: 'Say which purchase unit the conversion factor is for', path: ['purchaseUnit'] })
  .transform((m) => ({
    branchId: m.branchId, name: m.name, sku: m.sku, categoryId: m.categoryId, stockUnit: m.stockUnit, purchaseUnit: m.purchaseUnit,
    conversionM: m.conversionFactor, openingQtyM: m.openingQty, openingValueCents: m.openingCost, minQtyM: m.minQty, reorderQtyM: m.reorderQty,
    preferredSupplierId: m.preferredSupplierId, notes: m.notes,
  }));
const materialUpdate = z.object({
  name: text(120).min(1), sku: z.string().trim().toUpperCase().min(1).max(40), categoryId: objectId, stockUnit: unit, purchaseUnit: unit, conversionFactor: qty,
  minQty: qtyOrZero, reorderQty: qtyOrZero, preferredSupplierId: objectId.nullable(), notes: text(400), status: z.enum(['active', 'inactive']),
}).partial().strict().transform((m) => {
  const { conversionFactor, minQty, reorderQty, ...rest } = m;
  return { ...rest, ...(conversionFactor !== undefined && { conversionM: conversionFactor }), ...(minQty !== undefined && { minQtyM: minQty }), ...(reorderQty !== undefined && { reorderQtyM: reorderQty }) };
});
const materialsQuery = z.object({
  branchId: objectId.optional(), categoryId: objectId.optional(), supplierId: objectId.optional(), status: z.enum(['active', 'inactive']).optional(),
  stockState: z.enum(['OK', 'LOW', 'OUT_OF_STOCK', 'LOW_OR_OUT']).optional(), search: text(60).optional(), ...pageQ,
});
const materialMovementsQuery = z.object({
  materialId: objectId.optional(), branchId: objectId.optional(), type: z.enum(C.MATERIAL_MOVEMENT_TYPES).optional(), from: date.optional(), to: date.optional(), ...pageQ,
});

const adjustBody = z.object({
  category: z.enum(C.MATERIAL_ADJUST_CATEGORIES), quantity: qty, direction: z.enum(['IN', 'OUT']).optional(),
  reason: text(300).min(5, 'Give a reason (at least 5 characters)'), cost: money.optional(), reference: text(60).optional(),
}).strict().superRefine((b, ctx) => {
  if (b.category === 'COUNT_CORRECTION' && !b.direction) ctx.addIssue({ code: 'custom', path: ['direction'], message: 'Say whether the count correction adds (IN) or removes (OUT) stock' });
}).transform((b) => ({ category: b.category, quantityM: b.quantity, direction: b.direction, reason: b.reason, valueCents: b.cost, reference: b.reference }));

const availabilityBody = z.object({
  branchId: objectId, items: z.array(z.object({ materialId: objectId, quantity: qty }).strict()).min(1).max(100),
}).strict().transform((b) => ({ branchId: b.branchId, items: b.items.map((i) => ({ materialId: i.materialId, quantityM: i.quantity })) }));
const alertsQuery = z.object({ branchId: objectId.optional() });

// ---- purchases
const purchaseLine = z.object({ materialId: objectId, quantity: qty, unitCost: money }).strict();   // quantity in PURCHASE units, unitCost per purchase unit
const paymentInput = z.object({
  amount: moneyPos, method: z.enum(C.PAYMENT_METHODS), reference: text(60).optional(), paidAt: date.optional(),
}).strict().transform((p) => ({ amountCents: p.amount, method: p.method, reference: p.reference, paidAt: p.paidAt }));
const purchaseCreate = z.object({
  branchId: objectId, supplierId: objectId.optional(), supplierName: text(120).optional(), invoiceNo: text(60).optional(), orderedAt: date.optional(), expectedAt: date.optional(),
  lines: z.array(purchaseLine).min(1).max(100), transportCost: money.optional().default(0), otherCharges: money.optional().default(0),
  submitForApproval: z.boolean().optional(), payment: paymentInput.optional(), notes: text(500).optional(),
}).strict().transform((b) => ({
  branchId: b.branchId, supplierId: b.supplierId, supplierName: b.supplierName, invoiceNo: b.invoiceNo, orderedAt: b.orderedAt, expectedAt: b.expectedAt,
  lines: b.lines.map((l) => ({ materialId: l.materialId, quantityM: l.quantity, unitCostCents: l.unitCost })),
  transportCents: b.transportCost, otherChargesCents: b.otherCharges, submitForApproval: b.submitForApproval, payment: b.payment, notes: b.notes,
}));
const purchasesQuery = z.object({
  branchId: objectId.optional(), supplierId: objectId.optional(), status: z.enum(C.PURCHASE_STATUSES).optional(), outstanding: boolQ.optional(),
  from: date.optional(), to: date.optional(), search: text(60).optional(), ...pageQ,
});
const approveBody = z.object({ approve: z.boolean(), note: text(300).optional() }).strict()
  .refine((b) => b.approve || (b.note && b.note.length >= 5), { message: 'Give a reason for rejecting (at least 5 characters)', path: ['note'] });
const cancelBody = z.object({ reason: text(300).min(5, 'Give a reason (at least 5 characters)') }).strict();
const receiveBody = z.object({
  lines: z.array(z.object({ lineId: objectId, quantity: qty }).strict()).min(1).max(100), receivedAt: date.optional(), deliveryNote: text(60).optional(), notes: text(300).optional(),
}).strict().transform((b) => ({ ...b, lines: b.lines.map((l) => ({ lineId: l.lineId, quantityM: l.quantity })) }));
const reverseReceiptBody = z.object({ receiptNo: text(30).min(1), reason: text(300).min(5, 'Give a reason (at least 5 characters)') }).strict();
const balancesQuery = z.object({ branchId: objectId.optional() });

// ---- reports
const reportQuery = z.object({
  period: z.enum(['today', 'yesterday', 'week', 'month', 'custom']).optional().default('month'), from: ymd.optional(), to: ymd.optional(), branchId: objectId.optional(), categoryId: objectId.optional(),
}).refine((q) => q.period !== 'custom' || (q.from && q.to), { message: 'Choose a start and end date for a custom range', path: ['from'] });

module.exports = {
  categoryCreate, categoryUpdate, categoriesQuery, materialCreate, materialUpdate, materialsQuery, materialMovementsQuery, adjustBody, availabilityBody, alertsQuery,
  purchaseCreate, purchasesQuery, approveBody, cancelBody, receiveBody, reverseReceiptBody, paymentInput, balancesQuery, reportQuery,
};

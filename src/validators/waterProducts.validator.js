const { z } = require('zod');
const { objectId } = require('./common');
const { toCents } = require('../utils/money');
const { qtyToM, isWholeM } = require('../utils/waterMaterialUnits');
const { litresToMl, isWholeMl } = require('../utils/waterUnits');
const C = require('../constants/waterProducts');

const qty = z.coerce.number().positive().max(100_000).refine(isWholeM, 'Use at most 3 decimal places').transform(qtyToM);
const litres = z.coerce.number().positive().max(10_000).refine(isWholeMl, 'Use at most 3 decimal places').transform(litresToMl);
const money = z.coerce.number().min(0).max(1_000_000_000).transform(toCents);
const text = (max) => z.string().trim().max(max);
const date = z.coerce.date();
const pageQ = { page: z.coerce.number().int().min(1).optional().default(1), limit: z.coerce.number().int().min(1).max(200).optional().default(50) };

const cartonIn = z.object({ name: text(40).min(1), quantity: z.coerce.number().int().min(1).max(1000), isDefault: z.boolean().optional(), active: z.boolean().optional() }).strict();
const productFields = {
  name: text(120).min(1), sku: z.string().trim().toUpperCase().min(1).max(40), barcode: text(40).min(1), volumeLitres: litres, packagingType: z.enum(C.PACKAGING_TYPES),
  sellingPrice: money, wholesalePrice: money, standardCost: money, reorderLevel: z.coerce.number().int().min(0).max(10_000_000),
  qualityRequirements: z.array(text(120).min(1)).max(20), cartons: z.array(cartonIn).max(10), status: z.enum(C.PRODUCT_STATUSES),
};
const mapProduct = (p) => {
  const o = {};
  for (const k of ['name', 'sku', 'barcode', 'packagingType', 'reorderLevel', 'qualityRequirements', 'cartons', 'status']) if (p[k] !== undefined) o[k] = p[k];
  if (p.branchId) o.branchId = p.branchId;
  if (p.volumeLitres !== undefined) o.volumeMl = p.volumeLitres;
  if (p.sellingPrice !== undefined) o.sellingPriceCents = p.sellingPrice;
  if (p.wholesalePrice !== undefined) o.wholesalePriceCents = p.wholesalePrice;
  if (p.standardCost !== undefined) o.standardCostCents = p.standardCost;
  return o;
};
const productCreate = z.object({ branchId: objectId, ...productFields, sku: productFields.sku.optional(), barcode: productFields.barcode.optional(), volumeLitres: litres, name: productFields.name,
  packagingType: productFields.packagingType.optional(), sellingPrice: money.optional(), wholesalePrice: money.optional(), standardCost: money.optional(), reorderLevel: productFields.reorderLevel.optional(),
  qualityRequirements: productFields.qualityRequirements.optional(), cartons: productFields.cartons.optional(), status: productFields.status.optional() }).strict()
  .refine((p) => p.wholesalePrice === undefined || p.sellingPrice === undefined || p.wholesalePrice <= p.sellingPrice, { message: 'The wholesale price cannot be higher than the selling price', path: ['wholesalePrice'] })
  .transform(mapProduct);
const productUpdate = z.object(productFields).partial().strict().transform(mapProduct);
const productsQuery = z.object({ branchId: objectId.optional(), status: z.enum(C.PRODUCT_STATUSES).optional(), packagingType: z.enum(C.PACKAGING_TYPES).optional(), search: text(60).optional(), ...pageQ });

const lineIn = z.object({ materialId: objectId, quantity: qty }).strict();
const overheadIn = z.object({ name: text(60).min(1), amount: money }).strict();
const mapRecipe = (r) => {
  const o = {};
  if (r.waterPerUnitLitres !== undefined) o.waterPerUnitMl = r.waterPerUnitLitres;
  if (r.lines) o.lines = r.lines.map((l) => ({ materialId: l.materialId, quantityM: l.quantity }));
  if (r.overheads) o.overheads = r.overheads.map((x) => ({ name: x.name, amountCents: x.amount }));
  for (const k of ['wastagePercent', 'notes', 'effectiveFrom', 'copyFromVersion', 'copyFromCurrent']) if (r[k] !== undefined) o[k] = r[k];
  return o;
};
const recipeFields = {
  waterPerUnitLitres: litres, lines: z.array(lineIn).max(40), overheads: z.array(overheadIn).max(20), wastagePercent: z.coerce.number().min(0).max(50), notes: text(400), effectiveFrom: date,
};
const recipeCreate = z.object({ ...recipeFields, copyFromVersion: z.coerce.number().int().min(1).optional(), copyFromCurrent: z.boolean().optional() }).partial().strict().transform(mapRecipe);
const recipeUpdate = z.object(recipeFields).partial().strict().transform(mapRecipe);
const recipeParams = z.object({ id: objectId, recipeId: objectId });

const estimateQuery = z.object({
  quantities: z.string().regex(/^\d+(,\d+){0,9}$/, 'Use a comma-separated list of whole numbers, e.g. 100,500,1000').optional()
    .transform((s) => (s ? s.split(',').map(Number).filter((n) => n > 0 && n <= 1_000_000) : undefined)),
  version: z.coerce.number().int().min(1).optional(),
  waterCostPerLitre: z.coerce.number().min(0).max(100000).optional().transform((v) => (v === undefined ? undefined : toCents(v))),
}).transform((q) => ({ quantities: q.quantities, version: q.version, waterCostPerLitreCents: q.waterCostPerLitre }));
const compareQuery = z.object({ a: z.coerce.number().int().min(1), b: z.coerce.number().int().min(1) });

module.exports = { productCreate, productUpdate, productsQuery, recipeCreate, recipeUpdate, recipeParams, estimateQuery, compareQuery };

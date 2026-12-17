/** Bottled-water products, carton configurations, versioned recipes (bill of materials) and cost estimates. Tenant + branch scoped. */
const mongoose = require('mongoose');
const WaterProduct = require('../../models/WaterProduct');
const ProductRecipe = require('../../models/ProductRecipe');
const WaterMaterial = require('../../models/WaterMaterial');
const Branch = require('../../models/Branch');
const { nextSequence, pad } = require('../../models/Counter');
const ApiError = require('../../utils/ApiError');
const withTx = require('../../utils/withTx');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { fromCents } = require('../../utils/money');
const { mToQty } = require('../../utils/waterMaterialUnits');
const { mlToLitres } = require('../../utils/waterUnits');
const { audit } = require('./ledger.service');
const { branchScope, paged, pageOut } = require('./tank.service');
const costing = require('./costing.service');
const { DEFAULT_ESTIMATE_QUANTITIES } = require('../../constants/waterProducts');

const rx = (s) => new RegExp(String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
const idOf = (v) => (v && v._id ? v._id : v) || null;

function productDto(p) {
  const cartons = (p.cartons || []).map((c) => ({ id: c._id, name: c.name, quantity: c.quantity, isDefault: !!c.isDefault, active: c.active !== false }));
  return {
    id: p._id, branchId: idOf(p.branchId), name: p.name, sku: p.sku, barcode: p.barcode || '', volumeLitres: mlToLitres(p.volumeMl), packagingType: p.packagingType,
    sellingPrice: fromCents(p.sellingPriceCents), wholesalePrice: fromCents(p.wholesalePriceCents), standardCost: fromCents(p.standardCostCents || 0), reorderLevel: p.reorderLevel,
    qualityRequirements: p.qualityRequirements || [], cartons, defaultCartonSize: (cartons.find((c) => c.isDefault && c.active) || cartons.find((c) => c.active) || {}).quantity || null,
    currentRecipeId: p.currentRecipeId || null, hasActiveRecipe: !!p.currentRecipeId, status: p.status, createdAt: p.createdAt, updatedAt: p.updatedAt,
  };
}
function recipeDto(r) {
  return {
    id: r._id, productId: idOf(r.productId), version: r.version, status: r.status, effectiveFrom: r.effectiveFrom || null, waterPerUnitLitres: mlToLitres(r.waterPerUnitMl),
    lines: r.lines.map((l) => ({ id: l._id, materialId: l.materialId, name: l.name, sku: l.sku, stockUnit: l.stockUnit, quantityPerUnit: mToQty(l.quantityM) })),
    overheads: r.overheads.map((o) => ({ id: o._id, name: o.name, amountPerUnit: fromCents(o.amountCents) })), wastagePercent: r.wastagePercent, notes: r.notes || '',
    costSnapshot: r.costSnapshot || null, activatedAt: r.activatedAt || null, archivedAt: r.archivedAt || null, createdAt: r.createdAt,
  };
}

function normaliseCartons(cartons) {
  if (!cartons) return undefined;
  const list = cartons.map((c) => ({ ...c }));
  const active = list.filter((c) => c.active !== false);
  if (new Set(active.map((c) => c.quantity)).size !== active.length) throw ApiError.badRequest('Two active carton sizes have the same quantity', 'DUPLICATE_CARTON');
  const defaults = active.filter((c) => c.isDefault);
  if (defaults.length > 1) throw ApiError.badRequest('Only one carton size can be the default', 'MULTIPLE_DEFAULT_CARTONS');
  if (!defaults.length && active.length) active[0].isDefault = true;
  return list;
}
async function load(businessId, user, id, session) {
  const p = await WaterProduct.findOne({ _id: id, businessId }).session(session || null);
  if (!p) throw ApiError.notFound('Product not found', 'PRODUCT_NOT_FOUND');
  assertBranchAccess(user, p.branchId);
  return p;
}

async function createProduct(businessId, user, input) {
  assertBranchAccess(user, input.branchId);
  if (!(await Branch.exists({ _id: input.branchId, businessId }))) throw ApiError.badRequest('Branch not found', 'BRANCH_NOT_FOUND');
  const sku = input.sku || `WP-${pad(await nextSequence(businessId, 'water:productSku'), 5)}`;
  try {
    const p = await WaterProduct.create({ ...input, businessId, sku, cartons: normaliseCartons(input.cartons) || [], createdBy: user._id });
    await audit(businessId, user, 'water.product.create', 'WaterProduct', p._id, { name: p.name, sku: p.sku }, null, p.branchId);
    return productDto(p);
  } catch (e) { if (e.code === 11000) throw ApiError.conflict('A product with this code or barcode already exists', 'DUPLICATE_PRODUCT'); throw e; }
}
async function updateProduct(businessId, user, id, input) {
  const p = await load(businessId, user, id);
  const before = { sellingPrice: fromCents(p.sellingPriceCents), status: p.status };
  if (input.cartons) input.cartons = normaliseCartons(input.cartons);
  Object.assign(p, input, { updatedBy: user._id });
  try { await p.save(); } catch (e) { if (e.code === 11000) throw ApiError.conflict('A product with this code or barcode already exists', 'DUPLICATE_PRODUCT'); throw e; }
  await audit(businessId, user, 'water.product.update', 'WaterProduct', p._id, input, before, p.branchId);
  return productDto(p);
}
async function getProduct(businessId, user, id) {
  const p = await load(businessId, user, id);
  const recipes = await ProductRecipe.find({ businessId, productId: p._id }).sort({ version: -1 }).lean();
  return { product: productDto(p), recipes: recipes.map(recipeDto) };
}
async function listProducts(businessId, user, q) {
  const filter = { businessId, ...branchScope(user, q.branchId) };
  filter.status = q.status || { $ne: 'archived' };
  if (q.packagingType) filter.packagingType = q.packagingType;
  if (q.search) { const r = rx(q.search); filter.$or = [{ name: r }, { sku: r }, { barcode: r }]; }
  const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([WaterProduct.find(filter).sort({ volumeMl: 1, name: 1 }).skip(skip).limit(limit).lean(), WaterProduct.countDocuments(filter)]);
  return pageOut(items.map(productDto), total, page, limit);
}

// ---- recipes ------------------------------------------------------------------------------------------------------------------------
async function resolveLines(businessId, branchId, lines) {
  const ids = lines.map((l) => String(l.materialId));
  if (new Set(ids).size !== ids.length) throw ApiError.badRequest('Each material can appear only once in a recipe', 'DUPLICATE_LINE');
  const mats = await WaterMaterial.find({ _id: { $in: ids }, businessId, branchId }).lean(); const by = new Map(mats.map((m) => [String(m._id), m]));
  return lines.map((l) => {
    const m = by.get(String(l.materialId));
    if (!m) throw ApiError.badRequest('A material in the recipe was not found in this branch', 'MATERIAL_NOT_FOUND');
    if (m.status !== 'active') throw ApiError.badRequest(`Material "${m.name}" is inactive`, 'MATERIAL_INACTIVE');
    return { materialId: m._id, name: m.name, sku: m.sku, stockUnit: m.stockUnit, quantityM: l.quantityM };
  });
}
async function createRecipe(businessId, user, productId, input) {
  const product = await load(businessId, user, productId);
  let base = null;
  if (input.copyFromVersion || (input.copyFromVersion === undefined && input.copyFromCurrent)) {
    base = input.copyFromVersion ? await ProductRecipe.findOne({ businessId, productId: product._id, version: input.copyFromVersion }).lean()
      : (product.currentRecipeId && await ProductRecipe.findById(product.currentRecipeId).lean());
    if (!base) throw ApiError.badRequest('The version to copy was not found', 'RECIPE_NOT_FOUND');
  }
  const lines = await resolveLines(businessId, product.branchId, input.lines || (base ? base.lines.map((l) => ({ materialId: l.materialId, quantityM: l.quantityM })) : []));
  const out = await withTx(async (session) => {
    if (await ProductRecipe.exists({ businessId, productId: product._id, status: 'DRAFT' }).session(session)) throw ApiError.conflict('This product already has a draft recipe. Finish or discard it first.', 'DRAFT_EXISTS');
    const last = await ProductRecipe.findOne({ businessId, productId: product._id }).sort({ version: -1 }).select('version').session(session).lean();
    const [r] = await ProductRecipe.create([{
      businessId, branchId: product.branchId, productId: product._id, version: (last ? last.version : 0) + 1, status: 'DRAFT',
      waterPerUnitMl: input.waterPerUnitMl || (base && base.waterPerUnitMl) || product.volumeMl, lines,
      overheads: input.overheads || (base ? base.overheads.map((o) => ({ name: o.name, amountCents: o.amountCents })) : []),
      wastagePercent: input.wastagePercent !== undefined ? input.wastagePercent : (base ? base.wastagePercent : 0), notes: input.notes, effectiveFrom: input.effectiveFrom, createdBy: user._id,
    }], { session });
    return r;
  });
  await audit(businessId, user, 'water.recipe.create', 'ProductRecipe', out._id, { product: product.name, version: out.version }, null, product.branchId);
  return recipeDto(out);
}
async function updateRecipe(businessId, user, productId, recipeId, input) {
  const product = await load(businessId, user, productId);
  const r = await ProductRecipe.findOne({ _id: recipeId, businessId, productId: product._id });
  if (!r) throw ApiError.notFound('Recipe not found', 'RECIPE_NOT_FOUND');
  if (r.status !== 'DRAFT') throw ApiError.conflict('Only a draft recipe can be edited. Create a new version to change an active recipe.', 'RECIPE_LOCKED');
  if (input.lines) r.lines = await resolveLines(businessId, product.branchId, input.lines);
  for (const k of ['waterPerUnitMl', 'overheads', 'wastagePercent', 'notes', 'effectiveFrom']) if (input[k] !== undefined) r[k] = input[k];
  await r.save();
  await audit(businessId, user, 'water.recipe.update', 'ProductRecipe', r._id, { version: r.version }, null, product.branchId);
  return recipeDto(r);
}
async function discardRecipe(businessId, user, productId, recipeId) {
  const product = await load(businessId, user, productId);
  const r = await ProductRecipe.deleteOne({ _id: recipeId, businessId, productId: product._id, status: 'DRAFT' });
  if (r.deletedCount !== 1) throw ApiError.conflict('Only a draft recipe can be discarded', 'RECIPE_LOCKED');
  await audit(businessId, user, 'water.recipe.discard', 'ProductRecipe', recipeId, {}, null, product.branchId);
  return { discarded: true };
}
async function activateRecipe(businessId, user, productId, recipeId) {
  const out = await withTx(async (session) => {
    const product = await load(businessId, user, productId, session);
    const r = await ProductRecipe.findOne({ _id: recipeId, businessId, productId: product._id }).session(session);
    if (!r) throw ApiError.notFound('Recipe not found', 'RECIPE_NOT_FOUND');
    if (r.status !== 'DRAFT') throw ApiError.conflict('Only a draft recipe can be activated', 'NOT_A_DRAFT');
    if (!r.lines.length) throw ApiError.badRequest('A recipe needs at least one material (bottle, cap ...)', 'EMPTY_RECIPE');
    const ctx = await costing.context(businessId, product.branchId, [r]);
    const est = await costing.estimate(businessId, product, r, 1, ctx);
    await ProductRecipe.updateMany({ businessId, productId: product._id, status: 'ACTIVE' }, { $set: { status: 'ARCHIVED', archivedAt: new Date() } }, { session });
    r.status = 'ACTIVE'; r.activatedAt = new Date(); r.activatedBy = user._id; r.effectiveFrom = r.effectiveFrom || new Date();
    r.costSnapshot = { at: new Date(), perUnit: est.cost.perUnit, water: est.cost.waterPerUnit, packaging: est.cost.packagingPerUnit, direct: est.cost.directPerUnit, warnings: est.warnings.map((w) => w.code) };
    await r.save({ session });
    product.currentRecipeId = r._id; await product.save({ session });
    return { r, product };
  });
  await audit(businessId, user, 'water.recipe.activate', 'ProductRecipe', out.r._id, { product: out.product.name, version: out.r.version, unitCost: out.r.costSnapshot.perUnit }, null, out.product.branchId);
  return recipeDto(out.r);
}

async function pickRecipe(businessId, product, version) {
  const r = version ? await ProductRecipe.findOne({ businessId, productId: product._id, version }) : (product.currentRecipeId ? await ProductRecipe.findById(product.currentRecipeId) : null);
  if (!r) throw ApiError.notFound(version ? 'Recipe version not found' : 'This product has no active recipe yet', 'RECIPE_NOT_FOUND');
  return r;
}
/** Estimate for one or more quantities. withCosts=false (storekeeper / operator) returns requirements and availability only. */
async function estimate(businessId, user, productId, q, withCosts) {
  const product = await load(businessId, user, productId);
  const r = await pickRecipe(businessId, product, q.version);
  const ctx = await costing.context(businessId, product.branchId, [r], q.waterCostPerLitreCents);
  const quantities = q.quantities && q.quantities.length ? q.quantities : DEFAULT_ESTIMATE_QUANTITIES;
  const rows = [];
  for (const n of quantities) {
    const e = await costing.estimate(businessId, product, r, n, ctx);
    if (!withCosts) { delete e.cost; delete e.margin; delete e.standardCost; e.requirements.materials.forEach((m) => { delete m.unitCost; delete m.cost; delete m.priceSource; }); }
    rows.push(e);
  }
  return { product: { id: product._id, name: product.name, sku: product.sku }, recipe: { id: r._id, version: r.version, status: r.status }, waterPricePerLitre: withCosts && ctx.water.centsPerLitre !== null ? Math.round(ctx.water.centsPerLitre) / 100 : undefined, estimates: rows };
}
/** Compare two recipe versions at TODAY's prices, next to what each cost when it was activated. */
async function compare(businessId, user, productId, a, b) {
  const product = await load(businessId, user, productId);
  const [ra, rb] = await Promise.all([pickRecipe(businessId, product, a), pickRecipe(businessId, product, b)]);
  const ctx = await costing.context(businessId, product.branchId, [ra, rb]);
  const [ea, eb] = await Promise.all([costing.estimate(businessId, product, ra, 1, ctx), costing.estimate(businessId, product, rb, 1, ctx)]);
  const diff = Math.round((eb.cost.perUnit - ea.cost.perUnit) * 100) / 100;
  const side = (r, e) => ({ version: r.version, status: r.status, costNow: e.cost, atActivation: r.costSnapshot || null });
  return { a: side(ra, ea), b: side(rb, eb), perUnitDifference: diff, percentChange: ea.cost.perUnit > 0 ? Math.round(diff / ea.cost.perUnit * 1000) / 10 : null };
}
module.exports = { createProduct, updateProduct, getProduct, listProducts, createRecipe, updateRecipe, discardRecipe, activateRecipe, estimate, compare, productDto, recipeDto };

/**
 * Raw materials: categories, material registry, stock ledger, adjustments / damages / supplier returns, availability checks and stock alerts.
 * Stock only changes through materialLedger.postMaterialMovement. Everything is tenant + branch scoped.
 */
const mongoose = require('mongoose');
const WaterMaterial = require('../../models/WaterMaterial');
const MaterialCategory = require('../../models/MaterialCategory');
const MaterialMovement = require('../../models/MaterialMovement');
const Supplier = require('../../models/Supplier');
const Branch = require('../../models/Branch');
const { nextSequence, pad } = require('../../models/Counter');
const ApiError = require('../../utils/ApiError');
const withTx = require('../../utils/withTx');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { DEFAULT_MATERIAL_CATEGORIES } = require('../../constants/waterMaterials');
const { toCents } = require('../../utils/money');
const { postMaterialMovement, fmtQ } = require('./materialLedger.service');
const { audit } = require('./ledger.service');
const { branchScope, paged, pageOut } = require('./tank.service');
const dto = require('./materialDto');
const { mToQty } = require('../../utils/waterMaterialUnits');

const rx = (s) => new RegExp(String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

// ---- categories (the defaults are created on first use; the business may add, rename or retire its own) ----------------------------
async function ensureCategories(businessId) {
  if (await MaterialCategory.exists({ businessId })) return;
  try {
    await MaterialCategory.insertMany(DEFAULT_MATERIAL_CATEGORIES.map((c) => ({ businessId, ...c })), { ordered: false });
  } catch (e) { if (e.code !== 11000 && !(e.writeErrors || []).every((w) => w.code === 11000)) throw e; }
}
async function listCategories(businessId, q = {}) {
  await ensureCategories(businessId);
  const filter = { businessId }; if (q.status) filter.status = q.status;
  return (await MaterialCategory.find(filter).sort({ name: 1 }).lean()).map(dto.categoryDto);
}
async function createCategory(businessId, user, input) {
  await ensureCategories(businessId);
  const key = input.key || input.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
  try {
    const c = await MaterialCategory.create({ businessId, key, name: input.name, examples: input.examples, createdBy: user._id });
    await audit(businessId, user, 'water.materialCategory.create', 'MaterialCategory', c._id, { name: c.name });
    return dto.categoryDto(c);
  } catch (e) { if (e.code === 11000) throw ApiError.conflict('A category with this name already exists', 'DUPLICATE_CATEGORY'); throw e; }
}
async function updateCategory(businessId, user, id, input) {
  const c = await MaterialCategory.findOne({ _id: id, businessId });
  if (!c) throw ApiError.notFound('Category not found', 'CATEGORY_NOT_FOUND');
  Object.assign(c, input); await c.save();
  await audit(businessId, user, 'water.materialCategory.update', 'MaterialCategory', c._id, input);
  return dto.categoryDto(c);
}

// ---- materials -----------------------------------------------------------------------------------------------------------------
async function loadMaterial(businessId, user, id, session) {
  const m = await WaterMaterial.findOne({ _id: id, businessId }).session(session || null);
  if (!m) throw ApiError.notFound('Material not found', 'MATERIAL_NOT_FOUND');
  assertBranchAccess(user, m.branchId);
  return m;
}
async function checkRefs(businessId, input) {
  if (input.categoryId && !(await MaterialCategory.exists({ _id: input.categoryId, businessId, status: 'active' }))) throw ApiError.badRequest('Category not found or inactive', 'CATEGORY_NOT_FOUND');
  if (input.preferredSupplierId && !(await Supplier.exists({ _id: input.preferredSupplierId, businessId }))) throw ApiError.badRequest('Supplier not found', 'SUPPLIER_NOT_FOUND');
}
async function createMaterial(businessId, user, input) {
  await ensureCategories(businessId);
  assertBranchAccess(user, input.branchId);
  if (!(await Branch.exists({ _id: input.branchId, businessId }))) throw ApiError.badRequest('Branch not found', 'BRANCH_NOT_FOUND');
  await checkRefs(businessId, input);
  let sku = input.sku;
  if (!sku) sku = `MAT-${pad(await nextSequence(businessId, 'water:materialSku'), 5)}`;
  let out;
  try {
    out = await withTx(async (session) => {
      const [m] = await WaterMaterial.create([{
        businessId, branchId: input.branchId, name: input.name, sku, categoryId: input.categoryId, stockUnit: input.stockUnit, purchaseUnit: input.purchaseUnit || input.stockUnit,
        conversionM: input.conversionM || 1000, minQtyM: input.minQtyM || 0, reorderQtyM: input.reorderQtyM || 0, preferredSupplierId: input.preferredSupplierId, notes: input.notes, createdBy: user._id,
      }], { session });
      if (input.openingQtyM > 0) {
        await postMaterialMovement({
          businessId, materialId: m._id, type: 'OPENING', quantityM: input.openingQtyM, valueCents: input.openingValueCents || 0,
          source: { type: 'WaterMaterial', id: m._id, ref: m.sku }, reason: 'Opening stock', userId: user._id,
        }, session);
      }
      return m;
    });
  } catch (e) { if (e.code === 11000) throw ApiError.conflict('A material with this code already exists in this branch', 'DUPLICATE_SKU'); throw e; }
  await audit(businessId, user, 'water.material.create', 'WaterMaterial', out._id, { name: out.name, sku: out.sku, openingQty: mToQty(input.openingQtyM || 0) }, null, out.branchId);
  return getMaterial(businessId, user, out._id);
}
async function getMaterial(businessId, user, id) {
  const m = await WaterMaterial.findOne({ _id: id, businessId }).populate('categoryId', 'name').populate('preferredSupplierId', 'name').lean();
  if (!m) throw ApiError.notFound('Material not found', 'MATERIAL_NOT_FOUND');
  assertBranchAccess(user, m.branchId);
  return dto.materialDto(m);
}
async function updateMaterial(businessId, user, id, input) {
  const m = await loadMaterial(businessId, user, id);
  await checkRefs(businessId, input);
  // Changing how a purchase unit converts would silently re-value history only if stock moved with the old factor; it is safe for NEW purchases
  // (purchases snapshot the factor), so it is allowed, and the stock unit itself can never change once stock has moved.
  if (input.stockUnit && input.stockUnit !== m.stockUnit && await MaterialMovement.exists({ businessId, materialId: m._id })) {
    throw ApiError.conflict('The stock unit cannot change once the material has stock movements. Create a new material instead.', 'STOCK_UNIT_LOCKED');
  }
  if (input.status === 'inactive' && m.currentQtyM > 0) throw ApiError.conflict('This material still has stock. Use it up or write it off before making it inactive.', 'MATERIAL_HAS_STOCK');
  const before = { name: m.name, minQty: mToQty(m.minQtyM), status: m.status };
  Object.assign(m, input, { updatedBy: user._id });
  try { await m.save(); } catch (e) { if (e.code === 11000) throw ApiError.conflict('A material with this code already exists in this branch', 'DUPLICATE_SKU'); throw e; }
  await audit(businessId, user, 'water.material.update', 'WaterMaterial', m._id, input, before, m.branchId);
  return getMaterial(businessId, user, m._id);
}
async function listMaterials(businessId, user, q) {
  const filter = { businessId, ...branchScope(user, q.branchId) };
  if (q.categoryId) filter.categoryId = new mongoose.Types.ObjectId(String(q.categoryId));
  if (q.status) filter.status = q.status;
  if (q.supplierId) filter.preferredSupplierId = new mongoose.Types.ObjectId(String(q.supplierId));
  if (q.search) { const r = rx(q.search); filter.$or = [{ name: r }, { sku: r }]; }
  if (q.stockState === 'OUT_OF_STOCK') filter.currentQtyM = 0;
  if (q.stockState === 'LOW') filter.$expr = { $and: [{ $gt: ['$currentQtyM', 0] }, { $gt: ['$minQtyM', 0] }, { $lte: ['$currentQtyM', '$minQtyM'] }] };
  if (q.stockState === 'LOW_OR_OUT') filter.$expr = { $or: [{ $lte: ['$currentQtyM', 0] }, { $and: [{ $gt: ['$minQtyM', 0] }, { $lte: ['$currentQtyM', '$minQtyM'] }] }] };
  const { page, limit, skip } = paged(q);
  const [items, total, agg] = await Promise.all([
    WaterMaterial.find(filter).sort({ name: 1 }).skip(skip).limit(limit).populate('categoryId', 'name').populate('preferredSupplierId', 'name').lean(),
    WaterMaterial.countDocuments(filter),
    WaterMaterial.aggregate([{ $match: filter }, { $group: { _id: null, value: { $sum: '$valueCents' } } }]),
  ]);
  const out = pageOut(items.map(dto.materialDto), total, page, limit);
  out.totalStockValue = ((agg[0] && agg[0].value) || 0) / 100;
  return out;
}
async function listMovements(businessId, user, q) {
  const filter = { businessId };
  if (q.materialId) { const m = await loadMaterial(businessId, user, q.materialId); filter.materialId = m._id; } else Object.assign(filter, branchScope(user, q.branchId));
  if (q.type) filter.type = q.type;
  if (q.from || q.to) { filter.occurredAt = {}; if (q.from) filter.occurredAt.$gte = q.from; if (q.to) filter.occurredAt.$lt = q.to; }
  const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([
    MaterialMovement.find(filter).sort({ occurredAt: -1, _id: -1 }).skip(skip).limit(limit).populate('materialId', 'name sku').populate('createdBy', 'name').lean(),
    MaterialMovement.countDocuments(filter),
  ]);
  return pageOut(items.map(dto.materialMovementDto), total, page, limit);
}

// ---- manual stock changes: damage, expiry, supplier return, customer return, count correction, other issue -------------------------
const ADJ_TYPE = { DAMAGE: 'DAMAGE', EXPIRED: 'EXPIRED', SUPPLIER_RETURN: 'SUPPLIER_RETURN', OTHER_ISSUE: 'OTHER_ISSUE', CUSTOMER_RETURN: 'RETURN_IN' };
async function adjust(businessId, user, id, { category, quantityM, direction, reason, valueCents, reference }) {
  const out = await withTx(async (session) => {
    const m = await loadMaterial(businessId, user, id, session);
    let type; let value = null;
    if (category === 'COUNT_CORRECTION') type = direction === 'IN' ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT';
    else type = ADJ_TYPE[category];
    if (type === 'RETURN_IN') value = valueCents != null ? valueCents : Math.round(m.valueCents * quantityM / Math.max(m.currentQtyM, 1)); // returns come back at the cost the user states, else at average cost
    if (['ADJUSTMENT_IN'].includes(type) && valueCents != null) value = valueCents;
    const seq = await nextSequence(businessId, 'water:materialAdj', session);
    const refNo = `MA-${pad(seq, 6)}`;
    const srcId = new mongoose.Types.ObjectId();
    const r = await postMaterialMovement({
      businessId, materialId: m._id, type, quantityM, valueCents: value, source: { type: 'MaterialAdjustment', id: srcId, ref: reference ? `${refNo} / ${reference}` : refNo },
      reason: `${category}: ${reason}`, userId: user._id,
    }, session);
    return { r, refNo, before: m.currentQtyM, branchId: m.branchId, m };
  });
  await audit(businessId, user, 'water.material.adjust', 'WaterMaterial', out.m._id,
    { refNo: out.refNo, category, quantity: mToQty(quantityM), newQty: mToQty(out.r.material.currentQtyM), reason }, { qty: mToQty(out.before) }, out.branchId);
  const material = await getMaterial(businessId, user, id);
  return { material, movement: dto.materialMovementDto(out.r.movement) };
}

// ---- availability check (production uses this in phase 7; the UI uses it to warn before a batch starts) --------------------------------
async function checkAvailability(businessId, user, { branchId, items }) {
  assertBranchAccess(user, branchId);
  const ids = items.map((i) => i.materialId);
  const mats = await WaterMaterial.find({ _id: { $in: ids }, businessId, branchId }).lean();
  const byId = new Map(mats.map((m) => [String(m._id), m]));
  const need = new Map();
  for (const i of items) need.set(String(i.materialId), (need.get(String(i.materialId)) || 0) + i.quantityM);
  const rows = [];
  for (const [id, qM] of need) {
    const m = byId.get(id);
    if (!m) { rows.push({ materialId: id, name: null, ok: false, problem: 'NOT_FOUND', required: mToQty(qM), available: 0, shortfall: mToQty(qM) }); continue; }
    const short = Math.max(0, qM - m.currentQtyM);
    const problem = m.status !== 'active' ? 'INACTIVE' : short > 0 ? 'INSUFFICIENT' : null;
    rows.push({
      materialId: m._id, name: m.name, sku: m.sku, stockUnit: m.stockUnit, ok: !problem, problem, required: mToQty(qM), available: mToQty(m.currentQtyM), shortfall: mToQty(short),
      message: problem === 'INSUFFICIENT' ? `Need ${fmtQ(qM, m.stockUnit)} of ${m.name} but only ${fmtQ(m.currentQtyM, m.stockUnit)} in stock (short by ${fmtQ(short, m.stockUnit)}).` : problem === 'INACTIVE' ? `${m.name} is inactive.` : null,
    });
  }
  return { ok: rows.every((r) => r.ok), items: rows, shortages: rows.filter((r) => !r.ok) };
}

/** Low / out-of-stock warnings with a suggested order quantity (in stock units and in purchase units). */
async function alerts(businessId, user, q) {
  const filter = { businessId, status: 'active', ...branchScope(user, q.branchId) };
  filter.$expr = { $or: [{ $lte: ['$currentQtyM', 0] }, { $and: [{ $gt: ['$minQtyM', 0] }, { $lte: ['$currentQtyM', '$minQtyM'] }] }] };
  const mats = await WaterMaterial.find(filter).sort({ currentQtyM: 1, name: 1 }).limit(200).populate('categoryId', 'name').populate('preferredSupplierId', 'name').lean();
  const rows = mats.map((m) => {
    const d = dto.materialDto(m);
    const purchaseQty = m.conversionM > 0 ? Math.ceil((d.suggestedOrderQty * 1000) / m.conversionM * 1000) / 1000 : null;
    return { ...d, suggestedOrderPurchaseQty: purchaseQty };
  });
  return { outOfStock: rows.filter((r) => r.stockState === 'OUT_OF_STOCK'), low: rows.filter((r) => r.stockState === 'LOW'), total: rows.length };
}

module.exports = {
  ensureCategories, listCategories, createCategory, updateCategory, loadMaterial, createMaterial, getMaterial, updateMaterial, listMaterials,
  listMovements, adjust, checkAvailability, alerts, toCents,
};

/**
 * Bottling (production) batches.
 * Stock changes happen in exactly ONE step - record(): purified water leaves the chosen tank and materials leave stock, all in one transaction
 * through the two ledgers (so a failure rolls everything back). Inspection then splits the units into accepted / rejected and fixes the cost.
 * Rejected units are never silently dropped: their cost stays in the batch (normal rejects are absorbed by accepted units; rejects above the
 * configured limit are reported as an abnormal loss and kept OUT of the product cost).
 */
const mongoose = require('mongoose');
const ProductionBatch = require('../../models/ProductionBatch');
const WaterProduct = require('../../models/WaterProduct');
const ProductRecipe = require('../../models/ProductRecipe');
const WaterTank = require('../../models/WaterTank');
const WaterMaterial = require('../../models/WaterMaterial');
const User = require('../../models/User');
const ApiError = require('../../utils/ApiError');
const withTx = require('../../utils/withTx');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { userHasPermission } = require('../../utils/permissionResolver');
const { fromCents, toCents } = require('../../utils/money');
const { mToQty } = require('../../utils/waterMaterialUnits');
const { mlToLitres } = require('../../utils/waterUnits');
const { postMovement, nextNo, audit } = require('./ledger.service');
const { postMaterialMovement } = require('./materialLedger.service');
const { branchScope, paged, pageOut } = require('./tank.service');
const settingsSvc = require('./settings.service');
const costing = require('./costing.service');
const { CANCELLABLE } = require('../../constants/waterProduction');

const idOf = (v) => (v && v._id ? v._id : v) || null;
const source = (b) => ({ type: 'ProductionBatch', id: b._id, ref: b.batchNo });
const conflictState = (b, want) => ApiError.conflict(`This batch is ${b ? b.status : 'not found'}; it must be ${want} for this step.`, 'INVALID_STATE');
const pct = (a, b) => (b > 0 ? Math.round(a / b * 1000) / 10 : 0);

// ---------- output shape ----------
function batchDto(b, withCosts) {
  const o = b.toObject ? b.toObject() : b;
  const c = o.consumption; const i = o.inspection; const r = o.result;
  const plannedWaterL = mlToLitres(o.planned.waterMl);
  const out = {
    id: o._id, batchNo: o.batchNo, status: o.status, branchId: idOf(o.branchId),
    product: { id: idOf(o.productId), name: o.productName, sku: o.sku, volumeLitres: mlToLitres(o.volumeMl) },
    recipeVersion: o.recipeVersion, tank: { id: idOf(o.tankId), name: o.tankName }, line: o.line || '',
    operator: o.operatorId ? { id: o.operatorId, name: o.operatorName } : null, supervisor: o.supervisorId ? { id: o.supervisorId, name: o.supervisorName } : null,
    plannedUnits: o.plannedUnits, plannedDate: o.plannedDate || null, notes: o.notes || '', qualityRequirements: o.qualityRequirements || [],
    planned: { waterLitres: plannedWaterL, materials: o.planned.materials.map((m) => ({ materialId: m.materialId, name: m.name, sku: m.sku, stockUnit: m.stockUnit, quantity: mToQty(m.quantityM) })) },
    approvedAt: o.approvedAt || null, startedAt: o.startedAt || null, stockTransferredUnits: o.stockTransferredUnits || 0,
    consumption: c ? {
      startedUnits: c.startedUnits, waterLitres: mlToLitres(c.waterMl), waterVarianceLitres: Math.round((c.waterMl - Math.round(o.recipe.waterPerUnitMl * c.startedUnits)) ) / 1000,
      materials: c.materials.map((m) => ({ materialId: m.materialId, name: m.name, sku: m.sku, stockUnit: m.stockUnit, used: mToQty(m.usedM), recovered: mToQty(m.recoveredM), net: mToQty(m.netM), unplanned: !!m.unplanned })),
      directCosts: c.directCosts.map((d) => ({ name: d.name, amount: fromCents(d.amountCents) })), notes: c.notes || '', recordedAt: c.recordedAt,
    } : null,
    inspection: i ? {
      acceptedUnits: i.acceptedUnits, rejectedUnits: i.rejectedUnits, normalRejectUnits: i.normalRejectUnits, abnormalRejectUnits: i.abnormalRejectUnits,
      rejectRatePercent: pct(i.rejectedUnits, c ? c.startedUnits : 0), rejectReasons: i.rejectReasons, checklist: i.checklist, note: i.note || '', at: i.at,
    } : null,
    awaitingTransferUnits: o.status === 'COMPLETED' && i ? Math.max(0, i.acceptedUnits - (o.stockTransferredUnits || 0)) : 0,
    cancellation: o.cancellation || null, reversal: o.reversal || null, createdAt: o.createdAt,
  };
  if (withCosts) {
    out.planned.estimatedCost = fromCents(o.planned.estimatedCostCents);
    if (c) {
      out.consumption.waterCost = fromCents(c.waterCostCents); out.consumption.materialCost = fromCents(c.materialCostCents); out.consumption.directCost = fromCents(c.directCostCents); out.consumption.totalCost = fromCents(c.totalCostCents);
      c.materials.forEach((m, k) => { out.consumption.materials[k].cost = fromCents(m.costCents); });
    }
    if (r) out.result = { totalCost: fromCents(r.totalCostCents), abnormalLoss: fromCents(r.abnormalLossCents), productCost: fromCents(r.productCostCents), costPerAcceptedUnit: fromCents(r.costPerAcceptedUnitCents), costPerStartedUnit: fromCents(r.costPerStartedUnitCents) };
    if (r && c) out.costVsEstimate = { estimated: fromCents(o.planned.estimatedCostCents), actual: fromCents(c.totalCostCents) };
  }
  return out;
}
const dtoFor = (user, b) => batchDto(b, userHasPermission(user, 'water.costs.view'));

async function load(businessId, user, id, session) {
  const b = await ProductionBatch.findOne({ _id: id, businessId }).session(session || null);
  if (!b) throw ApiError.notFound('Production batch not found', 'BATCH_NOT_FOUND');
  assertBranchAccess(user, b.branchId);
  return b;
}
async function personName(businessId, id, label) {
  if (!id) return null;
  const u = await User.findOne({ _id: id, businessId, status: 'active' }).select('name').lean();
  if (!u) throw ApiError.badRequest(`${label} not found`, 'USER_NOT_FOUND');
  return u;
}

/** Everything the planned batch needs, checked against the batch's own tank (released water only) and the materials. Throws 409 listing exactly what is missing. */
async function assertAvailable(businessId, b, session) {
  const missing = [];
  const tank = await WaterTank.findOne({ _id: b.tankId, businessId }).session(session || null).lean();
  if (!tank || tank.status !== 'active') throw ApiError.conflict('The purified-water tank for this batch is no longer available', 'TANK_INACTIVE');
  const free = tank.currentMl - (tank.heldMl || 0);
  if (b.planned.waterMl > free) missing.push({ type: 'WATER', name: tank.name, message: `Need ${mlToLitres(b.planned.waterMl)} L of released purified water in "${tank.name}" but only ${mlToLitres(free)} L is available (short by ${mlToLitres(b.planned.waterMl - free)} L).` });
  for (const m of b.planned.materials) {
    const doc = await WaterMaterial.findOne({ _id: m.materialId, businessId }).session(session || null).lean();
    const have = doc && doc.status === 'active' ? doc.currentQtyM : 0;
    if (m.quantityM > have) missing.push({ type: 'MATERIAL', name: m.name, message: `Need ${mToQty(m.quantityM)} ${m.stockUnit} of ${m.name} but only ${mToQty(have)} in stock (short by ${mToQty(m.quantityM - have)}).` });
  }
  if (missing.length) throw new ApiError(409, `Cannot produce yet: ${missing.map((x) => x.message).join(' ')}`, 'INSUFFICIENT_RESOURCES', missing);
}

// ---------- create ----------
async function create(businessId, user, input) {
  const product = await WaterProduct.findOne({ _id: input.productId, businessId });
  if (!product) throw ApiError.notFound('Product not found', 'PRODUCT_NOT_FOUND');
  assertBranchAccess(user, product.branchId);
  if (product.status !== 'active') throw ApiError.conflict('This product is not active', 'PRODUCT_INACTIVE');
  const recipe = product.currentRecipeId ? await ProductRecipe.findOne({ _id: product.currentRecipeId, businessId, status: 'ACTIVE' }) : null;
  if (!recipe) throw ApiError.conflict('This product has no active recipe. Activate a recipe first.', 'NO_ACTIVE_RECIPE');
  const tank = await WaterTank.findOne({ _id: input.tankId, businessId });
  if (!tank || tank.kind !== 'PURIFIED') throw ApiError.badRequest('Choose a purified-water tank', 'NOT_A_PURIFIED_TANK');
  if (String(tank.branchId) !== String(product.branchId)) throw ApiError.badRequest('The tank and the product belong to different branches', 'DIFFERENT_BRANCH');
  if (tank.status !== 'active') throw ApiError.conflict(`Tank "${tank.name}" is inactive`, 'TANK_INACTIVE');
  const operator = (await personName(businessId, input.operatorId, 'Operator')) || { _id: user._id, name: user.name };
  const supervisor = await personName(businessId, input.supervisorId, 'Supervisor');

  const units = input.plannedUnits; const w = recipe.wastagePercent || 0;
  const ctx = await costing.context(businessId, product.branchId, [recipe]);
  const est = await costing.estimate(businessId, product, recipe, units, ctx);

  const out = await withTx(async (session) => {
    const batchNo = await nextNo(businessId, 'PB', 'productionBatch', session);
    const [b] = await ProductionBatch.create([{
      businessId, branchId: product.branchId, batchNo, productId: product._id, productName: product.name, sku: product.sku, volumeMl: product.volumeMl,
      recipeId: recipe._id, recipeVersion: recipe.version, tankId: tank._id, tankName: tank.name, status: 'DRAFT', plannedUnits: units, plannedDate: input.plannedDate, line: input.line, notes: input.notes,
      operatorId: operator._id, operatorName: operator.name, supervisorId: supervisor ? supervisor._id : undefined, supervisorName: supervisor ? supervisor.name : undefined,
      qualityRequirements: product.qualityRequirements || [],
      recipe: {
        waterPerUnitMl: recipe.waterPerUnitMl, wastagePercent: w,
        lines: recipe.lines.map((l) => ({ materialId: l.materialId, name: l.name, sku: l.sku, stockUnit: l.stockUnit, quantityM: l.quantityM })),
        overheads: recipe.overheads.map((o) => ({ name: o.name, amountCents: o.amountCents })),
      },
      planned: {
        waterMl: costing.grossUp(recipe.waterPerUnitMl * units, w), estimatedCostCents: toCents(est.cost.total),
        materials: recipe.lines.map((l) => ({ materialId: l.materialId, name: l.name, sku: l.sku, stockUnit: l.stockUnit, quantityM: costing.grossUp(l.quantityM * units, w) })),
      },
      createdBy: user._id,
    }], { session });
    return b;
  });
  await audit(businessId, user, 'water.production.create', 'ProductionBatch', out._id, { batchNo: out.batchNo, units }, null, out.branchId);
  return { batch: dtoFor(user, out), availability: { canProduce: est.canProduce, shortages: est.shortages } };
}

// ---------- state steps ----------
async function approve(businessId, user, id) {
  const b = await load(businessId, user, id);
  if (b.status !== 'DRAFT') throw conflictState(b, 'DRAFT');
  await assertAvailable(businessId, b);
  const r = await ProductionBatch.findOneAndUpdate({ _id: id, businessId, status: 'DRAFT' }, { $set: { status: 'APPROVED', approvedAt: new Date(), approvedBy: user._id } }, { new: true });
  if (!r) throw conflictState(await ProductionBatch.findById(id), 'DRAFT');
  await audit(businessId, user, 'water.production.approve', 'ProductionBatch', r._id, { batchNo: r.batchNo }, null, r.branchId);
  return dtoFor(user, r);
}
async function start(businessId, user, id) {
  const b = await load(businessId, user, id);
  if (b.status !== 'APPROVED') throw conflictState(b, 'APPROVED');
  await assertAvailable(businessId, b); // stock may have been used since approval
  const r = await ProductionBatch.findOneAndUpdate({ _id: id, businessId, status: 'APPROVED' }, { $set: { status: 'IN_PROGRESS', startedAt: new Date(), startedBy: user._id } }, { new: true });
  if (!r) throw conflictState(await ProductionBatch.findById(id), 'APPROVED');
  await audit(businessId, user, 'water.production.start', 'ProductionBatch', r._id, { batchNo: r.batchNo }, null, r.branchId);
  return dtoFor(user, r);
}
async function cancel(businessId, user, id, reason) {
  const b = await load(businessId, user, id);
  const r = await ProductionBatch.findOneAndUpdate({ _id: id, businessId, status: { $in: CANCELLABLE } }, { $set: { status: 'CANCELLED', cancellation: { at: new Date(), by: user._id, reason } } }, { new: true });
  if (!r) throw ApiError.conflict(`A batch that is ${b.status} cannot be cancelled. Once consumption is recorded, reverse it instead.`, 'INVALID_STATE');
  await audit(businessId, user, 'water.production.cancel', 'ProductionBatch', r._id, { batchNo: r.batchNo, reason }, null, r.branchId);
  return dtoFor(user, r);
}

/** Record ACTUAL consumption: posts the water issue + every material consumption in one transaction. */
async function record(businessId, user, id, input) {
  const out = await withTx(async (session) => {
    const b = await ProductionBatch.findOneAndUpdate({ _id: id, businessId, status: 'IN_PROGRESS' }, { $set: { status: 'INSPECTION' } }, { new: true, session });
    if (!b) { const cur = await ProductionBatch.findOne({ _id: id, businessId }).session(session); if (!cur) throw ApiError.notFound('Production batch not found', 'BATCH_NOT_FOUND'); assertBranchAccess(user, cur.branchId); throw conflictState(cur, 'IN_PROGRESS'); }
    assertBranchAccess(user, b.branchId);
    const started = input.startedUnits;
    if (started > b.plannedUnits) throw ApiError.badRequest(`Only ${b.plannedUnits} units were planned. Create another order for the extra units.`, 'MORE_THAN_PLANNED');

    // actual materials = recipe defaults for the units started, overridden by what the operator reports; extra materials are allowed (flagged "unplanned")
    const want = new Map(b.recipe.lines.map((l) => [String(l.materialId), { materialId: l.materialId, usedM: l.quantityM * started, recoveredM: 0, planned: true }]));
    for (const m of input.materials || []) {
      const k = String(m.materialId); const cur = want.get(k);
      want.set(k, { materialId: m.materialId, usedM: m.usedM, recoveredM: m.recoveredM || 0, planned: !!cur });
    }
    const waterMl = input.waterMl != null ? input.waterMl : b.recipe.waterPerUnitMl * started;
    if (!(waterMl > 0)) throw ApiError.badRequest('Water used must be more than zero', 'INVALID_WATER');

    const water = await postMovement({ businessId, tankId: b.tankId, type: 'PRODUCTION_ISSUE', quantityMl: waterMl, source: source(b), reason: `Production ${b.batchNo}`, userId: user._id }, session);
    const mats = []; let materialCost = 0;
    for (const w of want.values()) {
      if (w.recoveredM > w.usedM) throw ApiError.badRequest('Recovered material cannot be more than the quantity used', 'INVALID_RECOVERED');
      const doc = await WaterMaterial.findOne({ _id: w.materialId, businessId }).session(session);
      if (!doc) throw ApiError.badRequest('A material in this batch was not found', 'MATERIAL_NOT_FOUND');
      if (String(doc.branchId) !== String(b.branchId)) throw ApiError.badRequest(`${doc.name} belongs to another branch`, 'DIFFERENT_BRANCH');
      const netM = w.usedM - w.recoveredM; let cost = 0; let movementId;
      if (netM > 0) {
        const mv = await postMaterialMovement({ businessId, materialId: doc._id, type: 'PRODUCTION_CONSUMPTION', quantityM: netM, source: source(b), reason: `Production ${b.batchNo}`, userId: user._id }, session);
        cost = mv.movement.valueCents; movementId = mv.movement._id;
      }
      materialCost += cost;
      mats.push({ materialId: doc._id, name: doc.name, sku: doc.sku, stockUnit: doc.stockUnit, usedM: w.usedM, recoveredM: w.recoveredM, netM, costCents: cost, movementId, unplanned: !w.planned });
    }
    const directCosts = input.directCosts ? input.directCosts : b.recipe.overheads.map((o) => ({ name: o.name, amountCents: o.amountCents * started }));
    const directCents = directCosts.reduce((a, d) => a + d.amountCents, 0);
    b.consumption = {
      startedUnits: started, waterMl, waterCostCents: water.movement.valueCents, waterMovementId: water.movement._id, materials: mats, directCosts,
      materialCostCents: materialCost, directCostCents: directCents, totalCostCents: water.movement.valueCents + materialCost + directCents,
      notes: input.notes, recordedAt: new Date(), recordedBy: user._id,
    };
    await b.save({ session });
    return b;
  });
  await audit(businessId, user, 'water.production.record', 'ProductionBatch', out._id, { batchNo: out.batchNo, startedUnits: out.consumption.startedUnits, waterLitres: mlToLitres(out.consumption.waterMl) }, null, out.branchId);
  return dtoFor(user, out);
}

/** Quality inspection: split started units into accepted / rejected and fix the cost snapshot. */
async function inspect(businessId, user, id, input) {
  const settings = await settingsSvc.getDoc(businessId);
  const out = await withTx(async (session) => {
    const b = await ProductionBatch.findOneAndUpdate({ _id: id, businessId, status: 'INSPECTION' }, { $set: { status: 'COMPLETED' } }, { new: true, session });
    if (!b) { const cur = await ProductionBatch.findOne({ _id: id, businessId }).session(session); if (!cur) throw ApiError.notFound('Production batch not found', 'BATCH_NOT_FOUND'); assertBranchAccess(user, cur.branchId); throw conflictState(cur, 'in INSPECTION'); }
    assertBranchAccess(user, b.branchId);
    const c = b.consumption; const started = c.startedUnits;
    const { acceptedUnits: acc, rejectedUnits: rej } = input;
    if (acc + rej !== started) throw ApiError.badRequest(`Accepted (${acc}) + rejected (${rej}) must equal the ${started} units started.`, 'UNITS_MISMATCH');
    const reasonUnits = (input.rejectReasons || []).reduce((a, r) => a + r.units, 0);
    if (rej > 0 && reasonUnits !== rej) throw ApiError.badRequest(`Give a reason for every rejected unit (${reasonUnits} of ${rej} explained).`, 'REJECT_REASONS_REQUIRED');
    if (rej === 0 && reasonUnits > 0) throw ApiError.badRequest('Reject reasons were given but no units were rejected', 'REJECT_REASONS_MISMATCH');

    const checklist = input.checklist || [];
    if (settings.qualityControl && settings.qualityControl.required !== false && b.qualityRequirements.length) {
      const done = new Set(checklist.map((x) => x.item.trim().toLowerCase()));
      const lacking = b.qualityRequirements.filter((q) => !done.has(q.trim().toLowerCase()));
      if (lacking.length) throw ApiError.badRequest(`Complete every quality check: ${lacking.join(', ')}.`, 'CHECKLIST_INCOMPLETE');
    }
    if (checklist.some((x) => !x.passed) && acc > 0) throw ApiError.badRequest('A quality check failed, so no units can be accepted. Reject them with a reason.', 'CHECKLIST_FAILED');

    const maxPct = settings.qualityControl ? settings.qualityControl.maxRejectPercent || 0 : 0;
    const normalReject = Math.floor(started * maxPct / 100 + 1e-9);
    const abnormal = Math.max(0, rej - normalReject);
    const total = c.totalCostCents;
    const abnormalLoss = acc === 0 ? total : Math.round(total * abnormal / started);
    const productCost = total - abnormalLoss;
    b.inspection = { acceptedUnits: acc, rejectedUnits: rej, normalRejectUnits: Math.min(rej, normalReject), abnormalRejectUnits: abnormal, rejectReasons: input.rejectReasons || [], checklist, note: input.note, at: new Date(), by: user._id };
    b.result = { totalCostCents: total, abnormalLossCents: abnormalLoss, productCostCents: productCost, costPerAcceptedUnitCents: acc > 0 ? Math.round(productCost / acc) : 0, costPerStartedUnitCents: Math.round(total / started) };
    await b.save({ session });
    return b;
  });
  await audit(businessId, user, 'water.production.inspect', 'ProductionBatch', out._id, { batchNo: out.batchNo, accepted: out.inspection.acceptedUnits, rejected: out.inspection.rejectedUnits }, null, out.branchId);
  return dtoFor(user, out);
}

/** Undo recorded consumption (water + materials return at their original cost). Not possible once accepted units were moved to finished goods. */
async function reverse(businessId, user, id, reason) {
  const out = await withTx(async (session) => {
    const b = await ProductionBatch.findOneAndUpdate(
      { _id: id, businessId, status: { $in: ['INSPECTION', 'COMPLETED'] }, stockTransferredUnits: 0 },
      { $set: { status: 'REVERSED', reversal: { at: new Date(), by: user._id, reason } } }, { new: true, session });
    if (!b) {
      const cur = await ProductionBatch.findOne({ _id: id, businessId }).session(session);
      if (!cur) throw ApiError.notFound('Production batch not found', 'BATCH_NOT_FOUND');
      assertBranchAccess(user, cur.branchId);
      if (cur.stockTransferredUnits > 0) throw ApiError.conflict('Finished units from this batch were already moved to stock. Reverse that transfer first.', 'ALREADY_TRANSFERRED');
      throw ApiError.conflict(`A batch that is ${cur.status} has no consumption to reverse.`, 'INVALID_STATE');
    }
    assertBranchAccess(user, b.branchId);
    const c = b.consumption;
    await postMovement({ businessId, tankId: b.tankId, type: 'PRODUCTION_REVERSAL', quantityMl: c.waterMl, valueCents: c.waterCostCents, reverses: c.waterMovementId, source: source(b), reason: `Reversal of ${b.batchNo}: ${reason}`, userId: user._id }, session);
    for (const m of c.materials) {
      if (m.netM > 0) await postMaterialMovement({ businessId, materialId: m.materialId, type: 'PRODUCTION_RETURN', quantityM: m.netM, valueCents: m.costCents, reverses: m.movementId, source: source(b), reason: `Reversal of ${b.batchNo}: ${reason}`, userId: user._id, allowInactive: true }, session);
    }
    return b;
  });
  await audit(businessId, user, 'water.production.reverse', 'ProductionBatch', out._id, { batchNo: out.batchNo, reason }, null, out.branchId);
  return dtoFor(user, out);
}

// ---------- reads ----------
async function list(businessId, user, q) {
  const filter = { businessId, ...branchScope(user, q.branchId) };
  if (q.status) filter.status = q.status;
  if (q.productId) filter.productId = new mongoose.Types.ObjectId(q.productId);
  if (q.from || q.to) { filter.createdAt = {}; if (q.from) filter.createdAt.$gte = q.from; if (q.to) filter.createdAt.$lt = q.to; }
  if (q.search) filter.$or = [{ batchNo: new RegExp(String(q.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }, { productName: new RegExp(String(q.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }];
  const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([ProductionBatch.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit), ProductionBatch.countDocuments(filter)]);
  return pageOut(items.map((b) => dtoFor(user, b)), total, page, limit);
}
async function get(businessId, user, id) { return dtoFor(user, await load(businessId, user, id)); }

/** Headline numbers for the dashboard (units only, no costs: the dashboard needs just water.view). */
async function periodSummary(businessId, scope, from, to) {
  const [done, open] = await Promise.all([
    ProductionBatch.aggregate([
      { $match: { businessId, ...scope, status: 'COMPLETED', 'inspection.at': { $gte: from, $lt: to } } },
      { $group: { _id: null, batches: { $sum: 1 }, started: { $sum: '$consumption.startedUnits' }, accepted: { $sum: '$inspection.acceptedUnits' }, rejected: { $sum: '$inspection.rejectedUnits' }, awaiting: { $sum: { $subtract: ['$inspection.acceptedUnits', '$stockTransferredUnits'] } } } },
    ]),
    ProductionBatch.aggregate([{ $match: { businessId, ...scope, status: { $in: ['DRAFT', 'APPROVED', 'IN_PROGRESS', 'INSPECTION'] } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  const d = done[0] || {}; const o = Object.fromEntries(open.map((x) => [x._id, x.n]));
  return {
    completedBatches: d.batches || 0, unitsStarted: d.started || 0, unitsAccepted: d.accepted || 0, unitsRejected: d.rejected || 0, rejectRatePercent: pct(d.rejected || 0, d.started || 0),
    unitsAwaitingTransfer: d.awaiting || 0, open: { draft: o.DRAFT || 0, approved: o.APPROVED || 0, inProgress: o.IN_PROGRESS || 0, inInspection: o.INSPECTION || 0 },
  };
}

module.exports = { create, approve, start, cancel, record, inspect, reverse, list, get, periodSummary, batchDto };

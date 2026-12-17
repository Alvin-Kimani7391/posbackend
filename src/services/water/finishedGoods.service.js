/**
 * Finished goods: receive accepted production units, move them between locations, adjust (damage / expiry / returns), count, trace and value them.
 * Every stock change goes through finishedLedger (lots + immutable movements) inside ONE transaction, so a failure leaves nothing half-posted.
 * Stock is whole single units; cartons are only a way to ask for units (5 cartons of 24 = 120 units) and to display them.
 */
const mongoose = require('mongoose');
const ProductionBatch = require('../../models/ProductionBatch');
const WaterProduct = require('../../models/WaterProduct');
const FinishedLot = require('../../models/FinishedLot');
const FinishedMovement = require('../../models/FinishedMovement');
const FinishedDoc = require('../../models/FinishedDoc');
const ApiError = require('../../utils/ApiError');
const withTx = require('../../utils/withTx');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { userHasPermission } = require('../../utils/permissionResolver');
const { fromCents } = require('../../utils/money');
const { mlToLitres } = require('../../utils/waterUnits');
const { cartonSplit, toUnits, sliceValue } = require('../../utils/waterFinished');
const { LOCATIONS, LOCATION_LABEL, FINISHED_DIRECTION, ADJUST_CATEGORIES } = require('../../constants/waterFinished');
const { nextNo, audit } = require('./ledger.service');
const { postLotMovement, findOrCreateLot, issueFifo } = require('./finishedLedger.service');
const { branchScope, paged, pageOut } = require('./tank.service');
const { resolvePeriod } = require('./period');
const { getBusinessContext } = require('../../utils/businessContext');

const DAY = 86400000;
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const canCost = (u) => userHasPermission(u, 'water.costs.view');
const money = (c, show) => (show ? fromCents(c) : undefined);
const src = (d) => ({ type: 'FinishedDoc', id: d._id, ref: d.docNo });

async function loadProduct(businessId, user, id, session) {
  const p = await WaterProduct.findOne({ _id: id, businessId }).session(session || null);
  if (!p) throw ApiError.notFound('Product not found', 'PRODUCT_NOT_FOUND');
  assertBranchAccess(user, p.branchId);
  return p;
}
/** requested quantity from {units, cartons, cartonId}: the carton size comes from the product's own carton configuration */
function requestedUnits(product, q) {
  let size = 0;
  if (q.cartons) {
    const list = (product.cartons || []).filter((c) => c.active !== false);
    const c = q.cartonId ? list.find((x) => String(x._id) === String(q.cartonId)) : (list.find((x) => x.isDefault) || list[0]);
    if (!c) throw ApiError.badRequest('This product has no carton size configured', 'NO_CARTON_SIZE');
    size = c.quantity;
  }
  const n = toUnits({ units: q.units || 0, cartons: q.cartons || 0 }, size);
  if (!n || n < 1) throw ApiError.badRequest('Enter at least one unit or carton', 'INVALID_QUANTITY');
  return n;
}
const lineDto = (l, show) => ({ lotId: l.lotId, batchNo: l.batchNo, units: l.units, value: money(l.valueCents, show) });
function docDto(d, show) {
  const o = d.toObject ? d.toObject() : d;
  return {
    id: o._id, docNo: o.docNo, kind: o.kind, status: o.status, branchId: o.branchId, product: { id: o.productId, name: o.productName },
    batchId: o.batchId || null, batchNo: o.batchNo || null, fromLocation: o.fromLocation || null, toLocation: o.toLocation || null, category: o.category || null,
    units: o.units, value: money(o.valueCents, show), lines: (o.lines || []).map((l) => lineDto(l, show)),
    systemUnits: o.systemUnits, countedUnits: o.countedUnits, varianceUnits: o.varianceUnits, reason: o.reason || '', note: o.note || '',
    expiryDate: o.expiryDate || null, resolution: o.resolution || null, reversal: o.reversal || null, createdAt: o.createdAt,
  };
}
const moveDto = (m, show) => ({
  id: m._id, productName: m.productId && m.productId.name, byName: m.createdBy && m.createdBy.name, type: m.type, direction: m.direction, units: m.quantityUnits, balanceBefore: m.balanceBefore, balanceAfter: m.balanceAfter, location: m.location,
  productId: (m.productId && m.productId._id) || m.productId, batchId: m.batchId, batchNo: m.batchNo, value: money(m.valueCents, show), source: { type: m.sourceType, id: m.sourceId, ref: m.sourceRef },
  reason: m.reason || '', occurredAt: m.occurredAt, createdBy: (m.createdBy && m.createdBy._id) || m.createdBy,
});

// ---------- production -> stock ----------
async function receiveFromBatch(businessId, user, input) {
  const out = await withTx(async (session) => {
    const b = await ProductionBatch.findOne({ _id: input.batchId, businessId }).session(session);
    if (!b) throw ApiError.notFound('Production batch not found', 'BATCH_NOT_FOUND');
    assertBranchAccess(user, b.branchId);
    if (b.status !== 'COMPLETED' || !b.inspection || !b.result) throw ApiError.conflict(`Batch ${b.batchNo} is ${b.status}; only a completed, inspected batch can be moved into stock.`, 'BATCH_NOT_COMPLETED');
    const accepted = b.inspection.acceptedUnits; const t0 = b.stockTransferredUnits || 0; const awaiting = accepted - t0;
    const units = input.units != null ? input.units : awaiting;
    if (units < 1) throw ApiError.conflict(`Nothing left to move: all ${accepted} accepted unit(s) of ${b.batchNo} are already in stock.`, 'NOTHING_TO_TRANSFER');
    if (units > awaiting) throw ApiError.conflict(`Only ${awaiting} accepted unit(s) of ${b.batchNo} are waiting to be moved; ${units} requested.`, 'EXCEEDS_ACCEPTED');
    const upd = await ProductionBatch.updateOne({ _id: b._id, status: 'COMPLETED', stockTransferredUnits: t0 }, { $inc: { stockTransferredUnits: units } }, { session });
    if (upd.modifiedCount !== 1) throw ApiError.conflict('This batch was changed by someone else. Please try again.', 'BATCH_BUSY');
    const value = sliceValue(b.result.productCostCents, accepted, t0, units);
    const location = input.location || 'SHOP_FLOOR';
    const doc = new FinishedDoc({
      businessId, branchId: b.branchId, docNo: await nextNo(businessId, 'FR', 'finishedReceipt', session), kind: 'RECEIPT', status: 'POSTED', productId: b.productId, productName: b.productName,
      batchId: b._id, batchNo: b.batchNo, toLocation: location, units, valueCents: value, expiryDate: input.expiryDate, note: input.note, createdBy: user._id,
    });
    const lot = await findOrCreateLot({ businessId, branchId: b.branchId, productId: b.productId, location, batch: { batchId: b._id, batchNo: b.batchNo, producedAt: (b.inspection && b.inspection.at) || new Date(), expiryDate: input.expiryDate, unitCostCents: b.result.costPerAcceptedUnitCents } }, session);
    if (input.expiryDate && !lot.expiryDate) await FinishedLot.updateOne({ _id: lot._id }, { $set: { expiryDate: input.expiryDate } }, { session });
    await postLotMovement({ businessId, lotId: lot._id, type: 'PRODUCTION_RECEIPT', quantity: units, valueCents: value, source: src(doc), reason: `Production ${b.batchNo} moved to ${LOCATION_LABEL[location]}`, userId: user._id }, session);
    doc.lines = [{ lotId: lot._id, batchNo: b.batchNo, units, valueCents: value }];
    await doc.save({ session });
    return doc;
  });
  await audit(businessId, user, 'water.finished.receive', 'FinishedDoc', out._id, { docNo: out.docNo, batchNo: out.batchNo, units: out.units }, null, out.branchId);
  return docDto(out, canCost(user));
}

// ---------- transfer between locations ----------
async function transfer(businessId, user, input) {
  if (input.fromLocation === input.toLocation) throw ApiError.badRequest('Choose two different locations', 'SAME_LOCATION');
  const out = await withTx(async (session) => {
    const p = await loadProduct(businessId, user, input.productId, session);
    const units = requestedUnits(p, input);
    const doc = new FinishedDoc({ businessId, branchId: p.branchId, docNo: await nextNo(businessId, 'FT', 'finishedTransfer', session), kind: 'TRANSFER', status: 'POSTED', productId: p._id, productName: p.name, fromLocation: input.fromLocation, toLocation: input.toLocation, units, reason: input.reason, createdBy: user._id });
    const allocs = await issueFifo({ businessId, branchId: p.branchId, productId: p._id, location: input.fromLocation, quantity: units, type: 'TRANSFER_OUT', source: src(doc), reason: `To ${LOCATION_LABEL[input.toLocation]}`, userId: user._id }, session);
    doc.lines = []; let total = 0;
    for (const a of allocs) {
      const to = await findOrCreateLot({ businessId, branchId: p.branchId, productId: p._id, location: input.toLocation, batch: { batchId: a.lot.batchId, batchNo: a.lot.batchNo, producedAt: a.lot.producedAt, expiryDate: a.lot.expiryDate, unitCostCents: a.lot.unitCostCents } }, session);
      await postLotMovement({ businessId, lotId: to._id, type: 'TRANSFER_IN', quantity: a.quantity, valueCents: a.valueCents, source: src(doc), reason: `From ${LOCATION_LABEL[input.fromLocation]}`, userId: user._id }, session);
      doc.lines.push({ lotId: a.lot._id, toLotId: to._id, batchNo: a.lot.batchNo, units: a.quantity, valueCents: a.valueCents }); total += a.valueCents;
    }
    doc.valueCents = total; await doc.save({ session });
    return doc;
  });
  await audit(businessId, user, 'water.finished.transfer', 'FinishedDoc', out._id, { docNo: out.docNo, units: out.units, from: out.fromLocation, to: out.toLocation }, null, out.branchId);
  return docDto(out, canCost(user));
}

// ---------- adjustments (damage, expiry, returns, found) ----------
async function latestLot(businessId, branchId, productId, location, lotId, session) {
  const f = { businessId, branchId, productId, location };
  if (lotId) f._id = lotId;
  const lot = await FinishedLot.findOne(f).sort({ producedAt: -1, _id: -1 }).session(session);
  if (!lot) throw ApiError.conflict('There is no stock lot at this location to add the units to. Receive a production batch first.', 'NO_LOT_TO_RECEIVE');
  return lot;
}
async function adjust(businessId, user, input) {
  const type = ADJUST_CATEGORIES[input.category];
  const out = await withTx(async (session) => {
    const p = await loadProduct(businessId, user, input.productId, session);
    const doc = new FinishedDoc({ businessId, branchId: p.branchId, docNo: await nextNo(businessId, 'FA', 'finishedAdjustment', session), kind: 'ADJUSTMENT', status: 'POSTED', productId: p._id, productName: p.name, fromLocation: input.location, category: input.category, units: input.units, reason: input.reason, createdBy: user._id });
    const base = { businessId, branchId: p.branchId, productId: p._id, location: input.location, type, source: src(doc), reason: input.reason, userId: user._id };
    doc.lines = [];
    if (FINISHED_DIRECTION[type] === 'IN') {
      const lot = await latestLot(businessId, p.branchId, p._id, input.location, input.lotId, session);
      const r = await postLotMovement({ ...base, lotId: lot._id, quantity: input.units }, session);
      doc.lines.push({ lotId: lot._id, batchNo: lot.batchNo, units: input.units, valueCents: r.valueCents }); doc.valueCents = r.valueCents;
    } else if (input.lotId) {
      const r = await postLotMovement({ ...base, lotId: input.lotId, quantity: input.units }, session);
      doc.lines.push({ lotId: r.lot._id, batchNo: r.lot.batchNo, units: input.units, valueCents: r.valueCents }); doc.valueCents = r.valueCents;
    } else {
      const allocs = await issueFifo({ ...base, quantity: input.units }, session);
      for (const a of allocs) { doc.lines.push({ lotId: a.lot._id, batchNo: a.lot.batchNo, units: a.quantity, valueCents: a.valueCents }); doc.valueCents += a.valueCents; }
    }
    await doc.save({ session });
    return doc;
  });
  await audit(businessId, user, 'water.finished.adjust', 'FinishedDoc', out._id, { docNo: out.docNo, category: out.category, units: out.units, reason: out.reason }, null, out.branchId);
  return docDto(out, canCost(user));
}

// ---------- physical count: flags a variance, a manager resolves it ----------
async function recordCount(businessId, user, input) {
  const out = await withTx(async (session) => {
    const p = await loadProduct(businessId, user, input.productId, session);
    const lots = await FinishedLot.find({ businessId, branchId: p.branchId, productId: p._id, location: input.location }).session(session);
    const system = lots.reduce((s, l) => s + l.qtyUnits, 0); const variance = input.countedUnits - system;
    const [doc] = await FinishedDoc.create([{ businessId, branchId: p.branchId, docNo: await nextNo(businessId, 'FC', 'finishedCount', session), kind: 'COUNT', status: variance === 0 ? 'MATCHED' : 'OPEN', productId: p._id, productName: p.name, fromLocation: input.location, systemUnits: system, countedUnits: input.countedUnits, varianceUnits: variance, note: input.note, createdBy: user._id }], { session });
    return doc;
  });
  await audit(businessId, user, 'water.finished.count', 'FinishedDoc', out._id, { docNo: out.docNo, variance: out.varianceUnits }, null, out.branchId);
  return docDto(out, canCost(user));
}
async function resolveCount(businessId, user, id, input) {
  const out = await withTx(async (session) => {
    const d = await FinishedDoc.findOneAndUpdate({ _id: id, businessId, kind: 'COUNT', status: 'OPEN' }, { $set: { status: input.action === 'ADJUST' ? 'ADJUSTED' : 'DISMISSED', resolution: { action: input.action, at: new Date(), by: user._id, reason: input.reason } } }, { new: true, session });
    if (!d) {
      const cur = await FinishedDoc.findOne({ _id: id, businessId, kind: 'COUNT' }).session(session);
      if (!cur) throw ApiError.notFound('Stock count not found', 'COUNT_NOT_FOUND');
      assertBranchAccess(user, cur.branchId);
      throw ApiError.conflict(`This count is already ${cur.status}.`, 'COUNT_NOT_OPEN');
    }
    assertBranchAccess(user, d.branchId);
    if (input.action === 'ADJUST') {
      const v = d.varianceUnits; const base = { businessId, branchId: d.branchId, productId: d.productId, location: d.fromLocation, source: src(d), reason: `Count ${d.docNo}: ${input.reason}`, userId: user._id };
      d.lines = [];
      if (v > 0) {
        const lot = await latestLot(businessId, d.branchId, d.productId, d.fromLocation, null, session);
        const r = await postLotMovement({ ...base, lotId: lot._id, type: 'COUNT_CORRECTION_IN', quantity: v }, session);
        d.lines.push({ lotId: lot._id, batchNo: lot.batchNo, units: v, valueCents: r.valueCents }); d.valueCents = r.valueCents;
      } else {
        for (const a of await issueFifo({ ...base, type: 'COUNT_CORRECTION_OUT', quantity: -v }, session)) { d.lines.push({ lotId: a.lot._id, batchNo: a.lot.batchNo, units: a.quantity, valueCents: a.valueCents }); d.valueCents += a.valueCents; }
      }
      d.units = Math.abs(v); await d.save({ session });
    }
    return d;
  });
  await audit(businessId, user, 'water.finished.count.resolve', 'FinishedDoc', out._id, { docNo: out.docNo, action: input.action, reason: input.reason }, null, out.branchId);
  return docDto(out, canCost(user));
}

// ---------- reverse a receipt or a transfer entered in error ----------
async function reverseDoc(businessId, user, id, reason) {
  const out = await withTx(async (session) => {
    const d = await FinishedDoc.findOneAndUpdate({ _id: id, businessId, kind: { $in: ['RECEIPT', 'TRANSFER'] }, status: 'POSTED' }, { $set: { status: 'REVERSED', reversal: { at: new Date(), by: user._id, reason } } }, { new: true, session });
    if (!d) {
      const cur = await FinishedDoc.findOne({ _id: id, businessId }).session(session);
      if (!cur) throw ApiError.notFound('Document not found', 'DOC_NOT_FOUND');
      assertBranchAccess(user, cur.branchId);
      if (!['RECEIPT', 'TRANSFER'].includes(cur.kind)) throw ApiError.conflict('Only a production receipt or a transfer can be reversed. Use an adjustment for other corrections.', 'NOT_REVERSIBLE');
      throw ApiError.conflict('This document has already been reversed', 'ALREADY_REVERSED');
    }
    assertBranchAccess(user, d.branchId);
    const why = `Reversal of ${d.docNo}: ${reason}`;
    try {
      for (const l of d.lines) {
        if (d.kind === 'RECEIPT') {
          await postLotMovement({ businessId, lotId: l.lotId, type: 'PRODUCTION_RECEIPT_REVERSAL', quantity: l.units, valueCents: l.valueCents, source: src(d), reason: why, userId: user._id }, session);
        } else {
          await postLotMovement({ businessId, lotId: l.toLotId, type: 'TRANSFER_OUT', quantity: l.units, valueCents: l.valueCents, source: src(d), reason: why, userId: user._id }, session);
          await postLotMovement({ businessId, lotId: l.lotId, type: 'TRANSFER_IN', quantity: l.units, valueCents: l.valueCents, source: src(d), reason: why, userId: user._id }, session);
        }
      }
    } catch (e) {
      if (e.code === 'INSUFFICIENT_FINISHED_STOCK') throw ApiError.conflict('Some of these units have already been moved, sold or adjusted, so this cannot be reversed. Record an adjustment instead.', 'ALREADY_ISSUED');
      throw e;
    }
    if (d.kind === 'RECEIPT') {
      const u = await ProductionBatch.updateOne({ _id: d.batchId, businessId, stockTransferredUnits: { $gte: d.units } }, { $inc: { stockTransferredUnits: -d.units } }, { session });
      if (u.modifiedCount !== 1) throw ApiError.conflict('The production batch record is out of step; nothing was changed.', 'BATCH_BUSY');
    }
    return d;
  });
  await audit(businessId, user, 'water.finished.reverse', 'FinishedDoc', out._id, { docNo: out.docNo, reason }, null, out.branchId);
  return docDto(out, canCost(user));
}

// ---------- reads ----------
async function listDocs(businessId, user, q) {
  const f = { businessId, ...branchScope(user, q.branchId) };
  for (const k of ['kind', 'status']) if (q[k]) f[k] = q[k];
  if (q.productId) f.productId = oid(q.productId);
  if (q.batchId) f.batchId = oid(q.batchId);
  if (q.from || q.to) { f.createdAt = {}; if (q.from) f.createdAt.$gte = q.from; if (q.to) f.createdAt.$lt = q.to; }
  const { page, limit, skip } = paged(q); const show = canCost(user);
  const [items, total] = await Promise.all([FinishedDoc.find(f).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit), FinishedDoc.countDocuments(f)]);
  return pageOut(items.map((d) => docDto(d, show)), total, page, limit);
}
async function getDoc(businessId, user, id) {
  const d = await FinishedDoc.findOne({ _id: id, businessId });
  if (!d) throw ApiError.notFound('Document not found', 'DOC_NOT_FOUND');
  assertBranchAccess(user, d.branchId);
  return docDto(d, canCost(user));
}
async function listMovements(businessId, user, q) {
  const f = { businessId, ...branchScope(user, q.branchId) };
  if (q.productId) f.productId = oid(q.productId);
  if (q.batchId) f.batchId = oid(q.batchId);
  if (q.location) f.location = q.location;
  if (q.type) f.type = q.type;
  if (q.from || q.to) { f.occurredAt = {}; if (q.from) f.occurredAt.$gte = q.from; if (q.to) f.occurredAt.$lt = q.to; }
  const { page, limit, skip } = paged(q); const show = canCost(user);
  const [items, total] = await Promise.all([FinishedMovement.find(f).sort({ occurredAt: -1, _id: -1 }).skip(skip).limit(limit).populate('productId', 'name').populate('createdBy', 'name').lean(), FinishedMovement.countDocuments(f)]);
  return pageOut(items.map((m) => moveDto(m, show)), total, page, limit);
}

const cartonsFor = (p, units) => (p.cartons || []).filter((c) => c.active !== false).map((c) => ({ id: c._id, name: c.name, size: c.quantity, isDefault: !!c.isDefault, ...cartonSplit(units, c.quantity) }));
/** stock per product: totals, by location, cartons + loose, value, reorder + expiry flags */
async function stock(businessId, user, q) {
  const scope = branchScope(user, q.branchId); const show = canCost(user); const now = Date.now(); const soon = now + (q.expiringWithinDays || 30) * DAY;
  const pf = { businessId, ...scope }; if (q.productId) pf._id = oid(q.productId); if (!q.includeInactive) pf.status = 'active';
  const [products, lots] = await Promise.all([WaterProduct.find(pf).sort({ volumeMl: 1, name: 1 }), FinishedLot.find({ businessId, ...scope, qtyUnits: { $gt: 0 } }).lean()]);
  const by = new Map();
  for (const l of lots) { const k = String(l.productId); if (!by.has(k)) by.set(k, []); by.get(k).push(l); }
  const rows = products.map((p) => {
    const ls = by.get(String(p._id)) || []; const sum = (f) => ls.reduce((s, l) => s + f(l), 0);
    const total = sum((l) => l.qtyUnits); const byLocation = Object.fromEntries(LOCATIONS.map((loc) => [loc, sum((l) => (l.location === loc ? l.qtyUnits : 0))]));
    const expired = sum((l) => (l.expiryDate && l.expiryDate.getTime() < now ? l.qtyUnits : 0)); const expiring = sum((l) => (l.expiryDate && l.expiryDate.getTime() >= now && l.expiryDate.getTime() <= soon ? l.qtyUnits : 0));
    return {
      product: { id: p._id, name: p.name, sku: p.sku, barcode: p.barcode || '', volumeLitres: mlToLitres(p.volumeMl), sellingPrice: fromCents(p.sellingPriceCents), status: p.status },
      totalUnits: total, byLocation, cartons: cartonsFor(p, total), cartonsByLocation: Object.fromEntries(LOCATIONS.map((loc) => [loc, cartonsFor(p, byLocation[loc]).find((c) => c.isDefault) || cartonsFor(p, byLocation[loc])[0] || null])),
      sellableUnits: total - expired, expiredUnits: expired, expiringSoonUnits: expiring, lots: ls.length, reorderLevel: p.reorderLevel, lowStock: p.reorderLevel > 0 && total - expired <= p.reorderLevel, outOfStock: total - expired <= 0,
      value: money(sum((l) => l.valueCents), show), averageCost: show && total > 0 ? Math.round(sum((l) => l.valueCents) / total) / 100 : undefined,
    };
  });
  return { products: rows, totals: { units: rows.reduce((s, r) => s + r.totalUnits, 0), value: show ? fromCents(rows.reduce((s, r) => s + Math.round((r.value || 0) * 100), 0)) : undefined, lowStockProducts: rows.filter((r) => r.lowStock).length, expiredUnits: rows.reduce((s, r) => s + r.expiredUnits, 0), expiringSoonUnits: rows.reduce((s, r) => s + r.expiringSoonUnits, 0) } };
}
async function stockDetail(businessId, user, productId) {
  const p = await loadProduct(businessId, user, productId); const show = canCost(user); const now = Date.now();
  const lots = await FinishedLot.find({ businessId, productId: p._id, qtyUnits: { $gt: 0 } }).sort({ expiryDate: 1, producedAt: 1 }).lean();
  const total = lots.reduce((s, l) => s + l.qtyUnits, 0);
  return { product: { id: p._id, name: p.name, sku: p.sku, reorderLevel: p.reorderLevel }, totalUnits: total, cartons: cartonsFor(p, total), lots: lots.map((l) => ({ id: l._id, batchId: l.batchId, batchNo: l.batchNo, location: l.location, units: l.qtyUnits, producedAt: l.producedAt, expiryDate: l.expiryDate || null, expired: !!(l.expiryDate && l.expiryDate.getTime() < now), unitCost: money(l.unitCostCents, show), value: money(l.valueCents, show), cartons: cartonsFor(p, l.qtyUnits).find((c) => c.isDefault) || cartonsFor(p, l.qtyUnits)[0] || null })) };
}
/** can this sale / transfer be served? (phase 9 uses the same conversion) */
async function availability(businessId, user, q) {
  const p = await loadProduct(businessId, user, q.productId); const units = requestedUnits(p, q);
  const f = { businessId, branchId: p.branchId, productId: p._id, qtyUnits: { $gt: 0 } }; if (q.location) f.location = q.location;
  const lots = await FinishedLot.find(f).lean(); const now = Date.now();
  const available = lots.reduce((s, l) => s + (l.expiryDate && l.expiryDate.getTime() < now ? 0 : l.qtyUnits), 0);
  return { productId: p._id, requestedUnits: units, availableUnits: available, ok: units <= available, shortUnits: Math.max(0, units - available), after: cartonSplit(Math.max(0, available - units), (cartonsFor(p, 0).find((c) => c.isDefault) || cartonsFor(p, 0)[0] || {}).size) };
}

/** every unit of one batch: where it went, where it is now, and proof that received - issued = on hand */
async function trace(businessId, user, batchId) {
  const b = await ProductionBatch.findOne({ _id: batchId, businessId });
  if (!b) throw ApiError.notFound('Production batch not found', 'BATCH_NOT_FOUND');
  assertBranchAccess(user, b.branchId); const show = canCost(user);
  const [lots, flows, docs] = await Promise.all([
    FinishedLot.find({ businessId, batchId: b._id }).lean(),
    FinishedMovement.aggregate([{ $match: { businessId, batchId: b._id } }, { $group: { _id: { type: '$type', direction: '$direction', location: '$location' }, units: { $sum: '$quantityUnits' }, value: { $sum: '$valueCents' } } }]),
    FinishedDoc.find({ businessId, batchId: b._id }).sort({ createdAt: 1 }),
  ]);
  const signed = flows.reduce((s, f) => s + (f._id.direction === 'IN' ? f.units : -f.units), 0); const onHand = lots.reduce((s, l) => s + l.qtyUnits, 0);
  const sumType = (t, dir) => flows.filter((f) => f._id.type === t && f._id.direction === dir).reduce((s, f) => s + f.units, 0);
  const net = (inT, outT) => sumType(inT, 'IN') - sumType(outT, 'OUT');
  return {
    batch: { id: b._id, batchNo: b.batchNo, productName: b.productName, status: b.status, acceptedUnits: b.inspection ? b.inspection.acceptedUnits : 0, rejectedUnits: b.inspection ? b.inspection.rejectedUnits : 0, movedToStockUnits: b.stockTransferredUnits || 0, awaitingTransferUnits: b.inspection ? Math.max(0, b.inspection.acceptedUnits - (b.stockTransferredUnits || 0)) : 0, costPerAcceptedUnit: show && b.result ? fromCents(b.result.costPerAcceptedUnitCents) : undefined },
    onHandUnits: onHand, byLocation: lots.filter((l) => l.qtyUnits > 0).map((l) => ({ location: l.location, units: l.qtyUnits, expiryDate: l.expiryDate || null })),
    outflow: { soldUnits: sumType('SALE_ISSUE', 'OUT') - sumType('SALE_RETURN', 'IN'), damagedUnits: sumType('DAMAGE', 'OUT'), expiredUnits: sumType('EXPIRED', 'OUT'), otherIssueUnits: sumType('OTHER_ISSUE', 'OUT'), customerReturnedUnits: sumType('CUSTOMER_RETURN', 'IN'), countCorrectionUnits: net('COUNT_CORRECTION_IN', 'COUNT_CORRECTION_OUT') },
    ledgerBalanceUnits: signed, integrityOk: signed === onHand, documents: docs.map((d) => docDto(d, show)),
  };
}

/** finished-goods valuation for a period: opening + receipts - issues = closing (units and value), proved against the lots */
async function valuation(businessId, user, q) {
  const ctx = await getBusinessContext(businessId); const period = resolvePeriod(q, ctx.timezone); const { from, to } = period;
  const scope = branchScope(user, q.branchId); const show = canCost(user);
  const sg = (f) => ({ $cond: [{ $eq: ['$direction', 'IN'] }, f, { $multiply: [f, -1] }] }); const inP = { $and: [{ $gte: ['$occurredAt', from] }, { $lt: ['$occurredAt', to] }] };
  const [rows, lots, products] = await Promise.all([
    FinishedMovement.aggregate([{ $match: { businessId, ...scope } }, { $group: { _id: { p: '$productId', t: '$type', d: '$direction' },
      before: { $sum: { $cond: [{ $lt: ['$occurredAt', from] }, sg('$quantityUnits'), 0] } }, beforeVal: { $sum: { $cond: [{ $lt: ['$occurredAt', from] }, sg('$valueCents'), 0] } },
      qty: { $sum: { $cond: [inP, '$quantityUnits', 0] } }, val: { $sum: { $cond: [inP, '$valueCents', 0] } }, allQty: { $sum: sg('$quantityUnits') }, allVal: { $sum: sg('$valueCents') } } }]),
    FinishedLot.aggregate([{ $match: { businessId, ...scope } }, { $group: { _id: '$productId', qty: { $sum: '$qtyUnits' }, val: { $sum: '$valueCents' } } }]),
    WaterProduct.find({ businessId, ...scope }).sort({ volumeMl: 1, name: 1 }).lean(),
  ]);
  const lotBy = new Map(lots.map((l) => [String(l._id), l])); const acc = new Map();
  for (const r of rows) {
    const k = String(r._id.p); if (!acc.has(k)) acc.set(k, { before: 0, beforeVal: 0, allQty: 0, allVal: 0, flows: [] });
    const a = acc.get(k); a.before += r.before; a.beforeVal += r.beforeVal; a.allQty += r.allQty; a.allVal += r.allVal;
    if (r.qty > 0) a.flows.push({ type: r._id.t, direction: r._id.d, units: r.qty, val: r.val });
  }
  const mismatches = []; const out = [];
  for (const p of products) {
    const a = acc.get(String(p._id)); if (!a && !lotBy.has(String(p._id))) continue;
    const x = a || { before: 0, beforeVal: 0, allQty: 0, allVal: 0, flows: [] }; const inU = x.flows.filter((f) => f.direction === 'IN').reduce((s, f) => s + f.units, 0); const outU = x.flows.filter((f) => f.direction === 'OUT').reduce((s, f) => s + f.units, 0);
    const inV = x.flows.filter((f) => f.direction === 'IN').reduce((s, f) => s + f.val, 0); const outV = x.flows.filter((f) => f.direction === 'OUT').reduce((s, f) => s + f.val, 0);
    const lot = lotBy.get(String(p._id)) || { qty: 0, val: 0 };
    if (x.allQty !== lot.qty || x.allVal !== lot.val) mismatches.push({ productId: p._id, name: p.name, ledgerUnits: x.allQty, lotUnits: lot.qty });
    out.push({ product: { id: p._id, name: p.name, sku: p.sku }, openingUnits: x.before, receivedUnits: inU, issuedUnits: outU, closingUnits: x.before + inU - outU, openingValue: money(x.beforeVal, show), closingValue: money(x.beforeVal + inV - outV, show),
      flows: x.flows.sort((m, n) => (m.direction === n.direction ? n.units - m.units : m.direction === 'IN' ? -1 : 1)).map((f) => ({ type: f.type, direction: f.direction, units: f.units, value: money(f.val, show) })) });
  }
  return { period: { key: period.key, label: period.label, from, to }, products: out, totals: { openingUnits: out.reduce((s, r) => s + r.openingUnits, 0), closingUnits: out.reduce((s, r) => s + r.closingUnits, 0), closingValue: show ? Math.round(out.reduce((s, r) => s + Math.round(r.closingValue * 100), 0)) / 100 : undefined }, integrity: { ok: mismatches.length === 0, mismatches } };
}

/** dashboard numbers (units only: the dashboard needs just water.view) */
async function summary(businessId, scope) {
  const now = new Date(); const soon = new Date(now.getTime() + 30 * DAY);
  const [lots, products] = await Promise.all([FinishedLot.find({ businessId, ...scope, qtyUnits: { $gt: 0 } }).lean(), WaterProduct.find({ businessId, ...scope, status: 'active' }, 'reorderLevel').lean()]);
  const per = new Map(); let units = 0; let expired = 0; let expiring = 0;
  for (const l of lots) { units += l.qtyUnits; const exp = l.expiryDate && l.expiryDate < now; if (exp) expired += l.qtyUnits; else per.set(String(l.productId), (per.get(String(l.productId)) || 0) + l.qtyUnits); if (!exp && l.expiryDate && l.expiryDate <= soon) expiring += l.qtyUnits; }
  return { unitsInStock: units, shopFloorUnits: lots.filter((l) => l.location === 'SHOP_FLOOR').reduce((s, l) => s + l.qtyUnits, 0), expiredUnits: expired, expiringSoonUnits: expiring, lowStockProducts: products.filter((p) => p.reorderLevel > 0 && (per.get(String(p._id)) || 0) <= p.reorderLevel).length, openCounts: await FinishedDoc.countDocuments({ businessId, ...scope, kind: 'COUNT', status: 'OPEN' }) };
}

module.exports = { receiveFromBatch, transfer, adjust, recordCount, resolveCount, reverseDoc, listDocs, getDoc, listMovements, stock, stockDetail, availability, trace, valuation, summary };

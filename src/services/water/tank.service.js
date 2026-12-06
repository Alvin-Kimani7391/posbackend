/** Tanks, movement history, transfers between tanks, manual adjustments and physical readings. Balances change ONLY via ledger.postMovement. */
const mongoose = require('mongoose');
const WaterTank = require('../../models/WaterTank');
const WaterMovement = require('../../models/WaterMovement');
const WaterAdjustment = require('../../models/WaterAdjustment');
const WaterReading = require('../../models/WaterReading');
const WaterTransfer = require('../../models/WaterTransfer');
const Branch = require('../../models/Branch');
const { nextSequence } = require('../../models/Counter');
const ApiError = require('../../utils/ApiError');
const withTx = require('../../utils/withTx');
const { assertBranchAccess } = require('../../utils/branchAccess');
const { ROLES } = require('../../constants/roles');
const { DEFAULT_TANK_THRESHOLDS } = require('../../constants/water');
const { mlToLitres } = require('../../utils/waterUnits');
const { postMovement, nextNo, audit, fmtL } = require('./ledger.service');
const settingsSvc = require('./settings.service');
const dto = require('./dto');

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const TANK_PREFIX = { RAW: 'RW', PURIFIED: 'PW', HOLDING: 'HT' };

/**
 * Which branches may this user see? Returns a filter fragment ({} | {branchId}) made of ObjectIds, so it works in find() AND aggregate().
 * OWNER / ADMIN: every branch (or the one asked for). Everyone else: only their assigned branches.
 */
function branchScope(user, branchId) {
  if (branchId) { assertBranchAccess(user, branchId); return { branchId: oid(branchId) }; }
  if ([ROLES.OWNER, ROLES.ADMIN, ROLES.SUPER_ADMIN].includes(user.role)) return {};
  return { branchId: { $in: (user.branchIds || []).map(oid) } };
}

function paged(q) { const page = q.page || 1; const limit = q.limit || 50; return { page, limit, skip: (page - 1) * limit }; }
const pageOut = (items, total, page, limit) => ({ items, total, page, limit, pages: Math.ceil(total / limit) });

async function loadTank(businessId, user, tankId, session) {
  const tank = await WaterTank.findOne({ _id: tankId, businessId }).session(session || null);
  if (!tank) throw ApiError.notFound('Tank not found', 'TANK_NOT_FOUND');
  assertBranchAccess(user, tank.branchId);
  return tank;
}

function checkThresholds({ capacityMl, lowWarnMl, criticalMl, openingMl }) {
  if (openingMl > capacityMl) throw ApiError.badRequest('Opening stock cannot be larger than the tank capacity', 'OPENING_EXCEEDS_CAPACITY');
  if (lowWarnMl > capacityMl || criticalMl > capacityMl) throw ApiError.badRequest('Warning levels cannot be larger than the tank capacity', 'INVALID_THRESHOLDS');
  if (criticalMl > lowWarnMl) throw ApiError.badRequest('The critical level must be at or below the low-stock warning level', 'INVALID_THRESHOLDS');
}

/** Create a tank (and its opening-stock movement) inside the caller's transaction. */
async function createTankTx(businessId, user, input, session) {
  assertBranchAccess(user, input.branchId);
  const branch = await Branch.findOne({ _id: input.branchId, businessId, status: 'active' }).select('_id').session(session);
  if (!branch) throw ApiError.badRequest('Branch not found or inactive', 'BRANCH_NOT_FOUND');

  const capacityMl = input.capacityMl;
  const lowWarnMl = input.lowWarnMl != null ? input.lowWarnMl : Math.round(capacityMl * DEFAULT_TANK_THRESHOLDS.lowPercent / 100);
  const criticalMl = input.criticalMl != null ? input.criticalMl : Math.min(lowWarnMl, Math.round(capacityMl * DEFAULT_TANK_THRESHOLDS.criticalPercent / 100));
  const openingMl = input.openingMl || 0;
  checkThresholds({ capacityMl, lowWarnMl, criticalMl, openingMl });

  let code = input.code;
  if (!code) { const n = await nextSequence(businessId, `water:tank:${input.kind}`, session); code = `${TANK_PREFIX[input.kind]}-${String(n).padStart(2, '0')}`; }

  let tank;
  try {
    [tank] = await WaterTank.create([{
      businessId, branchId: input.branchId, name: input.name, code, kind: input.kind, location: input.location, notes: input.notes,
      capacityMl, lowWarnMl, criticalMl, nearFullPercent: input.nearFullPercent || DEFAULT_TANK_THRESHOLDS.nearFullPercent,
      createdBy: user._id, updatedBy: user._id,
    }], { session });
  } catch (e) {
    if (e.code === 11000) throw ApiError.conflict(`A tank with code ${code} already exists in this branch`, 'TANK_CODE_EXISTS');
    throw e;
  }
  if (openingMl > 0) {
    await postMovement({
      businessId, tankId: tank._id, type: 'OPENING', quantityMl: openingMl, valueCents: input.openingValueCents || 0,
      source: { type: 'WaterTank', id: tank._id, ref: tank.code }, reason: 'Opening stock', userId: user._id,
    }, session);
  }
  const fresh = await WaterTank.findById(tank._id).session(session).lean();
  return dto.tankDto(fresh);
}

async function createTank(businessId, user, input) {
  const out = await withTx((session) => createTankTx(businessId, user, input, session));
  await audit(businessId, user, 'water.tank.create', 'WaterTank', out.id, { name: out.name, kind: out.kind, capacityLitres: out.capacityLitres, openingLitres: out.currentLitres }, null, out.branchId);
  return out;
}

async function setup(businessId, user, input) { return settingsSvc.runSetup(businessId, user, input, createTankTx); }

async function listTanks(businessId, user, q) {
  const filter = { businessId, ...branchScope(user, q.branchId) };
  if (q.kind) filter.kind = q.kind;
  filter.status = q.status || 'active';
  if (q.status === 'all') delete filter.status;
  const tanks = await WaterTank.find(filter).populate('branchId', 'name').sort({ kind: 1, name: 1 }).lean();
  return tanks.map(dto.tankDto);
}

async function getTank(businessId, user, id) {
  const tank = await loadTank(businessId, user, id);
  await tank.populate('branchId', 'name');
  const [recent, openReadings] = await Promise.all([
    WaterMovement.find({ businessId, tankId: tank._id }).sort({ occurredAt: -1, _id: -1 }).limit(10).populate('createdBy', 'name').lean(),
    WaterReading.countDocuments({ businessId, tankId: tank._id, status: 'OPEN' }),
  ]);
  return { tank: dto.tankDto(tank.toObject()), recentMovements: recent.map((m) => dto.movementDto({ ...m, tankId: { _id: tank._id, name: tank.name, code: tank.code } })), openVariances: openReadings };
}

async function updateTank(businessId, user, id, input) {
  const tank = await loadTank(businessId, user, id);
  const next = {
    capacityMl: input.capacityMl != null ? input.capacityMl : tank.capacityMl,
    lowWarnMl: input.lowWarnMl != null ? input.lowWarnMl : tank.lowWarnMl,
    criticalMl: input.criticalMl != null ? input.criticalMl : tank.criticalMl,
    openingMl: 0,
  };
  if (next.capacityMl < tank.currentMl) throw ApiError.conflict(`The tank holds ${fmtL(tank.currentMl)}, so its capacity cannot be set below that`, 'CAPACITY_BELOW_STOCK');
  checkThresholds(next);
  if (input.status === 'inactive' && tank.currentMl > 0) throw ApiError.conflict(`Empty the tank (${fmtL(tank.currentMl)} left) before deactivating it`, 'TANK_NOT_EMPTY');

  const set = { ...next, updatedBy: user._id };
  delete set.openingMl;
  for (const k of ['name', 'location', 'notes', 'nearFullPercent', 'status']) if (input[k] !== undefined) set[k] = input[k];
  const res = await WaterTank.updateOne({ _id: tank._id, rev: tank.rev }, { $set: set, $inc: { rev: 1 } });
  if (res.modifiedCount !== 1) throw ApiError.conflict('The tank was changed by someone else. Please try again.', 'TANK_BUSY');
  await audit(businessId, user, 'water.tank.update', 'WaterTank', tank._id, input, { name: tank.name, capacityMl: tank.capacityMl, status: tank.status }, tank.branchId);
  return (await getTank(businessId, user, id)).tank;
}

async function listMovements(businessId, user, q) {
  const filter = { businessId };
  if (q.tankId) { const t = await loadTank(businessId, user, q.tankId); filter.tankId = t._id; } else Object.assign(filter, branchScope(user, q.branchId));
  if (q.type) filter.type = q.type;
  if (q.from || q.to) { filter.occurredAt = {}; if (q.from) filter.occurredAt.$gte = q.from; if (q.to) filter.occurredAt.$lt = q.to; }
  const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([
    WaterMovement.find(filter).sort({ occurredAt: -1, _id: -1 }).skip(skip).limit(limit).populate('tankId', 'name code').populate('createdBy', 'name').lean(),
    WaterMovement.countDocuments(filter),
  ]);
  return pageOut(items.map(dto.movementDto), total, page, limit);
}

/** Manual correction. The reason is mandatory; the person is recorded; the movement is a new ledger row, never an edit. */
async function adjustTx(businessId, user, tank, { deltaMl, category, reason, readingId }, session) {
  const adjustmentNo = await nextNo(businessId, 'WA', 'adjustment', session);
  const adjustment = new WaterAdjustment({ businessId, branchId: tank.branchId, adjustmentNo, tankId: tank._id, deltaMl, category, reason, readingId, createdBy: user._id });
  const { movement, tank: after } = await postMovement({
    businessId, tankId: tank._id, type: deltaMl > 0 ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT', quantityMl: Math.abs(deltaMl),
    source: { type: 'WaterAdjustment', id: adjustment._id, ref: adjustmentNo }, reason, userId: user._id,
  }, session);
  adjustment.movementId = movement._id;
  await adjustment.save({ session });
  return { adjustment, movement, after };
}

async function adjust(businessId, user, tankId, input) {
  const out = await withTx(async (session) => {
    const tank = await loadTank(businessId, user, tankId, session);
    return adjustTx(businessId, user, tank, input, session);
  });
  await audit(businessId, user, 'water.tank.adjust', 'WaterAdjustment', out.adjustment._id, { deltaLitres: mlToLitres(input.deltaMl), category: input.category, reason: input.reason }, null, out.adjustment.branchId);
  return { adjustment: dto.adjustmentDto(out.adjustment.toObject()), movement: dto.movementDto({ ...out.movement.toObject(), tankId: { _id: out.after.id, name: out.after.name } }), tankBalanceLitres: mlToLitres(out.after.currentMl) };
}

async function transfer(businessId, user, { fromTankId, toTankId, quantityMl, note }) {
  if (String(fromTankId) === String(toTankId)) throw ApiError.badRequest('Choose two different tanks', 'SAME_TANK');
  const out = await withTx(async (session) => {
    const from = await loadTank(businessId, user, fromTankId, session);
    const to = await loadTank(businessId, user, toTankId, session);
    if (String(from.branchId) !== String(to.branchId)) throw ApiError.badRequest('Water can only be moved between tanks in the same branch', 'DIFFERENT_BRANCH');
    if (from.kind !== to.kind) {
      throw ApiError.badRequest(from.kind === 'RAW' && to.kind === 'PURIFIED'
        ? 'Moving untreated water into a purified tank is purification: record a purification batch instead.'
        : 'Water can only be moved between tanks of the same type', 'KIND_MISMATCH');
    }
    const transferNo = await nextNo(businessId, 'WT', 'transfer', session);
    const doc = new WaterTransfer({ businessId, branchId: from.branchId, transferNo, fromTankId: from._id, toTankId: to._id, quantityMl, note, createdBy: user._id, valueCents: 0 });
    const source = { type: 'WaterTransfer', id: doc._id, ref: transferNo };
    const o = await postMovement({ businessId, tankId: from._id, type: 'TRANSFER_OUT', quantityMl, source, reason: note || `Transfer to ${to.name}`, userId: user._id }, session);
    await postMovement({ businessId, tankId: to._id, type: 'TRANSFER_IN', quantityMl, valueCents: o.movement.valueCents, source, reason: note || `Transfer from ${from.name}`, userId: user._id }, session);
    doc.valueCents = o.movement.valueCents;
    await doc.save({ session });
    return { doc, from, to };
  });
  await audit(businessId, user, 'water.tank.transfer', 'WaterTransfer', out.doc._id, { from: out.from.name, to: out.to.name, litres: mlToLitres(quantityMl) }, null, out.doc.branchId);
  return dto.transferDto({ ...out.doc.toObject(), fromTankId: { _id: out.from._id, name: out.from.name }, toTankId: { _id: out.to._id, name: out.to.name } });
}

async function listTransfers(businessId, user, q) {
  const filter = { businessId, ...branchScope(user, q.branchId) };
  const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([
    WaterTransfer.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate('fromTankId', 'name').populate('toTankId', 'name').populate('createdBy', 'name').lean(),
    WaterTransfer.countDocuments(filter),
  ]);
  return pageOut(items.map(dto.transferDto), total, page, limit);
}

// ---- physical readings: they FLAG a difference; they never change stock by themselves --------------------------------------------
async function recordReading(businessId, user, tankId, { measuredMl, note }) {
  const settings = await settingsSvc.getDoc(businessId);
  const out = await withTx(async (session) => {
    const tank = await loadTank(businessId, user, tankId, session);
    if (tank.status !== 'active') throw ApiError.conflict('This tank is inactive', 'TANK_INACTIVE');
    if (measuredMl > tank.capacityMl) throw ApiError.badRequest(`A reading of ${fmtL(measuredMl)} is more than the tank can hold (${fmtL(tank.capacityMl)}). Check the measurement.`, 'READING_EXCEEDS_CAPACITY');
    const variance = measuredMl - tank.currentMl;
    const toleranceMl = Math.round(tank.capacityMl * (settings.tanks.readingTolerancePercent || 0) / 100);
    const readingNo = await nextNo(businessId, 'RD', 'reading', session);
    const [reading] = await WaterReading.create([{
      businessId, branchId: tank.branchId, readingNo, tankId: tank._id, systemMl: tank.currentMl, measuredMl, varianceMl: variance, toleranceMl,
      status: Math.abs(variance) <= toleranceMl ? 'MATCHED' : 'OPEN', note, readBy: user._id,
    }], { session });
    return { reading, tank };
  });
  await audit(businessId, user, 'water.reading.record', 'WaterReading', out.reading._id, { tank: out.tank.name, varianceLitres: mlToLitres(out.reading.varianceMl), status: out.reading.status }, null, out.reading.branchId);
  return dto.readingDto({ ...out.reading.toObject(), tankId: { _id: out.tank._id, name: out.tank.name, code: out.tank.code } });
}

async function listReadings(businessId, user, q) {
  const filter = { businessId };
  if (q.tankId) { const t = await loadTank(businessId, user, q.tankId); filter.tankId = t._id; } else Object.assign(filter, branchScope(user, q.branchId));
  if (q.status) filter.status = q.status;
  const { page, limit, skip } = paged(q);
  const [items, total] = await Promise.all([
    WaterReading.find(filter).sort({ readAt: -1 }).skip(skip).limit(limit).populate('tankId', 'name code').populate('readBy', 'name').lean(),
    WaterReading.countDocuments(filter),
  ]);
  return pageOut(items.map(dto.readingDto), total, page, limit);
}

/**
 * Resolve an OPEN variance. ADJUST posts the variance that was FOUND (not "whatever the system says now"), so water legitimately
 * used since the reading is not wiped out. DISMISS closes it without touching stock and needs a note.
 */
async function resolveReading(businessId, user, readingId, { action, note }) {
  const out = await withTx(async (session) => {
    const existing = await WaterReading.findOne({ _id: readingId, businessId }).session(session);
    if (!existing) throw ApiError.notFound('Reading not found', 'READING_NOT_FOUND');
    assertBranchAccess(user, existing.branchId);
    const claimed = await WaterReading.findOneAndUpdate(
      { _id: readingId, businessId, status: 'OPEN' },
      { $set: { status: action === 'ADJUST' ? 'ADJUSTED' : 'DISMISSED', resolution: { action, by: user._id, at: new Date(), note } } },
      { new: true, session }
    );
    if (!claimed) throw ApiError.conflict('This reading has already been resolved or did not show a variance', 'READING_NOT_OPEN');
    let adjustment = null;
    if (action === 'ADJUST') {
      const tank = await loadTank(businessId, user, claimed.tankId, session);
      const reason = `Physical reading ${claimed.readingNo}${note ? `: ${note}` : ''}`.slice(0, 300);
      ({ adjustment } = await adjustTx(businessId, user, tank, { deltaMl: claimed.varianceMl, category: 'CORRECTION', reason, readingId: claimed._id }, session));
      claimed.resolution.adjustmentId = adjustment._id;
      await claimed.save({ session });
    }
    return { reading: claimed, adjustment };
  });
  await audit(businessId, user, `water.reading.${action === 'ADJUST' ? 'adjust' : 'dismiss'}`, 'WaterReading', out.reading._id, { varianceLitres: mlToLitres(out.reading.varianceMl), note }, null, out.reading.branchId);
  return { reading: dto.readingDto(out.reading.toObject()), adjustment: out.adjustment ? dto.adjustmentDto(out.adjustment.toObject()) : null };
}

module.exports = {
  branchScope, paged, pageOut, loadTank, createTankTx, createTank, setup, listTanks, getTank, updateTank, listMovements,
  adjust, transfer, listTransfers, recordReading, listReadings, resolveReading,
};

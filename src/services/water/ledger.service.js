/**
 * THE ONLY PLACE a water tank balance may change.
 *
 * postMovement() runs inside the caller's transaction: it re-reads the tank, checks capacity / available water, updates the tank
 * cache (currentMl, valueCents, rev) and writes the immutable WaterMovement in the same transaction. If anything later in the
 * transaction fails, the balance and the movement roll back together, so a failed operation can never half-deduct water.
 *
 * Quality hold (phase 4): `heldMl` is clean water still waiting for quality release. Water leaving a tank may only use `currentMl - heldMl`,
 * except the movements that settle the hold themselves (`fromHeldMl`: a rejected or reversed unreleased batch). Water arriving with
 * `holdMl` is added to the hold. Releasing a hold without moving water goes through releaseHold() below.
 *
 * Concurrency: the tank update is guarded by `rev`. Two operations racing for the same tank cannot both succeed against the same
 * snapshot (the loser gets a write conflict, which withTx retries on the new balance).
 */
const WaterTank = require('../../models/WaterTank');
const WaterMovement = require('../../models/WaterMovement');
const AuditLog = require('../../models/AuditLog');
const { nextSequence, pad } = require('../../models/Counter');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { MOVEMENT_DIRECTION, SOURCE_TYPES } = require('../../constants/water');
const { mlToLitres, shareOf } = require('../../utils/waterUnits');

const fmtL = (ml) => `${mlToLitres(ml).toLocaleString('en-US', { maximumFractionDigits: 3 })} L`;

async function nextNo(businessId, prefix, key, session) {
  const n = await nextSequence(businessId, `water:${key}`, session);
  return `${prefix}-${pad(n, 6)}`;
}

async function postMovement(opts, session) {
  const { businessId, tankId, type, quantityMl, source, reason, userId, reverses } = opts;
  const direction = MOVEMENT_DIRECTION[type];
  if (!direction) throw ApiError.internal(`Unknown water movement type ${type}`);
  if (!source || !SOURCE_TYPES.includes(source.type) || !source.id) throw ApiError.internal('A water movement needs a source transaction');
  if (!Number.isInteger(quantityMl) || quantityMl <= 0) throw ApiError.badRequest('Quantity must be more than zero', 'INVALID_QUANTITY');

  const tank = await WaterTank.findOne({ _id: tankId, businessId }).session(session);
  if (!tank) throw ApiError.notFound('Tank not found', 'TANK_NOT_FOUND');
  if (tank.status !== 'active') throw ApiError.conflict(`Tank "${tank.name}" is inactive`, 'TANK_INACTIVE');

  const before = tank.currentMl;
  const held = tank.heldMl || 0;
  let newHeld = held;
  let after; let valueDelta; let valueAfter;
  if (direction === 'IN') {
    after = before + quantityMl;
    if (after > tank.capacityMl) {
      throw ApiError.conflict(
        `"${tank.name}" has only ${fmtL(tank.capacityMl - before)} of free space (capacity ${fmtL(tank.capacityMl)}, now holding ${fmtL(before)}).`,
        'TANK_CAPACITY_EXCEEDED'
      );
    }
    // cost carried in: explicit when the caller knows it (a delivery), otherwise the tank's current average cost
    valueDelta = opts.valueCents != null ? opts.valueCents : shareOf(tank.valueCents, quantityMl, before);
    valueAfter = tank.valueCents + valueDelta;
    const holdMl = opts.holdMl || 0;
    if (!Number.isInteger(holdMl) || holdMl < 0 || holdMl > quantityMl) throw ApiError.internal('Invalid quality hold on a water movement');
    newHeld = held + holdMl;
  } else {
    const fromHeld = opts.fromHeldMl || 0;
    if (!Number.isInteger(fromHeld) || fromHeld < 0 || fromHeld > held || fromHeld > quantityMl) throw ApiError.internal('Invalid quality hold on a water movement');
    if (quantityMl > before) {
      throw ApiError.conflict(`"${tank.name}" holds only ${fmtL(before)}; ${fmtL(quantityMl)} was requested.`, 'INSUFFICIENT_WATER');
    }
    if (quantityMl - fromHeld > before - held) {
      throw ApiError.conflict(
        `"${tank.name}" holds ${fmtL(before)} but ${fmtL(held - fromHeld)} of it is waiting for quality release. Only ${fmtL(before - held)} can be used; ${fmtL(quantityMl - fromHeld)} was requested.`,
        'WATER_ON_QUALITY_HOLD'
      );
    }
    newHeld = held - fromHeld;
    after = before - quantityMl;
    if (after === 0) valueDelta = tank.valueCents; // an emptied tank carries no leftover value (no rounding dust)
    else valueDelta = Math.min(tank.valueCents, opts.valueCents != null ? opts.valueCents : shareOf(tank.valueCents, quantityMl, before));
    valueAfter = tank.valueCents - valueDelta;
  }

  const upd = await WaterTank.updateOne(
    { _id: tank._id, rev: tank.rev },
    { $set: { currentMl: after, valueCents: valueAfter, heldMl: newHeld }, $inc: { rev: 1 } },
    { session }
  );
  if (upd.modifiedCount !== 1) throw ApiError.conflict('The tank was changed by someone else. Please try again.', 'TANK_BUSY');

  const [movement] = await WaterMovement.create([{
    businessId, branchId: tank.branchId, tankId: tank._id, type, direction, quantityMl,
    balanceBeforeMl: before, balanceAfterMl: after, valueCents: valueDelta, valueAfterCents: valueAfter,
    sourceType: source.type, sourceId: source.id, sourceRef: source.ref, reverses, reason,
    occurredAt: opts.occurredAt || new Date(), createdBy: userId,
  }], { session });

  return {
    movement,
    tank: { id: tank._id, name: tank.name, kind: tank.kind, branchId: tank.branchId, capacityMl: tank.capacityMl, currentMl: after, valueCents: valueAfter },
  };
}

/**
 * Release `ml` litres from a tank's quality hold WITHOUT moving any water (the batch passed quality control). Bumps `rev` so a movement that
 * read the tank before the release cannot write its stale hold back over this change.
 */
async function releaseHold(businessId, tankId, ml, session) {
  const r = await WaterTank.updateOne({ _id: tankId, businessId, heldMl: { $gte: ml } }, { $inc: { heldMl: -ml, rev: 1 } }, { session });
  if (r.modifiedCount !== 1) throw ApiError.conflict('The quality hold on this tank does not match the batch. Please refresh and try again.', 'HOLD_MISMATCH');
}

/** Audit rows are written AFTER the transaction commits; a failed audit write must never undo real stock. */
async function audit(businessId, user, action, entityType, entityId, newValue, oldValue, branchId) {
  try {
    await AuditLog.create({ businessId, branchId, userId: user && user._id, action, entityType, entityId, oldValue, newValue });
  } catch (e) { logger.warn(`water audit write failed (${action}): ${e.message}`); }
}

module.exports = { postMovement, releaseHold, nextNo, audit, fmtL };

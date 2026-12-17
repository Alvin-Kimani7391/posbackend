/**
 * THE ONLY PLACE a raw-material balance may change (mirror of ledger.service.js for tanks).
 * postMaterialMovement() runs inside the caller's transaction, re-reads the material, applies the change guarded by `rev` and writes the
 * immutable MaterialMovement. Weighted-average cost: an IN adds its value, an OUT removes its share of the current value.
 */
const WaterMaterial = require('../../models/WaterMaterial');
const MaterialMovement = require('../../models/MaterialMovement');
const ApiError = require('../../utils/ApiError');
const { MATERIAL_DIRECTION, MATERIAL_SOURCE_TYPES } = require('../../constants/waterMaterials');
const { mToQty, shareOf } = require('../../utils/waterMaterialUnits');

const fmtQ = (m, unit) => `${mToQty(m).toLocaleString('en-US', { maximumFractionDigits: 3 })} ${unit || ''}`.trim();

async function postMaterialMovement(opts, session) {
  const { businessId, materialId, type, quantityM, source, reason, userId, reverses } = opts;
  const direction = MATERIAL_DIRECTION[type];
  if (!direction) throw ApiError.internal(`Unknown material movement type ${type}`);
  if (!source || !MATERIAL_SOURCE_TYPES.includes(source.type) || !source.id) throw ApiError.internal('A material movement needs a source transaction');
  if (!Number.isInteger(quantityM) || quantityM <= 0) throw ApiError.badRequest('Quantity must be more than zero', 'INVALID_QUANTITY');

  const m = await WaterMaterial.findOne({ _id: materialId, businessId }).session(session);
  if (!m) throw ApiError.notFound('Material not found', 'MATERIAL_NOT_FOUND');
  if (m.status !== 'active' && !opts.allowInactive) throw ApiError.conflict(`Material "${m.name}" is inactive`, 'MATERIAL_INACTIVE');

  const before = m.currentQtyM;
  let after; let valueDelta; let valueAfter;
  if (direction === 'IN') {
    after = before + quantityM;
    valueDelta = opts.valueCents != null ? opts.valueCents : shareOf(m.valueCents, quantityM, before);
    valueAfter = m.valueCents + valueDelta;
  } else {
    if (quantityM > before) {
      throw ApiError.conflict(`Only ${fmtQ(before, m.stockUnit)} of "${m.name}" in stock; ${fmtQ(quantityM, m.stockUnit)} was requested.`, 'INSUFFICIENT_MATERIAL');
    }
    after = before - quantityM;
    valueDelta = after === 0 ? m.valueCents : Math.min(m.valueCents, opts.valueCents != null ? opts.valueCents : shareOf(m.valueCents, quantityM, before));
    valueAfter = m.valueCents - valueDelta;
  }
  const upd = await WaterMaterial.updateOne({ _id: m._id, rev: m.rev }, { $set: { currentQtyM: after, valueCents: valueAfter }, $inc: { rev: 1 } }, { session });
  if (upd.modifiedCount !== 1) throw ApiError.conflict('The material was changed by someone else. Please try again.', 'MATERIAL_BUSY');

  const [movement] = await MaterialMovement.create([{
    businessId, branchId: m.branchId, materialId: m._id, type, direction, quantityM,
    balanceBeforeM: before, balanceAfterM: after, valueCents: valueDelta, valueAfterCents: valueAfter,
    sourceType: source.type, sourceId: source.id, sourceRef: source.ref, reverses, reason, occurredAt: opts.occurredAt || new Date(), createdBy: userId,
  }], { session });
  return { movement, material: { id: m._id, name: m.name, branchId: m.branchId, currentQtyM: after, valueCents: valueAfter } };
}

module.exports = { postMaterialMovement, fmtQ };

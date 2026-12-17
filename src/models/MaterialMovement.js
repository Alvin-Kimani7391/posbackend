const { Schema, model } = require('mongoose');
const { MATERIAL_MOVEMENT_TYPES, MATERIAL_SOURCE_TYPES } = require('../constants/waterMaterials');
const int = { type: Number, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
/** Immutable material stock ledger row. Corrections are new rows (reversal / adjustment), never edits. */
const materialMovementSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  materialId: { type: Schema.Types.ObjectId, ref: 'WaterMaterial', required: true },
  type: { type: String, enum: MATERIAL_MOVEMENT_TYPES, required: true },
  direction: { type: String, enum: ['IN', 'OUT'], required: true },
  quantityM: { ...int, required: true, min: 1 },
  balanceBeforeM: { ...int, required: true },
  balanceAfterM: { ...int, required: true },
  valueCents: { ...int, required: true, default: 0 },       // cost moved by this row
  valueAfterCents: { ...int, required: true },
  sourceType: { type: String, enum: MATERIAL_SOURCE_TYPES, required: true },
  sourceId: { type: Schema.Types.ObjectId, required: true },
  sourceRef: { type: String },
  reverses: { type: Schema.Types.ObjectId, ref: 'MaterialMovement' },
  reason: { type: String, trim: true, maxlength: 300 },
  occurredAt: { type: Date, required: true, default: Date.now },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: { createdAt: true, updatedAt: false } });
materialMovementSchema.index({ businessId: 1, materialId: 1, occurredAt: -1 });
materialMovementSchema.index({ businessId: 1, branchId: 1, occurredAt: -1 });
materialMovementSchema.index({ businessId: 1, sourceType: 1, sourceId: 1 });
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'deleteMany', 'findOneAndDelete', 'replaceOne']) {
  materialMovementSchema.pre(op, function () { throw new Error('Material movements are immutable; post a reversal or adjustment instead'); });
}
module.exports = model('MaterialMovement', materialMovementSchema);

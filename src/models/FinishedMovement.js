const { Schema, model } = require('mongoose');
const { FINISHED_MOVEMENT_TYPES, FINISHED_SOURCE_TYPES, LOCATIONS } = require('../constants/waterFinished');
const int = { type: Number, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
/** Immutable finished-goods ledger row. Corrections are new rows, never edits. */
const finishedMovementSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  productId: { type: Schema.Types.ObjectId, ref: 'WaterProduct', required: true },
  lotId: { type: Schema.Types.ObjectId, ref: 'FinishedLot', required: true },
  location: { type: String, enum: LOCATIONS, required: true },
  batchId: { type: Schema.Types.ObjectId, ref: 'ProductionBatch', required: true },
  batchNo: { type: String },
  type: { type: String, enum: FINISHED_MOVEMENT_TYPES, required: true },
  direction: { type: String, enum: ['IN', 'OUT'], required: true },
  quantityUnits: { ...int, required: true, min: 1 },
  balanceBefore: { ...int, required: true }, balanceAfter: { ...int, required: true },
  valueCents: { ...int, required: true, default: 0 }, valueAfterCents: { ...int, required: true },
  sourceType: { type: String, enum: FINISHED_SOURCE_TYPES, required: true },
  sourceId: { type: Schema.Types.ObjectId, required: true }, sourceRef: String,
  reverses: { type: Schema.Types.ObjectId, ref: 'FinishedMovement' },
  reason: { type: String, trim: true, maxlength: 300 },
  occurredAt: { type: Date, required: true, default: Date.now },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: { createdAt: true, updatedAt: false } });
finishedMovementSchema.index({ businessId: 1, productId: 1, occurredAt: -1 });
finishedMovementSchema.index({ businessId: 1, branchId: 1, occurredAt: -1 });
finishedMovementSchema.index({ businessId: 1, batchId: 1, occurredAt: -1 });
finishedMovementSchema.index({ businessId: 1, sourceType: 1, sourceId: 1 });
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'deleteMany', 'findOneAndDelete', 'replaceOne']) {
  finishedMovementSchema.pre(op, function () { throw new Error('Finished-goods movements are immutable; post a reversal or adjustment instead'); });
}
module.exports = model('FinishedMovement', finishedMovementSchema);

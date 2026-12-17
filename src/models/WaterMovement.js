const { Schema, model } = require('mongoose');
const { MOVEMENT_TYPES, SOURCE_TYPES } = require('../constants/water');

/** Immutable water ledger. One row per change to a tank balance. Corrections are NEW rows (reversals / adjustments), never edits. */
const waterMovementSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  tankId: { type: Schema.Types.ObjectId, ref: 'WaterTank', required: true },
  type: { type: String, enum: MOVEMENT_TYPES, required: true },
  direction: { type: String, enum: ['IN', 'OUT'], required: true },
  quantityMl: { type: Number, required: true, min: 1 },          // always positive; direction gives the sign
  balanceBeforeMl: { type: Number, required: true, min: 0 },
  balanceAfterMl: { type: Number, required: true, min: 0 },
  valueCents: { type: Number, required: true, min: 0, default: 0 },    // cost carried IN / OUT with this water
  valueAfterCents: { type: Number, required: true, min: 0, default: 0 },
  // The transaction that caused this movement. Required: a stock movement with no source cannot be audited.
  sourceType: { type: String, enum: SOURCE_TYPES, required: true },
  sourceId: { type: Schema.Types.ObjectId, required: true },
  sourceRef: { type: String, trim: true },                        // human number, e.g. WR-000012
  reverses: { type: Schema.Types.ObjectId, ref: 'WaterMovement' },
  reason: { type: String, trim: true, maxlength: 300 },
  occurredAt: { type: Date, default: Date.now },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: { createdAt: true, updatedAt: false } });

waterMovementSchema.index({ businessId: 1, tankId: 1, occurredAt: -1 });
waterMovementSchema.index({ businessId: 1, branchId: 1, type: 1, occurredAt: -1 });
waterMovementSchema.index({ businessId: 1, sourceType: 1, sourceId: 1 });
// The same source can never post the same kind of movement to the same tank twice (duplicate-posting guard).
waterMovementSchema.index({ businessId: 1, sourceType: 1, sourceId: 1, tankId: 1, type: 1 }, { unique: true });

const blockUpdate = function blockUpdate(next) { next(new Error('Water movements are immutable: post a reversal or an adjustment instead')); };
waterMovementSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne'], blockUpdate);
waterMovementSchema.pre(['deleteOne', 'deleteMany', 'findOneAndDelete'], blockUpdate);

module.exports = model('WaterMovement', waterMovementSchema);

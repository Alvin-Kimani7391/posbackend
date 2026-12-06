const { Schema, model } = require('mongoose');
const { ADJUSTMENT_CATEGORIES } = require('../constants/water');

/** The source document of a manual tank adjustment (reason + authorised user are mandatory). */
const waterAdjustmentSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  adjustmentNo: { type: String, required: true },
  tankId: { type: Schema.Types.ObjectId, ref: 'WaterTank', required: true },
  deltaMl: { type: Number, required: true, validate: { validator: (n) => Number.isInteger(n) && n !== 0, message: 'deltaMl must be a non-zero whole number' } }, // + adds, - removes
  category: { type: String, enum: ADJUSTMENT_CATEGORIES, default: 'OTHER' },
  reason: { type: String, required: true, trim: true, minlength: 5, maxlength: 300 },
  readingId: { type: Schema.Types.ObjectId, ref: 'WaterReading' },
  movementId: { type: Schema.Types.ObjectId, ref: 'WaterMovement' },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });
waterAdjustmentSchema.index({ businessId: 1, adjustmentNo: 1 }, { unique: true });
waterAdjustmentSchema.index({ businessId: 1, tankId: 1, createdAt: -1 });
module.exports = model('WaterAdjustment', waterAdjustmentSchema);

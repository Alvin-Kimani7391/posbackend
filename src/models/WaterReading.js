const { Schema, model } = require('mongoose');
const { READING_STATUSES } = require('../constants/water');

/**
 * A physical tank measurement. It only FLAGS a variance against the system balance; it never changes stock by itself.
 * A manager with water.tanks.adjust then resolves it: post the adjustment, or dismiss it with a note.
 */
const waterReadingSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  readingNo: { type: String, required: true },
  tankId: { type: Schema.Types.ObjectId, ref: 'WaterTank', required: true },
  systemMl: { type: Number, required: true, min: 0 },     // balance in the system at the moment of the reading
  measuredMl: { type: Number, required: true, min: 0 },
  varianceMl: { type: Number, required: true },           // measured - system (negative = water missing)
  toleranceMl: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: READING_STATUSES, required: true },
  note: { type: String, trim: true, maxlength: 300 },
  readBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  readAt: { type: Date, default: Date.now },
  resolution: {
    type: new Schema({
      action: { type: String, enum: ['ADJUST', 'DISMISS'] }, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date,
      note: String, adjustmentId: { type: Schema.Types.ObjectId, ref: 'WaterAdjustment' },
    }, { _id: false }),
    default: undefined,
  },
}, { timestamps: true });
waterReadingSchema.index({ businessId: 1, readingNo: 1 }, { unique: true });
waterReadingSchema.index({ businessId: 1, tankId: 1, readAt: -1 });
waterReadingSchema.index({ businessId: 1, branchId: 1, status: 1, readAt: -1 });
module.exports = model('WaterReading', waterReadingSchema);

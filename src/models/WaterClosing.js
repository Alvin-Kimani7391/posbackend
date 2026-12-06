const { Schema, model } = require('mongoose');
const { CLOSING_STATUSES } = require('../constants/waterSales');
/** Daily business closing: a frozen snapshot of the five reconciliations. Variances are FLAGGED, never auto-adjusted. */
const schema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true }, branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  dayKey: { type: String, required: true },                // YYYY-MM-DD in the business time zone
  from: Date, to: Date, status: { type: String, enum: CLOSING_STATUSES, default: 'OPEN' },
  inputs: { type: Schema.Types.Mixed }, sections: { type: Schema.Types.Mixed }, variances: { type: [Schema.Types.Mixed], default: [] },
  preparedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  closedAt: Date, closedBy: { type: Schema.Types.ObjectId, ref: 'User' }, reviewNote: String,
}, { timestamps: true });
schema.index({ businessId: 1, branchId: 1, dayKey: 1 }, { unique: true });
module.exports = model('WaterClosing', schema);

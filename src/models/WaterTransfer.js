const { Schema, model } = require('mongoose');

/** Water moved between two tanks of the SAME kind and branch (RAW -> RAW, PURIFIED -> PURIFIED). RAW -> PURIFIED is purification (phase 3). */
const waterTransferSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  transferNo: { type: String, required: true },
  fromTankId: { type: Schema.Types.ObjectId, ref: 'WaterTank', required: true },
  toTankId: { type: Schema.Types.ObjectId, ref: 'WaterTank', required: true },
  quantityMl: { type: Number, required: true, min: 1 },
  valueCents: { type: Number, default: 0, min: 0 },   // cost that travels with the water
  note: { type: String, trim: true, maxlength: 300 },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });
waterTransferSchema.index({ businessId: 1, transferNo: 1 }, { unique: true });
waterTransferSchema.index({ businessId: 1, branchId: 1, createdAt: -1 });
module.exports = model('WaterTransfer', waterTransferSchema);

const { Schema, model } = require('mongoose');
const { LOCATIONS } = require('../constants/waterFinished');
const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
/** Finished stock of ONE production batch at ONE location (batch traceability + batch-specific cost). Balance changes only via finishedLedger.service. */
const finishedLotSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  productId: { type: Schema.Types.ObjectId, ref: 'WaterProduct', required: true },
  location: { type: String, enum: LOCATIONS, required: true },
  batchId: { type: Schema.Types.ObjectId, ref: 'ProductionBatch', required: true },
  batchNo: { type: String, required: true },
  producedAt: { type: Date, required: true },
  expiryDate: { type: Date },
  unitCostCents: { ...int, default: 0 },                // cost snapshot per unit from the batch (never rewritten)
  qtyUnits: { ...int, default: 0 },
  valueCents: { ...int, default: 0 },
  rev: { ...int, default: 0 },
}, { timestamps: true });
finishedLotSchema.index({ businessId: 1, branchId: 1, productId: 1, location: 1, batchId: 1 }, { unique: true });
finishedLotSchema.index({ businessId: 1, productId: 1, qtyUnits: 1 });
module.exports = model('FinishedLot', finishedLotSchema);

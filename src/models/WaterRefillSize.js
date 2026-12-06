const { Schema, model } = require('mongoose');
const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
/** A refill size (container) with its own price. volumeMl is the water dispensed per container. Custom quantities use pricePerLitre. */
const schema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  key: { type: String, required: true, trim: true, lowercase: true, maxlength: 30 },
  label: { type: String, required: true, trim: true, maxlength: 40 },
  volumeMl: { ...int, required: true, min: 1 },
  priceCents: { ...int, default: 0 },
  wholesalePriceCents: { ...int, default: 0 },
  dispensingCostCents: { ...int, default: 0 },     // other direct cost per container (e.g. cap, seal, labour); 0 for customer-owned containers
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
}, { timestamps: true });
schema.index({ businessId: 1, branchId: 1, key: 1 }, { unique: true });
module.exports = model('WaterRefillSize', schema);

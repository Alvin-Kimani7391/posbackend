const { Schema, model } = require('mongoose');
const { CUSTOMER_CATEGORIES, PRICE_LEVELS } = require('../constants/waterSales');
const int = { type: Number, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
/** Water customer. balanceCents = what the customer owes (credit sales - payments); changed ONLY inside sale / payment transactions. */
const schema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  phone: { type: String, trim: true, maxlength: 20 },
  company: { type: String, trim: true, maxlength: 120 },
  category: { type: String, enum: CUSTOMER_CATEGORIES, default: 'INDIVIDUAL' },
  priceLevel: { type: String, enum: PRICE_LEVELS, default: 'RETAIL' },
  creditLimitCents: { ...int, min: 0, default: 0 },
  balanceCents: { ...int, default: 0 },
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  rev: { ...int, default: 0 },
}, { timestamps: true });
schema.index({ businessId: 1, branchId: 1, name: 1 });
schema.index({ businessId: 1, phone: 1 });
module.exports = model('WaterCustomer', schema);

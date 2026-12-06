const { Schema, model } = require('mongoose');
const { PAY_METHODS } = require('../constants/waterSales');
/** A customer settles part of their credit balance. Immutable record; reversing = a new negative-free void flag handled by finance. */
const schema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true }, branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  paymentNo: { type: String, required: true }, customerId: { type: Schema.Types.ObjectId, ref: 'WaterCustomer', required: true },
  method: { type: String, enum: PAY_METHODS.filter((m) => m !== 'CREDIT'), required: true }, amountCents: { type: Number, required: true, min: 1 },
  reference: { type: String, trim: true, maxlength: 60 }, paidAt: { type: Date, default: Date.now }, createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: { createdAt: true, updatedAt: false } });
schema.index({ businessId: 1, paymentNo: 1 }, { unique: true });
schema.index({ businessId: 1, branchId: 1, paidAt: -1 });
module.exports = model('WaterCustomerPayment', schema);

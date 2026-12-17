const { Schema, model } = require('mongoose');
/** Money paid to a supplier against an untreated-water delivery (WaterReceipt). Immutable; paid so far = sum of these rows. */
const schema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true }, branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  paymentNo: { type: String, required: true }, receiptId: { type: Schema.Types.ObjectId, ref: 'WaterReceipt', required: true },
  supplierId: { type: Schema.Types.ObjectId, ref: 'Supplier' }, supplierName: String,
  method: { type: String, enum: ['CASH', 'MPESA', 'BANK'], required: true }, amountCents: { type: Number, required: true, min: 1 },
  reference: { type: String, trim: true, maxlength: 60 }, note: { type: String, trim: true, maxlength: 200 }, paidAt: { type: Date, default: Date.now }, createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: { createdAt: true, updatedAt: false } });
schema.index({ businessId: 1, paymentNo: 1 }, { unique: true });
schema.index({ businessId: 1, receiptId: 1 });
schema.index({ businessId: 1, branchId: 1, paidAt: -1 });
module.exports = model('WaterReceiptPayment', schema);

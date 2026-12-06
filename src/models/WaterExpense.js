const { Schema, model } = require('mongoose');
const { EXPENSE_CATEGORIES, EXPENSE_TREATMENTS, EXPENSE_STATUSES, ALLOCATION_BASES, PAY_METHODS } = require('../constants/waterSales');
const int = { type: Number, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
const schema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true }, branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  expenseNo: { type: String, required: true },
  category: { type: String, enum: EXPENSE_CATEGORIES, required: true },
  description: { type: String, required: true, trim: true, maxlength: 300 },
  amountCents: { ...int, required: true, min: 1 },
  incurredAt: { type: Date, required: true },
  payee: { type: String, trim: true, maxlength: 120 },
  paymentMethod: { type: String, enum: PAY_METHODS.filter((m) => m !== 'CREDIT').concat(['UNPAID']), default: 'CASH' }, // UNPAID = payable, not cash out yet
  department: { type: String, trim: true, maxlength: 60 },
  treatment: { type: String, enum: EXPENSE_TREATMENTS, default: 'OPERATING' },
  allocation: { basis: { type: String, enum: ALLOCATION_BASES, default: 'NONE' }, targetType: { type: String, enum: ['PurificationBatch', 'ProductionBatch', null] }, targetId: Schema.Types.ObjectId, note: String },
  receiptRef: { type: String, trim: true, maxlength: 80 },
  status: { type: String, enum: EXPENSE_STATUSES, default: 'PENDING' },
  decision: { at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, reason: String },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
schema.index({ businessId: 1, expenseNo: 1 }, { unique: true });
schema.index({ businessId: 1, branchId: 1, incurredAt: -1 });
module.exports = model('WaterExpense', schema);

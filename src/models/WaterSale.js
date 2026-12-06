const { Schema, model } = require('mongoose');
const { SALE_KINDS, SALE_STATUSES, PAY_METHODS } = require('../constants/waterSales');
const int = { type: Number, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
const line = new Schema({
  kind: { type: String, enum: SALE_KINDS, required: true },
  productId: { type: Schema.Types.ObjectId, ref: 'WaterProduct' }, refillSizeId: { type: Schema.Types.ObjectId, ref: 'WaterRefillSize' },
  name: { type: String, required: true },
  quantity: { ...int, required: true, min: 1 },          // containers (refill) or single units (bottled, cartons already converted)
  cartons: { ...int, default: 0 }, looseUnits: { ...int, default: 0 },
  waterMl: { ...int, default: 0 },                       // refill: total ml dispensed for the line
  unitPriceCents: { ...int, required: true, min: 0 }, discountCents: { ...int, default: 0, min: 0 },
  lineTotalCents: { ...int, required: true, min: 0 },
  costCents: { ...int, default: 0 },                     // cost-of-sales snapshot (water cost + dispensing OR FIFO lot cost)
  lots: { type: [{ lotId: Schema.Types.ObjectId, batchNo: String, units: Number, valueCents: Number, returned: { type: Number, default: 0 }, returnedValueCents: { type: Number, default: 0 } }], default: [] },
  returnedUnits: { ...int, default: 0 }, returnedValueCents: { ...int, default: 0 }, returnedCostCents: { ...int, default: 0 },
}, { _id: true });
const pay = new Schema({ method: { type: String, enum: PAY_METHODS, required: true }, amountCents: { ...int, required: true, min: 1 }, reference: { type: String, trim: true, maxlength: 60 }, receiptCode: { type: String, trim: true, maxlength: 20 }, channel: { type: String, maxlength: 10 } }, { _id: false });
/** One sale = one receipt. Stock + water are deducted in the same transaction that creates it; a failure leaves nothing behind. */
const schema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  saleNo: { type: String, required: true },
  status: { type: String, enum: SALE_STATUSES, default: 'COMPLETED' },
  customerId: { type: Schema.Types.ObjectId, ref: 'WaterCustomer' }, customerName: String,
  lines: { type: [line], default: [] },
  grossCents: { ...int, default: 0 }, discountCents: { ...int, default: 0 }, totalCents: { ...int, default: 0 },
  returnsCents: { ...int, default: 0 }, returnsCostCents: { ...int, default: 0 },
  costCents: { ...int, default: 0 }, refillCostCents: { ...int, default: 0 }, bottledCostCents: { ...int, default: 0 },
  refillRevenueCents: { ...int, default: 0 }, bottledRevenueCents: { ...int, default: 0 },
  refillLitresMl: { ...int, default: 0 },
  payments: { type: [pay], default: [] }, paidCents: { ...int, default: 0 }, creditCents: { ...int, default: 0 },
  soldAt: { type: Date, default: Date.now }, createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  returns: { type: [{ at: Date, by: Schema.Types.ObjectId, reason: String, units: Number, valueCents: Number, refundMethod: String }], default: [] },
  waterMoves: { type: [{ tankId: Schema.Types.ObjectId, ml: Number, valueCents: Number }], default: [] },
  writeOffCostCents: { ...int, default: 0 },           // cost of water already dispensed on a voided refill (not restored): reported in the P&L
  voided: { at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, reason: String, waterRestored: Boolean, refundMethod: String },
  note: { type: String, trim: true, maxlength: 300 },
}, { timestamps: true });
schema.index({ businessId: 1, saleNo: 1 }, { unique: true });
schema.index({ businessId: 1, branchId: 1, soldAt: -1 });
schema.index({ businessId: 1, customerId: 1, soldAt: -1 });
module.exports = model('WaterSale', schema);

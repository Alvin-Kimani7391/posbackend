const { Schema, model } = require('mongoose');
const { RECEIPT_STATUSES } = require('../constants/water');

const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };

/**
 * An untreated-water delivery. accepted = delivered - delivery loss. The tank goes up by `acceptedMl`, never by `deliveredMl`,
 * and the whole cost (water + transport) is carried by the accepted litres, so lost water never "disappears" from the cost.
 */
const waterReceiptSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  receiptNo: { type: String, required: true },
  tankId: { type: Schema.Types.ObjectId, ref: 'WaterTank', required: true },
  supplierId: { type: Schema.Types.ObjectId, ref: 'Supplier' },
  supplierName: { type: String, required: true, trim: true, maxlength: 120 }, // snapshot: stays correct if the supplier is renamed
  supplierKey: { type: String },                                              // supplierId or lower-cased name, for the duplicate-invoice guard
  invoiceNo: { type: String, trim: true, maxlength: 60 },
  deliveredAt: { type: Date, required: true },
  deliveredMl: { ...int, required: true, min: 1 },
  deliveryLossMl: { ...int, default: 0 },
  acceptedMl: { ...int, required: true, min: 1 },
  allowedLossMl: { ...int, default: 0 },          // what the configured allowance would have permitted for this delivery
  lossExceedsAllowance: { type: Boolean, default: false },
  lossReason: { type: String, trim: true, maxlength: 300 },
  purchaseCostCents: { ...int, default: 0 },
  transportCostCents: { ...int, default: 0 },
  totalCostCents: { ...int, default: 0 },
  receivedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  notes: { type: String, trim: true, maxlength: 500 },
  attachments: { type: [new Schema({ url: { type: String, required: true, maxlength: 600 }, name: { type: String, trim: true, maxlength: 120 } }, { _id: false })], default: [] },
  status: { type: String, enum: RECEIPT_STATUSES, default: 'POSTED' },
  movementId: { type: Schema.Types.ObjectId, ref: 'WaterMovement' },
  reversal: {
    type: new Schema({ at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, reason: String, movementId: { type: Schema.Types.ObjectId, ref: 'WaterMovement' } }, { _id: false }),
    default: undefined,
  },
}, { timestamps: true });

waterReceiptSchema.index({ businessId: 1, receiptNo: 1 }, { unique: true });
waterReceiptSchema.index({ businessId: 1, branchId: 1, deliveredAt: -1 });
waterReceiptSchema.index({ businessId: 1, tankId: 1, deliveredAt: -1 });
// A supplier's invoice / delivery note can be booked once. A reversed receipt frees the number so it can be entered correctly.
waterReceiptSchema.index(
  { businessId: 1, supplierKey: 1, invoiceNo: 1 },
  { unique: true, partialFilterExpression: { status: 'POSTED', invoiceNo: { $type: 'string' } } }
);

module.exports = model('WaterReceipt', waterReceiptSchema);

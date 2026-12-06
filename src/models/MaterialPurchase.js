const { Schema, model } = require('mongoose');
const { PURCHASE_STATUSES, PAYMENT_METHODS } = require('../constants/waterMaterials');
const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };

const lineSchema = new Schema({
  materialId: { type: Schema.Types.ObjectId, ref: 'WaterMaterial', required: true },
  name: String, sku: String, purchaseUnit: String, stockUnit: String,   // snapshots: history survives a rename
  conversionM: { ...int, required: true, min: 1 },
  orderedPurchaseQtyM: { ...int, required: true, min: 1 },
  receivedPurchaseQtyM: { ...int, default: 0 },
  unitCostCents: { ...int, required: true },                              // per PURCHASE unit (per carton)
  lineCents: { ...int, required: true },                                  // ordered qty x unit cost
  receivedValueCents: { ...int, default: 0 },                             // landed value received so far (line value + allocated charges)
}, { _id: true });

const receiptSchema = new Schema({
  receiptNo: { type: String, required: true },
  receivedAt: { type: Date, required: true },
  receivedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  deliveryNote: { type: String, trim: true, maxlength: 60 },
  notes: { type: String, trim: true, maxlength: 300 },
  status: { type: String, enum: ['POSTED', 'REVERSED'], default: 'POSTED' },
  chargesCents: { ...int, default: 0 },
  lines: [new Schema({
    lineId: { type: Schema.Types.ObjectId, required: true }, materialId: { type: Schema.Types.ObjectId, required: true },
    purchaseQtyM: { ...int, required: true }, stockQtyM: { ...int, required: true }, valueCents: { ...int, required: true }, chargeCents: { ...int, default: 0 },
    movementId: { type: Schema.Types.ObjectId, ref: 'MaterialMovement' },
  }, { _id: false })],
  reversal: { type: new Schema({ at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, reason: String }, { _id: false }), default: undefined },
});

const paymentSchema = new Schema({
  paymentNo: { type: String, required: true },
  amountCents: { ...int, required: true, min: 1 },
  method: { type: String, enum: PAYMENT_METHODS, required: true },
  reference: { type: String, trim: true, maxlength: 60 },
  paidAt: { type: Date, required: true },
  paidBy: { type: Schema.Types.ObjectId, ref: 'User' },
});

/**
 * A purchase of raw materials. Stock changes ONLY when goods are received (one or many receipts: partial deliveries), never when the order is made.
 * transport + other charges are landed on the received materials pro rata to value, so the stock value includes them.
 */
const materialPurchaseSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  purchaseNo: { type: String, required: true },
  supplierId: { type: Schema.Types.ObjectId, ref: 'Supplier' },
  supplierName: { type: String, required: true, trim: true, maxlength: 120 },
  invoiceNo: { type: String, trim: true, maxlength: 60 },
  supplierKey: { type: String },
  invoiceKey: { type: String },
  orderedAt: { type: Date, required: true },
  expectedAt: Date,
  lines: { type: [lineSchema], validate: (v) => v.length > 0 },
  subtotalCents: { ...int, default: 0 },
  transportCents: { ...int, default: 0 },
  otherChargesCents: { ...int, default: 0 },
  totalCents: { ...int, default: 0 },
  chargesAllocatedCents: { ...int, default: 0 },
  status: { type: String, enum: PURCHASE_STATUSES, default: 'DRAFT' },
  approval: { type: new Schema({ required: Boolean, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date, note: String, rejectedReason: String }, { _id: false }), default: undefined },
  receipts: { type: [receiptSchema], default: [] },
  payments: { type: [paymentSchema], default: [] },
  paidCents: { ...int, default: 0 },
  notes: { type: String, trim: true, maxlength: 500 },
  cancel: { type: new Schema({ at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, reason: String }, { _id: false }), default: undefined },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });
materialPurchaseSchema.index({ businessId: 1, purchaseNo: 1 }, { unique: true });
materialPurchaseSchema.index({ businessId: 1, branchId: 1, orderedAt: -1 });
materialPurchaseSchema.index({ businessId: 1, supplierId: 1, orderedAt: -1 });
// A supplier invoice can be booked once. `invoiceKey` is removed when a purchase is cancelled, which frees the number.
materialPurchaseSchema.index({ businessId: 1, invoiceKey: 1 }, { unique: true, partialFilterExpression: { invoiceKey: { $type: 'string' } } });
module.exports = model('MaterialPurchase', materialPurchaseSchema);

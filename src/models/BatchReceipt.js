const { Schema, model } = require('mongoose');

/**
 * Append-only ledger: one row per supplier receipt into a batch. Written only by purchase receiving,
 * in the same transaction as the batch update. Never edited; supplier returns do not reverse it.
 */
const batchReceiptSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
    branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
    purchaseId: { type: Schema.Types.ObjectId, ref: 'Purchase', required: true },
    purchaseNumber: { type: String },
    productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    variantId: { type: Schema.Types.ObjectId, ref: 'ProductVariant', default: null },
    batchId: { type: Schema.Types.ObjectId, ref: 'Batch', required: true },
    batchNumber: { type: String, required: true },
    location: { type: String, enum: ['RETAIL', 'WAREHOUSE'], required: true },
    quantity: { type: Number, required: true, min: 0 }, // base units
    receivedAt: { type: Date, default: Date.now },
    receiptKey: { type: String, required: true }, // purchaseId:lineIndex:batchIndex
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

batchReceiptSchema.index({ businessId: 1, receiptKey: 1 }, { unique: true });
batchReceiptSchema.index({ businessId: 1, batchId: 1 });

module.exports = model('BatchReceipt', batchReceiptSchema);

const { Schema, model } = require('mongoose');
const moneyFields = require('../utils/moneySchemaPlugin');

const saleItemSchema = new Schema(
  {
    productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    variantId: { type: Schema.Types.ObjectId, ref: 'ProductVariant' },

    // --- snapshots: captured at sale time, NEVER re-derived from the live
    // Product/ProductVariant document. If the product's price or name
    // changes tomorrow, this line on yesterday's receipt must not change. ---
    nameSnapshot: { type: String, required: true },
    skuSnapshot: { type: String, required: true },
    barcodeSnapshot: { type: String },

    quantity: { type: Number, required: true, min: 0.001 },  // in the SOLD unit (unitName); older lines = base units
    // Unit conversion: sold in a bigger unit (3 bundles) -> unitPrice / costPriceSnapshot are per THAT unit and
    // baseQuantity (36 packets) is what left stock. Older lines have none of these = base unit.
    unitId: { type: Schema.Types.ObjectId },
    unitName: { type: String },
    unitFactor: { type: Number },
    baseQuantity: { type: Number },
    unitPrice: { type: Number, required: true },        // integer cents, authoritative price at sale time
    // Which price produced unitPrice. RETAIL = default (all older/garage/repair lines); WHOLESALE = MOQ reached; OVERRIDE = manual.
    priceType: { type: String, enum: ['RETAIL', 'WHOLESALE', 'OVERRIDE', 'CONTRACT'], default: 'RETAIL' },
    costPriceSnapshot: { type: Number, required: true }, // integer cents, for profit calculation
    // Wholesale value of ONE sold unit (cents) at sale time, when a wholesale price exists. Lets reports show how much
    // MORE a retail sale earned than the same goods would have earned at the wholesale price.
    wholesaleValueSnapshot: { type: Number },

    discount: { type: Number, default: 0 },   // integer cents, this line's share of item-level discount
    taxRate: { type: Number, default: 0 },    // percent, snapshotted from the product at sale time
    taxAmount: { type: Number, default: 0 },  // integer cents
    total: { type: Number, required: true },  // integer cents, this line's final total (after discount, tax-inclusive)

    refundedQuantity: { type: Number, default: 0 }, // running total already refunded - never let refunds exceed (quantity - refundedQuantity)

    batchId: { type: Schema.Types.ObjectId, ref: 'Batch' }, // first allocated batch (kept for older clients/reports)
    // Every batch this line was taken from (FEFO can span several). Used for recall tracing and cancel/refund.
    batchAllocations: [{
      _id: false,
      batchId: { type: Schema.Types.ObjectId, ref: 'Batch' },
      batchNumber: String,
      expiryDate: Date,
      manufacturingDate: Date,
      unitCostCents: Number,
      quantity: Number,           // BASE units taken from this batch
      restoredQuantity: { type: Number, default: 0 }, // base units already put back by refunds / cancellation
      quantityBefore: Number,     // batch balance before this sale
      quantityAfter: Number,      // batch balance after this sale
      productId: { type: Schema.Types.ObjectId, ref: 'Product' },
      variantId: { type: Schema.Types.ObjectId, ref: 'ProductVariant' },
      saleId: { type: Schema.Types.ObjectId },
    }],
    serialNumbers: [{ type: String }],
  },
  { _id: false }
);

const saleSchema = new Schema(
  {
    businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true, index: true },

    receiptNumber: { type: String, required: true },
    invoiceNumber: { type: String },

    // Sale mode. RETAIL (default, every older sale) sells shop-floor stock; WHOLESALE sells WAREHOUSE stock (warehouseId)
    // at wholesale prices. Stock, cancels and refunds follow this.
    channel: { type: String, enum: ['RETAIL', 'WHOLESALE'], default: 'RETAIL' },
    warehouseId: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
    dueDate: { type: Date }, // credit / part-paid wholesale invoices: when the customer should pay

    customerId: { type: Schema.Types.ObjectId, ref: 'Customer' },
    cashierId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    shiftId: { type: Schema.Types.ObjectId, ref: 'CashShift' },

    items: { type: [saleItemSchema], required: true, validate: (v) => v.length > 0 },

    // --- money fields: integer cents ---
    subtotal: { type: Number, required: true },
    itemDiscount: { type: Number, default: 0 },
    cartDiscount: { type: Number, default: 0 },
    tax: { type: Number, default: 0 },
    total: { type: Number, required: true },
    amountPaid: { type: Number, default: 0 },
    balance: { type: Number, default: 0 }, // total - amountPaid (>0 means owed as credit)

    paymentStatus: { type: String, enum: ['PAID', 'PARTIAL', 'UNPAID', 'CREDIT'], default: 'PAID' },
    saleStatus: { type: String, enum: ['COMPLETED', 'CANCELLED'], default: 'COMPLETED' },

    source: { type: String, enum: ['POS', 'ONLINE', 'SYNC', 'REPAIR', 'GARAGE', 'LAYAWAY', 'RESTAURANT', 'ACCOMMODATION'], default: 'POS' },

    restaurantBillId: { type: Schema.Types.ObjectId, ref: 'RestaurantBill' }, // set on the Sale created when a restaurant bill is paid

    restaurantOrderId: { type: Schema.Types.ObjectId, ref: 'RestaurantOrder' },
    stayId: { type: Schema.Types.ObjectId, ref: 'Stay' }, // set on the invoice issued when a guest checks out
    prescriptionId: { type: Schema.Types.ObjectId, ref: 'Prescription' }, // pharmacy: set when this sale dispensed a prescription
    dispensingId: { type: Schema.Types.ObjectId, ref: 'DispensingRecord' },
    poisonsBookId: { type: Schema.Types.ObjectId, ref: 'PoisonsBookEntry' }, // pharmacy: Part I poison sold without a prescription
    layawayId: { type: Schema.Types.ObjectId, ref: 'Layaway' }, // set on the invoice created when a layaway is collected (or its cancellation fee is kept)
    tradeInIds: [{ type: Schema.Types.ObjectId, ref: 'TradeIn' }], // devices taken in part-payment on this sale
    jobCardId: { type: Schema.Types.ObjectId, ref: 'JobCard' }, // set on the invoice created when a garage job card is collected
    repairJobId: { type: Schema.Types.ObjectId, ref: 'RepairJob' }, // set on the invoice created when a repair is collected
    notes: { type: String },

    // Offline-sync dedup fields (full sync engine is a later phase, but the
    // dedup key is cheap to support from day one).
    clientTransactionId: { type: String },
    deviceId: { type: String },



        // --- offline ---
    soldAt: { type: Date, default: Date.now },   // when the sale REALLY happened (createdAt = when the server saved it)
    syncedAt: { type: Date },
    isOffline: { type: Boolean, default: false },
    localSeq: { type: Number },                  // per-device receipt sequence
    catalogVersion: { type: String },
    clockSkewMs: { type: Number },
    grantId: { type: String },
    reviewStatus: { type: String, enum: ['NONE', 'PENDING', 'RESOLVED'], default: 'NONE' },
    reviewFlags: [{ _id: false, code: String, severity: { type: String, enum: ['INFO', 'WARN', 'HIGH'] }, detail: String }],

        reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    reviewNote: { type: String },


    cancelledAt: { type: Date },
    cancelledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    cancelReason: { type: String },
  },
  { timestamps: true }
);

saleSchema.index({ businessId: 1, branchId: 1, createdAt: -1 });
saleSchema.index({ businessId: 1, receiptNumber: 1 }, { unique: true });
saleSchema.index({ businessId: 1, customerId: 1 });
saleSchema.index({ businessId: 1, channel: 1, soldAt: -1 });
saleSchema.index({ businessId: 1, cashierId: 1 });
saleSchema.index({ businessId: 1, updatedAt: 1 });
// OLD - buggy, causes false duplicate-key collisions:
// saleSchema.index({ businessId: 1, branchId: 1, deviceId: 1, clientTransactionId: 1 }, { unique: true, sparse: true });

// NEW - only enforced when BOTH offline-sync fields are actually present,
// so ordinary sales (no deviceId/clientTransactionId) never collide.
saleSchema.index(
  { businessId: 1, branchId: 1, deviceId: 1, clientTransactionId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      deviceId: { $type: 'string' },
      clientTransactionId: { $type: 'string' },
    },
  }
);


saleSchema.index({ createdAt: -1 });
saleSchema.index({ saleStatus: 1, createdAt: -1 });


saleSchema.index({ businessId: 1, branchId: 1, soldAt: -1 });
saleSchema.index({ businessId: 1, reviewStatus: 1 });
// A device can never reuse a local receipt sequence number.
saleSchema.index(
  { businessId: 1, deviceId: 1, localSeq: 1 },
  { unique: true, partialFilterExpression: { localSeq: { $type: 'number' } } }
);



moneyFields(
  saleSchema,
  ['subtotal', 'itemDiscount', 'cartDiscount', 'tax', 'total', 'amountPaid', 'balance'],
  { items: ['unitPrice', 'costPriceSnapshot', 'wholesaleValueSnapshot', 'discount', 'taxAmount', 'total'] }
);

// Every Sale report nets out refunds (sales, profit, tax, units) on the day of the original sale.
saleSchema.pre('aggregate', function netRefunds() {
  const p = this.pipeline();
  p.splice(p[0] && p[0].$match ? 1 : 0, 0, ...require('../utils/netOfRefunds')());
});

module.exports = model('Sale', saleSchema);
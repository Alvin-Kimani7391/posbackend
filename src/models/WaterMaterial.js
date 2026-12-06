const { Schema, model } = require('mongoose');
const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
/**
 * A raw material kept in one branch. `currentQtyM` / `valueCents` are a CACHE of the MaterialMovement ledger: changed ONLY by
 * materialLedger.service#postMaterialMovement (same transaction as the movement row). Never $set them anywhere else.
 * Stock is always held in the STOCK unit; `conversionM` says how many stock units one PURCHASE unit holds (carton of 1,000 pieces -> 1000000).
 */
const waterMaterialSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  sku: { type: String, required: true, trim: true, uppercase: true, maxlength: 40 },
  categoryId: { type: Schema.Types.ObjectId, ref: 'MaterialCategory', required: true },
  stockUnit: { type: String, required: true, trim: true, lowercase: true, maxlength: 20 },
  purchaseUnit: { type: String, required: true, trim: true, lowercase: true, maxlength: 20 },
  conversionM: { ...int, required: true, min: 1, default: 1000 },
  currentQtyM: { ...int, default: 0 },
  valueCents: { ...int, default: 0 },
  minQtyM: { ...int, default: 0 },
  reorderQtyM: { ...int, default: 0 },        // suggested order size (in stock units)
  preferredSupplierId: { type: Schema.Types.ObjectId, ref: 'Supplier' },
  notes: { type: String, trim: true, maxlength: 400 },
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  rev: { type: Number, default: 0 },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
waterMaterialSchema.index({ businessId: 1, branchId: 1, sku: 1 }, { unique: true });
waterMaterialSchema.index({ businessId: 1, branchId: 1, status: 1, name: 1 });
module.exports = model('WaterMaterial', waterMaterialSchema);

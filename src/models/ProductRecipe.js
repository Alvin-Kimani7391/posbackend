const { Schema, model } = require('mongoose');
const { RECIPE_STATUSES } = require('../constants/waterProducts');
const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
/**
 * One VERSION of a product's bill of materials, per ONE finished unit. DRAFT can be edited; once ACTIVE it is frozen (a change = a new version),
 * and ARCHIVED when replaced. `costSnapshot` freezes the estimated cost at activation so old and new versions can be compared, and so a price rise
 * never rewrites what a past version cost. Completed production batches (phase 7) store their own actual cost.
 */
const recipeSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  productId: { type: Schema.Types.ObjectId, ref: 'WaterProduct', required: true },
  version: { ...int, required: true, min: 1 },
  status: { type: String, enum: RECIPE_STATUSES, default: 'DRAFT' },
  effectiveFrom: Date,
  waterPerUnitMl: { ...int, required: true, min: 1 },     // purified water in ONE unit (defaults to the product volume)
  lines: [new Schema({
    materialId: { type: Schema.Types.ObjectId, ref: 'WaterMaterial', required: true },
    name: String, sku: String, stockUnit: String,
    quantityM: { ...int, required: true, min: 1 },        // stock units (thousandths) per ONE finished unit
  }, { _id: true })],
  overheads: [new Schema({ name: { type: String, required: true, trim: true, maxlength: 60 }, amountCents: { ...int, required: true } }, { _id: true })], // per unit: labour, electricity ...
  wastagePercent: { type: Number, default: 0, min: 0, max: 50 },   // expected wastage allowance on water + materials
  notes: { type: String, trim: true, maxlength: 400 },
  costSnapshot: { type: Schema.Types.Mixed },
  activatedAt: Date, activatedBy: { type: Schema.Types.ObjectId, ref: 'User' }, archivedAt: Date,
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
recipeSchema.index({ businessId: 1, productId: 1, version: 1 }, { unique: true });
recipeSchema.index({ businessId: 1, productId: 1, status: 1 });
// at most ONE active version per product
recipeSchema.index({ productId: 1 }, { unique: true, partialFilterExpression: { status: 'ACTIVE' }, name: 'one_active_recipe' });
module.exports = model('ProductRecipe', recipeSchema);

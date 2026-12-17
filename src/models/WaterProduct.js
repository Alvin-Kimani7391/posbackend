const { Schema, model } = require('mongoose');
const { PACKAGING_TYPES, PRODUCT_STATUSES } = require('../constants/waterProducts');
const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
const carton = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 40 },
  quantity: { ...int, required: true, min: 1 },          // units in the carton; a carton is a SELLING unit, stock stays in single units
  isDefault: { type: Boolean, default: false }, active: { type: Boolean, default: true },
}, { _id: true });
/** A finished bottled-water product (one per size / pack type). Cost and recipe live on ProductRecipe; stock arrives in phase 8. */
const waterProductSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  sku: { type: String, required: true, trim: true, uppercase: true, maxlength: 40 },
  barcode: { type: String, trim: true, maxlength: 40 },
  volumeMl: { ...int, required: true, min: 1 },
  packagingType: { type: String, enum: PACKAGING_TYPES, default: 'BOTTLE' },
  sellingPriceCents: { ...int, default: 0 },
  wholesalePriceCents: { ...int, default: 0 },
  standardCostCents: { ...int, default: 0 },             // owner-configured standard cost per unit (0 = none)
  reorderLevel: { ...int, default: 0 },                  // finished units
  qualityRequirements: { type: [{ type: String, trim: true, maxlength: 120 }], default: [] },
  cartons: { type: [carton], default: [] },
  currentRecipeId: { type: Schema.Types.ObjectId, ref: 'ProductRecipe' },
  status: { type: String, enum: PRODUCT_STATUSES, default: 'active' },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' }, updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
waterProductSchema.index({ businessId: 1, branchId: 1, sku: 1 }, { unique: true });
waterProductSchema.index({ businessId: 1, barcode: 1 }, { unique: true, partialFilterExpression: { barcode: { $type: 'string' } } });
module.exports = model('WaterProduct', waterProductSchema);

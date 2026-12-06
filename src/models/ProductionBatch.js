const { Schema, model } = require('mongoose');
const { BATCH_STATUSES } = require('../constants/waterProduction');
const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
const by = { type: Schema.Types.ObjectId, ref: 'User' };

/**
 * One bottling run. Recipe, product facts and planned requirements are SNAPSHOTTED at creation, so editing the product or recipe later never
 * changes a batch. `consumption` holds what was ACTUALLY used and its cost (a cost snapshot: later price rises never rewrite it).
 */
const productionBatchSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  batchNo: { type: String, required: true },
  productId: { type: Schema.Types.ObjectId, ref: 'WaterProduct', required: true },
  productName: String, sku: String, volumeMl: int,
  recipeId: { type: Schema.Types.ObjectId, ref: 'ProductRecipe', required: true },
  recipeVersion: int,
  tankId: { type: Schema.Types.ObjectId, ref: 'WaterTank', required: true },
  tankName: String,
  status: { type: String, enum: BATCH_STATUSES, default: 'DRAFT' },
  plannedUnits: { ...int, required: true, min: 1 },
  plannedDate: Date,
  line: { type: String, trim: true, maxlength: 60 },
  operatorId: by, operatorName: String, supervisorId: by, supervisorName: String,
  notes: { type: String, trim: true, maxlength: 400 },
  qualityRequirements: { type: [String], default: [] },
  recipe: {                                           // frozen copy of what ONE unit needs
    waterPerUnitMl: int, wastagePercent: Number,
    lines: [new Schema({ materialId: Schema.Types.ObjectId, name: String, sku: String, stockUnit: String, quantityM: int }, { _id: false })],
    overheads: [new Schema({ name: String, amountCents: int }, { _id: false })],
  },
  planned: {                                          // requirements for plannedUnits (incl. expected wastage) + estimated cost at creation
    waterMl: int, estimatedCostCents: int,
    materials: [new Schema({ materialId: Schema.Types.ObjectId, name: String, sku: String, stockUnit: String, quantityM: int }, { _id: false })],
  },
  approvedAt: Date, approvedBy: by, startedAt: Date, startedBy: by,
  consumption: {
    type: new Schema({
      startedUnits: int, waterMl: int, waterCostCents: int, waterMovementId: Schema.Types.ObjectId,
      materials: [new Schema({
        materialId: Schema.Types.ObjectId, name: String, sku: String, stockUnit: String,
        usedM: int, recoveredM: int, netM: int, costCents: int, movementId: Schema.Types.ObjectId, unplanned: Boolean,
      }, { _id: false })],
      directCosts: [new Schema({ name: String, amountCents: int }, { _id: false })],
      materialCostCents: int, directCostCents: int, totalCostCents: int,
      notes: String, recordedAt: Date, recordedBy: by,
    }, { _id: false }),
    default: undefined,
  },
  inspection: {
    type: new Schema({
      acceptedUnits: int, rejectedUnits: int, normalRejectUnits: int, abnormalRejectUnits: int,
      rejectReasons: [new Schema({ reason: String, units: int }, { _id: false })],
      checklist: [new Schema({ item: String, passed: Boolean, note: String }, { _id: false })],
      note: String, at: Date, by,
    }, { _id: false }),
    default: undefined,
  },
  result: {                                           // final cost snapshot (set at inspection)
    type: new Schema({
      totalCostCents: int, abnormalLossCents: int, productCostCents: int, costPerAcceptedUnitCents: int, costPerStartedUnitCents: int,
    }, { _id: false }),
    default: undefined,
  },
  stockTransferredUnits: { ...int, default: 0 },      // raised by phase 8 when accepted units are moved into finished goods
  cancellation: { type: new Schema({ at: Date, by, reason: String }, { _id: false }), default: undefined },
  reversal: { type: new Schema({ at: Date, by, reason: String }, { _id: false }), default: undefined },
  createdBy: by,
}, { timestamps: true });

productionBatchSchema.index({ businessId: 1, batchNo: 1 }, { unique: true });
productionBatchSchema.index({ businessId: 1, branchId: 1, status: 1, createdAt: -1 });
productionBatchSchema.index({ businessId: 1, productId: 1, createdAt: -1 });
module.exports = model('ProductionBatch', productionBatchSchema);

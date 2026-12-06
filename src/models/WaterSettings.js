const { Schema, model } = require('mongoose');
const { WATER_SOURCES, COSTING_METHODS, DEFAULT_PURIFICATION, DEFAULT_BOTTLE_SIZES } = require('../constants/water');

const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
const bottleSize = new Schema({
  key: { type: String, required: true, trim: true, lowercase: true, maxlength: 30 },
  label: { type: String, required: true, trim: true, maxlength: 40 },
  volumeMl: { ...int, required: true, min: 1 },
  cartonSize: { ...int, default: 1, min: 1 },  // bottles in one carton (a carton is a SELLING unit, not a product)
  active: { type: Boolean, default: true },
}, { _id: false });

// One document per business. Nothing here is hard-coded anywhere else: change a number here and the whole module follows.
const waterSettingsSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true, unique: true },
  setup: {
    completed: { type: Boolean, default: false },
    completedAt: Date,
    completedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  waterSource: { type: String, enum: WATER_SOURCES, default: 'SUPPLIER' },
  // Delivery loss allowance: "allowanceMl may be lost per perDeliveryMl delivered" (e.g. 500 L per 6,000 L). perDeliveryMl = 0 -> not enforced.
  deliveryLoss: {
    allowanceMl: { ...int, default: 0 },
    perDeliveryMl: { ...int, default: 0 },
    requireReasonWhenExceeded: { type: Boolean, default: true },
  },
  // Purification yield used for EXPECTED output (phase 3). The operator always enters the ACTUAL output.
  purification: {
    inputMl: { ...int, default: DEFAULT_PURIFICATION.inputMl, min: 1 },
    outputMl: { ...int, default: DEFAULT_PURIFICATION.outputMl, min: 1 },
    maxVariancePercent: { type: Number, default: DEFAULT_PURIFICATION.maxVariancePercent, min: 0, max: 100 },
    costPerBatchCents: { ...int, default: DEFAULT_PURIFICATION.costPerBatchCents },
  },
  tanks: {
    readingTolerancePercent: { type: Number, default: 0.5, min: 0, max: 20 }, // a physical reading within this % of capacity is "matched"
  },
  costing: { method: { type: String, enum: COSTING_METHODS, default: 'WEIGHTED_AVERAGE' } },
  // Phase 5: a material purchase whose total reaches this amount must be approved before goods can be received (0 = never needed).
  materials: { approvalThresholdCents: { ...int, default: 0 } },
  qualityControl: {
    required: { type: Boolean, default: true },
    maxRejectPercent: { type: Number, default: 2, min: 0, max: 100 },
    // Phase 4: a released batch needs a PASSED test with a test reference. Turn off only if the business approves without recording tests.
    requireTestBeforeRelease: { type: Boolean, default: true },
  },
  bottleSizes: { type: [bottleSize], default: () => DEFAULT_BOTTLE_SIZES.map((b) => ({ ...b })) },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

module.exports = model('WaterSettings', waterSettingsSchema);

const { Schema, model } = require('mongoose');
const { BATCH_STATUSES, QC_APPROVAL_STATUSES, QC_TEST_STATUSES, CONSUMABLE_UNITS } = require('../constants/water');

const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };

/**
 * One purification run: untreated water leaves a RAW tank and clean water enters a PURIFIED tank.
 *   expected = input x configured yield (snapshot kept, so later settings changes never rewrite history)
 *   actual   = what the operator measured coming out
 * Cost: the raw water's cost leaves the raw tank with the water, process cost (filters, power, chemicals) is added, and the
 * WHOLE amount lands on the actual clean litres, so purification loss is never hidden: 3 L at 0.5455 -> 2 L at 0.8182 each.
 */
const purificationBatchSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  batchNo: { type: String, required: true },
  fromTankId: { type: Schema.Types.ObjectId, ref: 'WaterTank', required: true },
  toTankId: { type: Schema.Types.ObjectId, ref: 'WaterTank', required: true },
  purifiedAt: { type: Date, required: true },

  inputMl: { ...int, required: true, min: 1 },
  expectedOutputMl: { ...int, required: true },
  actualOutputMl: { ...int, required: true, min: 1 },
  varianceMl: { type: Number, required: true },        // actual - expected (negative = shortfall)
  variancePercent: { type: Number, default: 0 },
  toleranceMl: { ...int, default: 0 },
  exceedsTolerance: { type: Boolean, default: false },
  varianceReason: { type: String, trim: true, maxlength: 300 },
  lossMl: { type: Number, required: true },            // input - actual
  standardLossMl: { type: Number, required: true },    // input - expected (the loss the yield allows for)
  excessLossMl: { ...int, default: 0 },                // shortfall below expected
  gainMl: { ...int, default: 0 },                      // output above expected
  yieldSnapshot: {
    type: new Schema({ inputMl: Number, outputMl: Number, maxVariancePercent: Number }, { _id: false }),
    required: true,
  },

  rawCostCents: { ...int, default: 0 },                // cost of the untreated water used (leaves the raw tank)
  processCostCents: { ...int, default: 0 },            // filters / power / chemicals for this run
  totalCostCents: { ...int, default: 0 },              // raw + process = cost carried into the purified tank

  // Phase 4: which machine / process line ran this batch (optional until the branch has lines)
  lineId: { type: Schema.Types.ObjectId, ref: 'PurificationLine' },
  lineName: { type: String, trim: true, maxlength: 80 },
  // what the process cost is made of (processCostCents is the SUM of these three)
  costBreakdown: {
    type: new Schema({ processingCents: { ...int, default: 0 }, electricityCents: { ...int, default: 0 }, consumablesCents: { ...int, default: 0 } }, { _id: false }),
    default: undefined,
  },
  consumables: {
    type: [new Schema({
      name: { type: String, required: true, trim: true, maxlength: 80 },
      quantity: { type: Number, required: true, min: 0 },
      unit: { type: String, enum: CONSUMABLE_UNITS, default: 'piece' },
      costCents: { ...int, default: 0 },
    }, { _id: false })],
    default: undefined,
  },
  // Phase 4: quality release. Older batches have no `quality` and are treated as NOT_REQUIRED.
  quality: {
    type: new Schema({
      required: { type: Boolean, default: false },
      approvalStatus: { type: String, enum: QC_APPROVAL_STATUSES, default: 'NOT_REQUIRED' },
      testStatus: { type: String, enum: QC_TEST_STATUSES, default: 'NOT_REQUIRED' },
      latestTestRef: { type: String, trim: true, maxlength: 60 },
      heldMl: { ...int, default: 0 },                     // litres of this batch still held in the clean tank
      tests: {                                            // every test ever recorded (retests are added, never overwritten)
        type: [new Schema({
          ref: { type: String, required: true, trim: true, maxlength: 60 },
          result: { type: String, enum: ['PASSED', 'FAILED'], required: true },
          testedAt: { type: Date, required: true },
          by: { type: Schema.Types.ObjectId, ref: 'User' },
          notes: { type: String, trim: true, maxlength: 300 },
        }, { _id: false })],
        default: [],
      },
      decidedAt: Date,
      decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
      decisionNote: { type: String, trim: true, maxlength: 300 },   // release note, or the rejection reason
      rejectMovementId: { type: Schema.Types.ObjectId, ref: 'WaterMovement' },
    }, { _id: false }),
    default: undefined,
  },

  operatorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  notes: { type: String, trim: true, maxlength: 500 },
  status: { type: String, enum: BATCH_STATUSES, default: 'POSTED' },
  outMovementId: { type: Schema.Types.ObjectId, ref: 'WaterMovement' },
  inMovementId: { type: Schema.Types.ObjectId, ref: 'WaterMovement' },
  reversal: {
    type: new Schema({
      at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, reason: String,
      outMovementId: { type: Schema.Types.ObjectId, ref: 'WaterMovement' }, inMovementId: { type: Schema.Types.ObjectId, ref: 'WaterMovement' },
    }, { _id: false }),
    default: undefined,
  },
}, { timestamps: true });

purificationBatchSchema.index({ businessId: 1, batchNo: 1 }, { unique: true });
purificationBatchSchema.index({ businessId: 1, branchId: 1, purifiedAt: -1 });
purificationBatchSchema.index({ businessId: 1, fromTankId: 1, purifiedAt: -1 });
purificationBatchSchema.index({ businessId: 1, toTankId: 1, purifiedAt: -1 });
purificationBatchSchema.index({ businessId: 1, branchId: 1, 'quality.approvalStatus': 1, status: 1 });
purificationBatchSchema.index({ businessId: 1, lineId: 1, purifiedAt: -1 });

module.exports = model('PurificationBatch', purificationBatchSchema);

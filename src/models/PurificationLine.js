const { Schema, model } = require('mongoose');
const { LINE_STATUSES } = require('../constants/water');

const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };

/**
 * A purification machine / process line (e.g. "RO Machine 1"). Each line may carry its own yield; anything left empty falls back to the
 * business-wide purification settings. Batches remember the line and the yield that was applied, so editing a line never rewrites history.
 */
const purificationLineSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  code: { type: String, required: true, trim: true, uppercase: true, maxlength: 20 },
  notes: { type: String, trim: true, maxlength: 400 },
  status: { type: String, enum: LINE_STATUSES, default: 'active' },
  yield: {
    type: new Schema({
      inputMl: { ...int, min: 1 }, outputMl: { ...int, min: 1 },     // both or neither
      maxVariancePercent: { type: Number, min: 0, max: 100 },
      costPerBatchCents: { ...int },
    }, { _id: false }),
    default: undefined,
  },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

purificationLineSchema.index({ businessId: 1, branchId: 1, code: 1 }, { unique: true });
purificationLineSchema.index({ businessId: 1, branchId: 1, status: 1 });

module.exports = model('PurificationLine', purificationLineSchema);

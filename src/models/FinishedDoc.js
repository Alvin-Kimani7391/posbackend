const { Schema, model } = require('mongoose');
const { DOC_KINDS, DOC_STATUSES, LOCATIONS } = require('../constants/waterFinished');
const int = { type: Number, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };
const by = { type: Schema.Types.ObjectId, ref: 'User' };
/** A finished-goods document: production receipt, transfer, adjustment or stock count. Lines say exactly which lots were touched. */
const finishedDocSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  docNo: { type: String, required: true },
  kind: { type: String, enum: DOC_KINDS, required: true },
  status: { type: String, enum: DOC_STATUSES, required: true },
  productId: { type: Schema.Types.ObjectId, ref: 'WaterProduct', required: true },
  productName: String,
  batchId: { type: Schema.Types.ObjectId, ref: 'ProductionBatch' }, batchNo: String,
  fromLocation: { type: String, enum: LOCATIONS }, toLocation: { type: String, enum: LOCATIONS },
  category: String,
  units: { ...int, default: 0 }, valueCents: { ...int, default: 0 },
  lines: [new Schema({ lotId: Schema.Types.ObjectId, toLotId: Schema.Types.ObjectId, batchNo: String, units: int, valueCents: int }, { _id: false })],
  // stock count
  systemUnits: int, countedUnits: int, varianceUnits: int,
  reason: { type: String, trim: true, maxlength: 300 }, note: { type: String, trim: true, maxlength: 300 },
  expiryDate: Date,
  resolution: { type: new Schema({ action: String, at: Date, by, reason: String }, { _id: false }), default: undefined },
  reversal: { type: new Schema({ at: Date, by, reason: String }, { _id: false }), default: undefined },
  createdBy: by,
}, { timestamps: true });
finishedDocSchema.index({ businessId: 1, docNo: 1 }, { unique: true });
finishedDocSchema.index({ businessId: 1, branchId: 1, kind: 1, createdAt: -1 });
finishedDocSchema.index({ businessId: 1, batchId: 1 });
module.exports = model('FinishedDoc', finishedDocSchema);

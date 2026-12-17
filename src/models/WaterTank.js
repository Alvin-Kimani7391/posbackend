const { Schema, model } = require('mongoose');
const { TANK_KINDS } = require('../constants/water');

const int = { type: Number, min: 0, validate: { validator: Number.isInteger, message: '{PATH} must be a whole number' } };

/**
 * A water tank. `currentMl` and `valueCents` are a CACHE of the movement ledger: they are changed ONLY by
 * services/water/ledger.service.js#postMovement (same transaction as the WaterMovement row). Never $set them anywhere else.
 * `valueCents` is the cost of the water in the tank (weighted average), so the cost per litre = valueCents / litres.
 */
const waterTankSchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  code: { type: String, required: true, trim: true, uppercase: true, maxlength: 20 },
  kind: { type: String, enum: TANK_KINDS, required: true },
  location: { type: String, trim: true, maxlength: 120 },
  notes: { type: String, trim: true, maxlength: 400 },
  capacityMl: { ...int, required: true, min: 1 },
  currentMl: { ...int, default: 0 },
  valueCents: { ...int, default: 0 },
  // Clean water in this tank that is still waiting for quality release (phase 4). Usable water = currentMl - heldMl. Changed ONLY by ledger.service.
  heldMl: { ...int, default: 0 },
  lowWarnMl: { ...int, default: 0 },       // at or below: "low" (orange/red depending on kind)
  criticalMl: { ...int, default: 0 },      // at or below: "critical" (red)
  nearFullPercent: { type: Number, default: 90, min: 50, max: 100 },
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  rev: { type: Number, default: 0 },       // bumped by every balance change: optimistic guard against concurrent writers
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

waterTankSchema.index({ businessId: 1, branchId: 1, code: 1 }, { unique: true });
waterTankSchema.index({ businessId: 1, branchId: 1, kind: 1, status: 1 });

module.exports = model('WaterTank', waterTankSchema);

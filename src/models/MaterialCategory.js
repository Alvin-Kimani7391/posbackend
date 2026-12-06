const { Schema, model } = require('mongoose');
const materialCategorySchema = new Schema({
  businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
  key: { type: String, required: true, trim: true, lowercase: true, maxlength: 40 },
  name: { type: String, required: true, trim: true, maxlength: 60 },
  examples: { type: String, trim: true, maxlength: 120 },
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
materialCategorySchema.index({ businessId: 1, key: 1 }, { unique: true });
module.exports = model('MaterialCategory', materialCategorySchema);

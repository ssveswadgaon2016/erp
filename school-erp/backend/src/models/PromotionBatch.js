const mongoose = require('mongoose');

const PROMOTION_ACTIONS = ['promote', 'retain', 'left', 'graduated'];

const correctionAuditSchema = new mongoose.Schema(
  {
    previousAction: { type: String, enum: PROMOTION_ACTIONS },
    previousToClassName: { type: String, trim: true, default: '' },
    previousToSection: { type: String, trim: true, default: '' },
    previousToRollNumber: { type: Number, default: null },
    newAction: { type: String, enum: PROMOTION_ACTIONS },
    newToClassName: { type: String, trim: true, default: '' },
    newToSection: { type: String, trim: true, default: '' },
    newToRollNumber: { type: Number, default: null },
    reason: { type: String, required: true, trim: true },
    correctedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    correctedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const promotionEntrySchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
    },
    studentCode: { type: String, trim: true, default: '' },
    studentName: { type: String, trim: true, default: '' },
    action: { type: String, enum: PROMOTION_ACTIONS, required: true },
    fromClassName: { type: String, trim: true, default: '' },
    fromSection: { type: String, trim: true, default: '' },
    fromRollNumber: { type: Number, default: null },
    toClassId: { type: mongoose.Schema.Types.ObjectId, ref: 'SchoolClass', default: null },
    toClassName: { type: String, trim: true, default: '' },
    toSection: { type: String, trim: true, default: '' },
    toRollNumber: { type: Number, default: null },
    remarks: { type: String, trim: true, default: '' },
    correctionHistory: { type: [correctionAuditSchema], default: [] },
  },
  { _id: false }
);

const promotionBatchSchema = new mongoose.Schema(
  {
    fromAcademicYear: { type: String, required: true, trim: true },
    toAcademicYear: { type: String, required: true, trim: true },
    sourceClassId: { type: mongoose.Schema.Types.ObjectId, ref: 'SchoolClass', default: null },
    sourceClassName: { type: String, required: true, trim: true },
    sourceSection: { type: String, trim: true, default: '' },
    status: {
      type: String,
      enum: ['committed', 'partially_corrected'],
      default: 'committed',
    },
    counts: {
      promoted: { type: Number, default: 0 },
      retained: { type: Number, default: 0 },
      left: { type: Number, default: 0 },
      graduated: { type: Number, default: 0 },
    },
    entries: { type: [promotionEntrySchema], default: [] },
    remarks: { type: String, trim: true, default: '' },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  {
    timestamps: true,
  }
);

promotionBatchSchema.index({ fromAcademicYear: 1, toAcademicYear: 1, createdAt: -1 });

const PromotionBatch = mongoose.model('PromotionBatch', promotionBatchSchema);

module.exports = {
  PromotionBatch,
  PROMOTION_ACTIONS,
};

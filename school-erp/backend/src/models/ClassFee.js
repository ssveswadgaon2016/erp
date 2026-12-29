const mongoose = require('mongoose');

const classFeeSchema = new mongoose.Schema(
  {
    academicYear: {
      type: String,
      trim: true,
    },
    classPattern: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    breakdown: {
      admission: { type: Number, default: 0, min: 0 },
      bdf: { type: Number, default: 0, min: 0 },
      tuition: { type: Number, default: 0, min: 0 },
      exam: { type: Number, default: 0, min: 0 },
      computer: { type: Number, default: 0, min: 0 },
      sport: { type: Number, default: 0, min: 0 },
      medical: { type: Number, default: 0, min: 0 },
      craft: { type: Number, default: 0, min: 0 },
      library: { type: Number, default: 0, min: 0 },
      laboratory: { type: Number, default: 0, min: 0 },
      misc: { type: Number, default: 0, min: 0 },
      other: { type: Number, default: 0, min: 0 },
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    version: {
      type: Number,
      default: 0,
    },
    auditHistory: {
      type: [
        {
          action: {
            type: String,
            enum: ['created', 'updated'],
            required: true,
          },
          academicYear: { type: String, trim: true, default: '' },
          classPattern: { type: String, trim: true, default: '' },
          previousTotalAmount: { type: Number, default: null },
          newTotalAmount: { type: Number, required: true },
          previousBreakdown: { type: mongoose.Schema.Types.Mixed, default: null },
          newBreakdown: { type: mongoose.Schema.Types.Mixed, default: {} },
          paidStudentsCount: { type: Number, default: 0 },
          paymentCount: { type: Number, default: 0 },
          confirmedAfterPayments: { type: Boolean, default: false },
          reason: { type: String, trim: true, default: '' },
          actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
          actorName: { type: String, trim: true, default: '' },
          actorRole: { type: String, trim: true, default: '' },
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
  },
  {
    timestamps: true,
    // Prevent Mongoose startup from mutating legacy classPattern_1 unique index
    // before the explicit Phase 1B backfill and index cutover script runs.
    autoIndex: false,
  }
);

classFeeSchema.index(
  { academicYear: 1, classPattern: 1 },
  { unique: true, name: 'unique_classfee_year_pattern' }
);

const ClassFee = mongoose.model('ClassFee', classFeeSchema);

module.exports = ClassFee;

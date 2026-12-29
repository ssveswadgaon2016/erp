const mongoose = require('mongoose');

const ADJUSTMENT_TYPES = [
  'discount',
  'late_fee',
  'sync',
  'credit_refund',
  'old_due_correction',
  'discount_reversal',
  'late_fee_reversal',
];

const feeAdjustmentSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      required: true,
      enum: ADJUSTMENT_TYPES,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    reason: {
      type: String,
      trim: true,
      default: '',
    },
    appliedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    appliedAt: {
      type: Date,
      default: Date.now,
    },
    sourcePaymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Payment',
      default: null,
    },
  },
  { _id: true }
);

const feeSchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
      index: true,
    },
    academicYear: {
      type: String,
      trim: true,
    },
    obligationAcademicYear: {
      type: String,
      trim: true,
    },
    feeCategory: {
      type: String,
      enum: ['current_year', 'old_dues'],
      default: 'current_year',
    },
    baseFee: {
      type: Number,
      min: 0,
    },
    discountTotal: {
      type: Number,
      default: 0,
      min: 0,
    },
    lateFeeTotal: {
      type: Number,
      default: 0,
      min: 0,
    },
    overpaidCredit: {
      type: Number,
      default: 0,
      min: 0,
    },
    adjustments: {
      type: [feeAdjustmentSchema],
      default: [],
    },
    assignmentRemarks: {
      type: String,
      trim: true,
      default: '',
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    version: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    paidAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    dueAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: ['unpaid', 'partial', 'paid'],
      default: 'unpaid',
    },
    installments: [
      {
        dueDate: {
          type: Date,
        },
        amount: {
          type: Number,
          min: 0,
        },
        paidAmount: {
          type: Number,
          default: 0,
          min: 0,
        },
      },
    ],
  },
  {
    timestamps: true,
    // Prevent Mongoose startup from silently mutating legacy unique indexes
    // before the explicit Phase 1B backfill and index cutover script runs.
    autoIndex: false,
  }
);

feeSchema.index(
  { studentId: 1, academicYear: 1, feeCategory: 1 },
  { unique: true, name: 'unique_fee_student_year_category' }
);
feeSchema.index(
  { academicYear: 1, feeCategory: 1, status: 1 },
  { name: 'fee_year_category_status' }
);

const Fee = mongoose.model('Fee', feeSchema);
Fee.ADJUSTMENT_TYPES = ADJUSTMENT_TYPES;

module.exports = Fee;

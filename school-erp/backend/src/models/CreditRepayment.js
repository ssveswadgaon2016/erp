const mongoose = require('mongoose');

const REPAYMENT_PAYMENT_MODES = ['cash', 'upi', 'bank', 'cheque', 'other'];
const REPAYMENT_STATUSES = ['posted', 'reversed'];

const repaymentAuditEntrySchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ['created', 'reversed'],
      required: true,
    },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    actorName: { type: String, trim: true, default: '' },
    actorRole: { type: String, trim: true, default: '' },
    reason: { type: String, trim: true, default: '' },
    changes: { type: mongoose.Schema.Types.Mixed, default: {} },
    at: { type: Date, default: Date.now },
  },
  { _id: true }
);

const creditRepaymentSchema = new mongoose.Schema(
  {
    creditId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditEntry',
      required: true,
      index: true,
    },
    sourceNameSnapshot: {
      type: String,
      trim: true,
      default: '',
    },
    principalAmount: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: 'Principal repayment amount must be a whole rupee integer',
      },
    },
    interestAmount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: 'Interest amount must be a whole rupee integer',
      },
    },
    interestExpenseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Expense',
      default: null,
    },
    date: {
      type: Date,
      required: true,
      default: Date.now,
      index: true,
    },
    academicYear: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FinancialAccount',
      required: true,
      index: true,
    },
    accountNameSnapshot: {
      type: String,
      trim: true,
      default: '',
    },
    paymentMode: {
      type: String,
      trim: true,
      lowercase: true,
      enum: REPAYMENT_PAYMENT_MODES,
      default: 'cash',
    },
    referenceNo: {
      type: String,
      trim: true,
    },
    remarks: {
      type: String,
      trim: true,
      default: '',
      maxlength: 1000,
    },
    status: {
      type: String,
      enum: REPAYMENT_STATUSES,
      default: 'posted',
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    reversedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    reversedAt: {
      type: Date,
      default: null,
    },
    reversalReason: {
      type: String,
      trim: true,
      default: '',
    },
    auditHistory: {
      type: [repaymentAuditEntrySchema],
      default: [],
    },
    idempotencyKey: {
      type: String,
      trim: true,
    },
    requestFingerprint: {
      type: String,
      trim: true,
    },
    version: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
  }
);

creditRepaymentSchema.index({ creditId: 1, date: -1 });
creditRepaymentSchema.index({ status: 1, date: -1 });
creditRepaymentSchema.index(
  { referenceNo: 1 },
  {
    unique: true,
    partialFilterExpression: { referenceNo: { $type: 'string' } },
    name: 'unique_repayment_reference_no',
  }
);
creditRepaymentSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    name: 'unique_repayment_idempotency_key',
  }
);

const CreditRepayment = mongoose.model('CreditRepayment', creditRepaymentSchema);

module.exports = {
  CreditRepayment,
  REPAYMENT_PAYMENT_MODES,
  REPAYMENT_STATUSES,
};

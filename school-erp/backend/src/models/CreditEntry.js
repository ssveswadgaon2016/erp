const mongoose = require('mongoose');

const CREDIT_CLASSIFICATIONS = ['repayable_loan', 'contribution', 'other_credit'];
const CREDIT_PAYMENT_MODES = ['cash', 'upi', 'bank', 'cheque', 'other'];
const CREDIT_STATUSES = ['posted', 'reversed'];

const creditAttachmentSchema = new mongoose.Schema(
  {
    fileName: { type: String, trim: true, default: '' },
    fileMimeType: { type: String, trim: true, required: true },
    fileSize: { type: Number, required: true, min: 1 },
    fileData: { type: String, required: true },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const creditAuditEntrySchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ['created', 'repayment_posted', 'repayment_reversed', 'reversed', 'attachment_added'],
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

const creditEntrySchema = new mongoose.Schema(
  {
    sourceName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 140,
    },
    classification: {
      type: String,
      required: true,
      enum: CREDIT_CLASSIFICATIONS,
      index: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: 'Credit amount must be a whole rupee integer',
      },
    },
    repaidAmount: {
      type: Number,
      default: 0,
      min: 0,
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
      enum: CREDIT_PAYMENT_MODES,
      default: 'cash',
    },
    referenceNo: {
      type: String,
      trim: true,
    },
    contactDetails: {
      type: String,
      trim: true,
      default: '',
      maxlength: 160,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 1000,
    },
    status: {
      type: String,
      enum: CREDIT_STATUSES,
      default: 'posted',
      index: true,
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
    attachments: {
      type: [creditAttachmentSchema],
      default: [],
    },
    auditHistory: {
      type: [creditAuditEntrySchema],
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

creditEntrySchema.index({ classification: 1, status: 1, date: -1 });
creditEntrySchema.index({ accountId: 1, date: -1 });
creditEntrySchema.index({ sourceName: 1, date: -1 });
creditEntrySchema.index(
  { referenceNo: 1 },
  {
    unique: true,
    partialFilterExpression: { referenceNo: { $type: 'string' } },
    name: 'unique_credit_reference_no',
  }
);
creditEntrySchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    name: 'unique_credit_idempotency_key',
  }
);

const CreditEntry = mongoose.model('CreditEntry', creditEntrySchema);

module.exports = {
  CreditEntry,
  CREDIT_CLASSIFICATIONS,
  CREDIT_PAYMENT_MODES,
  CREDIT_STATUSES,
};

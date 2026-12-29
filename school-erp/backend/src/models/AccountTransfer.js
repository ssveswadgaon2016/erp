const mongoose = require('mongoose');

const TRANSFER_PAYMENT_MODES = ['cash', 'upi', 'bank', 'cheque', 'other'];
const TRANSFER_STATUSES = ['posted', 'reversed'];

const transferAuditEntrySchema = new mongoose.Schema(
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

const accountTransferSchema = new mongoose.Schema(
  {
    fromAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FinancialAccount',
      required: true,
      index: true,
    },
    fromAccountNameSnapshot: {
      type: String,
      trim: true,
      default: '',
    },
    toAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FinancialAccount',
      required: true,
      index: true,
    },
    toAccountNameSnapshot: {
      type: String,
      trim: true,
      default: '',
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: 'Transfer amount must be a whole rupee integer',
      },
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
    transferRef: {
      type: String,
      required: true,
      trim: true,
    },
    paymentMode: {
      type: String,
      trim: true,
      lowercase: true,
      enum: TRANSFER_PAYMENT_MODES,
      default: 'bank',
    },
    remarks: {
      type: String,
      trim: true,
      default: '',
      maxlength: 1000,
    },
    status: {
      type: String,
      enum: TRANSFER_STATUSES,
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
      type: [transferAuditEntrySchema],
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

accountTransferSchema.index({ date: -1, status: 1 });
accountTransferSchema.index(
  { transferRef: 1 },
  {
    unique: true,
    name: 'unique_account_transfer_ref',
  }
);
accountTransferSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    name: 'unique_transfer_idempotency_key',
  }
);

const AccountTransfer = mongoose.model('AccountTransfer', accountTransferSchema);

module.exports = {
  AccountTransfer,
  TRANSFER_PAYMENT_MODES,
  TRANSFER_STATUSES,
};

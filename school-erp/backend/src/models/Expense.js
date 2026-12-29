const mongoose = require('mongoose');

const EXPENSE_CATEGORIES = [
  'salary',
  'electricity',
  'maintenance',
  'transport',
  'event',
  'interest',
  'other',
];

const EXPENSE_PAYMENT_MODES = ['cash', 'upi', 'bank', 'cheque', 'other'];
const EXPENSE_STATUSES = ['posted', 'reversed'];

const expenseAttachmentSchema = new mongoose.Schema(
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

const expenseAuditEntrySchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ['created', 'corrected', 'reversed', 'attachment_added'],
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

const expenseSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
    },
    category: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      index: true,
    },
    categoryLabel: {
      type: String,
      trim: true,
      default: '',
    },
    amount: {
      type: Number,
      required: true,
      min: 0.01,
    },
    date: {
      type: Date,
      required: true,
      default: Date.now,
    },
    academicYear: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    voucherNo: {
      type: String,
      trim: true,
    },
    vendor: {
      name: { type: String, trim: true, default: '' },
      contact: { type: String, trim: true, default: '' },
      invoiceNo: { type: String, trim: true, default: '' },
    },
    paymentMode: {
      type: String,
      trim: true,
      lowercase: true,
      enum: EXPENSE_PAYMENT_MODES,
      default: 'cash',
    },
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FinancialAccount',
      default: null,
      index: true,
    },
    accountNameSnapshot: {
      type: String,
      trim: true,
      default: '',
    },
    creditId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditEntry',
      default: null,
      index: true,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
    },
    status: {
      type: String,
      enum: EXPENSE_STATUSES,
      default: 'posted',
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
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
    originalSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
    },
    auditHistory: {
      type: [expenseAuditEntrySchema],
      default: [],
    },
    attachments: {
      type: [expenseAttachmentSchema],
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

expenseSchema.index({ date: -1, category: 1 });
expenseSchema.index({ createdBy: 1, date: -1 });
expenseSchema.index({ status: 1, academicYear: 1, date: -1 });
expenseSchema.index(
  { voucherNo: 1 },
  {
    unique: true,
    partialFilterExpression: { voucherNo: { $type: 'string' } },
    name: 'unique_expense_voucher_no',
  }
);
expenseSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    name: 'unique_expense_idempotency_key',
  }
);

const Expense = mongoose.model('Expense', expenseSchema);

module.exports = {
  Expense,
  EXPENSE_CATEGORIES,
  EXPENSE_PAYMENT_MODES,
  EXPENSE_STATUSES,
};

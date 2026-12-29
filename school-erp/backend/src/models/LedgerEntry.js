const mongoose = require('mongoose');

const LEDGER_DIRECTIONS = ['debit', 'credit'];
const LEDGER_SOURCE_TYPES = [
  'fee_payment',
  'old_fee_payment',
  'payment_reversal',
  'credit_refund',
  'expense',
  'expense_settlement',
  'expense_reversal',
  'credit_received',
  'credit_reversal',
  'loan_repayment',
  'loan_repayment_reversal',
  'transfer_out',
  'transfer_in',
  'transfer_reversal_out',
  'transfer_reversal_in',
];

const ledgerEntrySchema = new mongoose.Schema(
  {
    entryDate: {
      type: Date,
      required: true,
      default: Date.now,
    },
    academicYear: {
      type: String,
      required: true,
      trim: true,
    },
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FinancialAccount',
      required: true,
    },
    direction: {
      type: String,
      required: true,
      enum: LEDGER_DIRECTIONS,
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
    },
    sourceType: {
      type: String,
      required: true,
      enum: LEDGER_SOURCE_TYPES,
    },
    sourceId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    description: {
      type: String,
      trim: true,
      default: '',
    },
    referenceNo: {
      type: String,
      trim: true,
      default: '',
    },
    transferGroupId: {
      type: String,
      trim: true,
      default: '',
    },
    paymentMode: {
      type: String,
      trim: true,
      default: '',
    },
    partyName: {
      type: String,
      trim: true,
      default: '',
    },
    category: {
      type: String,
      trim: true,
      default: '',
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

ledgerEntrySchema.index({ academicYear: 1, sourceType: 1, entryDate: -1 });
ledgerEntrySchema.index({ accountId: 1, entryDate: -1 });
ledgerEntrySchema.index({ sourceType: 1, sourceId: 1 });
ledgerEntrySchema.index({ entryDate: -1, createdAt: -1 });
ledgerEntrySchema.index({ sourceType: 1, entryDate: -1 });
ledgerEntrySchema.index({ transferGroupId: 1 });

const LedgerEntry = mongoose.model('LedgerEntry', ledgerEntrySchema);

module.exports = {
  LedgerEntry,
  LEDGER_DIRECTIONS,
  LEDGER_SOURCE_TYPES,
};

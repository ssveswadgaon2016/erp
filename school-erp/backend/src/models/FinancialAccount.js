const mongoose = require('mongoose');

const FINANCIAL_ACCOUNT_TYPES = ['cash', 'bank', 'upi', 'other'];

const financialAccountSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      unique: true,
    },
    type: {
      type: String,
      required: true,
      enum: FINANCIAL_ACCOUNT_TYPES,
      default: 'cash',
    },
    openingBalance: {
      type: Number,
      default: 0,
      min: 0,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    balanceVersion: {
      type: Number,
      default: 0,
    },
    description: {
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
  },
  {
    timestamps: true,
  }
);

const FinancialAccount = mongoose.model('FinancialAccount', financialAccountSchema);

module.exports = {
  FinancialAccount,
  FINANCIAL_ACCOUNT_TYPES,
};

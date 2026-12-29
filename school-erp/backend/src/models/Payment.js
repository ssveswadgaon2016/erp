const mongoose = require('mongoose');
const ReceiptCounter = require('./ReceiptCounter');

const paymentSnapshotSchema = new mongoose.Schema(
  {
    studentMongoId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student' },
    studentCode: { type: String, trim: true, default: '' },
    studentName: { type: String, trim: true, default: '' },
    studentStatus: { type: String, trim: true, default: '' },
    grNo: { type: String, trim: true, default: '' },
    fatherName: { type: String, trim: true, default: '' },
    className: { type: String, trim: true, default: '' },
    section: { type: String, trim: true, default: '' },
    rollNumber: { type: Number, default: null },
    obligationAcademicYear: { type: String, trim: true, default: '' },
    collectionAcademicYear: { type: String, trim: true, default: '' },
    feeCategory: { type: String, enum: ['current_year', 'old_dues'], default: 'current_year' },
    isInactiveSettlement: { type: Boolean, default: false },
    receiptNo: { type: Number },
    amount: { type: Number },
    mode: { type: String, trim: true, default: '' },
    paymentDate: { type: Date },
    breakdown: { type: mongoose.Schema.Types.Mixed, default: {} },
    capturedAt: { type: Date, default: Date.now },
    isBackfilled: { type: Boolean, default: false },
    snapshotSource: {
      type: String,
      enum: ['transaction_time', 'legacy_reconstructed'],
      default: 'transaction_time',
    },
  },
  { _id: false }
);

const paymentSchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
      index: true,
    },
    feeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Fee',
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: 'amount must be a whole rupee integer',
      },
    },
    date: {
      type: Date,
      default: Date.now,
    },
    mode: {
      type: String,
      required: true,
      trim: true,
      enum: ['cash', 'upi', 'bank'],
    },
    receiptNo: {
      type: Number,
      unique: true,
      sparse: true,
    },
    idempotencyKey: {
      type: String,
      trim: true,
    },
    requestFingerprint: {
      type: String,
      trim: true,
    },
    academicYear: {
      type: String,
      trim: true,
    },
    obligationAcademicYear: {
      type: String,
      trim: true,
    },
    collectionAcademicYear: {
      type: String,
      trim: true,
    },
    feeCategory: {
      type: String,
      enum: ['current_year', 'old_dues'],
      default: 'current_year',
    },
    status: {
      type: String,
      enum: ['successful', 'failed', 'reversed', 'cancelled'],
      default: 'successful',
    },
    recordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    financialAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FinancialAccount',
      default: null,
    },
    reversalOf: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Payment',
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
    breakdown: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    snapshot: {
      type: paymentSnapshotSchema,
      default: undefined,
    },
    isInactiveSettlement: {
      type: Boolean,
      default: false,
    },
    settlementAudit: {
      type: {
        studentStatusAtPayment: { type: String, trim: true, default: '' },
        tcDownloadCountAtPayment: { type: Number, default: 0 },
        authorizedVia: { type: String, trim: true, default: '' },
        authorizedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        authorizedRole: { type: String, trim: true, default: '' },
        authorizedAt: { type: Date, default: null },
        reason: { type: String, trim: true, default: '' },
      },
      _id: false,
      default: undefined,
    },
  },
  {
    timestamps: true,
    autoIndex: false,
  }
);

let counterSyncPromise = null;

/**
 * Ensure ReceiptCounter is at least the highest existing Payment.receiptNo
 * without ever lowering or resetting existing receipt numbers.
 */
const ensureReceiptCounterSynced = async (PaymentModel) => {
  if (!counterSyncPromise) {
    counterSyncPromise = (async () => {
      const lastPayment = await PaymentModel.findOne({ receiptNo: { $ne: null } })
        .sort({ receiptNo: -1 })
        .select('receiptNo')
        .lean();
      const maxReceiptNo = lastPayment && lastPayment.receiptNo ? lastPayment.receiptNo : 0;

      await ReceiptCounter.findOneAndUpdate(
        { _id: 'receiptNo' },
        { $max: { seq: maxReceiptNo } },
        { upsert: true, returnDocument: 'after' }
      );
    })().catch((err) => {
      counterSyncPromise = null;
      throw err;
    });
  }

  return counterSyncPromise;
};

const resetReceiptCounterSync = () => {
  counterSyncPromise = null;
};

/**
 * Allocate the next sequential receipt number outside a multi-document transaction
 * so concurrent payments do not serialize on ReceiptCounter and transaction retries
 * within one logical payment attempt can reuse the same receipt number.
 */
const allocateReceiptNo = async (PaymentModel) => {
  await ensureReceiptCounterSynced(PaymentModel);

  const counter = await ReceiptCounter.findOneAndUpdate(
    { _id: 'receiptNo' },
    { $inc: { seq: 1 } },
    { returnDocument: 'after', upsert: true }
  );

  return counter.seq;
};

paymentSchema.pre('validate', async function assignReceiptNo() {
  if (!this.isNew || this.receiptNo) {
    return;
  }

  this.receiptNo = await allocateReceiptNo(this.constructor);
});

paymentSchema.index({ studentId: 1, date: -1, createdAt: -1 });
paymentSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    name: 'unique_payment_idempotency_key',
  }
);
paymentSchema.index({ feeId: 1, date: -1 }, { name: 'payment_feeId_date' });
paymentSchema.index(
  { collectionAcademicYear: 1, feeCategory: 1, status: 1, date: -1 },
  { name: 'payment_collection_year_cat_status' }
);
paymentSchema.index(
  { obligationAcademicYear: 1, feeCategory: 1, status: 1 },
  { name: 'payment_obligation_year_cat' }
);
paymentSchema.index({ reversalOf: 1 }, { sparse: true, name: 'payment_reversalOf' });

const Payment = mongoose.model('Payment', paymentSchema);
Payment.ensureReceiptCounterSynced = () => ensureReceiptCounterSynced(Payment);
Payment.resetReceiptCounterSync = resetReceiptCounterSync;
Payment.allocateReceiptNo = () => allocateReceiptNo(Payment);

module.exports = Payment;

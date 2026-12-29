const crypto = require('crypto');
const { EXPENSE_CATEGORIES, EXPENSE_PAYMENT_MODES, EXPENSE_STATUSES } = require('../models/Expense');
const { ExpenseCategory } = require('../models/ExpenseCategory');
const { ExpenseCounter } = require('../models/ExpenseCounter');

const BUILT_IN_CATEGORY_LABELS = {
  salary: 'Salary & Wages',
  electricity: 'Electricity & Utilities',
  maintenance: 'Maintenance & Repairs',
  transport: 'Transport & Fuel',
  event: 'Events & Activities',
  interest: 'Loan Interest',
  other: 'Other',
};

const ALLOWED_ATTACHMENT_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024; // 3 MB
const MAX_ATTACHMENTS_PER_EXPENSE = 5;

const createHttpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const round2 = (value) => Number(Number(value || 0).toFixed(2));

const slugifyCategoryKey = (raw) =>
  String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);

const hasValidMagicBytes = (buffer, mimeType) => {
  if (!buffer || buffer.length < 4) return false;
  if (mimeType === 'application/pdf') {
    return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (mimeType === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
};

const validateExpenseAttachment = (attachment = {}) => {
  const rawDataUrl = String(attachment.fileData || '');
  const match = rawDataUrl.match(/^data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    throw createHttpError(400, 'Invalid attachment format; expected a base64 data URL.');
  }

  const parsedMime = match[1].trim().toLowerCase();
  if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(parsedMime)) {
    throw createHttpError(400, 'Only PDF, JPG, PNG, and WebP bill attachments are allowed.');
  }

  const declaredMime = String(attachment.fileMimeType || '').trim().toLowerCase();
  const canonicalParsed = parsedMime === 'image/jpg' ? 'image/jpeg' : parsedMime;
  const canonicalDeclared = declaredMime === 'image/jpg' ? 'image/jpeg' : declaredMime;
  if (
    canonicalDeclared &&
    canonicalDeclared !== 'application/octet-stream' &&
    canonicalDeclared !== canonicalParsed
  ) {
    throw createHttpError(400, 'Declared attachment MIME type does not match file data.');
  }

  const compactBase64 = match[2].replace(/\s+/g, '');
  const decoded = Buffer.from(compactBase64, 'base64');
  if (decoded.length === 0) {
    throw createHttpError(400, 'Uploaded attachment is empty.');
  }
  if (decoded.length > MAX_ATTACHMENT_BYTES) {
    throw createHttpError(413, 'Attachment size must not exceed 3MB.');
  }
  if (!hasValidMagicBytes(decoded, parsedMime)) {
    throw createHttpError(400, 'Attachment content does not match declared file type.');
  }

  return {
    fileName: String(attachment.fileName || 'bill-attachment').trim().slice(0, 120),
    fileMimeType: canonicalParsed,
    fileSize: decoded.length,
    fileData: `data:${parsedMime};base64,${compactBase64}`,
  };
};

const getAvailableCategories = async () => {
  const customDocs = await ExpenseCategory.find({}).sort({ label: 1 }).lean();
  const items = EXPENSE_CATEGORIES.map((key) => ({
    _id: null,
    key,
    label: BUILT_IN_CATEGORY_LABELS[key] || key,
    description: 'Built-in category',
    isSystem: true,
    isActive: true,
  }));
  const seen = new Set(EXPENSE_CATEGORIES);
  for (const doc of customDocs) {
    if (!seen.has(doc.key)) {
      items.push({
        _id: doc._id,
        key: doc.key,
        label: doc.label,
        description: doc.description || '',
        isSystem: false,
        isActive: doc.isActive !== false,
      });
      seen.add(doc.key);
    }
  }
  return items;
};

const buildCategoryMap = (categories = []) => {
  const map = new Map();
  for (const cat of categories) {
    map.set(cat.key, cat);
  }
  return map;
};

const normalizeDate = (value, endOfDay = false) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  if (endOfDay) {
    date.setHours(23, 59, 59, 999);
  } else {
    date.setHours(0, 0, 0, 0);
  }
  return date;
};

const escapeRegex = (str) => String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildExpenseFilter = (query = {}, options = {}) => {
  const { role = 'admin', userId = null, validCategoryKeys = null } = options;
  const filter = {};

  // Confirmed Phase 0 policy: Clerks can ONLY view their own submitted expenses.
  if (String(role || '').toLowerCase() === 'clerk') {
    filter.createdBy = userId;
  }

  if (query.category && query.category !== 'all') {
    const key = String(query.category).trim().toLowerCase();
    const allowed = validCategoryKeys || new Set(EXPENSE_CATEGORIES);
    if (!allowed.has(key)) {
      throw createHttpError(400, `Unknown expense category: ${key}`);
    }
    filter.category = key;
  }

  if (query.paymentMode && query.paymentMode !== 'all') {
    const mode = String(query.paymentMode).trim().toLowerCase();
    if (!EXPENSE_PAYMENT_MODES.includes(mode)) {
      throw createHttpError(400, `paymentMode must be one of: ${EXPENSE_PAYMENT_MODES.join(', ')}`);
    }
    filter.paymentMode = mode;
  }

  if (query.status && query.status !== 'all') {
    const status = String(query.status).trim().toLowerCase();
    if (!EXPENSE_STATUSES.includes(status)) {
      throw createHttpError(400, `status must be one of: ${EXPENSE_STATUSES.join(', ')}`);
    }
    if (status === 'posted') {
      // Include legacy expenses created before WS4 that lack an explicit status field
      filter.$and = (filter.$and || []).concat([
        { $or: [{ status: 'posted' }, { status: { $exists: false } }, { status: null }] },
      ]);
    } else {
      filter.status = status;
    }
  }

  if (query.academicYear && query.academicYear !== 'all') {
    filter.academicYear = String(query.academicYear).trim();
  }

  if (query.accountId && query.accountId !== 'all') {
    filter.accountId = query.accountId;
  }

  if (query.from || query.to) {
    filter.date = {};
    if (query.from) {
      const fromDate = normalizeDate(query.from, false);
      if (!fromDate) throw createHttpError(400, 'Invalid from date');
      filter.date.$gte = fromDate;
    }
    if (query.to) {
      const toDate = normalizeDate(query.to, true);
      if (!toDate) throw createHttpError(400, 'Invalid to date');
      filter.date.$lte = toDate;
    }
  }

  if (query.search && String(query.search).trim()) {
    const regex = new RegExp(escapeRegex(String(query.search).trim()), 'i');
    filter.$and = (filter.$and || []).concat([
      {
        $or: [
          { title: regex },
          { voucherNo: regex },
          { 'vendor.name': regex },
          { 'vendor.invoiceNo': regex },
          { notes: regex },
        ],
      },
    ]);
  }

  return filter;
};

const buildExpenseSummary = (expenses = []) => {
  const summary = {
    totalExpense: 0,
    count: 0,
    grossPostedTotal: 0,
    grossPostedCount: expenses.length,
    reversedTotal: 0,
    reversedCount: 0,
    byCategory: {
      salary: 0,
      electricity: 0,
      maintenance: 0,
      transport: 0,
      event: 0,
      interest: 0,
      other: 0,
    },
    byMonth: {},
    byPaymentMode: {},
    byAccount: {},
  };

  for (const expense of expenses) {
    const amount = Number(expense.amount || 0);
    const status = String(expense.status || 'posted').trim().toLowerCase();
    summary.grossPostedTotal += amount;

    if (status === 'reversed') {
      summary.reversedTotal += amount;
      summary.reversedCount += 1;
      continue;
    }

    summary.totalExpense += amount;
    summary.count += 1;

    const catKey = String(expense.category || 'other').trim().toLowerCase();
    summary.byCategory[catKey] = (summary.byCategory[catKey] || 0) + amount;

    const monthKey = expense.date ? new Date(expense.date).toISOString().slice(0, 7) : 'unknown';
    summary.byMonth[monthKey] = (summary.byMonth[monthKey] || 0) + amount;

    const modeKey = String(expense.paymentMode || 'cash').trim().toLowerCase();
    summary.byPaymentMode[modeKey] = (summary.byPaymentMode[modeKey] || 0) + amount;

    const accKey = expense.accountNameSnapshot || (expense.accountId ? String(expense.accountId) : 'Unassigned');
    summary.byAccount[accKey] = (summary.byAccount[accKey] || 0) + amount;
  }

  summary.totalExpense = round2(summary.totalExpense);
  summary.grossPostedTotal = round2(summary.grossPostedTotal);
  summary.reversedTotal = round2(summary.reversedTotal);
  Object.keys(summary.byCategory).forEach((k) => { summary.byCategory[k] = round2(summary.byCategory[k]); });
  Object.keys(summary.byMonth).forEach((k) => { summary.byMonth[k] = round2(summary.byMonth[k]); });
  Object.keys(summary.byPaymentMode).forEach((k) => { summary.byPaymentMode[k] = round2(summary.byPaymentMode[k]); });
  Object.keys(summary.byAccount).forEach((k) => { summary.byAccount[k] = round2(summary.byAccount[k]); });

  return summary;
};

const validateExpensePayload = (payload = {}, isPartial = false, options = {}) => {
  const { categoryMap = null } = options;
  const { title, category, amount, date, paymentMode, vendor, voucherNo, notes, accountId } = payload;

  if (!isPartial && (!title || !String(title).trim() || !category || amount === undefined || !date)) {
    throw createHttpError(400, 'title, category, amount and date are required');
  }

  const normalized = {};

  if (title !== undefined) {
    const cleanTitle = String(title).trim();
    if (!cleanTitle) throw createHttpError(400, 'title cannot be empty');
    if (cleanTitle.length > 160) throw createHttpError(400, 'title must not exceed 160 characters');
    normalized.title = cleanTitle;
  }

  if (category !== undefined) {
    const catKey = String(category).trim().toLowerCase();
    if (categoryMap) {
      const cat = categoryMap.get(catKey);
      if (!cat) {
        throw createHttpError(400, `Unknown category '${catKey}'. Create a custom category first.`);
      }
      if (!isPartial && cat.isActive === false) {
        throw createHttpError(400, `Category '${cat.label}' is inactive and cannot be used for new expenses.`);
      }
      normalized.category = cat.key;
      normalized.categoryLabel = cat.label;
    } else if (!EXPENSE_CATEGORIES.includes(catKey)) {
      throw createHttpError(400, `category must be one of: ${EXPENSE_CATEGORIES.join(', ')}`);
    } else {
      normalized.category = catKey;
      normalized.categoryLabel = BUILT_IN_CATEGORY_LABELS[catKey] || catKey;
    }
  }

  if (amount !== undefined) {
    if (
      amount === null ||
      typeof amount === 'boolean' ||
      typeof amount === 'object' ||
      String(amount).trim() === ''
    ) {
      throw createHttpError(400, 'amount must be a positive number');
    }
    const parsedAmount = Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      throw createHttpError(400, 'amount must be greater than 0');
    }
    if (Math.abs(parsedAmount * 100 - Math.round(parsedAmount * 100)) > 1e-6) {
      throw createHttpError(400, 'amount may have at most 2 decimal places');
    }
    normalized.amount = round2(parsedAmount);
  }

  if (date !== undefined) {
    const parsedDate = new Date(date);
    if (Number.isNaN(parsedDate.getTime())) {
      throw createHttpError(400, 'Invalid date');
    }
    normalized.date = parsedDate;
  }

  if (paymentMode !== undefined) {
    const mode = String(paymentMode).trim().toLowerCase();
    if (!EXPENSE_PAYMENT_MODES.includes(mode)) {
      throw createHttpError(400, `paymentMode must be one of: ${EXPENSE_PAYMENT_MODES.join(', ')}`);
    }
    normalized.paymentMode = mode;
  }

  if (vendor !== undefined) {
    if (vendor === null || typeof vendor !== 'object' || Array.isArray(vendor)) {
      throw createHttpError(400, 'vendor must be an object');
    }
    normalized.vendor = {
      name: String(vendor.name || '').trim().slice(0, 120),
      contact: String(vendor.contact || '').trim().slice(0, 60),
      invoiceNo: String(vendor.invoiceNo || '').trim().slice(0, 80),
    };
  }

  if (voucherNo !== undefined) {
    const cleanVoucher = String(voucherNo || '').trim();
    if (cleanVoucher.length > 60) {
      throw createHttpError(400, 'voucherNo must not exceed 60 characters');
    }
    if (cleanVoucher) {
      normalized.voucherNo = cleanVoucher;
    } else if (isPartial) {
      normalized.voucherNo = undefined;
    }
  }

  if (notes !== undefined) {
    normalized.notes = String(notes || '').trim().slice(0, 1000);
  }

  if (accountId !== undefined) {
    if (accountId === null || String(accountId).trim() === '') {
      normalized.accountId = null;
    } else {
      normalized.accountId = String(accountId).trim();
    }
  }

  if (normalized.accountId && normalized.amount !== undefined && normalized.amount < 1) {
    throw createHttpError(
      400,
      'Expenses linked to a financial account must have an amount of at least 1'
    );
  }

  return normalized;
};

const allocateVoucherNo = async (academicYear) => {
  const counterKey = `expense_voucher_${academicYear || 'default'}`;
  const counter = await ExpenseCounter.findOneAndUpdate(
    { _id: counterKey },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  const seqStr = String(counter.seq).padStart(4, '0');
  return `EXP-${academicYear || 'GEN'}-${seqStr}`;
};

const buildExpenseFingerprint = (parts = {}) => {
  const canonical = JSON.stringify({
    title: parts.title || '',
    category: parts.category || '',
    amount: round2(parts.amount),
    date: parts.date ? new Date(parts.date).toISOString().slice(0, 10) : '',
    paymentMode: parts.paymentMode || 'cash',
    accountId: parts.accountId ? String(parts.accountId) : '',
    voucherNo: parts.voucherNo || '',
    vendorName: parts.vendor?.name || '',
    vendorInvoiceNo: parts.vendor?.invoiceNo || '',
    notes: parts.notes || '',
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
};

const allocateRefNo = async (prefix, academicYear) => {
  const counterKey = `${prefix.toLowerCase()}_ref_${academicYear || 'default'}`;
  const counter = await ExpenseCounter.findOneAndUpdate(
    { _id: counterKey },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  const seqStr = String(counter.seq).padStart(4, '0');
  return `${prefix}-${academicYear || 'GEN'}-${seqStr}`;
};

const parseWholeRupee = (value, fieldName, { allowZero = false } = {}) => {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    typeof value === 'object' ||
    String(value).trim() === ''
  ) {
    throw createHttpError(400, `${fieldName} must be a whole rupee integer`);
  }
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    throw createHttpError(400, `${fieldName} must be a whole rupee integer`);
  }
  if (allowZero ? num < 0 : num < 1) {
    throw createHttpError(
      400,
      allowZero
        ? `${fieldName} must be a non-negative whole rupee integer`
        : `${fieldName} must be at least ₹1`
    );
  }
  return num;
};

const buildCreditFingerprint = (parts = {}) =>
  crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        sourceName: parts.sourceName || '',
        classification: parts.classification || '',
        amount: Number(parts.amount || 0),
        date: parts.date ? new Date(parts.date).toISOString().slice(0, 10) : '',
        accountId: parts.accountId ? String(parts.accountId) : '',
        paymentMode: parts.paymentMode || 'cash',
        referenceNo: parts.referenceNo || '',
        contactDetails: parts.contactDetails || '',
        description: parts.description || '',
      })
    )
    .digest('hex');

const buildRepaymentFingerprint = (parts = {}) =>
  crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        creditId: parts.creditId ? String(parts.creditId) : '',
        principalAmount: Number(parts.principalAmount || 0),
        interestAmount: Number(parts.interestAmount || 0),
        date: parts.date ? new Date(parts.date).toISOString().slice(0, 10) : '',
        accountId: parts.accountId ? String(parts.accountId) : '',
        paymentMode: parts.paymentMode || 'cash',
        referenceNo: parts.referenceNo || '',
        remarks: parts.remarks || '',
      })
    )
    .digest('hex');

const buildTransferFingerprint = (parts = {}) =>
  crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        fromAccountId: parts.fromAccountId ? String(parts.fromAccountId) : '',
        toAccountId: parts.toAccountId ? String(parts.toAccountId) : '',
        amount: Number(parts.amount || 0),
        date: parts.date ? new Date(parts.date).toISOString().slice(0, 10) : '',
        paymentMode: parts.paymentMode || 'bank',
        transferRef: parts.transferRef || '',
        remarks: parts.remarks || '',
      })
    )
    .digest('hex');

const computeAccountBalances = (accounts = [], ledgerEntries = []) => {
  const agg = new Map();
  for (const entry of ledgerEntries) {
    const key = String(entry.accountId);
    if (!agg.has(key)) {
      agg.set(key, {
        totalCredits: 0,
        totalDebits: 0,
        feeCredits: 0,
        creditReceivedTotal: 0,
        creditReversalTotal: 0,
        loanRepaidTotal: 0,
        loanRepaymentReversalTotal: 0,
        transferInTotal: 0,
        transferOutTotal: 0,
        expenseDebits: 0,
        expenseReversalCredits: 0,
        ledgerCount: 0,
        lastTransactionDate: null,
      });
    }
    const bucket = agg.get(key);
    const amt = Number(entry.amount || 0);
    bucket.ledgerCount += 1;
    const entryDate = entry.entryDate ? new Date(entry.entryDate) : null;
    if (entryDate && !Number.isNaN(entryDate.getTime())) {
      if (!bucket.lastTransactionDate || entryDate > bucket.lastTransactionDate) {
        bucket.lastTransactionDate = entryDate;
      }
    }
    if (entry.direction === 'credit') {
      bucket.totalCredits += amt;
      if (entry.sourceType === 'expense_reversal') bucket.expenseReversalCredits += amt;
      if (entry.sourceType === 'credit_received') bucket.creditReceivedTotal += amt;
      if (entry.sourceType === 'loan_repayment_reversal') bucket.loanRepaymentReversalTotal += amt;
      if (entry.sourceType === 'transfer_in' || entry.sourceType === 'transfer_reversal_in') {
        bucket.transferInTotal += amt;
      }
      if (entry.sourceType === 'fee_payment' || entry.sourceType === 'old_fee_payment') {
        bucket.feeCredits += amt;
      }
    } else {
      bucket.totalDebits += amt;
      if (entry.sourceType === 'expense') bucket.expenseDebits += amt;
      if (entry.sourceType === 'credit_reversal') bucket.creditReversalTotal += amt;
      if (entry.sourceType === 'loan_repayment') bucket.loanRepaidTotal += amt;
      if (entry.sourceType === 'transfer_out' || entry.sourceType === 'transfer_reversal_out') {
        bucket.transferOutTotal += amt;
      }
    }
  }

  return accounts.map((acc) => {
    const stats = agg.get(String(acc._id)) || {
      totalCredits: 0,
      totalDebits: 0,
      feeCredits: 0,
      creditReceivedTotal: 0,
      creditReversalTotal: 0,
      loanRepaidTotal: 0,
      loanRepaymentReversalTotal: 0,
      transferInTotal: 0,
      transferOutTotal: 0,
      expenseDebits: 0,
      expenseReversalCredits: 0,
      ledgerCount: 0,
      lastTransactionDate: null,
    };
    const openingBalance = round2(acc.openingBalance || 0);
    const totalCredits = round2(stats.totalCredits);
    const totalDebits = round2(stats.totalDebits);
    const currentBalance = round2(openingBalance + totalCredits - totalDebits);
    return {
      ...acc,
      openingBalance,
      totalCredits,
      totalDebits,
      totalInflows: totalCredits,
      totalOutflows: totalDebits,
      feeCredits: round2(stats.feeCredits),
      creditReceivedTotal: round2(stats.creditReceivedTotal - stats.creditReversalTotal),
      loanRepaidTotal: round2(stats.loanRepaidTotal - stats.loanRepaymentReversalTotal),
      transferInTotal: round2(stats.transferInTotal),
      transferOutTotal: round2(stats.transferOutTotal),
      expenseDebits: round2(stats.expenseDebits),
      expenseReversalCredits: round2(stats.expenseReversalCredits),
      netExpenseOutflow: round2(stats.expenseDebits - stats.expenseReversalCredits),
      currentBalance,
      ledgerCount: stats.ledgerCount,
      lastTransactionDate: stats.lastTransactionDate ? stats.lastTransactionDate.toISOString() : null,
    };
  });
};

const sendSuccess = (res, statusCode, message, data) =>
  res.status(statusCode).json({ success: true, message, data });

const sendError = (res, error) => {
  const statusCode = error.statusCode || 500;
  return res.status(statusCode).json({
    success: false,
    message: error.message || 'Internal Server Error',
    data: null,
  });
};

module.exports = {
  BUILT_IN_CATEGORY_LABELS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_EXPENSE,
  slugifyCategoryKey,
  validateExpenseAttachment,
  getAvailableCategories,
  buildCategoryMap,
  buildExpenseFilter,
  buildExpenseSummary,
  validateExpensePayload,
  allocateVoucherNo,
  allocateRefNo,
  parseWholeRupee,
  buildExpenseFingerprint,
  buildCreditFingerprint,
  buildRepaymentFingerprint,
  buildTransferFingerprint,
  computeAccountBalances,
  sendSuccess,
  sendError,
  createHttpError,
  round2,
};

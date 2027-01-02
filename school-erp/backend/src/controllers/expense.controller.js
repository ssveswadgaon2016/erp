const mongoose = require('mongoose');
const { Expense, EXPENSE_CATEGORIES } = require('../models/Expense');
const { ExpenseCategory } = require('../models/ExpenseCategory');
const { FinancialAccount, FINANCIAL_ACCOUNT_TYPES } = require('../models/FinancialAccount');
const { LedgerEntry } = require('../models/LedgerEntry');
const SchoolSetting = require('../models/SchoolSetting');
const { generateExpenseLedgerBillHtml } = require('../services/documentService');
const { resolveActiveAcademicYear } = require('../services/feeCalculation.service');
const {
  BUILT_IN_CATEGORY_LABELS,
  MAX_ATTACHMENTS_PER_EXPENSE,
  slugifyCategoryKey,
  validateExpenseAttachment,
  getAvailableCategories,
  buildCategoryMap,
  buildExpenseFilter,
  buildExpenseSummary,
  validateExpensePayload,
  allocateVoucherNo,
  buildExpenseFingerprint,
  computeAccountBalances,
  sendSuccess,
  sendError,
  createHttpError,
  round2,
} = require('../services/expense.service');

const isValidObjectId = (value) => mongoose.Types.ObjectId.isValid(value);

const isUnsupportedTransactionError = (error) => {
  const msg = String(error?.message || '');
  return (
    msg.includes('Transaction numbers are only allowed on a replica set member or mongos') ||
    msg.includes('Sessions are not supported') ||
    msg.includes('transactions are not supported')
  );
};

const runInExpenseTransaction = async (work) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } catch (error) {
    if (isUnsupportedTransactionError(error)) {
      throw createHttpError(
        503,
        'MongoDB transactions require a replica set or sharded cluster; cannot post expense ledger entries safely without transaction support.'
      );
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const parseIdempotencyKey = (req) => {
  const headerVal = req.headers?.['idempotency-key'];
  const bodyVal = req.body?.idempotencyKey;
  const h = headerVal !== undefined && headerVal !== null ? String(headerVal).trim() : '';
  const b = bodyVal !== undefined && bodyVal !== null ? String(bodyVal).trim() : '';
  if (h && b && h !== b) {
    throw createHttpError(400, 'Conflicting Idempotency-Key header and idempotencyKey body values.');
  }
  const key = h || b;
  if (!key) return '';
  if (key.length > 128) throw createHttpError(400, 'Idempotency-Key must not exceed 128 characters.');
  return key;
};

const stripAttachmentBlobs = (expense) => {
  if (!expense) return expense;
  const doc = { ...expense };
  doc.attachments = (Array.isArray(expense.attachments) ? expense.attachments : []).map((a) => ({
    _id: a._id,
    fileName: a.fileName,
    fileMimeType: a.fileMimeType,
    fileSize: a.fileSize,
    uploadedBy: a.uploadedBy,
    uploadedAt: a.uploadedAt,
    hasFile: Boolean(a.fileData || a.fileSize > 0),
  }));
  return doc;
};

const actorInfo = (req) => ({
  actorId: req.user?._id || null,
  actorName: req.user?.name || '',
  actorRole: String(req.user?.role || '').toLowerCase(),
});

const assertExpenseReadOwnership = (expense, req) => {
  const role = String(req.user?.role || '').toLowerCase();
  if (role === 'admin') return;
  const ownerId =
    expense.createdBy && typeof expense.createdBy === 'object' && expense.createdBy._id !== undefined
      ? expense.createdBy._id
      : expense.createdBy;
  if (role === 'clerk' && ownerId && String(ownerId) === String(req.user?._id)) {
    return;
  }
  throw createHttpError(403, 'You do not have permission to view this expense record.');
};

/* ============================================================
   EXPENSES — CREATE (direct posting, no approval workflow)
   ============================================================ */

const createExpense = async (req, res) => {
  try {
    const categories = await getAvailableCategories();
    const categoryMap = buildCategoryMap(categories);
    const payload = validateExpensePayload(req.body || {}, false, { categoryMap });

    let validatedAttachment = null;
    if (req.body?.attachment && req.body.attachment.fileData) {
      validatedAttachment = validateExpenseAttachment(req.body.attachment);
    }

    if (payload.accountId && !isValidObjectId(payload.accountId)) {
      throw createHttpError(400, 'Invalid accountId');
    }

    const idempotencyKey = parseIdempotencyKey(req);
    const fingerprint = idempotencyKey ? buildExpenseFingerprint(payload) : '';

    let activeAcademicYear = '';
    try {
      activeAcademicYear = await resolveActiveAcademicYear();
    } catch {
      const y = new Date(payload.date).getFullYear();
      activeAcademicYear = `${y}-${y + 1}`;
    }

    let allocatedVoucherNo = payload.voucherNo || '';

    const result = await runInExpenseTransaction(async (session) => {
      if (idempotencyKey) {
        const existing = await Expense.findOne({ idempotencyKey })
          .select('-attachments.fileData')
          .session(session)
          .lean();
        if (existing) {
          if (existing.requestFingerprint !== fingerprint) {
            throw createHttpError(409, 'Idempotency key reused with different expense details.');
          }
          return { replay: true, expense: existing };
        }
      }

      let accountDoc = null;
      if (payload.accountId) {
        accountDoc = await FinancialAccount.findById(payload.accountId).session(session).lean();
        if (!accountDoc) throw createHttpError(404, 'Selected financial account not found.');
        if (accountDoc.isActive === false) {
          throw createHttpError(400, 'Selected financial account is inactive.');
        }
      }

      if (!allocatedVoucherNo) {
        allocatedVoucherNo = await allocateVoucherNo(activeAcademicYear);
      } else {
        const dupVoucher = await Expense.findOne({ voucherNo: allocatedVoucherNo })
          .select('_id')
          .session(session)
          .lean();
        if (dupVoucher) {
          throw createHttpError(409, `Voucher number '${allocatedVoucherNo}' is already used.`);
        }
      }

      const now = new Date();
      const actor = actorInfo(req);
      const originalSnapshot = {
        title: payload.title,
        category: payload.category,
        categoryLabel: payload.categoryLabel,
        amount: payload.amount,
        date: payload.date,
        vendor: payload.vendor || { name: '', contact: '', invoiceNo: '' },
        paymentMode: payload.paymentMode || 'cash',
        accountId: accountDoc ? accountDoc._id : null,
        accountNameSnapshot: accountDoc ? accountDoc.name : '',
        voucherNo: allocatedVoucherNo,
        notes: payload.notes || '',
        capturedAt: now,
      };

      const attachments = validatedAttachment
        ? [{ ...validatedAttachment, uploadedBy: actor.actorId, uploadedAt: now }]
        : [];

      const created = (
        await Expense.create(
          [
            {
              ...payload,
              accountId: accountDoc ? accountDoc._id : null,
              accountNameSnapshot: accountDoc ? accountDoc.name : '',
              academicYear: activeAcademicYear,
              voucherNo: allocatedVoucherNo,
              status: 'posted',
              createdBy: actor.actorId,
              updatedBy: actor.actorId,
              originalSnapshot,
              auditHistory: [
                {
                  action: 'created',
                  ...actor,
                  reason: 'Direct expense posting',
                  changes: { amount: payload.amount, category: payload.category, voucherNo: allocatedVoucherNo },
                  at: now,
                },
                ...(validatedAttachment
                  ? [
                      {
                        action: 'attachment_added',
                        ...actor,
                        reason: 'Uploaded bill attachment with expense',
                        changes: { fileName: validatedAttachment.fileName, fileSize: validatedAttachment.fileSize },
                        at: now,
                      },
                    ]
                  : []),
              ],
              attachments,
              version: 0,
              ...(idempotencyKey ? { idempotencyKey, requestFingerprint: fingerprint } : {}),
            },
          ],
          { session }
        )
      )[0];

      if (accountDoc) {
        await LedgerEntry.create(
          [
            {
              entryDate: payload.date,
              academicYear: activeAcademicYear,
              accountId: accountDoc._id,
              direction: 'debit',
              amount: payload.amount,
              sourceType: 'expense',
              sourceId: created._id,
              referenceNo: allocatedVoucherNo,
              paymentMode: payload.paymentMode || 'cash',
              partyName: payload.vendor?.name || '',
              category: payload.category,
              description: `Expense ${allocatedVoucherNo}: ${payload.title}`,
              createdBy: actor.actorId,
            },
          ],
          { session }
        );
      }

      const plain = created.toObject ? created.toObject() : created;
      return { replay: false, expense: stripAttachmentBlobs(plain) };
    });

    if (result.replay) {
      return sendSuccess(res, 200, 'Expense already recorded', {
        ...result.expense,
        idempotentReplay: true,
      });
    }
    return sendSuccess(res, 201, 'Expense added successfully', result.expense);
  } catch (error) {
    if (error && error.code === 11000) {
      if (String(error.message || '').includes('voucherNo')) {
        return sendError(res, createHttpError(409, 'Voucher number already exists.'));
      }
      if (String(error.message || '').includes('idempotencyKey')) {
        return sendError(res, createHttpError(409, 'Duplicate expense submission detected.'));
      }
    }
    return sendError(res, error);
  }
};

/* ============================================================
   EXPENSES — LIST (Clerk scoped strictly to own expenses)
   ============================================================ */

const getAllExpenses = async (req, res) => {
  try {
    const categories = await getAvailableCategories();
    const validCategoryKeys = new Set(categories.map((c) => c.key));
    const role = String(req.user?.role || '').toLowerCase();

    if (req.query.accountId && req.query.accountId !== 'all' && !isValidObjectId(req.query.accountId)) {
      throw createHttpError(400, 'Invalid accountId filter');
    }

    const filter = buildExpenseFilter(req.query, {
      role,
      userId: req.user?._id,
      validCategoryKeys,
    });

    const expenses = await Expense.find(filter)
      .select('-attachments.fileData')
      .populate('createdBy', 'name email role')
      .populate('updatedBy', 'name email role')
      .populate('reversedBy', 'name email role')
      .sort({ date: -1, createdAt: -1 })
      .lean();

    const safeExpenses = expenses.map(stripAttachmentBlobs);
    const summary = buildExpenseSummary(safeExpenses);

    let activeAcademicYear = '';
    try {
      activeAcademicYear = await resolveActiveAcademicYear();
    } catch {
      activeAcademicYear = '';
    }

    return sendSuccess(res, 200, 'Expenses fetched successfully', {
      expenses: safeExpenses,
      summary,
      categories,
      activeAcademicYear,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

const getExpenseById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) throw createHttpError(400, 'Invalid expense id');

    const expense = await Expense.findById(id)
      .select('-attachments.fileData')
      .populate('createdBy', 'name email role')
      .populate('updatedBy', 'name email role')
      .populate('reversedBy', 'name email role')
      .lean();
    if (!expense) throw createHttpError(404, 'Expense not found');

    assertExpenseReadOwnership(expense, req);
    return sendSuccess(res, 200, 'Expense fetched', stripAttachmentBlobs(expense));
  } catch (error) {
    return sendError(res, error);
  }
};

const getExpenseLedgerBillHtml = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) throw createHttpError(400, 'Invalid expense id');

    const expense = await Expense.findById(id)
      .select('-attachments.fileData')
      .populate('createdBy', 'name email role')
      .populate('updatedBy', 'name email role')
      .populate('reversedBy', 'name email role')
      .lean();
    if (!expense) throw createHttpError(404, 'Expense not found');

    assertExpenseReadOwnership(expense, req);

    const ledgerEntries = await LedgerEntry.find({
      sourceId: expense._id,
      sourceType: { $in: ['expense', 'expense_reversal', 'expense_settlement'] },
    })
      .sort({ entryDate: 1, createdAt: 1 })
      .lean();

    const accountIds = new Set();
    if (expense.accountId) accountIds.add(String(expense.accountId));
    for (const entry of ledgerEntries) {
      if (entry.accountId) accountIds.add(String(entry.accountId));
    }

    const accountMap = {};
    if (accountIds.size > 0) {
      const accounts = await FinancialAccount.find({
        _id: { $in: Array.from(accountIds) },
      })
        .select('name type')
        .lean();
      for (const acc of accounts) {
        accountMap[String(acc._id)] = acc.type
          ? `${acc.name} (${String(acc.type).toUpperCase()})`
          : acc.name;
      }
    }

    let schoolSetting = null;
    try {
      schoolSetting = await SchoolSetting.findOne().lean();
    } catch {
      schoolSetting = null;
    }

    const html = generateExpenseLedgerBillHtml(stripAttachmentBlobs(expense), {
      ledgerEntries,
      accountMap,
      schoolSetting,
    });

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(html);
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   EXPENSES — ATTACHMENTS
   ============================================================ */

const getExpenseAttachment = async (req, res) => {
  try {
    const { id, attachmentId } = req.params;
    if (!isValidObjectId(id) || !isValidObjectId(attachmentId)) {
      throw createHttpError(400, 'Invalid expense or attachment id');
    }

    const expense = await Expense.findById(id).lean();
    if (!expense) throw createHttpError(404, 'Expense not found');
    assertExpenseReadOwnership(expense, req);

    const attachment = (expense.attachments || []).find((a) => String(a._id) === String(attachmentId));
    if (!attachment) throw createHttpError(404, 'Attachment not found');

    return sendSuccess(res, 200, 'Attachment fetched', attachment);
  } catch (error) {
    return sendError(res, error);
  }
};

const addExpenseAttachment = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) throw createHttpError(400, 'Invalid expense id');

    const validated = validateExpenseAttachment(req.body || {});
    const expense = await Expense.findById(id);
    if (!expense) throw createHttpError(404, 'Expense not found');

    assertExpenseReadOwnership(expense, req);
    if ((expense.attachments || []).length >= MAX_ATTACHMENTS_PER_EXPENSE) {
      throw createHttpError(400, `Maximum ${MAX_ATTACHMENTS_PER_EXPENSE} attachments allowed per expense.`);
    }

    const now = new Date();
    const actor = actorInfo(req);
    expense.attachments.push({ ...validated, uploadedBy: actor.actorId, uploadedAt: now });
    expense.auditHistory.push({
      action: 'attachment_added',
      ...actor,
      reason: 'Added supporting bill attachment',
      changes: { fileName: validated.fileName, fileSize: validated.fileSize },
      at: now,
    });
    await expense.save();

    const plain = expense.toObject ? expense.toObject() : expense;
    return sendSuccess(res, 201, 'Attachment uploaded', stripAttachmentBlobs(plain));
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   EXPENSES — AUDITABLE CORRECTION (Admin only; preserves originalSnapshot & LedgerEntry)
   ============================================================ */

const updateExpense = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) throw createHttpError(400, 'Invalid expense id');

    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      throw createHttpError(400, 'A reason is required to record an auditable expense correction.');
    }

    const categories = await getAvailableCategories();
    const categoryMap = buildCategoryMap(categories);
    const updates = validateExpensePayload(req.body || {}, true, { categoryMap });
    if (updates.accountId && !isValidObjectId(updates.accountId)) {
      throw createHttpError(400, 'Invalid accountId');
    }

    const expectedVersion = req.body?.expectedVersion;

    const updated = await runInExpenseTransaction(async (session) => {
      const existing = await Expense.findById(id).select('-attachments.fileData').session(session).lean();
      if (!existing) throw createHttpError(404, 'Expense not found');
      if (String(existing.status || 'posted').toLowerCase() === 'reversed') {
        throw createHttpError(409, 'Reversed expenses cannot be edited.');
      }

      const currentVersion = Number(existing.version ?? 0);
      if (expectedVersion !== undefined && Number(expectedVersion) !== currentVersion) {
        throw createHttpError(409, 'Concurrent modification detected; please refresh and retry.');
      }

      let nextAccountDoc = null;
      const accountFieldProvided = Object.prototype.hasOwnProperty.call(updates, 'accountId');
      const effectiveAccountId = accountFieldProvided ? updates.accountId : existing.accountId;

      if (effectiveAccountId) {
        nextAccountDoc = await FinancialAccount.findById(effectiveAccountId).session(session).lean();
        if (!nextAccountDoc) throw createHttpError(404, 'Selected financial account not found.');
        if (nextAccountDoc.isActive === false) {
          throw createHttpError(400, 'Selected financial account is inactive.');
        }
      }

      const nextAmount = updates.amount !== undefined ? updates.amount : Number(existing.amount);
      if (nextAccountDoc && nextAmount < 1) {
        throw createHttpError(400, 'Expenses linked to a financial account must have an amount of at least 1.');
      }

      if (updates.voucherNo && updates.voucherNo !== existing.voucherNo) {
        const dup = await Expense.findOne({ voucherNo: updates.voucherNo, _id: { $ne: existing._id } })
          .select('_id')
          .session(session)
          .lean();
        if (dup) throw createHttpError(409, `Voucher number '${updates.voucherNo}' is already used.`);
      }

      const changes = {};
      for (const field of ['title', 'category', 'amount', 'paymentMode', 'voucherNo', 'notes']) {
        if (updates[field] !== undefined && String(updates[field]) !== String(existing[field] ?? '')) {
          changes[field] = { from: existing[field] ?? '', to: updates[field] };
        }
      }
      if (updates.date && new Date(updates.date).toISOString().slice(0, 10) !== new Date(existing.date).toISOString().slice(0, 10)) {
        changes.date = {
          from: new Date(existing.date).toISOString().slice(0, 10),
          to: new Date(updates.date).toISOString().slice(0, 10),
        };
      }
      const prevAcc = existing.accountId ? String(existing.accountId) : '';
      const nextAcc = nextAccountDoc ? String(nextAccountDoc._id) : '';
      if (prevAcc !== nextAcc) {
        changes.accountId = { from: existing.accountNameSnapshot || prevAcc || 'Unassigned', to: nextAccountDoc ? nextAccountDoc.name : 'Unassigned' };
      }

      const now = new Date();
      const actor = actorInfo(req);
      const versionFilter =
        currentVersion === 0
          ? { $or: [{ version: 0 }, { version: { $exists: false } }] }
          : { version: currentVersion };

      const setDoc = {
        ...updates,
        accountId: nextAccountDoc ? nextAccountDoc._id : null,
        accountNameSnapshot: nextAccountDoc ? nextAccountDoc.name : '',
        updatedBy: actor.actorId,
      };
      if (!existing.originalSnapshot) {
        setDoc.originalSnapshot = {
          title: existing.title,
          category: existing.category,
          categoryLabel: existing.categoryLabel || BUILT_IN_CATEGORY_LABELS[existing.category] || existing.category,
          amount: existing.amount,
          date: existing.date,
          vendor: existing.vendor || { name: '', contact: '', invoiceNo: '' },
          paymentMode: existing.paymentMode || 'cash',
          accountId: existing.accountId || null,
          accountNameSnapshot: existing.accountNameSnapshot || '',
          voucherNo: existing.voucherNo || '',
          notes: existing.notes || '',
          capturedAt: existing.createdAt || now,
        };
      }

      const updateRes = await Expense.updateOne(
        { _id: existing._id, ...versionFilter },
        {
          $set: setDoc,
          $inc: { version: 1 },
          $push: {
            auditHistory: {
              action: 'corrected',
              ...actor,
              reason,
              changes,
              at: now,
            },
          },
        },
        { session }
      );
      if (!updateRes || updateRes.matchedCount !== 1) {
        throw createHttpError(409, 'Concurrent update conflict; please refresh and retry.');
      }

      // Preserve LedgerEntry immutability: reverse old debit and post new debit if amount or account changed
      const amountChanged = round2(nextAmount) !== round2(existing.amount);
      if (prevAcc !== nextAcc || amountChanged) {
        const year = existing.academicYear || `${now.getFullYear()}-${now.getFullYear() + 1}`;
        if (existing.accountId) {
          await LedgerEntry.create(
            [
              {
                entryDate: now,
                academicYear: year,
                accountId: existing.accountId,
                direction: 'credit',
                amount: Number(existing.amount),
                sourceType: 'expense_reversal',
                sourceId: existing._id,
                description: `Correction reversal (${existing.voucherNo || existing._id}): ${reason}`,
                createdBy: actor.actorId,
              },
            ],
            { session }
          );
        }
        if (nextAccountDoc) {
          await LedgerEntry.create(
            [
              {
                entryDate: updates.date || existing.date || now,
                academicYear: year,
                accountId: nextAccountDoc._id,
                direction: 'debit',
                amount: nextAmount,
                sourceType: 'expense',
                sourceId: existing._id,
                description: `Corrected expense (${updates.voucherNo || existing.voucherNo || existing._id}): ${updates.title || existing.title}`,
                createdBy: actor.actorId,
              },
            ],
            { session }
          );
        }
      }

      const refreshed = await Expense.findById(existing._id).select('-attachments.fileData').session(session).lean();
      return stripAttachmentBlobs(refreshed);
    });

    return sendSuccess(res, 200, 'Expense corrected with audit trail', updated);
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   EXPENSES — REVERSAL (Admin only; never hard-deletes)
   ============================================================ */

const reverseExpense = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) throw createHttpError(400, 'Invalid expense id');

    const reason = String(req.body?.reason || '').trim();
    if (!reason) throw createHttpError(400, 'A reversal reason is required.');

    const reversed = await runInExpenseTransaction(async (session) => {
      const existing = await Expense.findById(id).select('-attachments.fileData').session(session).lean();
      if (!existing) throw createHttpError(404, 'Expense not found');
      if (String(existing.status || 'posted').toLowerCase() === 'reversed') {
        throw createHttpError(409, 'Expense has already been reversed.');
      }

      const now = new Date();
      const actor = actorInfo(req);
      const updateRes = await Expense.updateOne(
        {
          _id: existing._id,
          $or: [{ status: 'posted' }, { status: { $exists: false } }, { status: null }],
        },
        {
          $set: {
            status: 'reversed',
            reversedBy: actor.actorId,
            reversedAt: now,
            reversalReason: reason,
            updatedBy: actor.actorId,
          },
          $inc: { version: 1 },
          $push: {
            auditHistory: {
              action: 'reversed',
              ...actor,
              reason,
              changes: { status: { from: 'posted', to: 'reversed' }, amountReversed: existing.amount },
              at: now,
            },
          },
        },
        { session }
      );
      if (!updateRes || updateRes.matchedCount !== 1) {
        throw createHttpError(409, 'Expense reversal conflict; please refresh.');
      }

      if (existing.accountId) {
        const year = existing.academicYear || `${now.getFullYear()}-${now.getFullYear() + 1}`;
        await LedgerEntry.create(
          [
            {
              entryDate: now,
              academicYear: year,
              accountId: existing.accountId,
              direction: 'credit',
              amount: Number(existing.amount),
              sourceType: 'expense_reversal',
              sourceId: existing._id,
              referenceNo: existing.voucherNo || '',
              paymentMode: existing.paymentMode || 'cash',
              category: existing.category || '',
              description: `Expense reversal (${existing.voucherNo || existing._id}): ${reason}`,
              createdBy: actor.actorId,
            },
          ],
          { session }
        );
      }

      const refreshed = await Expense.findById(existing._id).select('-attachments.fileData').session(session).lean();
      return stripAttachmentBlobs(refreshed);
    });

    return sendSuccess(res, 200, 'Expense reversed successfully', reversed);
  } catch (error) {
    return sendError(res, error);
  }
};

const deleteExpense = async (_req, res) => {
  return sendError(
    res,
    createHttpError(
      405,
      'Posted expenses cannot be hard-deleted. Use POST /api/expenses/:id/reverse to record an auditable reversal.'
    )
  );
};

/* ============================================================
   CUSTOM CATEGORIES
   ============================================================ */

const listExpenseCategories = async (_req, res) => {
  try {
    const categories = await getAvailableCategories();
    return sendSuccess(res, 200, 'Expense categories fetched', categories);
  } catch (error) {
    return sendError(res, error);
  }
};

const createExpenseCategory = async (req, res) => {
  try {
    const label = String(req.body?.label || '').trim();
    if (!label) throw createHttpError(400, 'Category label is required');
    const key = slugifyCategoryKey(req.body?.key || label);
    if (!key) throw createHttpError(400, 'Category key must contain alphanumeric characters');
    if (EXPENSE_CATEGORIES.includes(key)) {
      throw createHttpError(409, `'${key}' is already a built-in expense category.`);
    }

    const exists = await ExpenseCategory.findOne({ key }).lean();
    if (exists) throw createHttpError(409, `Category '${key}' already exists.`);

    const created = await ExpenseCategory.create({
      key,
      label: label.slice(0, 60),
      description: String(req.body?.description || '').trim().slice(0, 200),
      isActive: true,
      createdBy: req.user?._id || null,
      updatedBy: req.user?._id || null,
    });
    return sendSuccess(res, 201, 'Custom expense category created', created);
  } catch (error) {
    if (error && error.code === 11000) {
      return sendError(res, createHttpError(409, 'Category key already exists.'));
    }
    return sendError(res, error);
  }
};

const updateExpenseCategory = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) throw createHttpError(400, 'Invalid category id');

    const updates = { updatedBy: req.user?._id || null };
    if (req.body?.label !== undefined) {
      const clean = String(req.body.label).trim();
      if (!clean) throw createHttpError(400, 'Category label cannot be empty');
      updates.label = clean.slice(0, 60);
    }
    if (req.body?.description !== undefined) {
      updates.description = String(req.body.description).trim().slice(0, 200);
    }
    if (req.body?.isActive !== undefined) {
      updates.isActive = Boolean(req.body.isActive);
    }

    const updated = await ExpenseCategory.findByIdAndUpdate(id, { $set: updates }, { returnDocument: 'after' }).lean();
    if (!updated) throw createHttpError(404, 'Expense category not found');
    return sendSuccess(res, 200, 'Expense category updated', updated);
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   FINANCIAL ACCOUNTS & RECONCILIATION
   ============================================================ */

const listFinancialAccounts = async (req, res) => {
  try {
    const role = String(req.user?.role || '').toLowerCase();
    if (role === 'clerk') {
      const accounts = await FinancialAccount.find({ isActive: true })
        .select('_id name type isActive description')
        .sort({ name: 1 })
        .lean();
      return sendSuccess(res, 200, 'Financial accounts fetched', accounts);
    }

    const [accounts, ledgerEntries] = await Promise.all([
      FinancialAccount.find({}).sort({ name: 1 }).lean(),
      LedgerEntry.find({}).lean(),
    ]);
    return sendSuccess(
      res,
      200,
      'Financial accounts with reconciled balances fetched',
      computeAccountBalances(accounts, ledgerEntries)
    );
  } catch (error) {
    return sendError(res, error);
  }
};

const createFinancialAccount = async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) throw createHttpError(400, 'Account name is required');
    const type = String(req.body?.type || 'cash').trim().toLowerCase();
    if (!FINANCIAL_ACCOUNT_TYPES.includes(type)) {
      throw createHttpError(400, `type must be one of: ${FINANCIAL_ACCOUNT_TYPES.join(', ')}`);
    }
    const openingBalance = Number(req.body?.openingBalance ?? 0);
    if (!Number.isFinite(openingBalance) || openingBalance < 0) {
      throw createHttpError(400, 'openingBalance must be a non-negative number');
    }

    const created = await FinancialAccount.create({
      name: name.slice(0, 80),
      type,
      openingBalance: round2(openingBalance),
      description: String(req.body?.description || '').trim().slice(0, 200),
      isActive: true,
      createdBy: req.user?._id || null,
      updatedBy: req.user?._id || null,
    });
    return sendSuccess(res, 201, 'Financial account created', created);
  } catch (error) {
    if (error && error.code === 11000) {
      return sendError(res, createHttpError(409, 'Financial account name already exists.'));
    }
    return sendError(res, error);
  }
};

const updateFinancialAccount = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) throw createHttpError(400, 'Invalid account id');

    const updates = { updatedBy: req.user?._id || null };
    if (req.body?.name !== undefined) {
      const clean = String(req.body.name).trim();
      if (!clean) throw createHttpError(400, 'Account name cannot be empty');
      updates.name = clean.slice(0, 80);
    }
    if (req.body?.type !== undefined) {
      const t = String(req.body.type).trim().toLowerCase();
      if (!FINANCIAL_ACCOUNT_TYPES.includes(t)) {
        throw createHttpError(400, `type must be one of: ${FINANCIAL_ACCOUNT_TYPES.join(', ')}`);
      }
      updates.type = t;
    }
    if (req.body?.description !== undefined) {
      updates.description = String(req.body.description).trim().slice(0, 200);
    }
    if (req.body?.isActive !== undefined) {
      updates.isActive = Boolean(req.body.isActive);
    }

    const updated = await FinancialAccount.findByIdAndUpdate(id, { $set: updates }, { returnDocument: 'after' }).lean();
    if (!updated) throw createHttpError(404, 'Financial account not found');
    return sendSuccess(res, 200, 'Financial account updated', updated);
  } catch (error) {
    if (error && error.code === 11000) {
      return sendError(res, createHttpError(409, 'Financial account name already exists.'));
    }
    return sendError(res, error);
  }
};

const getAccountLedger = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) throw createHttpError(400, 'Invalid account id');

    const [account, allEntriesForBalance, entries] = await Promise.all([
      FinancialAccount.findById(id).lean(),
      LedgerEntry.find({ accountId: id }).select('accountId direction amount sourceType').lean(),
      LedgerEntry.find({ accountId: id })
        .populate('createdBy', 'name role')
        .sort({ entryDate: -1, createdAt: -1 })
        .limit(500)
        .lean(),
    ]);
    if (!account) throw createHttpError(404, 'Financial account not found');

    const [reconciled] = computeAccountBalances([account], allEntriesForBalance);
    return sendSuccess(res, 200, 'Account ledger fetched', { account: reconciled, entries });
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   EXPENSE ANALYTICS (Admin only — strictly separate from fee collections)
   ============================================================ */

const getExpenseAnalytics = async (req, res) => {
  try {
    const categories = await getAvailableCategories();
    const validCategoryKeys = new Set(categories.map((c) => c.key));
    const filter = buildExpenseFilter(req.query, {
      role: 'admin',
      validCategoryKeys,
    });

    const [expenses, accounts, ledgerEntries] = await Promise.all([
      Expense.find(filter).select('-attachments.fileData').sort({ date: -1 }).lean(),
      FinancialAccount.find({}).sort({ name: 1 }).lean(),
      LedgerEntry.find({}).lean(),
    ]);

    const summary = buildExpenseSummary(expenses);
    const vendorMap = new Map();
    for (const exp of expenses) {
      if (String(exp.status || 'posted').toLowerCase() === 'reversed') continue;
      const vName = String(exp.vendor?.name || '').trim();
      if (!vName) continue;
      vendorMap.set(vName, (vendorMap.get(vName) || 0) + Number(exp.amount || 0));
    }
    const topVendors = Array.from(vendorMap.entries())
      .map(([name, total]) => ({ name, total: round2(total) }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 10);

    let activeAcademicYear = '';
    try {
      activeAcademicYear = await resolveActiveAcademicYear();
    } catch {
      activeAcademicYear = '';
    }

    return sendSuccess(res, 200, 'Expense analytics fetched', {
      activeAcademicYear,
      summary,
      categories,
      topVendors,
      accountReconciliation: computeAccountBalances(accounts, ledgerEntries),
    });
  } catch (error) {
    return sendError(res, error);
  }
};

module.exports = {
  createExpense,
  getAllExpenses,
  getExpenseById,
  getExpenseLedgerBillHtml,
  getExpenseAttachment,
  addExpenseAttachment,
  updateExpense,
  reverseExpense,
  deleteExpense,
  listExpenseCategories,
  createExpenseCategory,
  updateExpenseCategory,
  listFinancialAccounts,
  createFinancialAccount,
  updateFinancialAccount,
  getAccountLedger,
  getExpenseAnalytics,
};

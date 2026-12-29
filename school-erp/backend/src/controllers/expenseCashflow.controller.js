const mongoose = require('mongoose');
const { Expense } = require('../models/Expense');
const { FinancialAccount } = require('../models/FinancialAccount');
const { LedgerEntry } = require('../models/LedgerEntry');
const { CreditEntry, CREDIT_CLASSIFICATIONS, CREDIT_PAYMENT_MODES } = require('../models/CreditEntry');
const { CreditRepayment, REPAYMENT_PAYMENT_MODES } = require('../models/CreditRepayment');
const { AccountTransfer, TRANSFER_PAYMENT_MODES } = require('../models/AccountTransfer');
const { resolveActiveAcademicYear, isSuccessfulPayment } = require('../services/feeCalculation.service');
const {
  validateExpenseAttachment,
  getAvailableCategories,
  buildExpenseSummary,
  allocateVoucherNo,
  allocateRefNo,
  parseWholeRupee,
  buildCreditFingerprint,
  buildRepaymentFingerprint,
  buildTransferFingerprint,
  computeAccountBalances,
  sendSuccess,
  sendError,
  createHttpError,
  round2,
} = require('../services/expense.service');

const getPaymentModel = () => {
  try {
    const mod = require('../models/Payment');
    const model = mod?.default || mod;
    if (!model || typeof model.find !== 'function') return null;
    if (model.base && model.db && model.db.readyState !== 1) return null;
    return model;
  } catch {
    return null;
  }
};

const isValidObjectId = (value) => mongoose.Types.ObjectId.isValid(value);

const isUnsupportedTransactionError = (error) => {
  const msg = String(error?.message || '');
  return (
    msg.includes('Transaction numbers are only allowed on a replica set member or mongos') ||
    msg.includes('Sessions are not supported') ||
    msg.includes('transactions are not supported')
  );
};

const runInCashflowTransaction = async (work) => {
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
        'MongoDB transactions require a replica set or sharded cluster; cannot post cashflow ledger entries safely without transaction support.'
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

const resolveYearSafe = async (fallbackDate = new Date()) => {
  try {
    return await resolveActiveAcademicYear();
  } catch {
    const y = new Date(fallbackDate).getFullYear();
    return `${y}-${y + 1}`;
  }
};

const actorInfo = (req) => ({
  actorId: req.user?._id || null,
  actorName: req.user?.name || '',
  actorRole: String(req.user?.role || '').toLowerCase(),
});

const normalizeDateBound = (value, endOfDay = false) => {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  if (endOfDay) d.setHours(23, 59, 59, 999);
  else d.setHours(0, 0, 0, 0);
  return d;
};

const escapeRegex = (str) => String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const stripCreditAttachments = (doc) => {
  if (!doc) return doc;
  const out = { ...doc };
  out.attachments = (Array.isArray(doc.attachments) ? doc.attachments : []).map((a) => ({
    _id: a._id,
    fileName: a.fileName,
    fileMimeType: a.fileMimeType,
    fileSize: a.fileSize,
    uploadedBy: a.uploadedBy,
    uploadedAt: a.uploadedAt,
    hasFile: Boolean(a.fileData || a.fileSize > 0),
  }));
  const isLoan = doc.classification === 'repayable_loan' && doc.status !== 'reversed';
  out.repaidAmount = Number(doc.repaidAmount || 0);
  out.outstandingPrincipal = isLoan ? Math.max(0, Number(doc.amount || 0) - out.repaidAmount) : 0;
  return out;
};

/**
 * Lock the FinancialAccount document inside the active MongoDB transaction (serializes
 * concurrent debits on rs0 via WriteConflict) and compute exact available balance.
 */
const lockAccountAndCheckBalance = async (accountId, requiredDebit, session) => {
  const account = await FinancialAccount.findById(accountId).session(session).lean();
  if (!account) throw createHttpError(404, 'Selected financial account not found.');
  if (account.isActive === false) {
    throw createHttpError(400, `Financial account '${account.name}' is inactive.`);
  }

  // Acquire write lock on the account doc so concurrent debits serialize atomically
  await FinancialAccount.updateOne(
    { _id: account._id },
    { $inc: { balanceVersion: 1 } },
    { session }
  );

  const ledgerRows = await LedgerEntry.find({ accountId: account._id })
    .select('direction amount')
    .session(session)
    .lean();

  let credits = 0;
  let debits = 0;
  for (const row of ledgerRows || []) {
    if (row.direction === 'credit') credits += Number(row.amount || 0);
    else debits += Number(row.amount || 0);
  }
  const availableBalance = round2(Number(account.openingBalance || 0) + credits - debits);

  if (requiredDebit > 0 && availableBalance < requiredDebit) {
    throw createHttpError(
      409,
      `Insufficient balance in '${account.name}'. Available: ₹${availableBalance.toLocaleString('en-IN')}, required: ₹${requiredDebit.toLocaleString('en-IN')}.`
    );
  }

  return { account, availableBalance };
};

/* ============================================================
   CREDITS / MONEY RECEIVED (Admin-only)
   ============================================================ */

const createCredit = async (req, res) => {
  try {
    const body = req.body || {};
    const sourceName = String(body.sourceName || '').trim();
    if (!sourceName) throw createHttpError(400, 'sourceName is required');
    if (sourceName.length > 140) throw createHttpError(400, 'sourceName must not exceed 140 characters');

    const classification = String(body.classification || '').trim().toLowerCase();
    if (!CREDIT_CLASSIFICATIONS.includes(classification)) {
      throw createHttpError(400, `classification must be one of: ${CREDIT_CLASSIFICATIONS.join(', ')}`);
    }

    const amount = parseWholeRupee(body.amount, 'amount', { allowZero: false });
    const parsedDate = body.date ? new Date(body.date) : new Date();
    if (Number.isNaN(parsedDate.getTime())) throw createHttpError(400, 'Invalid date');

    const accountId = String(body.accountId || '').trim();
    if (!isValidObjectId(accountId)) throw createHttpError(400, 'A valid receiving financial accountId is required');

    const paymentMode = String(body.paymentMode || 'cash').trim().toLowerCase();
    if (!CREDIT_PAYMENT_MODES.includes(paymentMode)) {
      throw createHttpError(400, `paymentMode must be one of: ${CREDIT_PAYMENT_MODES.join(', ')}`);
    }

    const contactDetails = String(body.contactDetails || '').trim().slice(0, 160);
    const description = String(body.description || '').trim().slice(0, 1000);
    const requestedRef = String(body.referenceNo || '').trim().slice(0, 60);

    let validatedAttachment = null;
    if (body.attachment && body.attachment.fileData) {
      validatedAttachment = validateExpenseAttachment(body.attachment);
    }

    const idempotencyKey = parseIdempotencyKey(req);
    const fingerprint = idempotencyKey
      ? buildCreditFingerprint({
          sourceName,
          classification,
          amount,
          date: parsedDate,
          accountId,
          paymentMode,
          referenceNo: requestedRef,
          contactDetails,
          description,
        })
      : '';

    const academicYear = await resolveYearSafe(parsedDate);
    let referenceNo = requestedRef;

    const result = await runInCashflowTransaction(async (session) => {
      if (idempotencyKey) {
        const existing = await CreditEntry.findOne({ idempotencyKey })
          .select('-attachments.fileData')
          .session(session)
          .lean();
        if (existing) {
          if (existing.requestFingerprint !== fingerprint) {
            throw createHttpError(409, 'Idempotency key reused with different credit details.');
          }
          return { replay: true, credit: stripCreditAttachments(existing) };
        }
      }

      const account = await FinancialAccount.findById(accountId).session(session).lean();
      if (!account) throw createHttpError(404, 'Receiving financial account not found.');
      if (account.isActive === false) {
        throw createHttpError(400, `Financial account '${account.name}' is inactive.`);
      }

      if (!referenceNo) {
        referenceNo = await allocateRefNo('CR', academicYear);
      } else {
        const dup = await CreditEntry.findOne({ referenceNo }).select('_id').session(session).lean();
        if (dup) throw createHttpError(409, `Reference number '${referenceNo}' is already used.`);
      }

      const now = new Date();
      const actor = actorInfo(req);
      const attachments = validatedAttachment
        ? [{ ...validatedAttachment, uploadedBy: actor.actorId, uploadedAt: now }]
        : [];

      const created = (
        await CreditEntry.create(
          [
            {
              sourceName,
              classification,
              amount,
              repaidAmount: 0,
              date: parsedDate,
              academicYear,
              accountId: account._id,
              accountNameSnapshot: account.name,
              paymentMode,
              referenceNo,
              contactDetails,
              description,
              status: 'posted',
              createdBy: actor.actorId,
              updatedBy: actor.actorId,
              attachments,
              auditHistory: [
                {
                  action: 'created',
                  ...actor,
                  reason: `Posted ${classification.replace('_', ' ')}`,
                  changes: { sourceName, classification, amount, referenceNo, account: account.name },
                  at: now,
                },
              ],
              version: 0,
              ...(idempotencyKey ? { idempotencyKey, requestFingerprint: fingerprint } : {}),
            },
          ],
          { session }
        )
      )[0];

      await LedgerEntry.create(
        [
          {
            entryDate: parsedDate,
            academicYear,
            accountId: account._id,
            direction: 'credit',
            amount,
            sourceType: 'credit_received',
            sourceId: created._id,
            referenceNo,
            paymentMode,
            partyName: sourceName,
            category: classification,
            description: `Money received (${classification.replace('_', ' ')}) ${referenceNo}: ${sourceName}`,
            createdBy: actor.actorId,
          },
        ],
        { session }
      );

      const plain = created.toObject ? created.toObject() : created;
      return { replay: false, credit: stripCreditAttachments(plain) };
    });

    if (result.replay) {
      return sendSuccess(res, 200, 'Credit already recorded', { ...result.credit, idempotentReplay: true });
    }
    return sendSuccess(res, 201, 'Money received recorded successfully', result.credit);
  } catch (error) {
    if (error && error.code === 11000) {
      if (String(error.message || '').includes('referenceNo')) {
        return sendError(res, createHttpError(409, 'Reference number already exists.'));
      }
      if (String(error.message || '').includes('idempotencyKey')) {
        return sendError(res, createHttpError(409, 'Duplicate credit submission detected.'));
      }
    }
    return sendError(res, error);
  }
};

const listCredits = async (req, res) => {
  try {
    const q = req.query || {};
    const filter = {};
    if (q.classification && q.classification !== 'all') {
      if (!CREDIT_CLASSIFICATIONS.includes(String(q.classification))) {
        throw createHttpError(400, `Invalid classification: ${q.classification}`);
      }
      filter.classification = q.classification;
    }
    if (q.status && q.status !== 'all') {
      filter.status = q.status;
    }
    if (q.accountId && q.accountId !== 'all') {
      if (!isValidObjectId(q.accountId)) throw createHttpError(400, 'Invalid accountId');
      filter.accountId = q.accountId;
    }
    if (q.paymentMode && q.paymentMode !== 'all') {
      filter.paymentMode = String(q.paymentMode).toLowerCase();
    }
    if (q.from || q.to) {
      filter.date = {};
      if (q.from) {
        const d = normalizeDateBound(q.from, false);
        if (!d) throw createHttpError(400, 'Invalid from date');
        filter.date.$gte = d;
      }
      if (q.to) {
        const d = normalizeDateBound(q.to, true);
        if (!d) throw createHttpError(400, 'Invalid to date');
        filter.date.$lte = d;
      }
    }
    if (q.search && String(q.search).trim()) {
      const rx = new RegExp(escapeRegex(String(q.search).trim()), 'i');
      filter.$or = [{ sourceName: rx }, { referenceNo: rx }, { description: rx }, { contactDetails: rx }];
    }

    const rows = await CreditEntry.find(filter)
      .select('-attachments.fileData')
      .populate('createdBy', 'name email role')
      .populate('reversedBy', 'name email role')
      .sort({ date: -1, createdAt: -1 })
      .lean();

    let items = rows.map(stripCreditAttachments);
    if (q.loanStatus && q.loanStatus !== 'all') {
      items = items.filter((c) => {
        if (c.classification !== 'repayable_loan') return false;
        if (q.loanStatus === 'outstanding') return c.status === 'posted' && c.outstandingPrincipal > 0;
        if (q.loanStatus === 'settled') return c.status === 'posted' && c.outstandingPrincipal === 0;
        if (q.loanStatus === 'reversed') return c.status === 'reversed';
        return true;
      });
    }

    const summary = {
      totalCreditsReceived: 0,
      repayableLoansReceived: 0,
      totalPrincipalRepaid: 0,
      totalOutstandingLoanLiability: 0,
      contributionsReceived: 0,
      otherCreditsReceived: 0,
      reversedTotal: 0,
      count: 0,
    };
    for (const c of items) {
      if (c.status === 'reversed') {
        summary.reversedTotal += Number(c.amount || 0);
        continue;
      }
      summary.count += 1;
      const amt = Number(c.amount || 0);
      summary.totalCreditsReceived += amt;
      if (c.classification === 'repayable_loan') {
        summary.repayableLoansReceived += amt;
        summary.totalPrincipalRepaid += Number(c.repaidAmount || 0);
        summary.totalOutstandingLoanLiability += Number(c.outstandingPrincipal || 0);
      } else if (c.classification === 'contribution') {
        summary.contributionsReceived += amt;
      } else {
        summary.otherCreditsReceived += amt;
      }
    }

    return sendSuccess(res, 200, 'Credits fetched successfully', { credits: items, summary });
  } catch (error) {
    return sendError(res, error);
  }
};

const getCreditById = async (req, res) => {
  try {
    const { creditId } = req.params;
    if (!isValidObjectId(creditId)) throw createHttpError(400, 'Invalid creditId');
    const credit = await CreditEntry.findById(creditId)
      .select('-attachments.fileData')
      .populate('createdBy', 'name email role')
      .lean();
    if (!credit) throw createHttpError(404, 'Credit record not found');
    const repayments = await CreditRepayment.find({ creditId: credit._id })
      .populate('createdBy', 'name role')
      .sort({ date: -1, createdAt: -1 })
      .lean();
    return sendSuccess(res, 200, 'Credit fetched', {
      credit: stripCreditAttachments(credit),
      repayments,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

const getCreditAttachment = async (req, res) => {
  try {
    const { creditId, attachmentId } = req.params;
    if (!isValidObjectId(creditId) || !isValidObjectId(attachmentId)) {
      throw createHttpError(400, 'Invalid credit or attachment id');
    }
    const credit = await CreditEntry.findById(creditId).lean();
    if (!credit) throw createHttpError(404, 'Credit record not found');
    const att = (credit.attachments || []).find((a) => String(a._id) === String(attachmentId));
    if (!att) throw createHttpError(404, 'Attachment not found');
    return sendSuccess(res, 200, 'Attachment fetched', att);
  } catch (error) {
    return sendError(res, error);
  }
};

const reverseCredit = async (req, res) => {
  try {
    const { creditId } = req.params;
    if (!isValidObjectId(creditId)) throw createHttpError(400, 'Invalid creditId');
    const reason = String(req.body?.reason || '').trim();
    if (!reason) throw createHttpError(400, 'A reversal reason is required.');

    const reversed = await runInCashflowTransaction(async (session) => {
      const existing = await CreditEntry.findById(creditId).select('-attachments.fileData').session(session).lean();
      if (!existing) throw createHttpError(404, 'Credit record not found');
      if (existing.status === 'reversed') throw createHttpError(409, 'Credit record is already reversed.');

      if (Number(existing.repaidAmount || 0) > 0) {
        throw createHttpError(
          409,
          'Cannot reverse a loan credit that already has posted principal repayments. Reverse its repayments first.'
        );
      }

      // Ensure account has sufficient balance to debit out the reversed credit
      await lockAccountAndCheckBalance(existing.accountId, Number(existing.amount), session);

      const now = new Date();
      const actor = actorInfo(req);
      const upd = await CreditEntry.updateOne(
        { _id: existing._id, status: 'posted', repaidAmount: 0 },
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
      if (!upd || upd.matchedCount !== 1) {
        throw createHttpError(409, 'Credit reversal conflict; please refresh and retry.');
      }

      await LedgerEntry.create(
        [
          {
            entryDate: now,
            academicYear: existing.academicYear || (await resolveYearSafe(now)),
            accountId: existing.accountId,
            direction: 'debit',
            amount: Number(existing.amount),
            sourceType: 'credit_reversal',
            sourceId: existing._id,
            referenceNo: existing.referenceNo || '',
            paymentMode: existing.paymentMode || 'cash',
            partyName: existing.sourceName,
            category: existing.classification,
            description: `Credit reversal (${existing.referenceNo || existing._id}): ${reason}`,
            createdBy: actor.actorId,
          },
        ],
        { session }
      );

      const refreshed = await CreditEntry.findById(existing._id).select('-attachments.fileData').session(session).lean();
      return stripCreditAttachments(refreshed);
    });

    return sendSuccess(res, 200, 'Credit reversed successfully', reversed);
  } catch (error) {
    return sendError(res, error);
  }
};

const deleteBlocked = (_req, res) =>
  sendError(
    res,
    createHttpError(405, 'Posted financial records cannot be hard-deleted. Use the reversal endpoint instead.')
  );

/* ============================================================
   LOAN REPAYMENTS & INTEREST (Admin-only)
   ============================================================ */

const createRepayment = async (req, res) => {
  try {
    const body = req.body || {};
    const creditId = String(body.creditId || '').trim();
    if (!isValidObjectId(creditId)) throw createHttpError(400, 'A valid repayable loan creditId is required');

    const principalAmount =
      body.principalAmount === undefined || body.principalAmount === null || body.principalAmount === ''
        ? 0
        : parseWholeRupee(body.principalAmount, 'principalAmount', { allowZero: true });
    const interestAmount =
      body.interestAmount === undefined || body.interestAmount === null || body.interestAmount === ''
        ? 0
        : parseWholeRupee(body.interestAmount, 'interestAmount', { allowZero: true });

    if (principalAmount + interestAmount < 1) {
      throw createHttpError(400, 'Provide a positive principalAmount, interestAmount, or both (at least ₹1 total).');
    }

    const parsedDate = body.date ? new Date(body.date) : new Date();
    if (Number.isNaN(parsedDate.getTime())) throw createHttpError(400, 'Invalid date');

    const accountId = String(body.accountId || '').trim();
    if (!isValidObjectId(accountId)) throw createHttpError(400, 'A valid paying financial accountId is required');

    const paymentMode = String(body.paymentMode || 'cash').trim().toLowerCase();
    if (!REPAYMENT_PAYMENT_MODES.includes(paymentMode)) {
      throw createHttpError(400, `paymentMode must be one of: ${REPAYMENT_PAYMENT_MODES.join(', ')}`);
    }

    const requestedRef = String(body.referenceNo || '').trim().slice(0, 60);
    const remarks = String(body.remarks || '').trim().slice(0, 1000);
    const idempotencyKey = parseIdempotencyKey(req);
    const fingerprint = idempotencyKey
      ? buildRepaymentFingerprint({
          creditId,
          principalAmount,
          interestAmount,
          date: parsedDate,
          accountId,
          paymentMode,
          referenceNo: requestedRef,
          remarks,
        })
      : '';

    const academicYear = await resolveYearSafe(parsedDate);
    let referenceNo = requestedRef;
    const totalDebit = principalAmount + interestAmount;

    const result = await runInCashflowTransaction(async (session) => {
      if (idempotencyKey) {
        const existing = await CreditRepayment.findOne({ idempotencyKey }).session(session).lean();
        if (existing) {
          if (existing.requestFingerprint !== fingerprint) {
            throw createHttpError(409, 'Idempotency key reused with different repayment details.');
          }
          return { replay: true, repayment: existing };
        }
      }

      const credit = await CreditEntry.findById(creditId).select('-attachments.fileData').session(session).lean();
      if (!credit) throw createHttpError(404, 'Credit/loan record not found.');
      if (credit.status === 'reversed') throw createHttpError(409, 'Cannot repay a reversed credit record.');
      if (credit.classification !== 'repayable_loan') {
        throw createHttpError(400, 'Repayments can only be recorded against a Repayable Loan.');
      }

      const remainingPrincipal = Math.max(0, Number(credit.amount || 0) - Number(credit.repaidAmount || 0));
      if (principalAmount > remainingPrincipal) {
        throw createHttpError(
          409,
          `Principal repayment (₹${principalAmount.toLocaleString('en-IN')}) exceeds remaining loan balance (₹${remainingPrincipal.toLocaleString('en-IN')}).`
        );
      }

      // Atomic balance check + lock on paying account
      const { account } = await lockAccountAndCheckBalance(accountId, totalDebit, session);

      if (!referenceNo) {
        referenceNo = await allocateRefNo('LRP', academicYear);
      } else {
        const dup = await CreditRepayment.findOne({ referenceNo }).select('_id').session(session).lean();
        if (dup) throw createHttpError(409, `Reference number '${referenceNo}' is already used.`);
      }

      const now = new Date();
      const actor = actorInfo(req);

      // Update loan principal atomically (only if principalAmount > 0!)
      if (principalAmount > 0) {
        const curVersion = Number(credit.version ?? 0);
        const verFilter =
          curVersion === 0 ? { $or: [{ version: 0 }, { version: { $exists: false } }] } : { version: curVersion };
        const updCredit = await CreditEntry.updateOne(
          { _id: credit._id, status: 'posted', ...verFilter },
          {
            $inc: { repaidAmount: principalAmount, version: 1 },
            $set: { updatedBy: actor.actorId },
            $push: {
              auditHistory: {
                action: 'repayment_posted',
                ...actor,
                reason: remarks || `Principal repayment ${referenceNo}`,
                changes: { principalAmount, interestAmount, referenceNo, newRemaining: remainingPrincipal - principalAmount },
                at: now,
              },
            },
          },
          { session }
        );
        if (!updCredit || updCredit.matchedCount !== 1) {
          throw createHttpError(409, 'Concurrent loan update detected; please refresh and retry.');
        }
      }

      // Create interest expense separately (NEVER reduces loan principal!)
      let interestExpenseDoc = null;
      if (interestAmount > 0) {
        const expVoucher = await allocateVoucherNo(academicYear);
        interestExpenseDoc = (
          await Expense.create(
            [
              {
                title: `Loan Interest — ${credit.sourceName}`,
                category: 'interest',
                categoryLabel: 'Loan Interest',
                amount: interestAmount,
                date: parsedDate,
                academicYear,
                voucherNo: expVoucher,
                paymentMode,
                accountId: account._id,
                accountNameSnapshot: account.name,
                creditId: credit._id,
                notes: remarks || `Interest payment linked to ${credit.referenceNo || credit._id} (${referenceNo})`,
                status: 'posted',
                createdBy: actor.actorId,
                updatedBy: actor.actorId,
                auditHistory: [
                  {
                    action: 'created',
                    ...actor,
                    reason: `Loan interest payment (${referenceNo})`,
                    changes: { amount: interestAmount, category: 'interest', creditRef: credit.referenceNo || '' },
                    at: now,
                  },
                ],
                version: 0,
              },
            ],
            { session }
          )
        )[0];

        await LedgerEntry.create(
          [
            {
              entryDate: parsedDate,
              academicYear,
              accountId: account._id,
              direction: 'debit',
              amount: interestAmount,
              sourceType: 'expense',
              sourceId: interestExpenseDoc._id,
              referenceNo: expVoucher,
              paymentMode,
              partyName: credit.sourceName,
              category: 'interest',
              description: `Loan Interest ${expVoucher} (${credit.sourceName})`,
              createdBy: actor.actorId,
            },
          ],
          { session }
        );
      }

      const repaymentDoc = (
        await CreditRepayment.create(
          [
            {
              creditId: credit._id,
              sourceNameSnapshot: credit.sourceName,
              principalAmount,
              interestAmount,
              interestExpenseId: interestExpenseDoc ? interestExpenseDoc._id : null,
              date: parsedDate,
              academicYear,
              accountId: account._id,
              accountNameSnapshot: account.name,
              paymentMode,
              referenceNo,
              remarks,
              status: 'posted',
              createdBy: actor.actorId,
              auditHistory: [
                {
                  action: 'created',
                  ...actor,
                  reason: remarks || 'Loan repayment posted',
                  changes: { principalAmount, interestAmount, account: account.name, referenceNo },
                  at: now,
                },
              ],
              version: 0,
              ...(idempotencyKey ? { idempotencyKey, requestFingerprint: fingerprint } : {}),
            },
          ],
          { session }
        )
      )[0];

      if (principalAmount > 0) {
        await LedgerEntry.create(
          [
            {
              entryDate: parsedDate,
              academicYear,
              accountId: account._id,
              direction: 'debit',
              amount: principalAmount,
              sourceType: 'loan_repayment',
              sourceId: repaymentDoc._id,
              referenceNo,
              paymentMode,
              partyName: credit.sourceName,
              category: 'loan_repayment',
              description: `Loan principal repayment ${referenceNo}: ${credit.sourceName}`,
              createdBy: actor.actorId,
            },
          ],
          { session }
        );
      }

      const updatedCredit = await CreditEntry.findById(credit._id).select('-attachments.fileData').session(session).lean();
      return {
        replay: false,
        repayment: repaymentDoc.toObject ? repaymentDoc.toObject() : repaymentDoc,
        credit: stripCreditAttachments(updatedCredit),
        interestExpense: interestExpenseDoc ? (interestExpenseDoc.toObject ? interestExpenseDoc.toObject() : interestExpenseDoc) : null,
      };
    });

    if (result.replay) {
      return sendSuccess(res, 200, 'Repayment already recorded', { ...result.repayment, idempotentReplay: true });
    }
    return sendSuccess(res, 201, 'Loan repayment recorded successfully', result);
  } catch (error) {
    if (error && error.code === 11000) {
      if (String(error.message || '').includes('idempotencyKey')) {
        return sendError(res, createHttpError(409, 'Duplicate repayment submission detected.'));
      }
      if (String(error.message || '').includes('referenceNo')) {
        return sendError(res, createHttpError(409, 'Repayment reference number already exists.'));
      }
    }
    return sendError(res, error);
  }
};

const listRepayments = async (req, res) => {
  try {
    const q = req.query || {};
    const filter = {};
    if (q.creditId && q.creditId !== 'all') {
      if (!isValidObjectId(q.creditId)) throw createHttpError(400, 'Invalid creditId');
      filter.creditId = q.creditId;
    }
    if (q.status && q.status !== 'all') filter.status = q.status;
    if (q.accountId && q.accountId !== 'all') {
      if (!isValidObjectId(q.accountId)) throw createHttpError(400, 'Invalid accountId');
      filter.accountId = q.accountId;
    }
    if (q.from || q.to) {
      filter.date = {};
      if (q.from) filter.date.$gte = normalizeDateBound(q.from, false);
      if (q.to) filter.date.$lte = normalizeDateBound(q.to, true);
    }

    const repayments = await CreditRepayment.find(filter)
      .populate('createdBy', 'name role')
      .populate('creditId', 'sourceName referenceNo amount repaidAmount status classification')
      .sort({ date: -1, createdAt: -1 })
      .lean();

    return sendSuccess(res, 200, 'Repayments fetched', repayments);
  } catch (error) {
    return sendError(res, error);
  }
};

const reverseRepayment = async (req, res) => {
  try {
    const { repaymentId } = req.params;
    if (!isValidObjectId(repaymentId)) throw createHttpError(400, 'Invalid repaymentId');
    const reason = String(req.body?.reason || '').trim();
    if (!reason) throw createHttpError(400, 'A reversal reason is required.');

    const reversed = await runInCashflowTransaction(async (session) => {
      const existing = await CreditRepayment.findById(repaymentId).session(session).lean();
      if (!existing) throw createHttpError(404, 'Repayment record not found.');
      if (existing.status === 'reversed') throw createHttpError(409, 'Repayment is already reversed.');

      const now = new Date();
      const actor = actorInfo(req);
      const year = existing.academicYear || (await resolveYearSafe(now));

      const updRep = await CreditRepayment.updateOne(
        { _id: existing._id, status: 'posted' },
        {
          $set: {
            status: 'reversed',
            reversedBy: actor.actorId,
            reversedAt: now,
            reversalReason: reason,
          },
          $inc: { version: 1 },
          $push: {
            auditHistory: {
              action: 'reversed',
              ...actor,
              reason,
              changes: { principalReversed: existing.principalAmount, interestReversed: existing.interestAmount },
              at: now,
            },
          },
        },
        { session }
      );
      if (!updRep || updRep.matchedCount !== 1) {
        throw createHttpError(409, 'Repayment reversal conflict; please refresh.');
      }

      if (Number(existing.principalAmount || 0) > 0) {
        await CreditEntry.updateOne(
          { _id: existing.creditId },
          {
            $inc: { repaidAmount: -Number(existing.principalAmount), version: 1 },
            $push: {
              auditHistory: {
                action: 'repayment_reversed',
                ...actor,
                reason,
                changes: { principalRestored: existing.principalAmount, referenceNo: existing.referenceNo },
                at: now,
              },
            },
          },
          { session }
        );

        await LedgerEntry.create(
          [
            {
              entryDate: now,
              academicYear: year,
              accountId: existing.accountId,
              direction: 'credit',
              amount: Number(existing.principalAmount),
              sourceType: 'loan_repayment_reversal',
              sourceId: existing._id,
              referenceNo: existing.referenceNo || '',
              paymentMode: existing.paymentMode || 'cash',
              partyName: existing.sourceNameSnapshot,
              category: 'loan_repayment_reversal',
              description: `Repayment reversal (${existing.referenceNo}): ${reason}`,
              createdBy: actor.actorId,
            },
          ],
          { session }
        );
      }

      if (existing.interestExpenseId && Number(existing.interestAmount || 0) > 0) {
        const expDoc = await Expense.findById(existing.interestExpenseId).session(session).lean();
        if (expDoc && expDoc.status !== 'reversed') {
          await Expense.updateOne(
            { _id: expDoc._id },
            {
              $set: { status: 'reversed', reversedBy: actor.actorId, reversedAt: now, reversalReason: reason },
              $inc: { version: 1 },
              $push: {
                auditHistory: {
                  action: 'reversed',
                  ...actor,
                  reason: `Linked repayment reversed: ${reason}`,
                  changes: { amountReversed: expDoc.amount },
                  at: now,
                },
              },
            },
            { session }
          );
          await LedgerEntry.create(
            [
              {
                entryDate: now,
                academicYear: year,
                accountId: existing.accountId,
                direction: 'credit',
                amount: Number(existing.interestAmount),
                sourceType: 'expense_reversal',
                sourceId: expDoc._id,
                referenceNo: expDoc.voucherNo || '',
                paymentMode: existing.paymentMode || 'cash',
                partyName: existing.sourceNameSnapshot,
                category: 'interest',
                description: `Loan interest reversal (${expDoc.voucherNo || ''}): ${reason}`,
                createdBy: actor.actorId,
              },
            ],
            { session }
          );
        }
      }

      return CreditRepayment.findById(existing._id).session(session).lean();
    });

    return sendSuccess(res, 200, 'Loan repayment reversed successfully', reversed);
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   INTERNAL ACCOUNT TRANSFERS (Admin-only, atomic double-sided)
   ============================================================ */

const createTransfer = async (req, res) => {
  try {
    const body = req.body || {};
    const fromAccountId = String(body.fromAccountId || '').trim();
    const toAccountId = String(body.toAccountId || '').trim();
    if (!isValidObjectId(fromAccountId) || !isValidObjectId(toAccountId)) {
      throw createHttpError(400, 'Valid fromAccountId and toAccountId are required.');
    }
    if (fromAccountId === toAccountId) {
      throw createHttpError(400, 'Source and destination accounts must be different.');
    }

    const amount = parseWholeRupee(body.amount, 'amount', { allowZero: false });
    const parsedDate = body.date ? new Date(body.date) : new Date();
    if (Number.isNaN(parsedDate.getTime())) throw createHttpError(400, 'Invalid date');

    const paymentMode = String(body.paymentMode || 'bank').trim().toLowerCase();
    if (!TRANSFER_PAYMENT_MODES.includes(paymentMode)) {
      throw createHttpError(400, `paymentMode must be one of: ${TRANSFER_PAYMENT_MODES.join(', ')}`);
    }

    const requestedRef = String(body.transferRef || '').trim().slice(0, 60);
    const remarks = String(body.remarks || '').trim().slice(0, 1000);
    const idempotencyKey = parseIdempotencyKey(req);
    const fingerprint = idempotencyKey
      ? buildTransferFingerprint({
          fromAccountId,
          toAccountId,
          amount,
          date: parsedDate,
          paymentMode,
          transferRef: requestedRef,
          remarks,
        })
      : '';

    const academicYear = await resolveYearSafe(parsedDate);
    let transferRef = requestedRef;

    const result = await runInCashflowTransaction(async (session) => {
      if (idempotencyKey) {
        const existing = await AccountTransfer.findOne({ idempotencyKey }).session(session).lean();
        if (existing) {
          if (existing.requestFingerprint !== fingerprint) {
            throw createHttpError(409, 'Idempotency key reused with different transfer details.');
          }
          return { replay: true, transfer: existing };
        }
      }

      // Lock source & verify sufficient balance; verify destination active
      const { account: fromAcc } = await lockAccountAndCheckBalance(fromAccountId, amount, session);
      const toAcc = await FinancialAccount.findById(toAccountId).session(session).lean();
      if (!toAcc) throw createHttpError(404, 'Destination financial account not found.');
      if (toAcc.isActive === false) {
        throw createHttpError(400, `Destination account '${toAcc.name}' is inactive.`);
      }

      if (!transferRef) {
        transferRef = await allocateRefNo('TRF', academicYear);
      } else {
        const dup = await AccountTransfer.findOne({ transferRef }).select('_id').session(session).lean();
        if (dup) throw createHttpError(409, `Transfer reference '${transferRef}' is already used.`);
      }

      const now = new Date();
      const actor = actorInfo(req);
      const transfer = (
        await AccountTransfer.create(
          [
            {
              fromAccountId: fromAcc._id,
              fromAccountNameSnapshot: fromAcc.name,
              toAccountId: toAcc._id,
              toAccountNameSnapshot: toAcc.name,
              amount,
              date: parsedDate,
              academicYear,
              transferRef,
              paymentMode,
              remarks,
              status: 'posted',
              createdBy: actor.actorId,
              auditHistory: [
                {
                  action: 'created',
                  ...actor,
                  reason: remarks || 'Internal account transfer',
                  changes: { from: fromAcc.name, to: toAcc.name, amount, transferRef },
                  at: now,
                },
              ],
              version: 0,
              ...(idempotencyKey ? { idempotencyKey, requestFingerprint: fingerprint } : {}),
            },
          ],
          { session }
        )
      )[0];

      await LedgerEntry.create(
        [
          {
            entryDate: parsedDate,
            academicYear,
            accountId: fromAcc._id,
            direction: 'debit',
            amount,
            sourceType: 'transfer_out',
            sourceId: transfer._id,
            referenceNo: transferRef,
            transferGroupId: transferRef,
            paymentMode,
            partyName: toAcc.name,
            category: 'internal_transfer',
            description: `Transfer out (${transferRef}) to ${toAcc.name}`,
            createdBy: actor.actorId,
          },
          {
            entryDate: parsedDate,
            academicYear,
            accountId: toAcc._id,
            direction: 'credit',
            amount,
            sourceType: 'transfer_in',
            sourceId: transfer._id,
            referenceNo: transferRef,
            transferGroupId: transferRef,
            paymentMode,
            partyName: fromAcc.name,
            category: 'internal_transfer',
            description: `Transfer in (${transferRef}) from ${fromAcc.name}`,
            createdBy: actor.actorId,
          },
        ],
        { session, ordered: true }
      );

      return { replay: false, transfer: transfer.toObject ? transfer.toObject() : transfer };
    });

    if (result.replay) {
      return sendSuccess(res, 200, 'Transfer already recorded', { ...result.transfer, idempotentReplay: true });
    }
    return sendSuccess(res, 201, 'Internal account transfer completed', result.transfer);
  } catch (error) {
    if (error && error.code === 11000) {
      return sendError(res, createHttpError(409, 'Duplicate transfer reference or submission detected.'));
    }
    return sendError(res, error);
  }
};

const listTransfers = async (req, res) => {
  try {
    const q = req.query || {};
    const filter = {};
    if (q.status && q.status !== 'all') filter.status = q.status;
    if (q.accountId && q.accountId !== 'all') {
      if (!isValidObjectId(q.accountId)) throw createHttpError(400, 'Invalid accountId');
      filter.$or = [{ fromAccountId: q.accountId }, { toAccountId: q.accountId }];
    }
    if (q.from || q.to) {
      filter.date = {};
      if (q.from) filter.date.$gte = normalizeDateBound(q.from, false);
      if (q.to) filter.date.$lte = normalizeDateBound(q.to, true);
    }
    const transfers = await AccountTransfer.find(filter)
      .populate('createdBy', 'name role')
      .sort({ date: -1, createdAt: -1 })
      .lean();
    return sendSuccess(res, 200, 'Transfers fetched', transfers);
  } catch (error) {
    return sendError(res, error);
  }
};

const reverseTransfer = async (req, res) => {
  try {
    const { transferId } = req.params;
    if (!isValidObjectId(transferId)) throw createHttpError(400, 'Invalid transferId');
    const reason = String(req.body?.reason || '').trim();
    if (!reason) throw createHttpError(400, 'A reversal reason is required.');

    const reversed = await runInCashflowTransaction(async (session) => {
      const existing = await AccountTransfer.findById(transferId).session(session).lean();
      if (!existing) throw createHttpError(404, 'Transfer record not found.');
      if (existing.status === 'reversed') throw createHttpError(409, 'Transfer is already reversed.');

      // Destination account must still have sufficient balance to return the funds
      await lockAccountAndCheckBalance(existing.toAccountId, Number(existing.amount), session);

      const now = new Date();
      const actor = actorInfo(req);
      const upd = await AccountTransfer.updateOne(
        { _id: existing._id, status: 'posted' },
        {
          $set: {
            status: 'reversed',
            reversedBy: actor.actorId,
            reversedAt: now,
            reversalReason: reason,
          },
          $inc: { version: 1 },
          $push: {
            auditHistory: {
              action: 'reversed',
              ...actor,
              reason,
              changes: { amountReversed: existing.amount, transferRef: existing.transferRef },
              at: now,
            },
          },
        },
        { session }
      );
      if (!upd || upd.matchedCount !== 1) throw createHttpError(409, 'Transfer reversal conflict; please refresh.');

      const year = existing.academicYear || (await resolveYearSafe(now));
      await LedgerEntry.create(
        [
          {
            entryDate: now,
            academicYear: year,
            accountId: existing.toAccountId,
            direction: 'debit',
            amount: Number(existing.amount),
            sourceType: 'transfer_reversal_out',
            sourceId: existing._id,
            referenceNo: existing.transferRef,
            transferGroupId: `${existing.transferRef}-REV`,
            paymentMode: existing.paymentMode || 'bank',
            partyName: existing.fromAccountNameSnapshot,
            category: 'internal_transfer_reversal',
            description: `Transfer reversal (${existing.transferRef}) returned to ${existing.fromAccountNameSnapshot}: ${reason}`,
            createdBy: actor.actorId,
          },
          {
            entryDate: now,
            academicYear: year,
            accountId: existing.fromAccountId,
            direction: 'credit',
            amount: Number(existing.amount),
            sourceType: 'transfer_reversal_in',
            sourceId: existing._id,
            referenceNo: existing.transferRef,
            transferGroupId: `${existing.transferRef}-REV`,
            paymentMode: existing.paymentMode || 'bank',
            partyName: existing.toAccountNameSnapshot,
            category: 'internal_transfer_reversal',
            description: `Transfer reversal (${existing.transferRef}) restored from ${existing.toAccountNameSnapshot}: ${reason}`,
            createdBy: actor.actorId,
          },
        ],
        { session, ordered: true }
      );

      return AccountTransfer.findById(existing._id).session(session).lean();
    });

    return sendSuccess(res, 200, 'Transfer reversed successfully', reversed);
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   AUTHORITATIVE CASHFLOW DASHBOARD (Admin-only)
   ============================================================ */

const getCashflowDashboard = async (req, res) => {
  try {
    const q = req.query || {};
    const fromDate = q.from ? normalizeDateBound(q.from, false) : null;
    const toDate = q.to ? normalizeDateBound(q.to, true) : null;
    if (q.from && !fromDate) throw createHttpError(400, 'Invalid from date');
    if (q.to && !toDate) throw createHttpError(400, 'Invalid to date');

    const dateFilter = {};
    if (fromDate) dateFilter.$gte = fromDate;
    if (toDate) dateFilter.$lte = toDate;
    const hasDate = Object.keys(dateFilter).length > 0;

    const Payment = getPaymentModel();
    const [categories, accounts, allLedger, expenses, credits, repayments, transfers, payments] = await Promise.all([
      getAvailableCategories(),
      FinancialAccount.find({}).sort({ name: 1 }).lean(),
      LedgerEntry.find({}).lean(),
      Expense.find(hasDate ? { date: dateFilter } : {}).select('-attachments.fileData').sort({ date: -1 }).lean(),
      CreditEntry.find(hasDate ? { date: dateFilter } : {}).select('-attachments.fileData').sort({ date: -1 }).lean(),
      CreditRepayment.find(hasDate ? { date: dateFilter } : {}).sort({ date: -1 }).lean(),
      AccountTransfer.find(hasDate ? { date: dateFilter } : {}).sort({ date: -1 }).lean(),
      Payment ? Payment.find(hasDate ? { date: dateFilter } : {}).select('amount status feeCategory date mode').lean() : [],
    ]);

    // 1. Account balances strictly from immutable LedgerEntry (authoritative)
    const accountBalances = computeAccountBalances(accounts, allLedger);
    const totalOpeningBalance = round2(accountBalances.reduce((s, a) => s + Number(a.openingBalance || 0), 0));
    const totalAvailableCashBankBalance = round2(accountBalances.reduce((s, a) => s + Number(a.currentBalance || 0), 0));

    // 2. Fee collections strictly from Payment (NEVER mixed with loans/credits!)
    let currentYearFeeCollections = 0;
    let oldDuesFeeCollections = 0;
    let feePaymentCount = 0;
    for (const p of payments || []) {
      if (!isSuccessfulPayment(p)) continue;
      const amt = Number(p.amount || 0);
      feePaymentCount += 1;
      if (String(p.feeCategory || 'current_year').toLowerCase() === 'old_dues') oldDuesFeeCollections += amt;
      else currentYearFeeCollections += amt;
    }
    const totalFeeCollections = round2(currentYearFeeCollections + oldDuesFeeCollections);

    // 3. Expenses (split operating vs loan interest!)
    const expenseSummary = buildExpenseSummary(expenses);
    let operatingExpenses = 0;
    let interestExpenses = 0;
    for (const e of expenses) {
      if (String(e.status || 'posted').toLowerCase() === 'reversed') continue;
      if (String(e.category || '').toLowerCase() === 'interest') interestExpenses += Number(e.amount || 0);
      else operatingExpenses += Number(e.amount || 0);
    }
    operatingExpenses = round2(operatingExpenses);
    interestExpenses = round2(interestExpenses);
    const totalExpenses = round2(operatingExpenses + interestExpenses);

    // 4. Credits received & Loan Liability (always compute ALL-time liability for balance sheet accuracy!)
    const allCredits = hasDate
      ? await CreditEntry.find({}).select('classification amount repaidAmount status sourceName').lean()
      : credits;

    let repayableLoansReceived = 0;
    let contributionsReceived = 0;
    let otherCreditsReceived = 0;
    let totalPrincipalRepaidInPeriod = 0;
    const bySourceMap = new Map();

    for (const c of credits) {
      if (c.status === 'reversed') continue;
      const amt = Number(c.amount || 0);
      const src = String(c.sourceName || 'Other').trim();
      bySourceMap.set(src, (bySourceMap.get(src) || 0) + amt);
      if (c.classification === 'repayable_loan') repayableLoansReceived += amt;
      else if (c.classification === 'contribution') contributionsReceived += amt;
      else otherCreditsReceived += amt;
    }
    for (const r of repayments) {
      if (r.status === 'reversed') continue;
      totalPrincipalRepaidInPeriod += Number(r.principalAmount || 0);
    }

    let lifetimeLoansReceived = 0;
    let lifetimePrincipalRepaid = 0;
    for (const c of allCredits) {
      if (c.status === 'reversed') continue;
      if (c.classification === 'repayable_loan') {
        lifetimeLoansReceived += Number(c.amount || 0);
        lifetimePrincipalRepaid += Number(c.repaidAmount || 0);
      }
    }
    const totalOutstandingLoanLiability = round2(Math.max(0, lifetimeLoansReceived - lifetimePrincipalRepaid));
    const totalOtherCreditsReceived = round2(repayableLoansReceived + contributionsReceived + otherCreditsReceived);

    // 5. Internal transfers (STRICTLY excluded from external inflows/outflows!)
    const internalTransferVolume = round2(
      transfers.filter((t) => t.status !== 'reversed').reduce((s, t) => s + Number(t.amount || 0), 0)
    );

    // 6. Cashflow summary equations
    const totalCashBankInflows = round2(totalFeeCollections + totalOtherCreditsReceived);
    const totalCashBankOutflows = round2(totalExpenses + totalPrincipalRepaidInPeriod);
    const netCashflow = round2(totalCashBankInflows - totalCashBankOutflows);

    const creditBySource = Array.from(bySourceMap.entries())
      .map(([sourceName, total]) => ({ sourceName, total: round2(total) }))
      .sort((a, b) => b.total - a.total);

    const highestExpenseCategories = Object.entries(expenseSummary.byCategory || {})
      .filter(([, amt]) => Number(amt) > 0)
      .map(([key, total]) => ({
        key,
        label: categories.find((c) => c.key === key)?.label || key,
        total: round2(total),
      }))
      .sort((a, b) => b.total - a.total);

    // Check if fee payments are linked in LedgerEntry to avoid confusion
    const feeLedgerTotal = allLedger
      .filter((l) => l.direction === 'credit' && (l.sourceType === 'fee_payment' || l.sourceType === 'old_fee_payment'))
      .reduce((s, l) => s + Number(l.amount || 0), 0);

    let activeAcademicYear = '';
    try { activeAcademicYear = await resolveActiveAcademicYear(); } catch {}

    return sendSuccess(res, 200, 'Cashflow dashboard fetched', {
      activeAcademicYear,
      filters: { from: q.from || null, to: q.to || null },
      summaryCards: {
        totalFeeCollections,
        currentYearFeeCollections: round2(currentYearFeeCollections),
        oldDuesFeeCollections: round2(oldDuesFeeCollections),
        feePaymentCount,
        totalOtherCreditsReceived,
        totalExpenses,
        operatingExpenses,
        interestExpenses,
        totalCashBankInflows,
        totalCashBankOutflows,
        netCashflow,
        totalAvailableCashBankBalance,
        totalOutstandingLoanLiability,
      },
      cashflowBridge: {
        openingBalance: totalOpeningBalance,
        feeCollections: totalFeeCollections,
        currentYearFeeCollections: round2(currentYearFeeCollections),
        oldDuesFeeCollections: round2(oldDuesFeeCollections),
        otherCredits: totalOtherCreditsReceived,
        repayableLoans: round2(repayableLoansReceived),
        contributions: round2(contributionsReceived),
        otherCreditEntries: round2(otherCreditsReceived),
        operatingExpenses,
        interestExpenses,
        loanPrincipalRepayments: round2(totalPrincipalRepaidInPeriod),
        internalTransfersVolume: internalTransferVolume,
        closingBalance: totalAvailableCashBankBalance,
        unlinkedFeeCollectionsNote:
          feePaymentCount > 0 && feeLedgerTotal === 0
            ? 'Fee collections are read from Payment records; they are not auto-deposited into FinancialAccounts until linked.'
            : '',
      },
      accounts: accountBalances,
      expenseAnalytics: {
        summary: expenseSummary,
        highestCategories: highestExpenseCategories,
        recentExpenses: expenses.slice(0, 8),
      },
      creditAnalytics: {
        totalCreditsReceived: totalOtherCreditsReceived,
        repayableLoansReceived: round2(repayableLoansReceived),
        contributionsReceived: round2(contributionsReceived),
        otherCreditsReceived: round2(otherCreditsReceived),
        totalPrincipalRepaid: round2(totalPrincipalRepaidInPeriod),
        lifetimeLoansReceived: round2(lifetimeLoansReceived),
        lifetimePrincipalRepaid: round2(lifetimePrincipalRepaid),
        totalOutstandingLoanLiability,
        bySource: creditBySource,
        recentCredits: credits.slice(0, 8).map(stripCreditAttachments),
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   UNIFIED CHRONOLOGICAL TRANSACTION HISTORY (Admin-only, paginated, running balance)
   ============================================================ */

const getTransactionHistory = async (req, res) => {
  try {
    const q = req.query || {};
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 25));

    const accounts = await FinancialAccount.find({}).lean();
    const accountMap = new Map(accounts.map((a) => [String(a._id), a]));

    const allLedger = await LedgerEntry.find({})
      .populate('createdBy', 'name role')
      .sort({ entryDate: 1, createdAt: 1, _id: 1 })
      .lean();

    // Compute exact chronological running balance per account across ALL history
    const runningByAccount = new Map();
    for (const acc of accounts) {
      runningByAccount.set(String(acc._id), Number(acc.openingBalance || 0));
    }

    const enriched = allLedger.map((entry) => {
      const accKey = String(entry.accountId);
      const prevBal = runningByAccount.get(accKey) ?? 0;
      const amt = Number(entry.amount || 0);
      const nextBal = round2(entry.direction === 'credit' ? prevBal + amt : prevBal - amt);
      runningByAccount.set(accKey, nextBal);
      const acc = accountMap.get(accKey);
      return {
        _id: entry._id,
        entryDate: entry.entryDate,
        createdAt: entry.createdAt,
        sourceType: entry.sourceType,
        sourceId: entry.sourceId,
        referenceNo: entry.referenceNo || '',
        transferGroupId: entry.transferGroupId || '',
        description: entry.description || '',
        partyName: entry.partyName || '',
        category: entry.category || '',
        paymentMode: entry.paymentMode || '',
        accountId: entry.accountId,
        accountName: acc?.name || 'Unknown Account',
        accountType: acc?.type || '',
        creditAmount: entry.direction === 'credit' ? amt : 0,
        debitAmount: entry.direction === 'debit' ? amt : 0,
        direction: entry.direction,
        runningBalance: nextBal,
        academicYear: entry.academicYear,
        createdBy: entry.createdBy || null,
      };
    });

    // Apply filters
    let filtered = enriched;
    if (q.accountId && q.accountId !== 'all') {
      if (!isValidObjectId(q.accountId)) throw createHttpError(400, 'Invalid accountId');
      filtered = filtered.filter((t) => String(t.accountId) === String(q.accountId));
    }
    if (q.transactionType && q.transactionType !== 'all') {
      filtered = filtered.filter((t) => t.sourceType === String(q.transactionType));
    }
    if (q.category && q.category !== 'all') {
      const cat = String(q.category).toLowerCase();
      filtered = filtered.filter((t) => String(t.category || '').toLowerCase() === cat);
    }
    if (q.paymentMode && q.paymentMode !== 'all') {
      const mode = String(q.paymentMode).toLowerCase();
      filtered = filtered.filter((t) => String(t.paymentMode || '').toLowerCase() === mode);
    }
    if (q.creditSource && String(q.creditSource).trim()) {
      const rx = new RegExp(escapeRegex(String(q.creditSource).trim()), 'i');
      filtered = filtered.filter((t) => rx.test(t.partyName) || rx.test(t.description));
    }
    if (q.loanStatus && q.loanStatus !== 'all') {
      const loans = await CreditEntry.find({ classification: 'repayable_loan' })
        .select('_id amount repaidAmount status')
        .lean();
      const loanStatusMap = new Map();
      for (const l of loans) {
        const st =
          l.status === 'reversed'
            ? 'reversed'
            : Math.max(0, Number(l.amount || 0) - Number(l.repaidAmount || 0)) === 0
              ? 'settled'
              : 'outstanding';
        loanStatusMap.set(String(l._id), st);
      }
      const repIds = filtered.filter((t) => t.sourceType === 'loan_repayment' || t.sourceType === 'loan_repayment_reversal').map((t) => t.sourceId);
      const reps = repIds.length > 0
        ? await CreditRepayment.find({ _id: { $in: repIds } }).select('_id creditId').lean()
        : [];
      const repToLoan = new Map(reps.map((r) => [String(r._id), String(r.creditId)]));
      filtered = filtered.filter((t) => {
        const loanId =
          t.sourceType === 'credit_received' || t.sourceType === 'credit_reversal'
            ? String(t.sourceId)
            : repToLoan.get(String(t.sourceId));
        return loanId && loanStatusMap.get(loanId) === q.loanStatus;
      });
    }
    if (q.from) {
      const d = normalizeDateBound(q.from, false);
      if (!d) throw createHttpError(400, 'Invalid from date');
      filtered = filtered.filter((t) => new Date(t.entryDate) >= d);
    }
    if (q.to) {
      const d = normalizeDateBound(q.to, true);
      if (!d) throw createHttpError(400, 'Invalid to date');
      filtered = filtered.filter((t) => new Date(t.entryDate) <= d);
    }

    // Reverse chronological order for display while keeping exact forward-computed runningBalance
    filtered.reverse();
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const start = (page - 1) * limit;
    const items = filtered.slice(start, start + limit);

    return sendSuccess(res, 200, 'Transaction history fetched', {
      transactions: items,
      pagination: { page, limit, total, totalPages },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

module.exports = {
  createCredit,
  listCredits,
  getCreditById,
  getCreditAttachment,
  reverseCredit,
  createRepayment,
  listRepayments,
  reverseRepayment,
  createTransfer,
  listTransfers,
  reverseTransfer,
  getCashflowDashboard,
  getTransactionHistory,
  deleteBlocked,
};

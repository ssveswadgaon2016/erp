const crypto = require('crypto');
const mongoose = require('mongoose');
const Fee = require('../models/Fee');
const Payment = require('../models/Payment');
const {
  PAYMENT_MODES,
  isValidObjectId,
  computeFeeState,
  normalizeInstallments,
  sendSuccess,
  sendError,
} = require('../services/fee.service');
const {
  VALID_PREVIEW_CHANGE_TYPES,
  resolveStudentObligationForWrite,
  calculateSchoolFeeSnapshot,
  previewFeeStructureImpact,
  isSuccessfulPayment,
} = require('../services/feeCalculation.service');
const {
  assertCanonicalAcademicYear,
  compareAcademicYears,
  getObligationAcademicYear,
} = require('../utils/academicYear');

const createHttpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const isUnsupportedTransactionError = (error) => {
  const msg = String(error?.message || '');
  return (
    msg.includes('Transaction numbers are only allowed on a replica set member or mongos') ||
    msg.includes('Sessions are not supported') ||
    msg.includes('transactions are not supported')
  );
};

const isTransientTransactionError = (error) => {
  if (!error) return false;
  if (error.isFeeConcurrencyConflict) return true;
  if (error.code === 112 || error.codeName === 'WriteConflict') return true;
  if (typeof error.hasErrorLabel === 'function' && error.hasErrorLabel('TransientTransactionError')) {
    return true;
  }
  if (Array.isArray(error.errorLabels) && error.errorLabels.includes('TransientTransactionError')) {
    return true;
  }
  return false;
};

const isDuplicateKeyOnField = (error, field) => {
  if (!error || error.code !== 11000) return false;
  if (error.keyPattern && Object.prototype.hasOwnProperty.call(error.keyPattern, field)) {
    return true;
  }
  return String(error.message || '').includes(field);
};

const runInFeeTransaction = async (work) => {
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
        'MongoDB transactions require a replica set or sharded cluster; cannot record payments safely without transaction support'
      );
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const KNOWN_BREAKDOWN_NUMERIC_FIELDS = new Set([
  'admission',
  'bdf',
  'tuition',
  'exam',
  'computer',
  'sport',
  'medical',
  'craft',
  'library',
  'laboratory',
  'misc',
  'other',
  'late',
  'discount',
]);

const normalizeBreakdownValue = (key, value) => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (KNOWN_BREAKDOWN_NUMERIC_FIELDS.has(key) && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) {
        return numeric;
      }
    }
    return trimmed;
  }
  return canonicalizeValue(value);
};

const canonicalizeValue = (value, isBreakdownRoot = false) => {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item, false));
  if (typeof value === 'object' && !(value instanceof Date)) {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      const raw = value[key];
      if (raw === undefined) continue;
      sorted[key] = isBreakdownRoot
        ? normalizeBreakdownValue(key, raw)
        : canonicalizeValue(raw, false);
    }
    return sorted;
  }
  if (typeof value === 'string') return value.trim();
  return value;
};

const buildPaymentFingerprint = ({
  studentId,
  amount,
  mode,
  breakdown,
  date,
  feeId = null,
  academicYear = null,
  feeCategory = 'current_year',
}) => {
  const canonicalPayload = {
    studentId: String(studentId),
    amount,
    mode,
    breakdown: canonicalizeValue(breakdown || {}, true),
    ...(date ? { date: date.toISOString() } : {}),
    ...(feeId ? { feeId: String(feeId) } : {}),
    ...(academicYear ? { academicYear: String(academicYear).trim() } : {}),
    ...(feeCategory && feeCategory !== 'current_year' ? { feeCategory } : {}),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonicalPayload)).digest('hex');
};

const normalizeSingleIdempotencyKey = (raw, sourceName) => {
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  if (typeof raw !== 'string') {
    throw createHttpError(400, `${sourceName} must be a string`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) {
    throw createHttpError(400, `${sourceName} must be between 1 and 128 characters`);
  }
  return trimmed;
};

const parseIdempotencyKey = (req) => {
  const headerKey = normalizeSingleIdempotencyKey(
    req.headers?.['idempotency-key'],
    'Idempotency-Key header'
  );
  const bodyKey = normalizeSingleIdempotencyKey(
    req.body?.idempotencyKey,
    'idempotencyKey'
  );

  if (headerKey && bodyKey && headerKey !== bodyKey) {
    throw createHttpError(
      400,
      'Conflicting idempotency key between Idempotency-Key header and request body'
    );
  }

  return headerKey || bodyKey || null;
};

const parseWholeRupeeAmount = (value, fieldName) => {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    typeof value === 'object' ||
    String(value).trim() === ''
  ) {
    throw createHttpError(400, `${fieldName} must be a whole rupee integer of at least 1`);
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric) || numeric < 1) {
    throw createHttpError(400, `${fieldName} must be a whole rupee integer of at least 1`);
  }
  return numeric;
};

const parseOptionalNonNegativeWholeRupee = (value, fieldName) => {
  if (value === undefined || value === null || String(value).trim() === '') {
    return 0;
  }
  if (typeof value === 'boolean' || typeof value === 'object') {
    throw createHttpError(400, `${fieldName} must be a non-negative whole rupee integer`);
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric) || numeric < 0) {
    throw createHttpError(400, `${fieldName} must be a non-negative whole rupee integer`);
  }
  return numeric;
};

const buildPaymentSnapshot = ({
  student,
  paymentPayload,
  obligationAcademicYear,
  collectionAcademicYear,
  feeCategory,
}) => {
  const fullName = [student?.name, student?.surname].filter(Boolean).join(' ').trim();
  const rollRaw = student?.academic?.rollNumber;
  const rollNumber = rollRaw !== undefined && rollRaw !== null && Number.isFinite(Number(rollRaw))
    ? Number(rollRaw)
    : null;

  return {
    studentMongoId: student?._id || paymentPayload.studentId,
    studentCode: student?.studentId || '',
    studentName: fullName,
    studentStatus: String(student?.status || '').trim().toLowerCase(),
    grNo: student?.generalRegisterNumber || '',
    fatherName: student?.parent?.fatherName || '',
    className: student?.academic?.class || '',
    section: student?.academic?.section || '',
    rollNumber,
    obligationAcademicYear: obligationAcademicYear || '',
    collectionAcademicYear: collectionAcademicYear || '',
    feeCategory: feeCategory || 'current_year',
    isInactiveSettlement: Boolean(paymentPayload.isInactiveSettlement),
    receiptNo: paymentPayload.receiptNo,
    amount: paymentPayload.amount,
    mode: paymentPayload.mode,
    paymentDate: paymentPayload.date,
    breakdown: { ...(paymentPayload.breakdown || {}) },
    capturedAt: new Date(),
    isBackfilled: false,
    snapshotSource: 'transaction_time',
  };
};

const buildPaymentResponse = async ({ payment, feeId, studentId }) => {
  const [populatedFee, paymentHistory] = await Promise.all([
    feeId
      ? Fee.findById(feeId).populate('studentId', 'studentId name surname academic status').lean()
      : Fee.findOne({ studentId }).populate('studentId', 'studentId name surname academic status').lean(),
    Payment.find({ studentId }).sort({ date: -1, createdAt: -1 }).lean(),
  ]);

  return {
    payment,
    fee: populatedFee,
    paymentHistory,
  };
};

const createFeeStructure = async (req, res) => {
  try {
    const { studentId, installments, academicYear: requestedYear } = req.body || {};

    if (!studentId) {
      throw createHttpError(400, 'studentId is required');
    }

    if (!isValidObjectId(studentId)) {
      throw createHttpError(400, 'Invalid studentId');
    }

    const normalizedRequestedYear = requestedYear !== undefined && requestedYear !== null && String(requestedYear).trim() !== ''
      ? assertCanonicalAcademicYear(String(requestedYear), 'academicYear')
      : null;

    const installmentsData = normalizeInstallments(installments);

    const fee = await runInFeeTransaction(async (session) => {
      const {
        academicYear,
        student,
        fee: existingFee,
        blockingExistingFee,
        feeRecord,
      } = await resolveStudentObligationForWrite({
        studentId,
        academicYear: normalizedRequestedYear,
        feeCategory: 'current_year',
        session,
      });

      if (existingFee || blockingExistingFee) {
        throw createHttpError(409, 'Fee structure already exists for this student');
      }

      const normalizedStatus = String(student.status || '').trim().toLowerCase();
      if (normalizedStatus !== 'active') {
        throw createHttpError(400, 'Cannot initialize a fee structure for a non-active student');
      }

      if (student.isRTE) {
        throw createHttpError(400, 'RTE students are exempt from ordinary tuition fees');
      }

      if (feeRecord.feeSource === 'unconfigured') {
        throw createHttpError(400, "Fee structure is not configured for this student's class");
      }

      const priorPaid = feeRecord.paidAmount;
      const initialDue = Math.max(0, feeRecord.expectedFee - priorPaid);
      const initialCredit = Math.max(0, priorPaid - feeRecord.expectedFee);
      const initialState = computeFeeState(feeRecord.expectedFee, priorPaid);

      return (
        await Fee.create(
          [
            {
              studentId,
              academicYear,
              obligationAcademicYear: academicYear,
              feeCategory: 'current_year',
              baseFee: feeRecord.baseFee,
              discountTotal: feeRecord.discountTotal,
              lateFeeTotal: feeRecord.lateFeeTotal,
              overpaidCredit: initialCredit,
              totalAmount: feeRecord.expectedFee,
              paidAmount: initialState.paidAmount,
              dueAmount: initialDue,
              status: initialState.status,
              version: 0,
              createdBy: req.user?._id || null,
              updatedBy: req.user?._id || null,
              installments: installmentsData,
            },
          ],
          { session }
        )
      )[0];
    });

    return sendSuccess(res, 201, 'Fee structure created', fee);
  } catch (error) {
    if (isDuplicateKeyOnField(error, 'studentId')) {
      return sendError(res, createHttpError(409, 'Fee structure already exists for this student'));
    }
    return sendError(res, error);
  }
};

const formatFeeRecordPayload = (rec, { includeInstallments = false } = {}) => {
  const storedFee = rec.feeDocument;
  const payload = {
    _id: storedFee?._id || null,
    isVirtual: !rec.hasFeeDocument,
    hasFeeDocument: rec.hasFeeDocument,
    studentId: rec.rawStudent,
    academicYear: rec.academicYear,
    obligationAcademicYear: rec.obligationAcademicYear || rec.academicYear,
    feeCategory: rec.feeCategory || 'current_year',
    totalAmount: rec.expectedFee,
    baseFee: rec.baseFee,
    discountTotal: rec.discountTotal,
    lateFeeTotal: rec.lateFeeTotal,
    paidAmount: rec.paidAmount,
    dueAmount: rec.pendingAmount,
    overpaidAmount: rec.overpaidAmount,
    overpaidCredit: rec.overpaidCredit ?? rec.overpaidAmount,
    status: rec.status,
    feeSource: rec.feeSource,
    matchedPattern: rec.matchedPattern,
    className: rec.className,
    section: rec.section,
    rollNumber: rec.rollNumber,
    promotedIntoTargetYear: Boolean(rec.promotedIntoTargetYear),
    historicalMissingData: Boolean(rec.historicalMissingData),
    effectiveCustomFee: rec.effectiveCustomFee ?? null,
    customFeeSource: rec.customFeeSource || null,
    adjustments: rec.adjustments,
    storedFeeDrift: rec.storedFeeDrift,
    updatedAt: rec.updatedAt,
    createdAt: storedFee?.createdAt || rec.rawStudent?.createdAt || null,
  };

  if (includeInstallments) {
    payload.installments = storedFee?.installments || [];
  }

  return payload;
};

const getAllFees = async (req, res) => {
  try {
    const academicYear = req.query.academicYear ? String(req.query.academicYear).trim() : null;
    const includeInactive = req.query.includeInactive === 'true' || req.query.status === 'all';
    const status = includeInactive ? 'all' : 'active';

    const snapshot = await calculateSchoolFeeSnapshot({
      academicYear,
      status,
      includePaymentHistory: true,
    });

    const result = snapshot.records
      .map((rec) => ({
        fee: formatFeeRecordPayload(rec),
        paymentHistory: rec.paymentHistory || [],
      }))
      .sort((a, b) => new Date(b.fee.updatedAt || 0) - new Date(a.fee.updatedAt || 0));

    return sendSuccess(res, 200, 'Fee list fetched', result);
  } catch (error) {
    return sendError(res, error);
  }
};

/**
 * Internal payment execution entry point. `internalOptions` MUST NEVER be populated
 * from HTTP request input — only trusted server controllers (e.g., oldFees.controller.js)
 * may pass `allowInactiveOldDuesSettlement: true`.
 */
const executeRecordPayment = async (req, res, internalOptions = {}) => {
  try {
    const allowInactiveOldDuesSettlement = Boolean(
      internalOptions && internalOptions.allowInactiveOldDuesSettlement === true
    );
    const {
      studentId,
      feeId: requestedFeeId = null,
      academicYear: requestedYear = null,
      feeCategory: requestedCategory = 'current_year',
      amount,
      date,
      mode,
      breakdown = {},
      settlementReason = '',
    } = req.body || {};

    if (!studentId || amount === undefined || !mode) {
      throw createHttpError(400, 'studentId, amount and mode are required');
    }

    if (!isValidObjectId(studentId)) {
      throw createHttpError(400, 'Invalid studentId');
    }

    if (requestedFeeId !== null && requestedFeeId !== undefined && requestedFeeId !== '' && !isValidObjectId(String(requestedFeeId))) {
      throw createHttpError(400, 'Invalid feeId');
    }

    const normalizedCategory = String(requestedCategory || 'current_year').trim().toLowerCase();
    if (!['current_year', 'old_dues'].includes(normalizedCategory)) {
      throw createHttpError(400, "feeCategory must be 'current_year' or 'old_dues'");
    }

    const normalizedRequestedYear =
      requestedYear !== undefined && requestedYear !== null && String(requestedYear).trim() !== ''
        ? assertCanonicalAcademicYear(String(requestedYear), 'academicYear')
        : null;

    const normalizedAmount = parseWholeRupeeAmount(amount, 'amount');

    if (!PAYMENT_MODES.includes(mode)) {
      throw createHttpError(400, `mode must be one of: ${PAYMENT_MODES.join(', ')}`);
    }

    if (breakdown !== null && (typeof breakdown !== 'object' || Array.isArray(breakdown))) {
      throw createHttpError(400, 'breakdown must be an object');
    }
    const safeBreakdown = breakdown || {};

    // Confirmed Phase 0 business decision: fee discounts are Admin-only.
    const rawDiscount = safeBreakdown.discount;
    const hasDiscountInput =
      rawDiscount !== undefined && rawDiscount !== null && String(rawDiscount).trim() !== '';
    const discountNumeric = hasDiscountInput ? Number(rawDiscount) : 0;
    const userRole = String(req.user?.role || '').trim().toLowerCase();
    if (hasDiscountInput && (Number.isNaN(discountNumeric) || discountNumeric !== 0) && userRole !== 'admin') {
      throw createHttpError(403, 'Only administrators may apply fee discounts');
    }

    const discountApplied = parseOptionalNonNegativeWholeRupee(safeBreakdown.discount, 'breakdown.discount');
    const lateApplied = parseOptionalNonNegativeWholeRupee(safeBreakdown.late, 'breakdown.late');

    let normalizedDate = null;
    if (date !== undefined && date !== null && date !== '') {
      const parsedDate = new Date(date);
      if (Number.isNaN(parsedDate.getTime())) {
        throw createHttpError(400, 'Invalid payment date');
      }
      normalizedDate = parsedDate;
    }

    const idempotencyKey = parseIdempotencyKey(req);
    const requestFingerprint = idempotencyKey
      ? buildPaymentFingerprint({
          studentId,
          amount: normalizedAmount,
          mode,
          breakdown: safeBreakdown,
          date: normalizedDate,
          feeId: requestedFeeId,
          academicYear: normalizedRequestedYear,
          feeCategory: normalizedCategory,
        })
      : null;

    let txResult = null;
    let allocatedReceiptNo = null;
    const MAX_RETRIES = 3;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        txResult = await runInFeeTransaction(async (session) => {
          if (idempotencyKey) {
            const existingPayment = await Payment.findOne({ idempotencyKey }).session(session).lean();
            if (existingPayment) {
              if (existingPayment.requestFingerprint !== requestFingerprint) {
                throw createHttpError(
                  409,
                  'Idempotency key reused with different payment details'
                );
              }
              return { replay: true, payment: existingPayment, feeId: existingPayment.feeId || null };
            }
          }

          const {
            activeAcademicYear,
            academicYear: obligationYear,
            feeCategory: resolvedCategory,
            student,
            fee: existingFee,
            blockingExistingFee,
            feeRecord,
          } = await resolveStudentObligationForWrite({
            studentId,
            academicYear: normalizedRequestedYear,
            feeCategory: normalizedCategory,
            feeId: requestedFeeId || null,
            session,
          });

          if (resolvedCategory === 'old_dues' && !existingFee) {
            throw createHttpError(
              404,
              'Old-dues fee ledger not found; old dues must be explicitly assigned before collecting payments'
            );
          }

          const normalizedStatus = String(student.status || '').trim().toLowerCase();
          let isInactiveSettlement = false;
          let settlementAudit = null;
          if (normalizedStatus === 'inactive') {
            const isHistoricalOldDues =
              resolvedCategory === 'old_dues' &&
              existingFee &&
              String(existingFee.feeCategory || '').trim().toLowerCase() === 'old_dues' &&
              compareAcademicYears(obligationYear, activeAcademicYear) < 0;

            if (!allowInactiveOldDuesSettlement || !isHistoricalOldDues) {
              throw createHttpError(
                400,
                resolvedCategory === 'old_dues'
                  ? 'Cannot record payment for an inactive student via ordinary collection endpoint'
                  : 'Cannot record a new current-year payment for an inactive student'
              );
            }

            if (userRole !== 'admin') {
              throw createHttpError(
                403,
                'Inactive/TC-issued student historical old-dues settlement requires Admin authorization'
              );
            }

            isInactiveSettlement = true;
            settlementAudit = {
              studentStatusAtPayment: 'inactive',
              tcDownloadCountAtPayment: Number(student.tcCertificate?.downloadCount || 0),
              authorizedVia: 'old_fees_historical_exception',
              authorizedBy: req.user?._id || null,
              authorizedRole: userRole,
              authorizedAt: new Date(),
              reason:
                String(settlementReason || safeBreakdown.note || 'Historical old-dues settlement').trim() ||
                'Historical old-dues settlement',
            };
          } else if (normalizedStatus !== 'active') {
            throw createHttpError(
              400,
              `Cannot record a new payment because student status is missing or unrecognized (${student.status || 'unset'})`
            );
          }

          if (resolvedCategory !== 'old_dues') {
            if (student.isRTE) {
              throw createHttpError(400, 'RTE students are exempt from ordinary tuition fees');
            }
            if (feeRecord.feeSource === 'unconfigured') {
              throw createHttpError(400, "Fee structure is not configured for this student's class");
            }
            if (feeRecord.expectedFee <= 0 && lateApplied === 0) {
              throw createHttpError(400, 'Student has zero fee obligation');
            }
          }

          let targetFee = existingFee;
          if (!targetFee && blockingExistingFee) {
            const existingLabel = [
              blockingExistingFee.feeCategory || 'current_year',
              getObligationAcademicYear(blockingExistingFee) || 'untagged year',
            ].join(' / ');
            throw createHttpError(
              409,
              `Cannot initialize a ${obligationYear} current-year fee ledger because an existing fee ledger (${existingLabel}) already occupies this student's unique Fee record. Multi-year ledgers require the Phase 3 migration.`
            );
          }

          // Compute adjustment-aware obligation inside the transaction (no double-counting!).
          // SF-01: For current_year, derive baseFee authoritatively from feeRecord.baseFee
          // so stale Fee.baseFee/dueAmount docs can never over-collect or block valid payments.
          const isOldDuesLedger = resolvedCategory === 'old_dues';
          const baseFeeAmount =
            targetFee && isOldDuesLedger
              ? Math.max(0, Number(targetFee.baseFee ?? targetFee.totalAmount ?? feeRecord.baseFee))
              : feeRecord.baseFee;
          const hasStaleBaseFee =
            Boolean(targetFee) &&
            !isOldDuesLedger &&
            baseFeeAmount !== Number(targetFee.baseFee ?? targetFee.totalAmount ?? baseFeeAmount);
          const prevDiscountTotal = targetFee ? Math.max(0, Number(targetFee.discountTotal || 0)) : 0;
          const prevLateFeeTotal = targetFee ? Math.max(0, Number(targetFee.lateFeeTotal || 0)) : 0;
          const currentPaid = targetFee ? Math.max(0, Number(targetFee.paidAmount || 0)) : feeRecord.paidAmount;

          const nextDiscountTotal = prevDiscountTotal + discountApplied;
          const nextLateFeeTotal = prevLateFeeTotal + lateApplied;
          const adjustedExpectedFee = Math.max(0, baseFeeAmount + nextLateFeeTotal - nextDiscountTotal);

          const effectiveDue = targetFee
            ? Math.max(0, adjustedExpectedFee - currentPaid)
            : Math.max(0, adjustedExpectedFee - feeRecord.paidAmount);

          const maxPayable =
            targetFee && isOldDuesLedger
              ? Math.min(
                  effectiveDue,
                  Math.max(0, Number(targetFee.dueAmount || 0) + lateApplied - discountApplied)
                )
              : effectiveDue;

          if (normalizedAmount > maxPayable) {
            throw createHttpError(400, 'Payment cannot exceed due amount');
          }

          if (!targetFee) {
            const initialDue = Math.max(0, feeRecord.expectedFee - feeRecord.paidAmount);
            const initialCredit = Math.max(0, feeRecord.paidAmount - feeRecord.expectedFee);
            const initialState = computeFeeState(feeRecord.expectedFee, feeRecord.paidAmount);

            targetFee = (
              await Fee.create(
                [
                  {
                    studentId,
                    academicYear: obligationYear,
                    obligationAcademicYear: obligationYear,
                    feeCategory: resolvedCategory,
                    baseFee: feeRecord.baseFee,
                    discountTotal: 0,
                    lateFeeTotal: 0,
                    overpaidCredit: initialCredit,
                    adjustments: [],
                    totalAmount: feeRecord.expectedFee,
                    paidAmount: initialState.paidAmount,
                    dueAmount: initialDue,
                    status: initialState.status,
                    version: 0,
                    createdBy: req.user?._id || null,
                    updatedBy: req.user?._id || null,
                    installments: [],
                  },
                ],
                { session }
              )
            )[0];
          }

          if (allocatedReceiptNo === null) {
            allocatedReceiptNo = await Payment.allocateReceiptNo();
          }

          const paymentDate = normalizedDate || new Date();
          const paymentPayload = {
            studentId,
            feeId: targetFee._id,
            amount: normalizedAmount,
            date: paymentDate,
            mode,
            breakdown: safeBreakdown,
            receiptNo: allocatedReceiptNo,
            academicYear: obligationYear,
            obligationAcademicYear: obligationYear,
            collectionAcademicYear: activeAcademicYear,
            feeCategory: resolvedCategory,
            status: 'successful',
            recordedBy: req.user?._id || null,
            isInactiveSettlement,
            ...(settlementAudit ? { settlementAudit } : {}),
            ...(idempotencyKey ? { idempotencyKey, requestFingerprint } : {}),
          };

          paymentPayload.snapshot = buildPaymentSnapshot({
            student,
            paymentPayload,
            obligationAcademicYear: obligationYear,
            collectionAcademicYear: activeAcademicYear,
            feeCategory: resolvedCategory,
          });

          const paymentDoc = (await Payment.create([paymentPayload], { session }))[0];

          const newAdjustments = [];
          const now = new Date();
          if (lateApplied > 0) {
            newAdjustments.push({
              type: 'late_fee',
              amount: lateApplied,
              reason: String(safeBreakdown.lateReason || 'Late fee applied with payment').trim(),
              appliedBy: req.user?._id || null,
              appliedAt: now,
              sourcePaymentId: paymentDoc._id,
            });
          }
          if (discountApplied > 0) {
            newAdjustments.push({
              type: 'discount',
              amount: discountApplied,
              reason: String(safeBreakdown.discountReason || 'Discount applied with payment').trim(),
              appliedBy: req.user?._id || null,
              appliedAt: now,
              sourcePaymentId: paymentDoc._id,
            });
          }

          const expectedVersion = Number(targetFee.version ?? 0);
          const nextPaidAmount = Number(targetFee.paidAmount || 0) + normalizedAmount;
          const feeState = computeFeeState(adjustedExpectedFee, nextPaidAmount);
          const nextOverpaidCredit = Math.max(0, nextPaidAmount - adjustedExpectedFee);
          const versionFilter =
            expectedVersion === 0
              ? { $or: [{ version: 0 }, { version: { $exists: false } }] }
              : { version: expectedVersion };

          const dueFloorFilter =
            lateApplied === 0 && discountApplied === 0 && !hasStaleBaseFee
              ? { dueAmount: { $gte: normalizedAmount } }
              : {};

          const feeUpdateDoc = {
            $set: {
              obligationAcademicYear: obligationYear,
              baseFee: baseFeeAmount,
              discountTotal: nextDiscountTotal,
              lateFeeTotal: nextLateFeeTotal,
              totalAmount: adjustedExpectedFee,
              paidAmount: feeState.paidAmount,
              dueAmount: feeState.dueAmount,
              overpaidCredit: nextOverpaidCredit,
              status: feeState.status,
              updatedBy: req.user?._id || null,
            },
            $inc: { version: 1 },
          };

          if (newAdjustments.length > 0) {
            feeUpdateDoc.$push = { adjustments: { $each: newAdjustments } };
          }

          const updateResult = await Fee.updateOne(
            {
              _id: targetFee._id,
              ...dueFloorFilter,
              ...versionFilter,
            },
            feeUpdateDoc,
            { session }
          );

          if (!updateResult || updateResult.matchedCount !== 1) {
            const conflictError = createHttpError(
              409,
              'Concurrent payment conflict detected; please retry.'
            );
            conflictError.isFeeConcurrencyConflict = true;
            throw conflictError;
          }

          return {
            replay: false,
            payment: paymentDoc,
            feeId: targetFee._id,
          };
        });

        break;
      } catch (error) {
        if (error.statusCode === 503) {
          throw error;
        }

        if (idempotencyKey && isDuplicateKeyOnField(error, 'idempotencyKey')) {
          const existingPayment = await Payment.findOne({ idempotencyKey }).lean();
          if (existingPayment) {
            if (existingPayment.requestFingerprint !== requestFingerprint) {
              throw createHttpError(
                409,
                'Idempotency key reused with different payment details'
              );
            }
            txResult = { replay: true, payment: existingPayment, feeId: existingPayment.feeId || null };
            break;
          }
        }

        if (isDuplicateKeyOnField(error, 'receiptNo')) {
          if (attempt === MAX_RETRIES) {
            throw createHttpError(409, 'Receipt number allocation conflict; please retry.');
          }
          Payment.resetReceiptCounterSync();
          allocatedReceiptNo = null;
          console.warn(`[recordPayment] receiptNo duplicate key on attempt ${attempt}, retrying...`);
          continue;
        }

        if (isDuplicateKeyOnField(error, 'studentId') || isTransientTransactionError(error)) {
          if (attempt === MAX_RETRIES) {
            throw createHttpError(409, 'Concurrent payment conflict; please retry.');
          }
          console.warn(`[recordPayment] retryable conflict on attempt ${attempt}, retrying with same receiptNo...`);
          continue;
        }

        throw error;
      }
    }

    const payload = await buildPaymentResponse({
      payment: txResult.payment,
      feeId: txResult.feeId,
      studentId,
    });

    if (txResult.replay) {
      return sendSuccess(res, 200, 'Payment already recorded', {
        ...payload,
        idempotentReplay: true,
      });
    }

    return sendSuccess(res, 201, 'Payment recorded', payload);
  } catch (error) {
    return sendError(res, error);
  }
};

/**
 * Admin-only auditable payment reversal.
 * Never deletes the original Payment or decrements ReceiptCounter.
 * Preserves original amount, receiptNo, date, breakdown, and snapshot immutably.
 */
const reversePayment = async (req, res) => {
  try {
    const { id } = req.params;
    const rawReason = req.body?.reason ?? req.body?.reversalReason;
    const reversalReason = typeof rawReason === 'string' ? rawReason.trim() : '';

    if (!isValidObjectId(id)) {
      throw createHttpError(400, 'Invalid payment id');
    }

    if (!reversalReason) {
      throw createHttpError(400, 'A non-empty reversal reason is required');
    }

    const result = await runInFeeTransaction(async (session) => {
      const originalPayment = await Payment.findById(id).session(session);
      if (!originalPayment) {
        throw createHttpError(404, 'Payment not found');
      }

      const currentStatus = String(originalPayment.status || 'successful').trim().toLowerCase();
      if (currentStatus !== 'successful') {
        throw createHttpError(
          409,
          `Cannot reverse payment with status '${currentStatus}'`
        );
      }

      const now = new Date();
      const updatedPayment = await Payment.findOneAndUpdate(
        {
          _id: originalPayment._id,
          $or: [
            { status: 'successful' },
            { status: { $exists: false } },
            { status: null },
            { status: '' },
          ],
        },
        {
          $set: {
            status: 'reversed',
            reversedBy: req.user?._id || null,
            reversedAt: now,
            reversalReason,
          },
        },
        { session, returnDocument: 'after' }
      ).lean();

      if (!updatedPayment) {
        throw createHttpError(409, 'Payment was already reversed or modified concurrently');
      }

      let updatedFee = null;
      let targetFee = null;
      const originalYear = getObligationAcademicYear(originalPayment);
      const originalCategory = String(originalPayment.feeCategory || 'current_year').trim().toLowerCase();
      const studentFees = await Fee.find({ studentId: originalPayment.studentId }).session(session).lean();

      if (originalPayment.feeId) {
        targetFee = studentFees.find((f) => String(f._id) === String(originalPayment.feeId))
          || await Fee.findById(originalPayment.feeId).session(session).lean();
        if (!targetFee) {
          throw createHttpError(
            409,
            'Linked fee ledger for this payment could not be found; manual reconciliation is required before reversal.'
          );
        }
        if (String(targetFee.studentId) !== String(originalPayment.studentId)) {
          throw createHttpError(
            409,
            'Linked fee ledger belongs to a different student; manual reconciliation is required before reversal.'
          );
        }
      } else {
        // Legacy payment lacking feeId: deterministic matching only — NEVER unrestricted Fee.findOne({ studentId }).
        const hasExplicitCategory =
          originalPayment.feeCategory !== undefined &&
          originalPayment.feeCategory !== null &&
          String(originalPayment.feeCategory).trim() !== '';

        let candidates = [];
        if (originalYear) {
          if (hasExplicitCategory) {
            candidates = studentFees.filter(
              (f) =>
                getObligationAcademicYear(f) === originalYear &&
                String(f.feeCategory || 'current_year').trim().toLowerCase() === originalCategory
            );
          } else {
            // P2-01: When feeCategory is also missing, match strictly by year and fail closed if >1 ledger shares that year.
            candidates = studentFees.filter((f) => getObligationAcademicYear(f) === originalYear);
          }
        } else if (studentFees.length === 1) {
          const soleFee = studentFees[0];
          const soleCat = String(soleFee.feeCategory || 'current_year').trim().toLowerCase();
          if (hasExplicitCategory ? soleCat === originalCategory : soleCat === 'current_year') {
            candidates = [soleFee];
          }
        } else if (studentFees.length > 1) {
          throw createHttpError(
            409,
            'Ambiguous legacy payment ledger ownership: payment lacks feeId and obligationAcademicYear while multiple Fee ledgers exist. Manual reconciliation required.'
          );
        }

        if (candidates.length === 1) {
          targetFee = candidates[0];
        } else if (candidates.length > 1) {
          throw createHttpError(
            409,
            'Ambiguous legacy payment ledger ownership: multiple matching Fee ledgers found. Manual reconciliation required.'
          );
        } else {
          throw createHttpError(
            409,
            'No deterministic matching Fee ledger found for legacy payment without feeId. Manual reconciliation required.'
          );
        }
      }

      if (targetFee) {
        const targetYear = getObligationAcademicYear(targetFee);
        const targetCategory = String(targetFee.feeCategory || 'current_year').trim().toLowerCase();
        const studentFeeCount = studentFees.length;

        // Re-sum ONLY remaining successful payments belonging to THIS exact Fee ledger
        const allPayments = await Payment.find({
          studentId: targetFee.studentId,
        })
          .session(session)
          .lean();

        const remainingPaid = allPayments
          .filter((p) => {
            if (String(p._id) === String(originalPayment._id)) return false;
            if (!isSuccessfulPayment(p)) return false;
            if (p.feeId) return String(p.feeId) === String(targetFee._id);

            // Legacy sibling payment lacking feeId: strict year & category scoping
            const siblingYear = getObligationAcademicYear(p);
            const hasSiblingExplicitCat =
              p.feeCategory !== undefined &&
              p.feeCategory !== null &&
              String(p.feeCategory).trim() !== '';
            const siblingCat = String(p.feeCategory || 'current_year').trim().toLowerCase();
            if (!hasSiblingExplicitCat && siblingYear) {
              const sameYearLedgers = studentFees.filter(
                (f) => getObligationAcademicYear(f) === siblingYear
              );
              if (sameYearLedgers.length > 1) {
                throw createHttpError(
                  409,
                  'Cannot safely recompute fee balance during reversal: another legacy payment lacks feeId and feeCategory while multiple Fee ledgers share that academic year. Manual reconciliation required.'
                );
              }
            }
            if (siblingCat !== targetCategory) return false;
            if (siblingYear) {
              return Boolean(targetYear && siblingYear === targetYear);
            }
            if (studentFeeCount === 1 && targetCategory === 'current_year') {
              return true;
            }
            throw createHttpError(
              409,
              'Cannot safely recompute fee balance during reversal: another legacy payment lacks feeId and obligationAcademicYear while multiple Fee ledgers exist. Manual reconciliation required.'
            );
          })
          .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

        // P2-02: Refuse to silently erase unexplained PAID_SYNC_DRIFT during reversal.
        const expectedStoredBeforeReversal = remainingPaid + (Number(originalPayment.amount) || 0);
        const storedPaidBeforeReversal = Number(targetFee.paidAmount || 0);
        if (Math.abs(storedPaidBeforeReversal - expectedStoredBeforeReversal) > 0) {
          throw createHttpError(
            409,
            `Cannot reverse payment automatically because Fee.paidAmount (${storedPaidBeforeReversal}) differs from linked payment sum (${expectedStoredBeforeReversal}). Manual reconciliation required before reversal.`
          );
        }

        // Append offsetting adjustment entries for any adjustments created by this payment
        const priorAdjustments = Array.isArray(targetFee.adjustments) ? targetFee.adjustments : [];
        const reversingAdjustments = [];
        let discountDelta = 0;
        let lateDelta = 0;

        for (const adj of priorAdjustments) {
          if (adj.sourcePaymentId && String(adj.sourcePaymentId) === String(originalPayment._id)) {
            if (adj.type === 'discount') {
              discountDelta += Number(adj.amount) || 0;
              reversingAdjustments.push({
                type: 'discount_reversal',
                amount: Number(adj.amount) || 0,
                reason: `Reversal of payment #${originalPayment.receiptNo || originalPayment._id}: ${reversalReason}`,
                appliedBy: req.user?._id || null,
                appliedAt: now,
                sourcePaymentId: originalPayment._id,
              });
            } else if (adj.type === 'late_fee') {
              lateDelta += Number(adj.amount) || 0;
              reversingAdjustments.push({
                type: 'late_fee_reversal',
                amount: Number(adj.amount) || 0,
                reason: `Reversal of payment #${originalPayment.receiptNo || originalPayment._id}: ${reversalReason}`,
                appliedBy: req.user?._id || null,
                appliedAt: now,
                sourcePaymentId: originalPayment._id,
              });
            }
          }
        }

        const nextDiscountTotal = Math.max(0, Number(targetFee.discountTotal || 0) - discountDelta);
        const nextLateFeeTotal = Math.max(0, Number(targetFee.lateFeeTotal || 0) - lateDelta);
        const baseFeeAmount = Math.max(0, Number(targetFee.baseFee ?? targetFee.totalAmount ?? 0));
        const nextTotalAmount =
          discountDelta > 0 || lateDelta > 0
            ? Math.max(0, baseFeeAmount + nextLateFeeTotal - nextDiscountTotal)
            : Math.max(0, Number(targetFee.totalAmount || 0));

        const nextState = computeFeeState(nextTotalAmount, remainingPaid);
        const nextOverpaidCredit = Math.max(0, remainingPaid - nextTotalAmount);

        const expectedVersion = Number(targetFee.version ?? 0);
        const versionFilter =
          expectedVersion === 0
            ? { $or: [{ version: 0 }, { version: { $exists: false } }] }
            : { version: expectedVersion };

        const feeUpdateDoc = {
          $set: {
            discountTotal: nextDiscountTotal,
            lateFeeTotal: nextLateFeeTotal,
            totalAmount: nextTotalAmount,
            paidAmount: nextState.paidAmount,
            dueAmount: nextState.dueAmount,
            overpaidCredit: nextOverpaidCredit,
            status: nextState.status,
            updatedBy: req.user?._id || null,
          },
          $inc: { version: 1 },
        };
        if (reversingAdjustments.length > 0) {
          feeUpdateDoc.$push = { adjustments: { $each: reversingAdjustments } };
        }

        const feeRes = await Fee.updateOne(
          { _id: targetFee._id, ...versionFilter },
          feeUpdateDoc,
          { session }
        );
        if (!feeRes || feeRes.matchedCount !== 1) {
          throw createHttpError(409, 'Concurrent fee update detected during reversal; please retry.');
        }

        updatedFee = await Fee.findById(targetFee._id).session(session).lean();
      }

      return { payment: updatedPayment, fee: updatedFee };
    });

    return sendSuccess(res, 200, 'Payment reversed successfully', result);
  } catch (error) {
    return sendError(res, error);
  }
};

const getStudentFees = async (req, res) => {
  try {
    const { studentId } = req.params;

    if (!isValidObjectId(studentId)) {
      const error = new Error('Invalid studentId');
      error.statusCode = 400;
      throw error;
    }

    const academicYear = req.query.academicYear ? String(req.query.academicYear).trim() : null;

    const [snapshot, paymentHistory] = await Promise.all([
      calculateSchoolFeeSnapshot({
        academicYear,
        status: 'all',
        includePaymentHistory: false,
        studentIds: [studentId],
      }),
      Payment.find({ studentId })
        .sort({ date: -1, createdAt: -1 })
        .lean(),
    ]);

    const rec = snapshot.records[0];
    if (!rec) {
      const error = new Error('Student not found');
      error.statusCode = 404;
      throw error;
    }

    return sendSuccess(res, 200, 'Fee details fetched', {
      fee: formatFeeRecordPayload(rec, { includeInstallments: true }),
      paymentHistory,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

const getDefaulters = async (req, res) => {
  try {
    const academicYear = req.query.academicYear ? String(req.query.academicYear).trim() : null;
    const snapshot = await calculateSchoolFeeSnapshot({
      academicYear,
      status: 'active',
      includePaymentHistory: false,
    });

    const defaulters = snapshot.records
      .filter((rec) => rec.pendingAmount > 0 && rec.status !== 'unconfigured' && rec.status !== 'exempt')
      .sort((a, b) => b.pendingAmount - a.pendingAmount)
      .map((rec) => ({
        _id: rec.feeDocument?._id || null,
        isVirtual: !rec.hasFeeDocument,
        studentId: rec.rawStudent,
        academicYear: rec.academicYear,
        obligationAcademicYear: rec.obligationAcademicYear || rec.academicYear,
        feeCategory: rec.feeCategory || 'current_year',
        feeSource: rec.feeSource,
        baseFee: rec.baseFee,
        discountTotal: rec.discountTotal,
        lateFeeTotal: rec.lateFeeTotal,
        totalAmount: rec.expectedFee,
        paidAmount: rec.paidAmount,
        dueAmount: rec.pendingAmount,
        overpaidCredit: rec.overpaidCredit ?? rec.overpaidAmount,
        status: rec.status,
        updatedAt: rec.updatedAt,
      }));

    return sendSuccess(res, 200, 'Defaulters fetched', defaulters);
  } catch (error) {
    return sendError(res, error);
  }
};

const getFeeImpactPreview = async (req, res) => {
  try {
    const {
      academicYear = null,
      changeType,
      classPattern = null,
      totalAmount = null,
      studentId = null,
      customFee = undefined,
      isRTE = undefined,
      targetClass = undefined,
      targetSection = undefined,
    } = req.body || {};

    if (!VALID_PREVIEW_CHANGE_TYPES.includes(changeType)) {
      const error = new Error('Invalid changeType');
      error.statusCode = 400;
      throw error;
    }

    const preview = await previewFeeStructureImpact({
      academicYear,
      changeType,
      classPattern,
      totalAmount,
      studentId,
      customFee,
      isRTE,
      targetClass,
      targetSection,
    });

    return sendSuccess(res, 200, 'Fee impact preview generated', preview);
  } catch (error) {
    return sendError(res, error);
  }
};

const recordPayment = (req, res) => executeRecordPayment(req, res, {});

module.exports = {
  createFeeStructure,
  getAllFees,
  recordPayment,
  executeRecordPayment,
  reversePayment,
  getStudentFees,
  getDefaulters,
  getFeeImpactPreview,
};

const mongoose = require('mongoose');
const { Student } = require('../models/Student');
const ClassFee = require('../models/ClassFee');
const SchoolClass = require('../models/SchoolClass');
const Fee = require('../models/Fee');
const Payment = require('../models/Payment');
const SchoolSetting = require('../models/SchoolSetting');
const {
  isValidAcademicYear,
  compareAcademicYears,
  getObligationAcademicYear,
  getCollectionAcademicYear,
} = require('../utils/academicYear');

const getStudentEnrollmentModel = () => {
  try {
    const mod = require('../models/StudentEnrollment');
    const model = mod?.StudentEnrollment || null;
    if (!model) return null;
    // Skip disconnected real Mongoose models in offline unit tests that mock other models
    if (model.base && model.db && model.db.readyState !== 1) return null;
    return model;
  } catch {
    return null;
  }
};

const createHttpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const VALID_PREVIEW_CHANGE_TYPES = [
  'class_fee',
  'class_fee_delete',
  'student_override',
  'student_transfer',
];

const isValidObjectId = (value) =>
  typeof value === 'string' && mongoose.Types.ObjectId.isValid(value);

const parseNonNegativeFiniteNumber = (value, fieldName) => {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    typeof value === 'object' ||
    String(value).trim() === ''
  ) {
    throw createHttpError(400, `${fieldName} must be a finite non-negative number`);
  }

  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    throw createHttpError(400, `${fieldName} must be a finite non-negative number`);
  }

  return numeric;
};

const parseOptionalNonEmptyString = (value, fieldName) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !value.trim()) {
    throw createHttpError(400, `${fieldName} must be a non-empty string`);
  }
  return value.trim();
};

const attachSession = (query, session) => (session ? query.session(session) : query);

/**
 * Inspect live MongoDB Fee collection indexes to determine whether the multi-year
 * compound unique index has replaced the legacy global studentId_1 unique index.
 * Defaults to false when index metadata is unavailable (e.g., mocked unit tests)
 * so legacy single-index collision protection always fails closed.
 */
const isMultiYearFeeIndexActive = async () => {
  try {
    if (!Fee.collection || typeof Fee.collection.indexes !== 'function') {
      return false;
    }
    const indexes = await Fee.collection.indexes();
    const hasLegacyUniqueStudentId = indexes.some(
      (idx) =>
        idx.unique === true &&
        idx.key &&
        idx.key.studentId === 1 &&
        Object.keys(idx.key).length === 1
    );
    const hasCompoundUnique = indexes.some(
      (idx) =>
        idx.unique === true &&
        idx.key &&
        idx.key.studentId === 1 &&
        idx.key.academicYear === 1 &&
        idx.key.feeCategory === 1
    );
    return hasCompoundUnique && !hasLegacyUniqueStudentId;
  } catch {
    return false;
  }
};

/**
 * Resolve the active academic session from SchoolSetting.
 * Never guesses or falls back to calendar year when unconfigured.
 */
const resolveActiveAcademicYear = async (session = null) => {
  const settings = await attachSession(SchoolSetting.findOne().select('session'), session).lean();
  const sessionValue = String(settings?.session || '').trim();

  if (!sessionValue) {
    throw createHttpError(
      409,
      'Active academic session is not configured in School Settings; cannot compute academic-year fees reliably.'
    );
  }

  return sessionValue;
};

const isSuccessfulPayment = (payment) => {
  if (!payment) return false;
  if (payment.status === undefined || payment.status === null || payment.status === '') {
    return true; // Legacy payments lacking a status field are treated as successful
  }
  return String(payment.status).trim().toLowerCase() === 'successful';
};

const isReversedPayment = (payment) =>
  Boolean(payment && String(payment.status || '').trim().toLowerCase() === 'reversed');

const isMatchingLedgerRecord = (
  record,
  targetAcademicYear,
  activeAcademicYear,
  targetCategory = 'current_year'
) => {
  if (!record) return false;
  const recordCategory = record.feeCategory
    ? String(record.feeCategory).trim().toLowerCase()
    : 'current_year';
  if (recordCategory !== String(targetCategory || 'current_year').trim().toLowerCase()) {
    return false;
  }

  const recordYear = getObligationAcademicYear(record);
  if (recordYear) {
    return recordYear === targetAcademicYear;
  }

  // Legacy untagged documents belong solely to the active academic year as current_year
  return targetCategory === 'current_year' && targetAcademicYear === activeAcademicYear;
};

const isCurrentYearRecord = (record, targetAcademicYear, activeAcademicYear) =>
  isMatchingLedgerRecord(record, targetAcademicYear, activeAcademicYear, 'current_year');

const buildClassFeeMap = (classFees = [], targetAcademicYear, activeAcademicYear) => {
  const map = new Map();

  for (const cf of classFees) {
    if (!cf || !cf.classPattern) continue;
    const cfYear = cf.academicYear ? String(cf.academicYear).trim() : '';
    const matchesYear = cfYear ? cfYear === targetAcademicYear : targetAcademicYear === activeAcademicYear;
    if (!matchesYear) continue;

    const key = String(cf.classPattern).trim().toUpperCase();
    map.set(key, {
      classPattern: String(cf.classPattern).trim(),
      academicYear: cfYear || activeAcademicYear,
      totalAmount: Math.max(0, Number(cf.totalAmount) || 0),
      breakdown: cf.breakdown || {},
    });
  }

  return map;
};

const hasValidCustomFee = (student) => {
  if (!student || student.customFee === null || student.customFee === undefined || student.customFee === '') {
    return false;
  }
  const num = Number(student.customFee);
  return !Number.isNaN(num) && num >= 0;
};

const getYearScopedCustomFeeOverride = (student, targetAcademicYear) => {
  if (!student || !targetAcademicYear || !Array.isArray(student.customFeeOverrides)) {
    return null;
  }
  const target = String(targetAcademicYear).trim();
  return (
    student.customFeeOverrides.find(
      (entry) => entry && String(entry.academicYear || '').trim() === target
    ) || null
  );
};

const isHistoricalAcademicYear = (targetAcademicYear, activeAcademicYear) => {
  if (!targetAcademicYear || !activeAcademicYear) return false;
  if (!isValidAcademicYear(targetAcademicYear) || !isValidAcademicYear(activeAcademicYear)) {
    return false;
  }
  return compareAcademicYears(targetAcademicYear, activeAcademicYear) < 0;
};

/**
 * Precedence (Annual Fee Workflow):
 * 1. isRTE === true -> baseFee = 0 ('rte')
 * 2. Year-scoped override in Student.customFeeOverrides[] for targetAcademicYear
 *    - numeric customFee >= 0 -> 'custom_year'
 *    - customFee === null -> explicitly disabled/standard for this year (do NOT fall back to legacy global customFee)
 * 3. Historical non-active year (targetAcademicYear < activeAcademicYear):
 *    - persisted historical Fee ledger exists -> use Fee.baseFee ('historical_ledger')
 *    - no ledger & no StudentEnrollment -> do NOT guess ('historical_unconfigured')
 *    - StudentEnrollment exists & no ledger -> use that enrollment's ClassFee (never legacy global customFee)
 * 4. Legacy global Student.customFee (>= 0) -> ONLY when NOT promoted into targetAcademicYear
 * 5. Exact section ClassFee (${className}-${section}) -> ('class_section')
 * 6. Class-level ClassFee (${className}) -> ('class_fallback')
 * 7. Otherwise -> baseFee = 0 ('unconfigured')
 */
const resolveStudentBaseFee = (student, classFeeMap, options = {}) => {
  const {
    targetAcademicYear = null,
    activeAcademicYear = null,
    promotedIntoTargetYear = false,
    historicalFee = null,
    enrollment = null,
  } = options || {};

  if (Boolean(student?.isRTE)) {
    return { baseFee: 0, feeSource: 'rte', matchedPattern: null, customFeeSource: null };
  }

  const yearOverride = getYearScopedCustomFeeOverride(student, targetAcademicYear);
  if (yearOverride) {
    if (yearOverride.customFee !== null && yearOverride.customFee !== undefined && yearOverride.customFee !== '') {
      const num = Number(yearOverride.customFee);
      if (Number.isFinite(num) && num >= 0) {
        return {
          baseFee: num,
          feeSource: 'custom_year',
          matchedPattern: null,
          customFeeSource: 'year_override',
          customFeeReason: yearOverride.reason || '',
        };
      }
    }
    // Explicit null entry disables override for this year -> fall straight to ClassFee
  } else {
    const isHistorical = isHistoricalAcademicYear(targetAcademicYear, activeAcademicYear);
    if (isHistorical) {
      if (historicalFee) {
        return {
          baseFee: Math.max(0, Number(historicalFee.baseFee ?? historicalFee.totalAmount ?? 0)),
          feeSource: 'historical_ledger',
          matchedPattern: null,
          customFeeSource: null,
        };
      }
      if (!enrollment) {
        return {
          baseFee: 0,
          feeSource: 'historical_unconfigured',
          matchedPattern: null,
          customFeeSource: null,
        };
      }
    } else if (!promotedIntoTargetYear && hasValidCustomFee(student)) {
      return {
        baseFee: Number(student.customFee),
        feeSource: 'custom',
        matchedPattern: null,
        customFeeSource: 'legacy_global',
        customFeeReason: student.customFeeReason || '',
      };
    }
  }

  const className = String(enrollment ? enrollment.className : (student?.academic?.class || '')).trim();
  const section = String(enrollment ? enrollment.section : (student?.academic?.section || '')).trim();

  if (className && section) {
    const sectionKey = `${className}-${section}`.toUpperCase();
    if (classFeeMap.has(sectionKey)) {
      const match = classFeeMap.get(sectionKey);
      return { baseFee: match.totalAmount, feeSource: 'class_section', matchedPattern: match.classPattern, customFeeSource: null };
    }
  }

  if (className) {
    const classKey = className.toUpperCase();
    if (classFeeMap.has(classKey)) {
      const match = classFeeMap.get(classKey);
      return { baseFee: match.totalAmount, feeSource: 'class_fallback', matchedPattern: match.classPattern, customFeeSource: null };
    }
  }

  return { baseFee: 0, feeSource: 'unconfigured', matchedPattern: null, customFeeSource: null };
};

const deriveFeeStatus = ({ feeSource, expectedFee, paidAmount }) => {
  if ((feeSource === 'unconfigured' || feeSource === 'historical_unconfigured') && expectedFee === 0 && paidAmount === 0) {
    return 'unconfigured';
  }
  if (feeSource === 'rte' && expectedFee === 0 && paidAmount === 0) {
    return 'exempt';
  }
  if (expectedFee === 0 && paidAmount === 0) {
    return 'paid';
  }
  if (paidAmount >= expectedFee && expectedFee > 0) {
    return 'paid';
  }
  if (paidAmount > 0 && paidAmount < expectedFee) {
    return 'partial';
  }
  return 'unpaid';
};

/**
 * Pure per-student fee calculation without mutating database state.
 * Discounts and late fees are surfaced separately as auditable adjustments.
 */
const calculateStudentFeeRecord = ({
  student,
  fee = null,
  successfulPayments = [],
  paidOverride = null,
  reportedDiscountOverride = null,
  reportedLateFeeOverride = null,
  classFeeMap,
  academicYear,
  activeAcademicYear = null,
  enrollment = null,
  promotedIntoTargetYear = false,
  feeCategory = 'current_year',
  includePaymentHistory = false,
}) => {
  const isOldDues = String(feeCategory || '').trim().toLowerCase() === 'old_dues';
  const isHistorical = isHistoricalAcademicYear(academicYear, activeAcademicYear);
  const resolvedBase = isOldDues
    ? {
        baseFee: Math.max(0, Number(fee?.baseFee ?? fee?.totalAmount ?? 0)),
        feeSource: 'old_dues',
        matchedPattern: null,
        customFeeSource: null,
      }
    : resolveStudentBaseFee(student, classFeeMap, {
        targetAcademicYear: academicYear,
        activeAcademicYear,
        promotedIntoTargetYear,
        historicalFee: isHistorical ? fee : null,
        enrollment: isHistorical ? enrollment : null,
      });

  const { baseFee, feeSource, matchedPattern, customFeeSource = null } = resolvedBase;
  const yearOverride = getYearScopedCustomFeeOverride(student, academicYear);

  const ledgerDiscountTotal = Math.max(0, Number(fee?.discountTotal || 0));
  const ledgerLateFeeTotal = Math.max(0, Number(fee?.lateFeeTotal || 0));

  let paidAmount = 0;
  let paymentReportedDiscount = 0;
  let paymentReportedLateFee = 0;

  if (paidOverride !== null && paidOverride !== undefined) {
    paidAmount = Math.max(0, Number(paidOverride) || 0);
    paymentReportedDiscount = Math.max(0, Number(reportedDiscountOverride) || 0);
    paymentReportedLateFee = Math.max(0, Number(reportedLateFeeOverride) || 0);
  } else {
    for (const payment of successfulPayments) {
      paidAmount += Number(payment.amount) || 0;
      const bd = payment.breakdown || {};
      paymentReportedDiscount += Math.max(0, Number(bd.discount) || 0);
      paymentReportedLateFee += Math.max(0, Number(bd.late) || 0);
    }
  }

  const expectedFee = Math.max(0, baseFee + ledgerLateFeeTotal - ledgerDiscountTotal);
  const pendingAmount = Math.max(0, expectedFee - paidAmount);
  const overpaidAmount = Math.max(0, paidAmount - expectedFee);
  const status = deriveFeeStatus({ feeSource, expectedFee, paidAmount });

  const effectiveClassName = isHistorical
    ? (enrollment ? String(enrollment.className || '').trim() || 'Unknown' : (fee ? String(student?.academic?.class || '').trim() || 'Unknown' : 'Unenrolled'))
    : String(student?.academic?.class || '').trim() || 'Unknown';
  const effectiveSection = isHistorical
    ? (enrollment ? String(enrollment.section || '').trim() : '')
    : String(student?.academic?.section || '').trim();
  const className = effectiveClassName;
  const section = effectiveSection;
  const classLabel = section ? `${className}-${section}` : className;
  const rollNumber = isHistorical
    ? (enrollment?.rollNumber ?? '-')
    : (student.academic?.rollNumber ?? '-');
  const historicalMissingData = Boolean(isHistorical && !fee && !enrollment);

  const hasFeeDocument = Boolean(fee);
  const storedFeeDrift = hasFeeDocument
    ? {
        storedTotalAmount: Number(fee.totalAmount || 0),
        storedPaidAmount: Number(fee.paidAmount || 0),
        storedDueAmount: Number(fee.dueAmount || 0),
        obligationDelta: expectedFee - Number(fee.totalAmount || 0),
        paymentSyncDelta: paidAmount - Number(fee.paidAmount || 0),
      }
    : null;

  const record = {
    studentMongoId: student._id,
    studentId: student.studentId || String(student._id),
    name: `${student.name || ''} ${student.surname || ''}`.trim() || '-',
    rawStudent: student,
    className,
    section,
    classLabel,
    rollNumber,
    studentStatus: student.status || 'active',
    isRTE: Boolean(student.isRTE),
    customFee: hasValidCustomFee(student) ? Number(student.customFee) : null,
    customFeeReason: student.customFeeReason || '',
    customFeeOverrides: Array.isArray(student.customFeeOverrides) ? student.customFeeOverrides : [],
    effectiveCustomFee:
      customFeeSource === 'year_override' && yearOverride?.customFee !== null
        ? Number(yearOverride.customFee)
        : customFeeSource === 'legacy_global' && hasValidCustomFee(student)
          ? Number(student.customFee)
          : null,
    customFeeSource,
    promotedIntoTargetYear: Boolean(promotedIntoTargetYear),
    historicalMissingData,
    academicYear,
    obligationAcademicYear: academicYear,
    feeCategory: isOldDues ? 'old_dues' : 'current_year',
    feeSource,
    matchedPattern,
    baseFee,
    discountTotal: ledgerDiscountTotal,
    lateFeeTotal: ledgerLateFeeTotal,
    adjustments: {
      ledgerDiscounts: ledgerDiscountTotal,
      ledgerLateFees: ledgerLateFeeTotal,
      paymentReportedDiscounts: paymentReportedDiscount,
      paymentReportedLateFees: paymentReportedLateFee,
      entries: Array.isArray(fee?.adjustments) ? fee.adjustments : [],
    },
    expectedFee,
    paidAmount,
    pendingAmount,
    overpaidAmount,
    overpaidCredit: overpaidAmount,
    status,
    hasFeeDocument,
    feeDocument: fee,
    storedFeeDrift,
    updatedAt: fee?.updatedAt || fee?.createdAt || student.updatedAt || student.createdAt || null,
  };

  if (includePaymentHistory) {
    record.paymentHistory = successfulPayments;
  }

  return record;
};

/**
 * Batch-load Student, ClassFee, Fee, and Payment data once (O(1) DB queries, zero N+1).
 */
const calculateSchoolFeeSnapshot = async ({
  academicYear = null,
  status = 'active',
  includePaymentHistory = false,
  studentIds = null,
} = {}) => {
  const activeAcademicYear = await resolveActiveAcademicYear();
  const targetAcademicYear = academicYear ? String(academicYear).trim() : activeAcademicYear;

  const studentFilter = {};
  if (status && status !== 'all') {
    studentFilter.status = status;
  }
  if (Array.isArray(studentIds) && studentIds.length > 0) {
    studentFilter._id = { $in: studentIds };
  }

  const students = await Student.find(studentFilter)
    .select('studentId name surname academic status isRTE customFee customFeeReason customFeeOverrides tcCertificate.downloadCount createdAt updatedAt')
    .lean();

  const ids = students.map((s) => s._id);

  if (ids.length === 0) {
    return {
      academicYear: targetAcademicYear,
      activeAcademicYear,
      schoolTotals: {
        totalFees: 0,
        collectedFees: 0,
        pendingFees: 0,
        overpaidTotal: 0,
        discountTotal: 0,
        lateFeeTotal: 0,
        studentCount: 0,
        unconfiguredCount: 0,
        exemptCount: 0,
        withFeeDocCount: 0,
        virtualCount: 0,
      },
      classWiseTotals: [],
      records: [],
      classFeeMap: new Map(),
    };
  }

  const StudentEnrollment = getStudentEnrollmentModel();
  const [classFees, fees, paymentData, enrollments] = await Promise.all([
    ClassFee.find().lean(),
    Fee.find({ studentId: { $in: ids } }).lean(),
    includePaymentHistory
      ? Payment.find({ studentId: { $in: ids } }).sort({ date: -1, createdAt: -1 }).lean()
      : Payment.find({ studentId: { $in: ids } })
          .select('studentId feeId amount status academicYear obligationAcademicYear collectionAcademicYear feeCategory breakdown.discount breakdown.late')
          .lean(),
    StudentEnrollment && typeof StudentEnrollment.find === 'function'
      ? StudentEnrollment.find({ studentId: { $in: ids }, academicYear: targetAcademicYear }).lean()
      : [],
  ]);

  const enrollmentByStudent = new Map();
  for (const enr of enrollments || []) {
    enrollmentByStudent.set(String(enr.studentId), enr);
  }

  const classFeeMap = buildClassFeeMap(classFees, targetAcademicYear, activeAcademicYear);

  const feeByStudent = new Map();
  for (const fee of fees) {
    if (!isCurrentYearRecord(fee, targetAcademicYear, activeAcademicYear)) continue;
    const key = String(fee.studentId);
    if (!feeByStudent.has(key)) {
      feeByStudent.set(key, fee);
    }
  }

  const paymentsByStudent = new Map();
  for (const payment of paymentData) {
    if (!isSuccessfulPayment(payment)) continue;
    if (!isCurrentYearRecord(payment, targetAcademicYear, activeAcademicYear)) continue;
    const key = String(payment.studentId);
    if (!paymentsByStudent.has(key)) paymentsByStudent.set(key, []);
    paymentsByStudent.get(key).push(payment);
  }

  const schoolTotals = {
    totalFees: 0,
    collectedFees: 0,
    pendingFees: 0,
    overpaidTotal: 0,
    discountTotal: 0,
    lateFeeTotal: 0,
    studentCount: students.length,
    unconfiguredCount: 0,
    exemptCount: 0,
    withFeeDocCount: 0,
    virtualCount: 0,
  };

  const classWiseTotalsMap = new Map();

  const records = students.map((student) => {
    const key = String(student._id);
    const fee = feeByStudent.get(key) || null;
    const studentPayments = paymentsByStudent.get(key) || [];
    const enrollment = enrollmentByStudent.get(key) || null;
    const promotedIntoTargetYear = Boolean(
      enrollment && enrollment.promotedFromYear && String(enrollment.promotedFromYear).trim() !== ''
    );

    const record = calculateStudentFeeRecord({
      student,
      fee,
      successfulPayments: studentPayments,
      classFeeMap,
      academicYear: targetAcademicYear,
      activeAcademicYear,
      enrollment,
      promotedIntoTargetYear,
      feeCategory: 'current_year',
      includePaymentHistory,
    });

    schoolTotals.totalFees += record.expectedFee;
    schoolTotals.collectedFees += record.paidAmount;
    schoolTotals.pendingFees += record.pendingAmount;
    schoolTotals.overpaidTotal += record.overpaidAmount;
    schoolTotals.discountTotal += record.discountTotal;
    schoolTotals.lateFeeTotal += record.lateFeeTotal;
    if (record.status === 'unconfigured') schoolTotals.unconfiguredCount += 1;
    if (record.status === 'exempt') schoolTotals.exemptCount += 1;
    if (record.hasFeeDocument) schoolTotals.withFeeDocCount += 1;
    else schoolTotals.virtualCount += 1;

    if (!classWiseTotalsMap.has(record.className)) {
      classWiseTotalsMap.set(record.className, {
        className: record.className,
        studentCount: 0,
        totalFees: 0,
        collectedFees: 0,
        pendingFees: 0,
        unconfiguredCount: 0,
        exemptCount: 0,
      });
    }

    const clsEntry = classWiseTotalsMap.get(record.className);
    clsEntry.studentCount += 1;
    clsEntry.totalFees += record.expectedFee;
    clsEntry.collectedFees += record.paidAmount;
    clsEntry.pendingFees += record.pendingAmount;
    if (record.status === 'unconfigured') clsEntry.unconfiguredCount += 1;
    if (record.status === 'exempt') clsEntry.exemptCount += 1;

    return record;
  });

  const classWiseTotals = Array.from(classWiseTotalsMap.values()).sort((a, b) =>
    a.className.localeCompare(b.className, undefined, { numeric: true })
  );

  return {
    academicYear: targetAcademicYear,
    activeAcademicYear,
    schoolTotals,
    classWiseTotals,
    records,
    classFeeMap,
  };
};

/**
 * Query Payment ledger directly with query pushdown so inactive/TC students' successful
 * historical payments always remain visible independently of active-student pending calculations.
 *
 * Dual-axis attribution:
 * - yearAxis = 'collection' (default): filters cash received in collectionAcademicYear
 * - yearAxis = 'obligation': filters payments settling obligationAcademicYear
 *
 * Report conservation invariant:
 *   summary.overallCollected === summary.currentYearCollected + summary.oldFeesCollected
 */
const getPaymentReceiptsAndAnalytics = async ({
  academicYear = null,
  feeCategory = null,
  studentStatus = 'all',
  period = 'all',
  from = null,
  to = null,
  yearAxis = 'collection',
  includeReversed = false,
} = {}) => {
  const activeAcademicYear = await resolveActiveAcademicYear();
  const targetAcademicYear = academicYear ? String(academicYear).trim() : null;
  const normalizedAxis = String(yearAxis || 'collection').trim().toLowerCase() === 'obligation'
    ? 'obligation'
    : 'collection';

  // Push coarse status / category / date filters into MongoDB cleanly
  const mongoQuery = {
    status: { $nin: ['failed', 'cancelled'] },
  };

  if (feeCategory && feeCategory !== 'all') {
    const normalizedCat = String(feeCategory).trim().toLowerCase();
    if (normalizedCat === 'current_year') {
      mongoQuery.feeCategory = { $ne: 'old_dues' };
    } else {
      mongoQuery.feeCategory = normalizedCat;
    }
  }

  const fromDate = from ? new Date(from) : null;
  const toDate = to ? new Date(to) : null;
  if ((fromDate && !Number.isNaN(fromDate.getTime())) || (toDate && !Number.isNaN(toDate.getTime()))) {
    mongoQuery.date = {};
    if (fromDate && !Number.isNaN(fromDate.getTime())) mongoQuery.date.$gte = fromDate;
    if (toDate && !Number.isNaN(toDate.getTime())) mongoQuery.date.$lte = toDate;
  }

  const payments = await Payment.find(mongoQuery)
    .populate('studentId', 'studentId name surname academic status tcCertificate.downloadCount')
    .sort({ date: -1, createdAt: -1 })
    .lean();

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfWeek = new Date(startOfToday);
  startOfWeek.setDate(startOfToday.getDate() - startOfToday.getDay());
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const summary = {
    todayTotal: 0,
    weekTotal: 0,
    monthTotal: 0,
    allTimeTotal: 0,
    overallCollected: 0,
    currentYearCollected: 0,
    oldFeesCollected: 0,
    activeCollected: 0,
    inactiveCollected: 0,
    receiptCount: 0,
    todayReceiptCount: 0,
    reversedCount: 0,
    reversedTotal: 0,
  };

  const receipts = [];

  for (const payment of payments) {
    const successful = isSuccessfulPayment(payment);
    const reversed = isReversedPayment(payment);
    if (!successful && !reversed) continue;

    const pCat = payment.feeCategory ? String(payment.feeCategory).trim().toLowerCase() : 'current_year';
    if (feeCategory && feeCategory !== 'all' && pCat !== String(feeCategory).trim().toLowerCase()) {
      continue;
    }

    const obligationYear = getObligationAcademicYear(payment);
    const collectionYear = getCollectionAcademicYear(payment);

    if (targetAcademicYear && targetAcademicYear !== 'all') {
      const axisYear = normalizedAxis === 'obligation' ? obligationYear : collectionYear;
      const yearMatches = axisYear ? axisYear === targetAcademicYear : targetAcademicYear === activeAcademicYear;
      if (!yearMatches) continue;
    }

    const stu = payment.studentId && typeof payment.studentId === 'object' ? payment.studentId : null;
    const stuStatus = stu?.status || 'unknown';

    if (studentStatus && studentStatus !== 'all' && stuStatus !== studentStatus) {
      continue;
    }

    const paymentDate = new Date(payment.date || payment.createdAt || now);
    const amount = Number(payment.amount) || 0;
    const isToday = paymentDate >= startOfToday;
    const isThisWeek = paymentDate >= startOfWeek;
    const isThisMonth = paymentDate >= startOfMonth;

    if (reversed) {
      summary.reversedCount += 1;
      summary.reversedTotal += amount;
      if (!includeReversed) continue;
    } else {
      summary.allTimeTotal += amount;
      summary.overallCollected += amount;
      if (pCat === 'old_dues') {
        summary.oldFeesCollected += amount;
      } else {
        summary.currentYearCollected += amount;
      }
      summary.receiptCount += 1;
      if (stuStatus === 'active') summary.activeCollected += amount;
      else summary.inactiveCollected += amount;

      if (isToday) {
        summary.todayTotal += amount;
        summary.todayReceiptCount += 1;
      }
      if (isThisWeek) summary.weekTotal += amount;
      if (isThisMonth) summary.monthTotal += amount;
    }

    if (period === 'today' && !isToday) continue;
    if (period === 'week' && !isThisWeek) continue;
    if (period === 'month' && !isThisMonth) continue;
    if (fromDate && !Number.isNaN(fromDate.getTime()) && paymentDate < fromDate) continue;
    if (toDate && !Number.isNaN(toDate.getTime()) && paymentDate > toDate) continue;

    // Prefer frozen immutable snapshot fields over live mutable Student fields
    const snap = payment.snapshot && (payment.snapshot.studentName || payment.snapshot.capturedAt)
      ? payment.snapshot
      : null;

    const className = snap?.className || stu?.academic?.class || '';
    const section = snap ? (snap.section || '') : (stu?.academic?.section || '');
    const displayName = snap?.studentName || (stu ? `${stu.name || ''} ${stu.surname || ''}`.trim() : 'Deleted / Unknown Student');
    const displayCode = snap?.studentCode || stu?.studentId || '-';

    receipts.push({
      id: payment._id,
      feeId: payment.feeId || null,
      receiptNo: payment.receiptNo ?? payment._id,
      studentId: stu?._id || payment.studentId,
      studentCode: displayCode,
      student: displayName,
      studentStatus: stuStatus,
      isTCIssued: (stu?.tcCertificate?.downloadCount || 0) > 0,
      class: section ? `${className}-${section}` : className || '-',
      amount,
      date: paymentDate.toISOString(),
      mode: String(payment.mode || '').toUpperCase(),
      academicYear: obligationYear || activeAcademicYear,
      obligationAcademicYear: obligationYear || activeAcademicYear,
      collectionAcademicYear: collectionYear || activeAcademicYear,
      feeCategory: pCat,
      status: reversed ? 'reversed' : 'successful',
      isReversed: reversed,
      reversalReason: payment.reversalReason || '',
      hasSnapshot: Boolean(snap),
      breakdown: payment.breakdown || {},
    });
  }

  return {
    academicYear: targetAcademicYear || activeAcademicYear,
    activeAcademicYear,
    yearAxis: normalizedAxis,
    summary,
    receipts,
  };
};

/**
 * Read-only impact preview for proposed ClassFee, customFee, isRTE, or class/section changes.
 * Never mutates Fee, Payment, ClassFee, or Student records.
 */
const previewFeeStructureImpact = async ({
  academicYear = null,
  changeType,
  classPattern = null,
  totalAmount = null,
  studentId = null,
  customFee = undefined,
  isRTE = undefined,
  targetClass = undefined,
  targetSection = undefined,
}) => {
  if (!VALID_PREVIEW_CHANGE_TYPES.includes(changeType)) {
    throw createHttpError(400, 'Invalid changeType');
  }

  const normalizedAcademicYear = parseOptionalNonEmptyString(academicYear, 'academicYear');

  let normalizedClassPattern = null;
  let normalizedTotalAmount = null;
  let normalizedStudentId = null;
  let normalizedCustomFee = undefined;
  let normalizedIsRTE = undefined;
  let normalizedTargetClass = undefined;
  let normalizedTargetSection = undefined;

  if (changeType === 'class_fee') {
    if (typeof classPattern !== 'string' || !classPattern.trim()) {
      throw createHttpError(400, 'classPattern is required for class_fee preview');
    }
    normalizedClassPattern = classPattern.trim();
    normalizedTotalAmount = parseNonNegativeFiniteNumber(totalAmount, 'totalAmount');
  } else if (changeType === 'class_fee_delete') {
    if (typeof classPattern !== 'string' || !classPattern.trim()) {
      throw createHttpError(400, 'classPattern is required for class_fee_delete preview');
    }
    normalizedClassPattern = classPattern.trim();
  } else if (changeType === 'student_override') {
    if (!isValidObjectId(studentId)) {
      throw createHttpError(400, 'Valid studentId is required for student_override preview');
    }
    normalizedStudentId = studentId;

    if (customFee === undefined && isRTE === undefined) {
      throw createHttpError(400, 'At least one of customFee or isRTE is required for student_override preview');
    }
    if (customFee !== undefined) {
      normalizedCustomFee = customFee === null ? null : parseNonNegativeFiniteNumber(customFee, 'customFee');
    }
    if (isRTE !== undefined) {
      if (typeof isRTE !== 'boolean') {
        throw createHttpError(400, 'isRTE must be a boolean');
      }
      normalizedIsRTE = isRTE;
    }
  } else if (changeType === 'student_transfer') {
    if (!isValidObjectId(studentId)) {
      throw createHttpError(400, 'Valid studentId is required for student_transfer preview');
    }
    normalizedStudentId = studentId;

    if (typeof targetClass !== 'string' || !targetClass.trim()) {
      throw createHttpError(400, 'targetClass is required for student_transfer preview');
    }
    normalizedTargetClass = targetClass.trim();

    if (targetSection !== undefined && targetSection !== null && typeof targetSection !== 'string') {
      throw createHttpError(400, 'targetSection must be a string');
    }
    normalizedTargetSection = targetSection === undefined || targetSection === null ? '' : targetSection.trim();

    const schoolClass = await SchoolClass.findOne({ name: normalizedTargetClass }).lean();
    if (!schoolClass) {
      throw createHttpError(404, `Destination class '${normalizedTargetClass}' not found`);
    }

    const configuredSections = Array.isArray(schoolClass.sections)
      ? schoolClass.sections.map((s) => String(s).trim()).filter(Boolean)
      : [];

    if (configuredSections.length > 0) {
      if (!normalizedTargetSection || !configuredSections.includes(normalizedTargetSection)) {
        throw createHttpError(
          400,
          `Destination section '${normalizedTargetSection || '(empty)'}' does not exist in class '${schoolClass.name}'`
        );
      }
    } else if (normalizedTargetSection !== '') {
      throw createHttpError(
        400,
        `Class '${schoolClass.name}' has no sections; targetSection must be empty`
      );
    }
  }

  const snapshot = await calculateSchoolFeeSnapshot({
    academicYear: normalizedAcademicYear,
    status: 'active',
    includePaymentHistory: false,
    studentIds: normalizedStudentId ? [normalizedStudentId] : null,
  });

  if (normalizedStudentId && snapshot.records.length === 0) {
    const existingStudent = await Student.findById(normalizedStudentId).select('status').lean();
    if (!existingStudent) {
      throw createHttpError(404, 'Student not found');
    }
    throw createHttpError(400, 'Fee impact preview applies only to active students');
  }

  const proposedClassFeeMap = new Map(snapshot.classFeeMap || []);

  if (changeType === 'class_fee') {
    const key = normalizedClassPattern.toUpperCase();
    proposedClassFeeMap.set(key, {
      classPattern: normalizedClassPattern,
      totalAmount: normalizedTotalAmount,
      breakdown: {},
    });
  } else if (changeType === 'class_fee_delete') {
    proposedClassFeeMap.delete(normalizedClassPattern.toUpperCase());
  }

  const affectedStudents = [];

  for (const current of snapshot.records) {
    const simulatedStudent = {
      ...current.rawStudent,
      academic: { ...(current.rawStudent.academic || {}) },
    };

    if (normalizedStudentId && String(current.studentMongoId) === String(normalizedStudentId)) {
      if (normalizedCustomFee !== undefined) simulatedStudent.customFee = normalizedCustomFee;
      if (normalizedIsRTE !== undefined) simulatedStudent.isRTE = normalizedIsRTE;
      if (normalizedTargetClass !== undefined) simulatedStudent.academic.class = normalizedTargetClass;
      if (normalizedTargetSection !== undefined) simulatedStudent.academic.section = normalizedTargetSection;
    }

    const proposed = calculateStudentFeeRecord({
      student: simulatedStudent,
      fee: current.feeDocument,
      paidOverride: current.paidAmount,
      reportedDiscountOverride: current.adjustments.paymentReportedDiscounts,
      reportedLateFeeOverride: current.adjustments.paymentReportedLateFees,
      classFeeMap: proposedClassFeeMap,
      academicYear: snapshot.academicYear,
    });

    const difference = proposed.expectedFee - current.expectedFee;
    const sourceChanged = proposed.feeSource !== current.feeSource || proposed.matchedPattern !== current.matchedPattern;

    if (difference !== 0 || sourceChanged) {
      affectedStudents.push({
        studentMongoId: current.studentMongoId,
        studentId: current.studentId,
        name: current.name,
        classLabel: current.classLabel,
        currentFeeSource: current.feeSource,
        proposedFeeSource: proposed.feeSource,
        currentExpectedFee: current.expectedFee,
        proposedExpectedFee: proposed.expectedFee,
        difference,
        paidAmountPreserved: current.paidAmount,
        currentPending: current.pendingAmount,
        proposedPending: proposed.pendingAmount,
        proposedOverpaidCredit: proposed.overpaidAmount,
      });
    }
  }

  return {
    academicYear: snapshot.academicYear,
    changeType,
    affectedCount: affectedStudents.length,
    totalObligationDelta: affectedStudents.reduce((sum, s) => sum + s.difference, 0),
    affectedStudents,
  };
};

/**
 * Session-aware single-student authoritative obligation resolver for payment writes.
 * Reads SchoolSetting, Student, ClassFee, Fee, and Payment within the caller's session.
 * Supports multi-year (obligationAcademicYear + feeCategory + optional feeId) cleanly.
 */
const resolveStudentObligationForWrite = async ({
  studentId,
  academicYear = null,
  feeCategory = 'current_year',
  feeId = null,
  session = null,
}) => {
  if (!isValidObjectId(studentId)) {
    throw createHttpError(400, 'Invalid studentId');
  }

  const normalizedCategory = String(feeCategory || 'current_year').trim().toLowerCase();
  if (!['current_year', 'old_dues'].includes(normalizedCategory)) {
    throw createHttpError(400, "feeCategory must be 'current_year' or 'old_dues'");
  }

  const activeAcademicYear = await resolveActiveAcademicYear(session);
  const student = await attachSession(
    Student.findById(studentId).select(
      'studentId name surname generalRegisterNumber parent.fatherName academic status isRTE customFee customFeeReason customFeeOverrides tcCertificate.downloadCount createdAt updatedAt'
    ),
    session
  ).lean();

  if (!student) {
    throw createHttpError(404, 'Student not found');
  }

  const StudentEnrollment = getStudentEnrollmentModel();
  const [classFees, fees, payments, multiYearIndexActive, enrollments] = await Promise.all([
    attachSession(ClassFee.find(), session).lean(),
    attachSession(Fee.find({ studentId }), session).lean(),
    attachSession(
      Payment.find({ studentId }).select(
        'studentId feeId amount status academicYear obligationAcademicYear collectionAcademicYear feeCategory breakdown.discount breakdown.late'
      ),
      session
    ).lean(),
    isMultiYearFeeIndexActive(),
    StudentEnrollment && typeof StudentEnrollment.find === 'function'
      ? attachSession(StudentEnrollment.find({ studentId }), session).lean()
      : [],
  ]);

  let fee = null;
  let targetAcademicYear = academicYear ? String(academicYear).trim() : activeAcademicYear;
  let targetCategory = normalizedCategory;

  if (feeId) {
    if (!isValidObjectId(String(feeId))) {
      throw createHttpError(400, 'Invalid feeId');
    }
    fee = fees.find((item) => String(item._id) === String(feeId)) || null;
    if (!fee) {
      throw createHttpError(404, 'Fee ledger not found for this student');
    }
    targetAcademicYear = getObligationAcademicYear(fee) || targetAcademicYear;
    targetCategory = fee.feeCategory ? String(fee.feeCategory).trim().toLowerCase() : targetCategory;
  } else {
    fee =
      fees.find((item) =>
        isMatchingLedgerRecord(item, targetAcademicYear, activeAcademicYear, targetCategory)
      ) || null;
  }

  const blockingExistingFee = !fee && fees.length > 0 && !multiYearIndexActive ? fees[0] : null;
  const classFeeMap = buildClassFeeMap(classFees, targetAcademicYear, activeAcademicYear);

  const successfulPayments = payments.filter((item) => {
    if (!isSuccessfulPayment(item)) return false;
    if (fee && item.feeId) {
      return String(item.feeId) === String(fee._id);
    }
    if (fee && !item.feeId) {
      // Legacy pre-1B payment lacking feeId matches by (obligationAcademicYear, feeCategory)
      return isMatchingLedgerRecord(item, targetAcademicYear, activeAcademicYear, targetCategory);
    }
    return isMatchingLedgerRecord(item, targetAcademicYear, activeAcademicYear, targetCategory);
  });

  const targetEnrollment = (enrollments || []).find(
    (e) => String(e.academicYear || '').trim() === targetAcademicYear
  ) || null;
  const promotedIntoTargetYear = Boolean(
    targetEnrollment && targetEnrollment.promotedFromYear && String(targetEnrollment.promotedFromYear).trim() !== ''
  );

  const feeRecord = calculateStudentFeeRecord({
    student,
    fee,
    successfulPayments,
    classFeeMap,
    academicYear: targetAcademicYear,
    activeAcademicYear,
    enrollment: targetEnrollment,
    promotedIntoTargetYear,
    feeCategory: targetCategory,
    includePaymentHistory: false,
  });

  return {
    activeAcademicYear,
    academicYear: targetAcademicYear,
    obligationAcademicYear: targetAcademicYear,
    feeCategory: targetCategory,
    multiYearIndexActive,
    student,
    fee,
    blockingExistingFee,
    feeRecord,
  };
};

module.exports = {
  VALID_PREVIEW_CHANGE_TYPES,
  isMultiYearFeeIndexActive,
  resolveActiveAcademicYear,
  resolveStudentObligationForWrite,
  isSuccessfulPayment,
  isReversedPayment,
  isMatchingLedgerRecord,
  isCurrentYearRecord,
  getYearScopedCustomFeeOverride,
  isHistoricalAcademicYear,
  buildClassFeeMap,
  resolveStudentBaseFee,
  deriveFeeStatus,
  calculateStudentFeeRecord,
  calculateSchoolFeeSnapshot,
  getPaymentReceiptsAndAnalytics,
  previewFeeStructureImpact,
};

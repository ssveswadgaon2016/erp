const mongoose = require('mongoose');
const Fee = require('../models/Fee');
const Payment = require('../models/Payment');
const { Student } = require('../models/Student');
const { sendSuccess, sendError, isValidObjectId, computeFeeState } = require('../services/fee.service');
const {
  resolveActiveAcademicYear,
  isMultiYearFeeIndexActive,
  getPaymentReceiptsAndAnalytics,
} = require('../services/feeCalculation.service');
const { executeRecordPayment } = require('./fee.controller');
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

const runInTransaction = async (work) => {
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
        'MongoDB transactions require a replica set or sharded cluster; cannot update old-fee ledgers safely without transaction support.'
      );
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const parseWholeRupeePositive = (value, fieldName = 'amount') => {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    typeof value === 'object' ||
    String(value).trim() === ''
  ) {
    throw createHttpError(400, `${fieldName} must be a whole rupee integer of at least 1`);
  }
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1) {
    throw createHttpError(400, `${fieldName} must be a whole rupee integer of at least 1`);
  }
  return num;
};

const listOldFees = async (req, res) => {
  try {
    const activeAcademicYear = await resolveActiveAcademicYear();
    const { search = '', academicYear = '', status = 'all', className = '' } = req.query;

    const feeFilter = { feeCategory: 'old_dues' };
    if (academicYear && academicYear !== 'all') {
      const validYear = assertCanonicalAcademicYear(String(academicYear), 'academicYear');
      feeFilter.$or = [{ obligationAcademicYear: validYear }, { academicYear: validYear }];
    }

    const [fees, analytics] = await Promise.all([
      Fee.find(feeFilter)
        .populate('studentId', 'studentId name surname generalRegisterNumber academic status isRTE')
        .populate('createdBy', 'name email role')
        .populate('updatedBy', 'name email role')
        .sort({ academicYear: -1, updatedAt: -1 })
        .lean(),
      getPaymentReceiptsAndAnalytics({
        academicYear: activeAcademicYear,
        yearAxis: 'collection',
      }),
    ]);

    const feeIds = fees.map((f) => f._id);
    const payments = feeIds.length > 0
      ? await Payment.find({ feeId: { $in: feeIds } })
          .sort({ date: -1, createdAt: -1 })
          .lean()
      : [];

    const paymentsByFeeId = new Map();
    for (const p of payments) {
      const key = String(p.feeId);
      if (!paymentsByFeeId.has(key)) paymentsByFeeId.set(key, []);
      paymentsByFeeId.get(key).push(p);
    }

    const searchLower = String(search || '').trim().toLowerCase();
    const classLower = String(className || '').trim().toLowerCase();
    const statusLower = String(status || 'all').trim().toLowerCase();

    const rows = [];
    const summary = {
      totalAssigned: 0,
      totalCollected: 0,
      totalRemaining: 0,
      overpaidCredit: 0,
      ledgerCount: 0,
      unpaidCount: 0,
      partialCount: 0,
      paidCount: 0,
    };

    for (const fee of fees) {
      const stu = fee.studentId && typeof fee.studentId === 'object' ? fee.studentId : null;
      const stuName = stu ? [stu.name, stu.surname].filter(Boolean).join(' ').trim() : 'Unknown Student';
      const stuCode = stu?.studentId || '';
      const grNo = stu?.generalRegisterNumber || '';
      const stuClass = stu?.academic?.class || '';
      const stuSection = stu?.academic?.section || '';
      const classLabel = stuSection ? `${stuClass}-${stuSection}` : stuClass;

      if (searchLower) {
        const hay = `${stuName} ${stuCode} ${grNo} ${classLabel}`.toLowerCase();
        if (!hay.includes(searchLower)) continue;
      }
      if (classLower && classLower !== 'all') {
        if (stuClass.toLowerCase() !== classLower && classLabel.toLowerCase() !== classLower) continue;
      }
      const normStatus = String(fee.status || 'unpaid').trim().toLowerCase();
      if (statusLower && statusLower !== 'all' && normStatus !== statusLower) continue;

      const assigned = Number(fee.totalAmount || 0);
      const collected = Number(fee.paidAmount || 0);
      const remaining = Math.max(0, Number(fee.dueAmount ?? assigned - collected));
      const credit = Math.max(0, Number(fee.overpaidCredit ?? collected - assigned));

      summary.totalAssigned += assigned;
      summary.totalCollected += collected;
      summary.totalRemaining += remaining;
      summary.overpaidCredit += credit;
      summary.ledgerCount += 1;
      if (normStatus === 'paid') summary.paidCount += 1;
      else if (normStatus === 'partial') summary.partialCount += 1;
      else summary.unpaidCount += 1;

      rows.push({
        id: fee._id,
        feeId: fee._id,
        studentMongoId: stu?._id || fee.studentId,
        studentId: stuCode,
        studentName: stuName,
        grNo,
        className: stuClass,
        section: stuSection,
        classLabel,
        studentStatus: stu?.status || 'unknown',
        obligationAcademicYear: getObligationAcademicYear(fee),
        feeCategory: 'old_dues',
        assignedAmount: assigned,
        baseFee: Number(fee.baseFee ?? assigned),
        collectedAmount: collected,
        remainingAmount: remaining,
        overpaidCredit: credit,
        status: normStatus,
        version: Number(fee.version ?? 0),
        remarks: fee.assignmentRemarks || '',
        createdBy: fee.createdBy ? { name: fee.createdBy.name, role: fee.createdBy.role } : null,
        updatedBy: fee.updatedBy ? { name: fee.updatedBy.name, role: fee.updatedBy.role } : null,
        adjustments: Array.isArray(fee.adjustments) ? fee.adjustments : [],
        paymentHistory: paymentsByFeeId.get(String(fee._id)) || [],
        createdAt: fee.createdAt,
        updatedAt: fee.updatedAt,
      });
    }

    return sendSuccess(res, 200, 'Old fees fetched successfully', {
      activeAcademicYear,
      summary,
      overallCollection: {
        collectionAcademicYear: activeAcademicYear,
        currentYearCollected: analytics.summary.currentYearCollected,
        oldFeesCollected: analytics.summary.oldFeesCollected,
        overallCollected: analytics.summary.overallCollected,
      },
      records: rows,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

const searchStudentsForOldFees = async (req, res) => {
  try {
    const search = String(req.query.search || '').trim();
    const filter = {};
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [
        { name: regex },
        { surname: regex },
        { studentId: regex },
        { generalRegisterNumber: regex },
      ];
    }

    const students = await Student.find(filter)
      .select('studentId name surname generalRegisterNumber academic status isRTE')
      .sort({ name: 1 })
      .limit(100)
      .lean();

    return sendSuccess(res, 200, 'Students fetched successfully', students);
  } catch (error) {
    return sendError(res, error);
  }
};

const assignOldFee = async (req, res) => {
  try {
    const { studentId, obligationAcademicYear, academicYear, amount, remarks = '' } = req.body || {};

    if (!studentId || !isValidObjectId(String(studentId))) {
      throw createHttpError(400, 'Valid studentId is required');
    }

    const rawYear = obligationAcademicYear ?? academicYear;
    const validYear = assertCanonicalAcademicYear(String(rawYear || ''), 'obligationAcademicYear');
    const numericAmount = parseWholeRupeePositive(amount, 'amount');
    const cleanRemarks = String(remarks || '').trim();

    const createdFee = await runInTransaction(async (session) => {
      const activeAcademicYear = await resolveActiveAcademicYear(session);
      if (compareAcademicYears(validYear, activeAcademicYear) >= 0) {
        throw createHttpError(
          400,
          `Old fees must belong to a previous academic year strictly before the active session (${activeAcademicYear}).`
        );
      }

      const student = await Student.findById(studentId).session(session).lean();
      if (!student) {
        throw createHttpError(404, 'Student not found');
      }

      const existingLedgers = await Fee.find({ studentId }).session(session).lean();
      const duplicateOld = existingLedgers.find(
        (f) =>
          getObligationAcademicYear(f) === validYear &&
          String(f.feeCategory || 'current_year').trim().toLowerCase() === 'old_dues'
      );
      if (duplicateOld) {
        throw createHttpError(
          409,
          `Old dues for ${validYear} are already assigned to this student. Use Adjust Amount to modify it.`
        );
      }

      const multiYearActive = await isMultiYearFeeIndexActive();
      if (!multiYearActive && existingLedgers.length > 0) {
        throw createHttpError(
          409,
          'Cannot assign a separate old-dues ledger while the legacy global Fee.studentId unique index is active. Complete the Phase 1B index cutover first.'
        );
      }

      const now = new Date();
      const doc = (
        await Fee.create(
          [
            {
              studentId,
              academicYear: validYear,
              obligationAcademicYear: validYear,
              feeCategory: 'old_dues',
              baseFee: numericAmount,
              discountTotal: 0,
              lateFeeTotal: 0,
              overpaidCredit: 0,
              totalAmount: numericAmount,
              paidAmount: 0,
              dueAmount: numericAmount,
              status: 'unpaid',
              version: 0,
              assignmentRemarks: cleanRemarks,
              createdBy: req.user?._id || null,
              updatedBy: req.user?._id || null,
              adjustments: [
                {
                  type: 'old_due_correction',
                  amount: numericAmount,
                  reason: cleanRemarks || `Assigned previous-year outstanding (${validYear})`,
                  appliedBy: req.user?._id || null,
                  appliedAt: now,
                },
              ],
            },
          ],
          { session }
        )
      )[0];

      return doc;
    });

    return sendSuccess(res, 201, 'Old fee assigned successfully', createdFee);
  } catch (error) {
    if (error && error.code === 11000) {
      return sendError(
        res,
        createHttpError(409, 'Old dues for this student and academic year already exist.')
      );
    }
    return sendError(res, error);
  }
};

const adjustOldFee = async (req, res) => {
  try {
    const { feeId } = req.params;
    const { amount, reason = '', expectedVersion } = req.body || {};

    if (!isValidObjectId(feeId)) {
      throw createHttpError(400, 'Invalid old fee id');
    }

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || !Number.isInteger(numericAmount) || numericAmount < 0) {
      throw createHttpError(400, 'Adjusted amount must be a non-negative whole rupee integer');
    }

    const cleanReason = String(reason || '').trim();
    if (!cleanReason) {
      throw createHttpError(400, 'A non-empty reason is required to adjust old dues');
    }

    const updated = await runInTransaction(async (session) => {
      const fee = await Fee.findById(feeId).session(session).lean();
      if (!fee) {
        throw createHttpError(404, 'Old fee ledger not found');
      }
      if (String(fee.feeCategory || '').trim().toLowerCase() !== 'old_dues') {
        throw createHttpError(400, 'Only old_dues fee ledgers may be adjusted through this endpoint');
      }

      const currentVersion = Number(fee.version ?? 0);
      if (expectedVersion !== undefined && Number(expectedVersion) !== currentVersion) {
        throw createHttpError(409, 'Concurrent modification detected; please refresh and retry.');
      }

      const currentPaid = Number(fee.paidAmount || 0);
      const nextState = computeFeeState(numericAmount, currentPaid);
      const nextCredit = Math.max(0, currentPaid - numericAmount);
      const versionFilter =
        currentVersion === 0
          ? { $or: [{ version: 0 }, { version: { $exists: false } }] }
          : { version: currentVersion };

      const updateRes = await Fee.updateOne(
        { _id: fee._id, feeCategory: 'old_dues', ...versionFilter },
        {
          $set: {
            baseFee: numericAmount,
            totalAmount: numericAmount,
            dueAmount: nextState.dueAmount,
            overpaidCredit: nextCredit,
            status: nextState.status,
            updatedBy: req.user?._id || null,
          },
          $inc: { version: 1 },
          $push: {
            adjustments: {
              type: 'old_due_correction',
              amount: Math.abs(numericAmount - Number(fee.totalAmount || 0)),
              reason: `Adjusted from Rs. ${fee.totalAmount || 0} to Rs. ${numericAmount}: ${cleanReason}`,
              appliedBy: req.user?._id || null,
              appliedAt: new Date(),
            },
          },
        },
        { session }
      );

      if (!updateRes || updateRes.matchedCount !== 1) {
        throw createHttpError(409, 'Concurrent update conflict while adjusting old dues; please retry.');
      }

      return Fee.findById(fee._id).session(session).lean();
    });

    return sendSuccess(res, 200, 'Old fee adjusted successfully', updated);
  } catch (error) {
    return sendError(res, error);
  }
};

/**
 * Reuse recordPayment directly so every transaction, idempotency, whole-rupee,
 * snapshot, and Admin-only discount guard is enforced identically with zero bypass.
 */
const collectOldFee = async (req, res) => {
  try {
    const { feeId } = req.params;
    if (!isValidObjectId(feeId)) {
      throw createHttpError(400, 'Invalid old fee id');
    }

    const oldFee = await Fee.findById(feeId).lean();
    if (!oldFee) {
      throw createHttpError(404, 'Old fee ledger not found');
    }
    if (String(oldFee.feeCategory || '').trim().toLowerCase() !== 'old_dues') {
      throw createHttpError(400, 'Target ledger is not an old_dues fee ledger');
    }

    const safeBody = { ...(req.body || {}) };
    delete safeBody.isInactiveSettlement;
    delete safeBody.settlementAudit;

    req.body = {
      ...safeBody,
      studentId: String(oldFee.studentId),
      feeId: String(oldFee._id),
      academicYear: getObligationAcademicYear(oldFee),
      feeCategory: 'old_dues',
    };

    return executeRecordPayment(req, res, { allowInactiveOldDuesSettlement: true });
  } catch (error) {
    return sendError(res, error);
  }
};

const getOldFeesReportSummary = async (req, res) => {
  try {
    const activeAcademicYear = await resolveActiveAcademicYear();
    const collectionYear = req.query.collectionAcademicYear
      ? assertCanonicalAcademicYear(String(req.query.collectionAcademicYear), 'collectionAcademicYear')
      : activeAcademicYear;

    const [oldFeeDocs, analytics] = await Promise.all([
      Fee.find({ feeCategory: 'old_dues' }).lean(),
      getPaymentReceiptsAndAnalytics({
        academicYear: collectionYear,
        yearAxis: 'collection',
      }),
    ]);

    const byYearMap = new Map();
    const totals = {
      totalAssigned: 0,
      totalCollected: 0,
      totalRemaining: 0,
      overpaidCredit: 0,
      ledgerCount: oldFeeDocs.length,
    };

    for (const f of oldFeeDocs) {
      const year = getObligationAcademicYear(f) || 'Unknown';
      if (!byYearMap.has(year)) {
        byYearMap.set(year, {
          obligationAcademicYear: year,
          ledgerCount: 0,
          assignedAmount: 0,
          collectedAmount: 0,
          remainingAmount: 0,
          overpaidCredit: 0,
        });
      }
      const bucket = byYearMap.get(year);
      const assigned = Number(f.totalAmount || 0);
      const collected = Number(f.paidAmount || 0);
      const remaining = Math.max(0, Number(f.dueAmount ?? assigned - collected));
      const credit = Math.max(0, Number(f.overpaidCredit ?? collected - assigned));

      bucket.ledgerCount += 1;
      bucket.assignedAmount += assigned;
      bucket.collectedAmount += collected;
      bucket.remainingAmount += remaining;
      bucket.overpaidCredit += credit;

      totals.totalAssigned += assigned;
      totals.totalCollected += collected;
      totals.totalRemaining += remaining;
      totals.overpaidCredit += credit;
    }

    const byAcademicYear = Array.from(byYearMap.values()).sort((a, b) =>
      b.obligationAcademicYear.localeCompare(a.obligationAcademicYear)
    );
    const oldFeeReceipts = analytics.receipts.filter((r) => r.feeCategory === 'old_dues');

    return sendSuccess(res, 200, 'Old fees report summary fetched', {
      activeAcademicYear,
      collectionAcademicYear: collectionYear,
      oldFeesSummary: { ...totals, byAcademicYear },
      collectionReport: {
        currentYearCollected: analytics.summary.currentYearCollected,
        oldFeesCollected: analytics.summary.oldFeesCollected,
        overallCollected: analytics.summary.overallCollected,
      },
      oldFeeReceipts,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

module.exports = {
  listOldFees,
  searchStudentsForOldFees,
  assignOldFee,
  adjustOldFee,
  collectOldFee,
  getOldFeesReportSummary,
};

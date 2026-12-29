const ClassFee = require('../models/ClassFee');
const Fee = require('../models/Fee');
const Payment = require('../models/Payment');
const { Student } = require('../models/Student');
const { sendSuccess, sendError, isValidObjectId } = require('../services/fee.service');
const {
  resolveActiveAcademicYear,
  isSuccessfulPayment,
  isMatchingLedgerRecord,
  previewFeeStructureImpact,
} = require('../services/feeCalculation.service');
const { assertCanonicalAcademicYear, getObligationAcademicYear } = require('../utils/academicYear');

const getStudentEnrollmentModel = () => {
  try {
    const mod = require('../models/StudentEnrollment');
    const model = mod?.StudentEnrollment || null;
    if (!model) return null;
    if (model.base && model.db && model.db.readyState !== 1) return null;
    return model;
  } catch {
    return null;
  }
};

/**
 * Count successful current_year payments for students matching (academicYear, classPattern).
 * Never mutates Payment or old_dues records.
 */
const countPaymentsForClassFee = async (academicYear, activeYear, classPattern) => {
  if (!Payment || typeof Payment.find !== 'function') {
    return { paymentCount: 0, paidStudentsCount: 0 };
  }
  const allPayments = await Payment.find({})
    .select('studentId status academicYear obligationAcademicYear collectionAcademicYear feeCategory snapshot.className snapshot.section')
    .lean();

  const candidatePayments = (allPayments || []).filter(
    (p) =>
      isSuccessfulPayment(p) &&
      isMatchingLedgerRecord(p, academicYear, activeYear, 'current_year')
  );
  if (candidatePayments.length === 0) {
    return { paymentCount: 0, paidStudentsCount: 0 };
  }

  const studentIds = [...new Set(candidatePayments.map((p) => String(p.studentId)).filter(Boolean))];
  const StudentEnrollment = getStudentEnrollmentModel();
  const [students, enrollments] = await Promise.all([
    Student.find({ _id: { $in: studentIds } }).select('academic.class academic.section').lean(),
    StudentEnrollment && typeof StudentEnrollment.find === 'function'
      ? StudentEnrollment.find({ studentId: { $in: studentIds }, academicYear }).lean()
      : [],
  ]);

  const studentMap = new Map((students || []).map((s) => [String(s._id), s]));
  const enrollmentMap = new Map((enrollments || []).map((e) => [String(e.studentId), e]));

  let paymentCount = 0;
  const paidStudentSet = new Set();

  for (const p of candidatePayments) {
    const sid = String(p.studentId);
    let matches = false;

    const enr = enrollmentMap.get(sid);
    if (enr) {
      matches = doesStudentMatchClassPattern(
        { academic: { class: enr.className, section: enr.section } },
        classPattern
      );
    } else if (p.snapshot && p.snapshot.className) {
      matches = doesStudentMatchClassPattern(
        { academic: { class: p.snapshot.className, section: p.snapshot.section || '' } },
        classPattern
      );
    } else if (academicYear === activeYear) {
      const stu = studentMap.get(sid);
      if (stu) matches = doesStudentMatchClassPattern(stu, classPattern);
    }

    if (matches) {
      paymentCount += 1;
      paidStudentSet.add(sid);
    }
  }

  return { paymentCount, paidStudentsCount: paidStudentSet.size };
};

const BREAKDOWN_KEYS = [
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
];

const hasLegacyGlobalClassPatternUniqueIndex = async () => {
  try {
    if (!ClassFee.collection || typeof ClassFee.collection.indexes !== 'function') {
      return false;
    }
    const indexes = await ClassFee.collection.indexes();
    return indexes.some(
      (idx) =>
        idx.unique === true &&
        idx.key &&
        idx.key.classPattern === 1 &&
        Object.keys(idx.key).length === 1
    );
  } catch {
    return false;
  }
};

const doesStudentMatchClassPattern = (student, classPattern) => {
  const pattern = String(classPattern || '').trim().toUpperCase();
  const className = String(student?.academic?.class || '').trim().toUpperCase();
  const section = String(student?.academic?.section || '').trim().toUpperCase();
  if (!className) return false;
  const fullLabel = section ? `${className}-${section}` : className;
  return fullLabel === pattern || className === pattern;
};

const getAllClassFees = async (req, res) => {
  try {
    const requestedYear = req.query.academicYear ? String(req.query.academicYear).trim() : null;
    const filter = {};
    if (requestedYear && requestedYear !== 'all') {
      assertCanonicalAcademicYear(requestedYear, 'academicYear');
      const activeYear = await resolveActiveAcademicYear();
      filter.$or =
        requestedYear === activeYear
          ? [{ academicYear: requestedYear }, { academicYear: { $exists: false } }, { academicYear: null }, { academicYear: '' }]
          : [{ academicYear: requestedYear }];
    }

    const classFees = await ClassFee.find(filter)
      .sort({ academicYear: -1, classPattern: 1 })
      .lean();

    return sendSuccess(res, 200, 'Class fees fetched successfully', classFees);
  } catch (error) {
    return sendError(res, error);
  }
};

const getClassFeeByPattern = async (req, res) => {
  try {
    const { classPattern } = req.params;
    const activeYear = await resolveActiveAcademicYear();
    const targetYear = req.query.academicYear
      ? assertCanonicalAcademicYear(String(req.query.academicYear), 'academicYear')
      : activeYear;

    let classFee = await ClassFee.findOne({ academicYear: targetYear, classPattern }).lean();
    if (!classFee && targetYear === activeYear) {
      // Legacy fallback solely for untagged ClassFee docs during transition
      classFee = await ClassFee.findOne({
        classPattern,
        $or: [{ academicYear: { $exists: false } }, { academicYear: null }, { academicYear: '' }],
      }).lean();
    }

    if (!classFee) {
      const error = new Error('Class fee structure not found');
      error.statusCode = 404;
      throw error;
    }

    return sendSuccess(res, 200, 'Class fee structure fetched successfully', classFee);
  } catch (error) {
    return sendError(res, error);
  }
};

const upsertClassFee = async (req, res) => {
  try {
    const {
      id,
      classPattern,
      totalAmount,
      breakdown,
      academicYear: requestedYear,
      confirmAfterPayments = false,
      confirmedPaymentCount,
      expectedVersion,
      expectedUpdatedAt,
      reason = '',
    } = req.body || {};

    if (!classPattern || totalAmount === undefined) {
      const error = new Error('classPattern and totalAmount are required');
      error.statusCode = 400;
      throw error;
    }

    const normalizedPattern = String(classPattern).trim();
    const cleanReason = String(reason || '').trim().slice(0, 300);
    const activeYear = await resolveActiveAcademicYear();
    let existingById = null;

    if (id !== undefined && id !== null && String(id).trim() !== '') {
      if (!isValidObjectId(String(id))) {
        const error = new Error('Invalid class fee id');
        error.statusCode = 400;
        throw error;
      }
      existingById = await ClassFee.findById(id).lean();
      if (!existingById) {
        const error = new Error('Class fee structure not found');
        error.statusCode = 404;
        throw error;
      }
    }

    const academicYear =
      requestedYear !== undefined && requestedYear !== null && String(requestedYear).trim() !== ''
        ? assertCanonicalAcademicYear(String(requestedYear), 'academicYear')
        : existingById?.academicYear
          ? assertCanonicalAcademicYear(String(existingById.academicYear), 'academicYear')
          : activeYear;

    // Never silently move an existing ClassFee record to another academicYear (even with confirmAfterPayments)
    if (existingById && existingById.academicYear && existingById.academicYear !== academicYear) {
      const error = new Error(
        `Cannot change academicYear of an existing class fee structure from ${existingById.academicYear} to ${academicYear}. Create a new structure for ${academicYear} instead.`
      );
      error.statusCode = 409;
      throw error;
    }

    const normalizedTotalAmount = Number(totalAmount);
    if (!Number.isFinite(normalizedTotalAmount) || normalizedTotalAmount < 0) {
      const error = new Error('totalAmount must be a finite non-negative number');
      error.statusCode = 400;
      throw error;
    }

    // Validate and construct breakdown object (MEDIUM-04: cannot bypass sum check with zeroed heads!)
    const cleanBreakdown = {};
    let breakdownSum = 0;
    const hasBreakdownKeys =
      breakdown && typeof breakdown === 'object' && Object.keys(breakdown).length > 0;

    for (const key of BREAKDOWN_KEYS) {
      const raw = breakdown?.[key];
      const num = raw === undefined || raw === null || raw === '' ? 0 : Number(raw);
      if (!Number.isFinite(num) || num < 0) {
        const error = new Error(`breakdown.${key} must be a finite non-negative number`);
        error.statusCode = 400;
        throw error;
      }
      cleanBreakdown[key] = num;
      breakdownSum += num;
    }

    if (hasBreakdownKeys && breakdownSum !== normalizedTotalAmount) {
      const error = new Error(
        `totalAmount (${normalizedTotalAmount}) must match the sum of breakdown heads (${breakdownSum})`
      );
      error.statusCode = 400;
      throw error;
    }

    // Guard against silently overwriting another year's ClassFee while legacy unique index exists
    const legacyUniqueActive = await hasLegacyGlobalClassPatternUniqueIndex();
    let existingDoc = existingById;
    if (legacyUniqueActive) {
      const existingPattern = await ClassFee.findOne({ classPattern: normalizedPattern }).lean();
      if (existingPattern && existingPattern.academicYear && existingPattern.academicYear !== academicYear) {
        const error = new Error(
          `Cannot create ${academicYear} fee structure for '${normalizedPattern}' while the legacy global classPattern unique index is active (${existingPattern.academicYear} already exists). Complete the Phase 1B index cutover first.`
        );
        error.statusCode = 409;
        throw error;
      }
      if (!existingDoc && existingPattern) existingDoc = existingPattern;
    } else if (!existingDoc) {
      existingDoc = await ClassFee.findOne({ academicYear, classPattern: normalizedPattern }).lean();
    }

    // Optimistic concurrency protection against stale previews / simultaneous Admin edits
    if (existingDoc) {
      const currentVersion = Number(existingDoc.version ?? 0);
      if (expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== '') {
        if (Number(expectedVersion) !== currentVersion) {
          const error = new Error('This class fee structure was modified concurrently; please refresh and retry.');
          error.statusCode = 409;
          throw error;
        }
      }
      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== null && String(expectedUpdatedAt).trim() !== '') {
        const expTime = new Date(expectedUpdatedAt).getTime();
        const actTime = existingDoc.updatedAt ? new Date(existingDoc.updatedAt).getTime() : NaN;
        if (!Number.isFinite(expTime) || (Number.isFinite(actTime) && expTime !== actTime)) {
          const error = new Error('This class fee structure was modified concurrently; please refresh and retry.');
          error.statusCode = 409;
          throw error;
        }
      }
    }

    // Change 3 safeguard: check successful payments for THIS exact (academicYear, classPattern)
    // whenever an existing structure's amount or breakdown is being modified.
    const isModifyingExisting = Boolean(existingDoc);
    const amountOrBreakdownChanged =
      !isModifyingExisting ||
      Number(existingDoc.totalAmount) !== normalizedTotalAmount ||
      JSON.stringify(existingDoc.breakdown || {}) !== JSON.stringify(cleanBreakdown);

    let paymentStats = { paymentCount: 0, paidStudentsCount: 0 };
    if (isModifyingExisting && amountOrBreakdownChanged) {
      paymentStats = await countPaymentsForClassFee(academicYear, activeYear, normalizedPattern);

      if (paymentStats.paymentCount > 0) {
        const isConfirmed = confirmAfterPayments === true;
        if (!isConfirmed) {
          let impactPreview = null;
          try {
            impactPreview = await previewFeeStructureImpact({
              academicYear,
              changeType: 'class_fee',
              classPattern: normalizedPattern,
              totalAmount: normalizedTotalAmount,
            });
          } catch {
            impactPreview = null;
          }
          return res.status(409).json({
            success: false,
            message: `Fee collection has already started for '${normalizedPattern}' (${academicYear}): ${paymentStats.paymentCount} successful payment(s) across ${paymentStats.paidStudentsCount} student(s). Explicit confirmation is required to update this fee structure.`,
            data: {
              requiresConfirmation: true,
              academicYear,
              classPattern: normalizedPattern,
              currentTotalAmount: Number(existingDoc.totalAmount || 0),
              proposedTotalAmount: normalizedTotalAmount,
              paidStudentsCount: paymentStats.paidStudentsCount,
              paymentCount: paymentStats.paymentCount,
              expectedVersion: Number(existingDoc.version ?? 0),
              expectedUpdatedAt: existingDoc.updatedAt || null,
              impactPreview,
            },
          });
        }

        // Recheck stale payment preview count when caller supplies confirmedPaymentCount
        if (
          confirmedPaymentCount !== undefined &&
          confirmedPaymentCount !== null &&
          Number(confirmedPaymentCount) !== paymentStats.paymentCount
        ) {
          const error = new Error(
            `Payment count changed since confirmation preview (expected ${confirmedPaymentCount}, now ${paymentStats.paymentCount}). Please review and confirm again.`
          );
          error.statusCode = 409;
          throw error;
        }
      }
    }

    const now = new Date();
    const auditEntry = {
      action: isModifyingExisting ? 'updated' : 'created',
      academicYear,
      classPattern: normalizedPattern,
      previousTotalAmount: isModifyingExisting ? Number(existingDoc.totalAmount || 0) : null,
      newTotalAmount: normalizedTotalAmount,
      previousBreakdown: isModifyingExisting ? (existingDoc.breakdown || {}) : null,
      newBreakdown: cleanBreakdown,
      paidStudentsCount: paymentStats.paidStudentsCount,
      paymentCount: paymentStats.paymentCount,
      confirmedAfterPayments: Boolean(paymentStats.paymentCount > 0 && confirmAfterPayments === true),
      reason: cleanReason,
      actorId: req.user?._id || null,
      actorName: req.user?.name || '',
      actorRole: String(req.user?.role || '').toLowerCase(),
      at: now,
    };

    const currentVersion = existingDoc ? Number(existingDoc.version ?? 0) : 0;
    let classFee;
    if (existingDoc) {
      const versionFilter =
        currentVersion === 0
          ? { $or: [{ version: 0 }, { version: { $exists: false } }] }
          : { version: currentVersion };
      classFee = await ClassFee.findOneAndUpdate(
        { _id: existingDoc._id, ...versionFilter },
        {
          $set: {
            academicYear,
            classPattern: normalizedPattern,
            totalAmount: normalizedTotalAmount,
            breakdown: cleanBreakdown,
            updatedBy: req.user?._id || null,
          },
          $inc: { version: 1 },
          $push: { auditHistory: auditEntry },
        },
        {
          returnDocument: 'after',
          runValidators: true,
        }
      );
      if (!classFee) {
        const error = new Error('Concurrent modification detected while saving class fee; please refresh and retry.');
        error.statusCode = 409;
        throw error;
      }
    } else {
      const filter = legacyUniqueActive
        ? { classPattern: normalizedPattern }
        : { academicYear, classPattern: normalizedPattern };
      classFee = await ClassFee.findOneAndUpdate(
        filter,
        {
          $set: {
            academicYear,
            classPattern: normalizedPattern,
            totalAmount: normalizedTotalAmount,
            breakdown: cleanBreakdown,
            updatedBy: req.user?._id || null,
          },
          $setOnInsert: { version: 0 },
          $push: { auditHistory: auditEntry },
        },
        {
          returnDocument: 'after',
          upsert: true,
          runValidators: true,
        }
      );
    }

    return sendSuccess(res, isModifyingExisting ? 200 : 201, 'Class fee structure saved successfully', classFee);
  } catch (error) {
    if (error && error.code === 11000) {
      error.statusCode = 409;
      error.message = 'Class fee structure already exists for this class pattern and academic year';
    }
    return sendError(res, error);
  }
};

const deleteClassFee = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      const error = new Error('Invalid class fee id');
      error.statusCode = 400;
      throw error;
    }

    const existing = await ClassFee.findById(id).lean();
    if (!existing) {
      const error = new Error('Class fee structure not found');
      error.statusCode = 404;
      throw error;
    }

    // MEDIUM-04: Scope deletion check strictly to persisted Fee ledgers for THIS exact
    // academicYear (checking both academicYear & obligationAcademicYear) AND students matching
    // THIS classPattern — never blocks unrelated classes, never deletes any Fee/old_dues record.
    if (existing.academicYear) {
      const sessionFees = await Fee.find({
        $or: [
          { academicYear: existing.academicYear },
          { obligationAcademicYear: existing.academicYear },
        ],
      })
        .select('studentId academicYear obligationAcademicYear feeCategory')
        .lean();

      const targetFees = sessionFees.filter(
        (f) => getObligationAcademicYear(f) === existing.academicYear
      );

      if (targetFees.length > 0) {
        const studentIds = [...new Set(targetFees.map((f) => f.studentId))];
        const students = await Student.find({ _id: { $in: studentIds } })
          .select('academic.class academic.section')
          .lean();

        const hasMatchingLedger = students.some((stu) =>
          doesStudentMatchClassPattern(stu, existing.classPattern)
        );
        if (hasMatchingLedger) {
          const error = new Error(
            `Cannot delete class fee structure '${existing.classPattern}' for ${existing.academicYear} because persisted Fee ledgers reference matching students in that session. Update or create a new session's fee structure instead.`
          );
          error.statusCode = 409;
          throw error;
        }
      }
    }

    const classFee = await ClassFee.findByIdAndDelete(id);
    return sendSuccess(res, 200, 'Class fee structure deleted successfully', classFee);
  } catch (error) {
    return sendError(res, error);
  }
};

module.exports = {
  getAllClassFees,
  getClassFeeByPattern,
  upsertClassFee,
  deleteClassFee,
};

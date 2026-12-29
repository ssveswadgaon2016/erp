const mongoose = require('mongoose');
const { Student } = require('../models/Student');
const Assignment = require('../models/Assignment');
const SchoolClass = require('../models/SchoolClass');
const ClassFee = require('../models/ClassFee');
const Fee = require('../models/Fee');
const Payment = require('../models/Payment');
const { DocumentRecord } = require('../models/DocumentRecord');
const Mark = require('../models/Mark');
const TCPrintLog = require('../models/TCPrintLog');
const { TCDuplicateRequest } = require('../models/TCDuplicateRequest');
const {
  isValidObjectId,
  buildStudentFilters,
  buildStudentListOptions,
  normalizeStudentPayload,
} = require('../services/student.service');
const { computeFeeState } = require('../services/fee.service');
const {
  resolveActiveAcademicYear,
  isMatchingLedgerRecord,
  buildClassFeeMap,
  resolveStudentBaseFee,
} = require('../services/feeCalculation.service');
const { assertCanonicalAcademicYear } = require('../utils/academicYear');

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

const { sendSuccess, sendError } = require('../utils/responseHelper');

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

const runInStudentTransaction = async (work) => {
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
        'MongoDB transactions require a replica set or sharded cluster; cannot update special fee and fee ledger safely without transaction support.'
      );
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const parseWholeRupeeCustomFee = (rawValue) => {
  if (rawValue === null || rawValue === undefined || rawValue === '') {
    return null;
  }
  if (typeof rawValue === 'boolean' || typeof rawValue === 'object') {
    throw createHttpError(400, 'customFee must be a non-negative whole rupee integer or null');
  }
  const str = String(rawValue).trim();
  if (str === '') {
    throw createHttpError(400, 'customFee cannot be blank whitespace; pass null to restore standard class fee');
  }
  const num = Number(str);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
    throw createHttpError(400, 'customFee must be a non-negative whole rupee integer');
  }
  return num;
};

/**
 * Atomically reconcile an ALREADY-EXISTING active-session current_year Fee ledger
 * whenever Student.customFee or Student.isRTE changes.
 * Never creates dummy Fee records; never touches old_dues, prior years, or Payments.
 */
const syncExistingCurrentYearFeeLedger = async (studentObj, actorId, session, targetAcademicYear = null) => {
  let activeAcademicYear;
  try {
    activeAcademicYear = await resolveActiveAcademicYear(session);
  } catch {
    return null;
  }

  const effectiveYear = targetAcademicYear || activeAcademicYear;
  const fees = await Fee.find({ studentId: studentObj._id }).session(session).lean();
  const targetFee = fees.find((f) =>
    isMatchingLedgerRecord(f, effectiveYear, activeAcademicYear, 'current_year')
  );
  if (!targetFee) {
    return null;
  }

  const StudentEnrollment = getStudentEnrollmentModel();
  const [classFees, enrollment] = await Promise.all([
    ClassFee.find().session(session).lean(),
    StudentEnrollment && typeof StudentEnrollment.findOne === 'function'
      ? StudentEnrollment.findOne({ studentId: studentObj._id, academicYear: effectiveYear }).session(session).lean()
      : null,
  ]);
  const promotedIntoTargetYear = Boolean(
    enrollment && enrollment.promotedFromYear && String(enrollment.promotedFromYear).trim() !== ''
  );
  const classFeeMap = buildClassFeeMap(classFees, effectiveYear, activeAcademicYear);
  const { baseFee } = resolveStudentBaseFee(studentObj, classFeeMap, {
    targetAcademicYear: effectiveYear,
    activeAcademicYear,
    promotedIntoTargetYear,
    enrollment,
  });

  const discountTotal = Math.max(0, Number(targetFee.discountTotal || 0));
  const lateFeeTotal = Math.max(0, Number(targetFee.lateFeeTotal || 0));
  const paidAmount = Math.max(0, Number(targetFee.paidAmount || 0));
  const nextTotalAmount = Math.max(0, baseFee + lateFeeTotal - discountTotal);
  const nextState = computeFeeState(nextTotalAmount, paidAmount);
  const nextCredit = Math.max(0, paidAmount - nextTotalAmount);

  const expectedVersion = Number(targetFee.version ?? 0);
  const versionFilter =
    expectedVersion === 0
      ? { $or: [{ version: 0 }, { version: { $exists: false } }] }
      : { version: expectedVersion };

  const updateRes = await Fee.updateOne(
    { _id: targetFee._id, ...versionFilter },
    {
      $set: {
        baseFee,
        totalAmount: nextTotalAmount,
        dueAmount: nextState.dueAmount,
        overpaidCredit: nextCredit,
        status: nextState.status,
        updatedBy: actorId || null,
      },
      $inc: { version: 1 },
    },
    { session }
  );

  if (!updateRes || updateRes.matchedCount !== 1) {
    throw createHttpError(409, 'Concurrent payment or fee ledger update detected; please refresh and retry.');
  }

  return {
    syncedFeeId: targetFee._id,
    previousFeeTotal: Number(targetFee.totalAmount || 0),
    newFeeTotal: nextTotalAmount,
    dueAmount: nextState.dueAmount,
    overpaidCredit: nextCredit,
    status: nextState.status,
  };
};

/**
 * Derive exact class/section conditions strictly from authoritative Assignment records
 * (never from stale User.assignedClasses).
 */
const resolveTeacherAllowedStudentConditions = async (teacherId) => {
  const assignments = await Assignment.find({ teacherId }).select('classId sections').lean();
  if (!assignments.length) return [];

  const classIds = [...new Set(assignments.map((a) => String(a.classId)).filter(Boolean))];
  const classes = await SchoolClass.find({ _id: { $in: classIds } }).select('name sections').lean();
  const classById = new Map(classes.map((c) => [String(c._id), c]));

  const seen = new Set();
  const conditions = [];

  for (const assignment of assignments) {
    const schoolClass = classById.get(String(assignment.classId));
    if (!schoolClass || !schoolClass.name) continue;

    const configuredSections = Array.isArray(schoolClass.sections)
      ? schoolClass.sections.map((s) => String(s || '').trim()).filter(Boolean)
      : [];

    if (configuredSections.length === 0) {
      const key = `${schoolClass.name}||`;
      if (!seen.has(key)) {
        seen.add(key);
        conditions.push({ 'academic.class': schoolClass.name, 'academic.section': '' });
      }
      continue;
    }

    const assignedSections = Array.isArray(assignment.sections)
      ? assignment.sections.map((s) => String(s || '').trim()).filter(Boolean)
      : [];

    for (const sec of assignedSections) {
      if (!configuredSections.includes(sec)) continue;
      const key = `${schoolClass.name}||${sec}`;
      if (!seen.has(key)) {
        seen.add(key);
        conditions.push({ 'academic.class': schoolClass.name, 'academic.section': sec });
      }
    }
  }

  return conditions;
};

const studentMatchesConditions = (student, conditions) => {
  const stuClass = String(student?.academic?.class || '').trim();
  const stuSection = String(student?.academic?.section || '').trim();
  return conditions.some(
    (cond) =>
      String(cond['academic.class'] || '').trim() === stuClass &&
      String(cond['academic.section'] || '').trim() === stuSection
  );
};

const resolveStudentQuery = (identifier) => {
  return isValidObjectId(identifier)
    ? { _id: identifier }
    : { studentId: identifier };
};

const getStudentOrThrow = async (identifier) => {
  const student = await Student.findOne(resolveStudentQuery(identifier));

  if (!student) {
    const error = new Error('Student not found');
    error.statusCode = 404;
    throw error;
  }

  return student;
};

const createStudent = async (req, res) => {
  try {
    const payload = normalizeStudentPayload(req.body, false);
    
    if (req.body.isTcIssued) {
      payload.status = 'inactive';
      payload.tcCertificate = {
        downloadCount: 1,
        firstDownloadedAt: new Date(),
        lastDownloadedAt: new Date(),
      };
    }

    console.log('--- CREATE STUDENT PAYLOAD ---', payload);
    const student = await Student.create(payload);
    console.log('--- CREATED STUDENT ---', student);

    return sendSuccess(res, 201, 'Student created successfully', student);
  } catch (error) {
    if (error.code === 11000) {
      error.statusCode = 409;
      const keys = Object.keys(error.keyPattern || {});
      const keyPattern = keys[0];
      
      if (keyPattern === 'studentId') {
        error.message = 'Duplicate studentId detected. Please retry.';
      } else if (keyPattern === 'prnNumber') {
        error.message = `PRN Number is already in use.`;
      } else {
        error.message = `Duplicate record detected for field(s): ${keys.join(', ')}. Value: ${JSON.stringify(error.keyValue || {})}`;
      }
    }

    return sendError(res, error);
  }
};

const getAllStudents = async (req, res) => {
  try {
    const filters = buildStudentFilters(req.query);

    if (req.user && req.user.role === 'teacher') {
      const allowedConditions = await resolveTeacherAllowedStudentConditions(req.user._id);

      if (allowedConditions.length === 0) {
        return sendSuccess(res, 200, 'Students fetched successfully', {
          students: [],
          pagination: { page: 1, limit: 10, total: 0, totalPages: 0 },
        });
      }

      if (filters.$and) {
        filters.$and.push({ $or: allowedConditions });
      } else {
        filters.$and = [{ $or: allowedConditions }];
      }

      delete filters['academic.class'];
      delete filters['academic.section'];
      if (req.query.class) filters['academic.class'] = req.query.class.trim();
      if (req.query.section) filters['academic.section'] = req.query.section.trim();

      filters.status = 'active';
    }

    const options = buildStudentListOptions(req.query);
    const includePhoto = req.query.includePhoto === 'true';

    const studentQuery = Student.find(filters)
      .sort(options.sort)
      .skip(options.skip)
      .limit(options.limit);

    if (!includePhoto) {
      studentQuery.select('-passportPhoto');
    }

    const [students, total] = await Promise.all([
      studentQuery.lean(),
      Student.countDocuments(filters),
    ]);

    return sendSuccess(res, 200, 'Students fetched successfully', {
      students,
      pagination: {
        page: options.page,
        limit: options.limit,
        total,
        totalPages: Math.ceil(total / options.limit),
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

const getStudentById = async (req, res) => {
  try {
    const { id } = req.params;

    const student = await Student.findOne(resolveStudentQuery(id)).lean();

    if (!student) {
      const error = new Error('Student not found');
      error.statusCode = 404;
      throw error;
    }

    if (req.user && String(req.user.role || '').trim().toLowerCase() === 'teacher') {
      const isActive = String(student.status || '').trim().toLowerCase() === 'active';
      const allowedConditions = await resolveTeacherAllowedStudentConditions(req.user._id);
      if (!isActive || !studentMatchesConditions(student, allowedConditions)) {
        const error = new Error('You do not have permission to access this student');
        error.statusCode = 403;
        throw error;
      }
    }

    return sendSuccess(res, 200, 'Student fetched successfully', student);
  } catch (error) {
    return sendError(res, error);
  }
};

const updateStudent = async (req, res) => {
  try {
    const { id } = req.params;
    const student = await getStudentOrThrow(id);

    const updates = normalizeStudentPayload(req.body, true);

    // SF-03: Only Admin may toggle RTE concession status on an existing student (100% fee exemption).
    const rteChanged =
      updates.isRTE !== undefined && Boolean(updates.isRTE) !== Boolean(student.isRTE);
    if (rteChanged && String(req.user?.role || '').trim().toLowerCase() !== 'admin') {
      throw createHttpError(403, 'Only administrators may modify RTE concession status on an existing student.');
    }

    // Merge partial nested updates safely.
    if (updates.parent) {
      updates.parent = {
        fatherName: updates.parent.fatherName ?? student.parent.fatherName,
        motherName: updates.parent.motherName ?? student.parent.motherName,
        parentContact: updates.parent.parentContact ?? student.parent.parentContact,
      };
    }

    if (updates.academic) {
      updates.academic = {
        class: updates.academic.class ?? student.academic.class,
        section: updates.academic.section ?? student.academic.section,
        rollNumber: updates.academic.rollNumber !== undefined
          ? updates.academic.rollNumber
          : student.academic.rollNumber,
        admissionDate: updates.academic.admissionDate ?? student.academic.admissionDate,
      };
    }

    let updatedStudent;
    if (rteChanged) {
      updatedStudent = await runInStudentTransaction(async (session) => {
        const saved = await Student.findByIdAndUpdate(student._id, updates, {
          new: true,
          runValidators: true,
          session,
        });
        if (!saved) throw createHttpError(404, 'Student not found');
        await syncExistingCurrentYearFeeLedger(
          saved.toObject ? saved.toObject() : saved,
          req.user?._id || null,
          session
        );
        return saved;
      });
    } else {
      updatedStudent = await Student.findByIdAndUpdate(student._id, updates, {
        new: true,
        runValidators: true,
      });
    }

    return sendSuccess(res, 200, 'Student updated successfully', updatedStudent);
  } catch (error) {
    return sendError(res, error);
  }
};

const deleteStudent = async (req, res) => {
  try {
    const { id } = req.params;

    const student = await Student.findOne(resolveStudentQuery(id)).select('_id studentId name status').lean();

    if (!student) {
      const error = new Error('Student not found');
      error.statusCode = 404;
      throw error;
    }

    const [
      hasFee,
      hasPayment,
      hasDocument,
      hasMark,
      hasTcLog,
      hasTcDupRequest,
    ] = await Promise.all([
      Fee.exists({ studentId: student._id }),
      Payment.exists({ studentId: student._id }),
      DocumentRecord.exists({ studentId: student._id }),
      Mark.exists({ studentId: student._id }),
      TCPrintLog.exists({ studentId: student._id }),
      TCDuplicateRequest.exists({ studentId: student._id }),
    ]);

    const linkedRecords = [];
    if (hasFee) linkedRecords.push('fee ledger');
    if (hasPayment) linkedRecords.push('payments');
    if (hasDocument) linkedRecords.push('documents');
    if (hasMark) linkedRecords.push('marks');
    if (hasTcLog || hasTcDupRequest) linkedRecords.push('TC records');

    if (linkedRecords.length > 0) {
      const error = new Error(
        `Cannot permanently delete student because historical records exist (${linkedRecords.join(', ')}). Mark the student as Inactive instead to preserve records.`
      );
      error.statusCode = 409;
      throw error;
    }

    const deletedStudent = await Student.findByIdAndDelete(student._id);

    return sendSuccess(res, 200, 'Student deleted permanently', deletedStudent);
  } catch (error) {
    return sendError(res, error);
  }
};

const updateSpecialFee = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      customFee,
      customFeeReason = '',
      academicYear: rawAcademicYear,
      scope: requestedScope,
      expectedCustomFee,
      expectedUpdatedAt,
    } = req.body || {};

    const hasAcademicYear =
      rawAcademicYear !== undefined && rawAcademicYear !== null && String(rawAcademicYear).trim() !== '';
    const isYearScoped = hasAcademicYear || String(requestedScope || '').trim().toLowerCase() === 'year';
    const targetAcademicYear = hasAcademicYear
      ? assertCanonicalAcademicYear(String(rawAcademicYear), 'academicYear')
      : null;

    if (isYearScoped && !targetAcademicYear) {
      throw createHttpError(400, 'academicYear (YYYY-YYYY) is required for year-scoped special fee overrides');
    }

    const finalCustomFee = parseWholeRupeeCustomFee(customFee);
    if (typeof customFeeReason === 'object' || typeof customFeeReason === 'boolean') {
      throw createHttpError(400, 'customFeeReason must be a string');
    }
    const cleanReason = String(customFeeReason || '').trim().slice(0, 300);

    if (finalCustomFee !== null && !cleanReason) {
      throw createHttpError(400, 'customFeeReason is required when assigning or updating a custom fee');
    }

    const outcome = await runInStudentTransaction(async (session) => {
      const student = await Student.findOne(resolveStudentQuery(id)).session(session);
      if (!student) {
        throw createHttpError(404, 'Student not found');
      }

      if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== null && String(expectedUpdatedAt).trim() !== '') {
        const expectedTime = new Date(expectedUpdatedAt).getTime();
        const actualTime = student.updatedAt ? new Date(student.updatedAt).getTime() : NaN;
        if (!Number.isFinite(expectedTime) || (Number.isFinite(actualTime) && expectedTime !== actualTime)) {
          throw createHttpError(409, 'This student record was modified concurrently by another user; please refresh and retry.');
        }
      }

      const now = new Date();
      let prevCustomFee = null;
      let prevReason = '';
      let action = 'assigned';

      if (isYearScoped) {
        if (!Array.isArray(student.customFeeOverrides)) {
          student.customFeeOverrides = [];
        }
        const existingIdx = student.customFeeOverrides.findIndex(
          (o) => o && String(o.academicYear || '').trim() === targetAcademicYear
        );
        const existingEntry = existingIdx !== -1 ? student.customFeeOverrides[existingIdx] : null;
        prevCustomFee =
          existingEntry && existingEntry.customFee !== null && existingEntry.customFee !== undefined
            ? Number(existingEntry.customFee)
            : null;
        prevReason = existingEntry ? String(existingEntry.reason || '') : '';

        if (expectedCustomFee !== undefined) {
          const expNorm = expectedCustomFee === null || expectedCustomFee === '' ? null : Number(expectedCustomFee);
          if (expNorm !== prevCustomFee) {
            throw createHttpError(409, `Student customFee for ${targetAcademicYear} changed concurrently; please refresh and retry.`);
          }
        }

        action =
          finalCustomFee === null
            ? 'removed'
            : existingEntry && prevCustomFee !== null
              ? 'updated'
              : 'assigned';

        const newEntry = {
          academicYear: targetAcademicYear,
          customFee: finalCustomFee,
          reason: finalCustomFee !== null ? cleanReason : (cleanReason || `Disabled override for ${targetAcademicYear}`),
          updatedBy: req.user?._id || null,
          updatedAt: now,
        };
        if (existingIdx !== -1) {
          student.customFeeOverrides[existingIdx] = newEntry;
        } else {
          student.customFeeOverrides.push(newEntry);
        }
      } else {
        prevCustomFee =
          student.customFee === undefined || student.customFee === null ? null : Number(student.customFee);
        if (expectedCustomFee !== undefined) {
          const expNorm = expectedCustomFee === null || expectedCustomFee === '' ? null : Number(expectedCustomFee);
          if (expNorm !== prevCustomFee) {
            throw createHttpError(409, 'Student customFee changed concurrently; please refresh and retry.');
          }
        }
        prevReason = String(student.customFeeReason || '');
        action =
          finalCustomFee === null
            ? 'removed'
            : prevCustomFee === null
              ? 'assigned'
              : 'updated';

        student.customFee = finalCustomFee;
        student.customFeeReason = finalCustomFee !== null ? cleanReason : '';
      }

      const finalReason =
        finalCustomFee !== null ? cleanReason : (cleanReason || 'Restored standard class fee');
      student.customFeeUpdatedBy = req.user?._id || null;
      student.customFeeUpdatedAt = now;

      const studentSnapshotObj = {
        ...(student.toObject ? student.toObject() : student),
        _id: student._id,
        customFee: student.customFee,
        customFeeOverrides: student.customFeeOverrides,
        isRTE: Boolean(student.isRTE),
        academic: student.academic,
      };
      const syncedFee = await syncExistingCurrentYearFeeLedger(
        studentSnapshotObj,
        req.user?._id || null,
        session,
        targetAcademicYear
      );

      if (!Array.isArray(student.customFeeAuditHistory)) {
        student.customFeeAuditHistory = [];
      }
      student.customFeeAuditHistory.push({
        action,
        scope: isYearScoped ? 'year' : 'legacy_global',
        academicYear: targetAcademicYear || '',
        previousCustomFee: prevCustomFee,
        newCustomFee: finalCustomFee,
        previousReason: prevReason,
        newReason: finalReason,
        syncedFeeId: syncedFee ? syncedFee.syncedFeeId : null,
        previousFeeTotal: syncedFee ? syncedFee.previousFeeTotal : null,
        newFeeTotal: syncedFee ? syncedFee.newFeeTotal : null,
        overpaidCredit: syncedFee ? syncedFee.overpaidCredit : 0,
        actorId: req.user?._id || null,
        actorName: req.user?.name || '',
        actorRole: String(req.user?.role || '').toLowerCase(),
        at: now,
      });

      await student.save({ session });

      const warning =
        Boolean(student.isRTE) && finalCustomFee !== null
          ? 'Student is flagged as RTE; effective payable fee remains Rs. 0 while isRTE is true.'
          : null;

      return { student, syncedFee, warning };
    });

    const data = outcome.student.toObject ? outcome.student.toObject() : outcome.student;
    if (outcome.syncedFee) {
      data.syncedFee = outcome.syncedFee;
    }
    if (outcome.warning) {
      data.warning = outcome.warning;
    }

    return sendSuccess(
      res,
      200,
      outcome.warning ? `Special fee updated (${outcome.warning})` : 'Special fee updated successfully',
      data
    );
  } catch (error) {
    return sendError(res, error);
  }
};

module.exports = {
  createStudent,
  getAllStudents,
  getStudentById,
  updateStudent,
  deleteStudent,
  updateSpecialFee,
};
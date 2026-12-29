const mongoose = require('mongoose');
const { Student } = require('../models/Student');
const SchoolClass = require('../models/SchoolClass');
const { StudentEnrollment } = require('../models/StudentEnrollment');
const { PromotionBatch, PROMOTION_ACTIONS } = require('../models/PromotionBatch');
const { sendSuccess, sendError, isValidObjectId } = require('../services/fee.service');
const { calculateSchoolFeeSnapshot } = require('../services/feeCalculation.service');
const {
  assertCanonicalAcademicYear,
  compareAcademicYears,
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
        'MongoDB transactions require a replica set or sharded cluster; cannot commit promotions safely without transaction support.'
      );
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const EARLY_SEQUENCE = ['playgroup', 'pg', 'nursery', 'lkg', 'ukg', 'jr kg', 'sr kg'];

const getClassRank = (name) => {
  const norm = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const earlyIdx = EARLY_SEQUENCE.indexOf(norm);
  if (earlyIdx !== -1) {
    // Normalize jr kg/lkg & sr kg/ukg pairs cleanly
    if (norm === 'pg') return -4;
    if (norm === 'playgroup') return -4;
    if (norm === 'nursery') return -3;
    if (norm === 'lkg' || norm === 'jr kg') return -2;
    if (norm === 'ukg' || norm === 'sr kg') return -1;
  }
  const labeledMatch = norm.match(/(?:class|grade|std|standard)\s*(\d{1,2})(?:st|nd|rd|th)?\b/);
  if (labeledMatch) {
    const n = Number(labeledMatch[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 12) return n;
  }
  const numMatch = norm.match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/);
  if (numMatch) {
    const n = Number(numMatch[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 12) return n;
  }
  return null;
};

const suggestNextClass = (sourceClassName, allClasses = []) => {
  const srcRank = getClassRank(sourceClassName);
  if (srcRank === null) return null;

  const ranked = allClasses
    .map((cls) => ({ cls, rank: getClassRank(cls.name) }))
    .filter((item) => item.rank !== null && item.rank > srcRank)
    .sort((a, b) => a.rank - b.rank);

  if (ranked.length === 0) return null;
  return ranked[0].cls;
};

const validateSectionForClass = (schoolClass, sectionInput) => {
  const section = String(sectionInput ?? '').trim();
  const configuredSections = Array.isArray(schoolClass?.sections)
    ? schoolClass.sections.map((s) => String(s).trim()).filter(Boolean)
    : [];

  if (configuredSections.length > 0) {
    if (!section || !configuredSections.includes(section)) {
      return {
        ok: false,
        message: `Destination section '${section || '(empty)'}' does not exist in class '${schoolClass.name}'. Valid sections: ${configuredSections.join(', ')}.`,
      };
    }
    return { ok: true, section };
  }

  if (section !== '') {
    return {
      ok: false,
      message: `Destination class '${schoolClass.name}' has no sections; section must be empty.`,
    };
  }
  return { ok: true, section: '' };
};

const normalizeOptionalRollNumber = (val) => {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const num = Number(val);
  if (!Number.isInteger(num) || num < 1) {
    throw createHttpError(400, 'Roll number must be a positive integer when provided');
  }
  return num;
};

const getPromotionCandidates = async (req, res) => {
  try {
    const fromAcademicYear = assertCanonicalAcademicYear(
      String(req.query.fromAcademicYear || ''),
      'fromAcademicYear'
    );
    const toAcademicYear = assertCanonicalAcademicYear(
      String(req.query.toAcademicYear || ''),
      'toAcademicYear'
    );
    if (compareAcademicYears(toAcademicYear, fromAcademicYear) <= 0) {
      throw createHttpError(400, 'toAcademicYear must be strictly after fromAcademicYear');
    }

    const className = String(req.query.className || '').trim();
    const section = String(req.query.section ?? '').trim();
    if (!className) {
      throw createHttpError(400, 'className is required');
    }

    const allClasses = await SchoolClass.find({}).sort({ name: 1 }).lean();
    const sourceClass = allClasses.find((c) => c.name === className);
    if (!sourceClass) {
      throw createHttpError(404, `Class '${className}' not found`);
    }

    const studentFilter = { status: 'active', 'academic.class': className };
    if (section) studentFilter['academic.section'] = section;

    const students = await Student.find(studentFilter)
      .select('studentId name surname generalRegisterNumber academic status isRTE customFee customFeeReason customFeeOverrides')
      .sort({ 'academic.rollNumber': 1, name: 1 })
      .lean();

    const studentIds = students.map((s) => s._id);
    const [existingTargetEnrollments, feeSnapshot] = await Promise.all([
      studentIds.length > 0
        ? StudentEnrollment.find({ studentId: { $in: studentIds }, academicYear: toAcademicYear }).lean()
        : [],
      studentIds.length > 0
        ? calculateSchoolFeeSnapshot({
            academicYear: fromAcademicYear,
            status: 'active',
            studentIds,
          }).catch(() => ({ records: [] }))
        : { records: [] },
    ]);

    const enrolledSet = new Set(existingTargetEnrollments.map((e) => String(e.studentId)));
    const pendingByStudent = new Map(
      (feeSnapshot.records || []).map((r) => [String(r.studentMongoId), r.pendingAmount])
    );

    const suggestedClass = suggestNextClass(className, allClasses);

    const candidates = students.map((s) => {
      const yearOverride = Array.isArray(s.customFeeOverrides)
        ? s.customFeeOverrides.find(
            (o) => o && o.academicYear === fromAcademicYear && o.customFee !== null && o.customFee !== undefined
          )
        : null;
      const hasLegacyCustom = s.customFee !== null && s.customFee !== undefined;
      const hasPriorCustomFee = Boolean(yearOverride || hasLegacyCustom);
      return {
        studentId: s._id,
        studentCode: s.studentId,
        name: [s.name, s.surname].filter(Boolean).join(' ').trim(),
        grNo: s.generalRegisterNumber || '',
        fromClassName: s.academic?.class || '',
        fromSection: s.academic?.section || '',
        fromRollNumber: s.academic?.rollNumber ?? null,
        alreadyProcessed: enrolledSet.has(String(s._id)),
        pendingCurrentFee: pendingByStudent.get(String(s._id)) || 0,
        hasPriorCustomFee,
        priorCustomFeeNote: hasPriorCustomFee
          ? `Prior override (${yearOverride ? yearOverride.customFee : s.customFee}) will NOT carry forward to ${toAcademicYear}`
          : '',
        suggestedAction: suggestedClass ? 'promote' : 'graduated',
        suggestedToClassId: suggestedClass ? suggestedClass._id : null,
        suggestedToClassName: suggestedClass ? suggestedClass.name : '',
        suggestedSections: suggestedClass ? suggestedClass.sections || [] : [],
      };
    });

    return sendSuccess(res, 200, 'Promotion candidates fetched', {
      fromAcademicYear,
      toAcademicYear,
      sourceClass,
      suggestedNextClass: suggestedClass
        ? { _id: suggestedClass._id, name: suggestedClass.name, sections: suggestedClass.sections || [] }
        : null,
      allClasses: allClasses.map((c) => ({ _id: c._id, name: c.name, sections: c.sections || [] })),
      candidates,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

const evaluatePromotionItems = async ({
  fromAcademicYear,
  toAcademicYear,
  items,
  session = null,
}) => {
  if (!Array.isArray(items) || items.length === 0) {
    throw createHttpError(400, 'At least one student entry is required');
  }

  const seenStudentIds = new Set();
  for (const item of items) {
    if (!item || !isValidObjectId(String(item.studentId || ''))) {
      throw createHttpError(400, 'Every promotion entry must include a valid studentId');
    }
    const sid = String(item.studentId);
    if (seenStudentIds.has(sid)) {
      throw createHttpError(400, `Duplicate studentId ${sid} in promotion request`);
    }
    seenStudentIds.add(sid);
  }

  const studentQuery = Student.find({ _id: { $in: Array.from(seenStudentIds) } }).select(
    'studentId name surname academic status customFee customFeeReason customFeeOverrides'
  );
  const classQuery = SchoolClass.find({});
  const targetEnrollQuery = StudentEnrollment.find({
    studentId: { $in: Array.from(seenStudentIds) },
    academicYear: toAcademicYear,
  });

  if (session) {
    studentQuery.session(session);
    classQuery.session(session);
    targetEnrollQuery.session(session);
  }

  const [students, allClasses, existingTargets] = await Promise.all([
    studentQuery.lean(),
    classQuery.lean(),
    targetEnrollQuery.lean(),
  ]);

  const studentMap = new Map(students.map((s) => [String(s._id), s]));
  const classByName = new Map(allClasses.map((c) => [c.name, c]));
  const classById = new Map(allClasses.map((c) => [String(c._id), c]));
  const alreadyEnrolledSet = new Set(existingTargets.map((e) => String(e.studentId)));

  const results = [];
  const blockers = [];
  const counts = { promoted: 0, retained: 0, left: 0, graduated: 0 };

  for (const raw of items) {
    const sid = String(raw.studentId);
    const stu = studentMap.get(sid);
    const action = String(raw.action || '').trim().toLowerCase();
    const remarks = String(raw.remarks || '').trim();
    const rowErrors = [];

    if (!stu) {
      rowErrors.push('Student not found');
    } else if (String(stu.status || '').trim().toLowerCase() !== 'active') {
      rowErrors.push(`Student is not active (${stu.status})`);
    }

    if (!PROMOTION_ACTIONS.includes(action)) {
      rowErrors.push(`Invalid action '${action}'. Allowed: ${PROMOTION_ACTIONS.join(', ')}`);
    }

    if (alreadyEnrolledSet.has(sid)) {
      rowErrors.push(`Student already has an enrollment record for ${toAcademicYear} (duplicate promotion blocked)`);
    }

    let destClass = null;
    let destSection = '';
    const toRollNumber = normalizeOptionalRollNumber(raw.toRollNumber);

    if (action === 'promote' || action === 'retain') {
      if (action === 'retain') {
        destClass = classByName.get(stu?.academic?.class || '') || null;
      } else {
        destClass = raw.toClassId
          ? classById.get(String(raw.toClassId))
          : classByName.get(String(raw.toClassName || '').trim());
      }

      if (!destClass) {
        rowErrors.push(`Destination class '${raw.toClassName || raw.toClassId || stu?.academic?.class || ''}' not found`);
      } else {
        const secCheck = validateSectionForClass(
          destClass,
          raw.toSection !== undefined ? raw.toSection : stu?.academic?.section || ''
        );
        if (!secCheck.ok) rowErrors.push(secCheck.message);
        else destSection = secCheck.section;
      }
    }

    if (rowErrors.length > 0) {
      blockers.push({ studentId: sid, studentCode: stu?.studentId || '', errors: rowErrors });
    } else {
      if (action === 'promote') counts.promoted += 1;
      else if (action === 'retain') counts.retained += 1;
      else if (action === 'left') counts.left += 1;
      else if (action === 'graduated') counts.graduated += 1;
    }

    results.push({
      studentId: sid,
      studentCode: stu?.studentId || '',
      studentName: stu ? [stu.name, stu.surname].filter(Boolean).join(' ').trim() : '',
      action,
      fromClassName: stu?.academic?.class || '',
      fromSection: stu?.academic?.section || '',
      fromRollNumber: stu?.academic?.rollNumber ?? null,
      toClassId: destClass ? destClass._id : null,
      toClassName: destClass ? destClass.name : '',
      toSection: destSection,
      toRollNumber,
      remarks,
      errors: rowErrors,
    });
  }

  return { results, blockers, counts, fromAcademicYear, toAcademicYear };
};

const previewPromotions = async (req, res) => {
  try {
    const fromAcademicYear = assertCanonicalAcademicYear(
      String(req.body?.fromAcademicYear || ''),
      'fromAcademicYear'
    );
    const toAcademicYear = assertCanonicalAcademicYear(
      String(req.body?.toAcademicYear || ''),
      'toAcademicYear'
    );
    if (compareAcademicYears(toAcademicYear, fromAcademicYear) <= 0) {
      throw createHttpError(400, 'toAcademicYear must be strictly after fromAcademicYear');
    }

    const evaluation = await evaluatePromotionItems({
      fromAcademicYear,
      toAcademicYear,
      items: req.body?.entries || [],
    });

    return sendSuccess(res, 200, 'Promotion preview generated', {
      ...evaluation,
      canCommit: evaluation.blockers.length === 0,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

const commitPromotions = async (req, res) => {
  try {
    const fromAcademicYear = assertCanonicalAcademicYear(
      String(req.body?.fromAcademicYear || ''),
      'fromAcademicYear'
    );
    const toAcademicYear = assertCanonicalAcademicYear(
      String(req.body?.toAcademicYear || ''),
      'toAcademicYear'
    );
    if (compareAcademicYears(toAcademicYear, fromAcademicYear) <= 0) {
      throw createHttpError(400, 'toAcademicYear must be strictly after fromAcademicYear');
    }

    const sourceClassName = String(req.body?.sourceClassName || '').trim();
    const sourceSection = String(req.body?.sourceSection ?? '').trim();
    const batchRemarks = String(req.body?.remarks || '').trim();

    if (!sourceClassName) {
      throw createHttpError(400, 'sourceClassName is required');
    }

    const batch = await runInTransaction(async (session) => {
      const evaluation = await evaluatePromotionItems({
        fromAcademicYear,
        toAcademicYear,
        items: req.body?.entries || [],
        session,
      });

      if (evaluation.blockers.length > 0) {
        const firstMsg = evaluation.blockers[0].errors[0] || 'Validation failed';
        throw createHttpError(
          409,
          `Cannot commit promotion batch (${evaluation.blockers.length} blocked student(s)): ${firstMsg}`
        );
      }

      const sourceClass = await SchoolClass.findOne({ name: sourceClassName }).session(session).lean();

      const batchDoc = (
        await PromotionBatch.create(
          [
            {
              fromAcademicYear,
              toAcademicYear,
              sourceClassId: sourceClass ? sourceClass._id : null,
              sourceClassName,
              sourceSection,
              status: 'committed',
              counts: evaluation.counts,
              entries: evaluation.results.map((r) => ({
                studentId: r.studentId,
                studentCode: r.studentCode,
                studentName: r.studentName,
                action: r.action,
                fromClassName: r.fromClassName,
                fromSection: r.fromSection,
                fromRollNumber: r.fromRollNumber,
                toClassId: r.toClassId,
                toClassName: r.toClassName,
                toSection: r.toSection,
                toRollNumber: r.toRollNumber,
                remarks: r.remarks,
                correctionHistory: [],
              })),
              remarks: batchRemarks,
              createdBy: req.user?._id || null,
            },
          ],
          { session }
        )
      )[0];

      for (const r of evaluation.results) {
        const sourceStatus =
          r.action === 'promote'
            ? 'promoted'
            : r.action === 'retain'
              ? 'retained'
              : r.action === 'left'
                ? 'left'
                : 'graduated';

        // Preserve historical source-year enrollment snapshot (upsert only if absent)
        await StudentEnrollment.updateOne(
          { studentId: r.studentId, academicYear: fromAcademicYear },
          {
            $setOnInsert: {
              studentId: r.studentId,
              academicYear: fromAcademicYear,
              classId: sourceClass ? sourceClass._id : null,
              className: r.fromClassName,
              section: r.fromSection,
              rollNumber: r.fromRollNumber,
              recordedBy: req.user?._id || null,
            },
            $set: {
              status: sourceStatus,
              promotedToYear: toAcademicYear,
              promotionBatchId: batchDoc._id,
              remarks: r.remarks,
            },
          },
          { upsert: true, session }
        );

        if (r.action === 'promote' || r.action === 'retain') {
          await StudentEnrollment.create(
            [
              {
                studentId: r.studentId,
                academicYear: toAcademicYear,
                classId: r.toClassId,
                className: r.toClassName,
                section: r.toSection,
                rollNumber: r.toRollNumber,
                status: 'enrolled',
                promotedFromYear: fromAcademicYear,
                promotionBatchId: batchDoc._id,
                remarks: r.remarks,
                recordedBy: req.user?._id || null,
              },
            ],
            { session }
          );

          const stuUpdate = {
            'academic.class': r.toClassName,
            'academic.section': r.toSection,
          };
          if (r.toRollNumber !== null) {
            stuUpdate['academic.rollNumber'] = r.toRollNumber;
          }
          await Student.updateOne({ _id: r.studentId }, { $set: stuUpdate }, { session });
        } else {
          // left or graduated -> archive cleanly without deleting any financial/academic history!
          await Student.updateOne({ _id: r.studentId }, { $set: { status: 'inactive' } }, { session });
        }
      }

      return batchDoc;
    });

    return sendSuccess(res, 201, 'Promotion batch committed successfully', batch);
  } catch (error) {
    if (error && error.code === 11000) {
      return sendError(
        res,
        createHttpError(409, 'Duplicate promotion detected: one or more students are already enrolled in the destination academic year.')
      );
    }
    return sendError(res, error);
  }
};

const getPromotionHistory = async (req, res) => {
  try {
    const filter = {};
    if (req.query.fromAcademicYear) filter.fromAcademicYear = String(req.query.fromAcademicYear).trim();
    if (req.query.toAcademicYear) filter.toAcademicYear = String(req.query.toAcademicYear).trim();
    if (req.query.className) filter.sourceClassName = String(req.query.className).trim();

    const batches = await PromotionBatch.find(filter)
      .populate('createdBy', 'name email role')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    return sendSuccess(res, 200, 'Promotion history fetched', batches);
  } catch (error) {
    return sendError(res, error);
  }
};

const correctPromotionEntry = async (req, res) => {
  try {
    const { batchId, studentId } = req.params;
    const { action, toClassId, toClassName, toSection, toRollNumber, reason = '' } = req.body || {};

    if (!isValidObjectId(batchId) || !isValidObjectId(studentId)) {
      throw createHttpError(400, 'Invalid batchId or studentId');
    }

    const cleanReason = String(reason || '').trim();
    if (!cleanReason) {
      throw createHttpError(400, 'A non-empty reason is required for promotion correction');
    }

    const newAction = String(action || '').trim().toLowerCase();
    if (!PROMOTION_ACTIONS.includes(newAction)) {
      throw createHttpError(400, `action must be one of: ${PROMOTION_ACTIONS.join(', ')}`);
    }

    const parsedRoll = normalizeOptionalRollNumber(toRollNumber);

    const updatedBatch = await runInTransaction(async (session) => {
      const batch = await PromotionBatch.findById(batchId).session(session);
      if (!batch) {
        throw createHttpError(404, 'Promotion batch not found');
      }

      const entry = batch.entries.find((e) => String(e.studentId) === String(studentId));
      if (!entry) {
        throw createHttpError(404, 'Student entry not found in this promotion batch');
      }

      const allClasses = await SchoolClass.find({}).session(session).lean();
      let destClass = null;
      let destSection = '';

      if (newAction === 'promote' || newAction === 'retain') {
        if (newAction === 'retain') {
          destClass = allClasses.find((c) => c.name === entry.fromClassName) || null;
        } else {
          destClass = toClassId
            ? allClasses.find((c) => String(c._id) === String(toClassId))
            : allClasses.find((c) => c.name === String(toClassName || '').trim());
        }
        if (!destClass) {
          throw createHttpError(404, 'Destination class not found');
        }
        const secCheck = validateSectionForClass(destClass, toSection ?? '');
        if (!secCheck.ok) {
          throw createHttpError(400, secCheck.message);
        }
        destSection = secCheck.section;
      }

      const now = new Date();
      entry.correctionHistory.push({
        previousAction: entry.action,
        previousToClassName: entry.toClassName || '',
        previousToSection: entry.toSection || '',
        previousToRollNumber: entry.toRollNumber ?? null,
        newAction,
        newToClassName: destClass ? destClass.name : '',
        newToSection: destSection,
        newToRollNumber: parsedRoll,
        reason: cleanReason,
        correctedBy: req.user?._id || null,
        correctedAt: now,
      });

      entry.action = newAction;
      entry.toClassId = destClass ? destClass._id : null;
      entry.toClassName = destClass ? destClass.name : '';
      entry.toSection = destSection;
      entry.toRollNumber = parsedRoll;

      batch.status = 'partially_corrected';
      const newCounts = { promoted: 0, retained: 0, left: 0, graduated: 0 };
      for (const e of batch.entries) {
        if (e.action === 'promote') newCounts.promoted += 1;
        else if (e.action === 'retain') newCounts.retained += 1;
        else if (e.action === 'left') newCounts.left += 1;
        else if (e.action === 'graduated') newCounts.graduated += 1;
      }
      batch.counts = newCounts;
      await batch.save({ session });

      // Update enrollment snapshots & live student (never touches Fee/Payment/snapshot!)
      await StudentEnrollment.updateOne(
        { studentId, academicYear: batch.fromAcademicYear },
        {
          $set: {
            status: newAction === 'promote' ? 'promoted' : newAction === 'retain' ? 'retained' : newAction,
            correctedBy: req.user?._id || null,
            correctedAt: now,
            correctionReason: cleanReason,
          },
        },
        { session }
      );

      if (newAction === 'promote' || newAction === 'retain') {
        await StudentEnrollment.updateOne(
          { studentId, academicYear: batch.toAcademicYear },
          {
            $set: {
              classId: destClass._id,
              className: destClass.name,
              section: destSection,
              rollNumber: parsedRoll,
              status: 'corrected',
              promotedFromYear: batch.fromAcademicYear,
              promotionBatchId: batch._id,
              correctedBy: req.user?._id || null,
              correctedAt: now,
              correctionReason: cleanReason,
            },
          },
          { upsert: true, session }
        );

        const stuSet = {
          status: 'active',
          'academic.class': destClass.name,
          'academic.section': destSection,
        };
        if (parsedRoll !== null) stuSet['academic.rollNumber'] = parsedRoll;
        await Student.updateOne({ _id: studentId }, { $set: stuSet }, { session });
      } else {
        await StudentEnrollment.deleteOne(
          { studentId, academicYear: batch.toAcademicYear, promotionBatchId: batch._id },
          { session }
        );
        await Student.updateOne({ _id: studentId }, { $set: { status: 'inactive' } }, { session });
      }

      return batch.toObject();
    });

    return sendSuccess(res, 200, 'Promotion entry corrected successfully', updatedBatch);
  } catch (error) {
    return sendError(res, error);
  }
};

module.exports = {
  suggestNextClass,
  getPromotionCandidates,
  previewPromotions,
  commitPromotions,
  getPromotionHistory,
  correctPromotionEntry,
};

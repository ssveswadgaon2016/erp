const mongoose = require('mongoose');
const Mark = require('../models/Mark');
const { Student } = require('../models/Student');
const SchoolClassModel = require('../models/SchoolClass');
const Assignment = require('../models/Assignment');
const Subject = require('../models/Subject');
const { sendSuccess, sendError } = require('../services/academic.service');
const { calculateStudentResult, applyGradingScale } = require('../services/result.service');

const isValidObjectId = (value) => mongoose.Types.ObjectId.isValid(String(value || ''));

const attachSession = (query, session) => (session ? query.session(session) : query);

const isUnsupportedTransactionError = (error) => {
  const msg = String(error?.message || '');
  return (
    msg.includes('Transaction numbers are only allowed on a replica set member or mongos') ||
    msg.includes('Sessions are not supported') ||
    msg.includes('transactions are not supported')
  );
};

const runInMarksTransaction = async (work) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } catch (error) {
    if (isUnsupportedTransactionError(error)) {
      const topoError = new Error(
        'MongoDB transactions require a replica set or sharded cluster; cannot save marks safely without transaction support'
      );
      topoError.statusCode = 503;
      throw topoError;
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

const validateSectionForClass = (schoolClass, section) => {
  const normalizedSection = section === undefined || section === null ? '' : String(section).trim();
  const classSections = Array.isArray(schoolClass.sections)
    ? schoolClass.sections.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const hasSections = classSections.length > 0;

  if (hasSections) {
    if (!normalizedSection) {
      throw Object.assign(
        new Error(`Section is required for class "${schoolClass.name}"`),
        { statusCode: 400 }
      );
    }
    if (!classSections.includes(normalizedSection)) {
      throw Object.assign(
        new Error(`Section "${normalizedSection}" does not belong to class "${schoolClass.name}"`),
        { statusCode: 400 }
      );
    }
  } else if (normalizedSection !== '') {
    throw Object.assign(
      new Error(`Class "${schoolClass.name}" has no sections; section must be empty`),
      { statusCode: 400 }
    );
  }

  return normalizedSection;
};

/**
 * Resolve and enforce strict class, section, and subject-level teacher authorization.
 * - Single authoritative source: `Assignment` collection (`teacherId`, `classId`, `sections`, `subjectId`).
 * - Never relies on `User.assignedClasses` or free-text `User.subject`.
 * - Fails closed when assignment data, sections, or class-scoped subjects are missing or stale.
 */
const resolveTeacherMarksScope = async ({ user, schoolClass, section, requestedSubjects = [], session = null }) => {
  const normalizedSection = validateSectionForClass(schoolClass, section);

  if (!user || user.role !== 'teacher') {
    return { normalizedSection, allowedSubjectNames: null, allowedSubjectExactNames: null };
  }

  const myAssignments = await attachSession(
    Assignment.find({ teacherId: user._id, classId: schoolClass._id }),
    session
  ).lean();

  if (!Array.isArray(myAssignments) || myAssignments.length === 0) {
    console.warn(`[marksAuth] No class assignment teacher=${user._id} class=${schoolClass._id}`);
    throw Object.assign(new Error('Teacher is not assigned to this class and section'), { statusCode: 403 });
  }

  const hasSections = Array.isArray(schoolClass.sections) && schoolClass.sections.length > 0;
  const sectionAssignments = myAssignments.filter((assignment) => {
    const assignedSections = Array.isArray(assignment.sections)
      ? assignment.sections.map((s) => String(s || '').trim()).filter(Boolean)
      : [];

    if (hasSections) {
      return assignedSections.includes(normalizedSection);
    }

    return assignedSections.length === 0;
  });

  if (sectionAssignments.length === 0) {
    console.warn(`[marksAuth] Class/section denied teacher=${user._id} class=${schoolClass._id} section=${normalizedSection}`);
    throw Object.assign(new Error('Teacher is not assigned to this class and section'), { statusCode: 403 });
  }

  const mySubjectIds = [
    ...new Set(sectionAssignments.map((a) => String(a.subjectId || '')).filter(isValidObjectId)),
  ];
  if (mySubjectIds.length === 0) {
    throw Object.assign(new Error('Teacher subject assignment is invalid for this class'), { statusCode: 403 });
  }

  const subjectDocs = await attachSession(
    Subject.find({ _id: { $in: mySubjectIds }, classId: schoolClass._id }),
    session
  ).lean();

  const allowedSubjectExactNames = subjectDocs
    .map((s) => String(s.name || '').trim())
    .filter(Boolean);
  const allowedSubjectNames = new Set(allowedSubjectExactNames.map((n) => n.toLowerCase()));

  if (allowedSubjectNames.size === 0) {
    console.warn(`[marksAuth] Stale subject assignment teacher=${user._id} class=${schoolClass._id}`);
    throw Object.assign(new Error('Teacher has no valid subject assignment in this class'), { statusCode: 403 });
  }

  for (const sName of requestedSubjects) {
    if (!allowedSubjectNames.has(String(sName || '').trim().toLowerCase())) {
      console.warn(`[marksAuth] Subject denied teacher=${user._id} class=${schoolClass._id} subject=${sName}`);
      throw Object.assign(new Error(`Teacher is not assigned to subject "${sName}"`), { statusCode: 403 });
    }
  }

  return { normalizedSection, allowedSubjectNames, allowedSubjectExactNames };
};


// ─── getMarks ──────────────────────────────────────────────────────────────
// Returns marks for a class-subject-exam combination.
// Also returns the exam's subjectConfig for this class (read-only for teachers).
const getMarks = async (req, res) => {
  try {
    const className = String(req.query.class || '').trim();
    const section = String(req.query.section || '').trim();
    const examName = String(req.query.examName || '').trim();
    const subjectName = String(req.query.subjectName || '').trim();

    if (!examName || !className) {
      const error = new Error('examName and className are required');
      error.statusCode = 400;
      throw error;
    }

    const { Exam } = require('../models/Exam');
    const exam = await Exam.findOne({ name: examName }).lean();
    const schoolClass = await SchoolClassModel.findOne({ name: className }).lean();

    if (!schoolClass && (subjectName || req.user.role === 'teacher')) {
      throw Object.assign(new Error('Class not found'), { statusCode: 404 });
    }

    let subject = null;
    if (subjectName && schoolClass) {
      subject = await Subject.findOne({ name: subjectName, classId: schoolClass._id }).lean();
      const classSubjectCount = await Subject.countDocuments({ classId: schoolClass._id });
      if (classSubjectCount > 0 && !subject) {
        throw Object.assign(
          new Error(`Subject "${subjectName}" does not belong to class "${className}"`),
          { statusCode: 404 }
        );
      }
    }

    let normalizedSection = section;
    if (schoolClass) {
      normalizedSection = validateSectionForClass(schoolClass, section);
    }

    let allowedSubjectNames = null;
    let allowedSubjectExactNames = null;
    if (req.user.role === 'teacher') {
      const scope = await resolveTeacherMarksScope({
        user: req.user,
        schoolClass,
        section: normalizedSection,
        requestedSubjects: subjectName ? [subjectName] : [],
      });
      allowedSubjectNames = scope.allowedSubjectNames;
      allowedSubjectExactNames = scope.allowedSubjectExactNames;
    }

    const filter = { className, section: normalizedSection, examName };
    if (subjectName) {
      filter.subjectName = subjectName;
    } else if (req.user.role === 'teacher' && allowedSubjectExactNames) {
      filter.subjectName = { $in: allowedSubjectExactNames };
    }

    if (req.user.role === 'teacher') {
      filter.teacherId = req.user._id;
    }

    const marks = await Mark.find(filter).populate('studentId', 'name').lean();

    let submissionStatus = 'Draft';
    if (exam && schoolClass) {
      if (subjectName) {
        const submission = exam.subjectSubmissions?.find((s) =>
          String(s.classId) === String(schoolClass._id) &&
          (s.section || '') === normalizedSection &&
          (subject ? String(s.subjectId) === String(subject._id) || (s.subjectName || '').toLowerCase() === subjectName.toLowerCase() : (s.subjectName || '').toLowerCase() === subjectName.toLowerCase())
        );
        if (submission) {
          submissionStatus = submission.status;
        }
      } else {
        const firstSubmission = exam.subjectSubmissions?.find((s) =>
          String(s.classId) === String(schoolClass._id) &&
          (s.section || '') === normalizedSection &&
          (!allowedSubjectNames || allowedSubjectNames.has(String(s.subjectName || '').toLowerCase()))
        );
        if (firstSubmission) {
          submissionStatus = firstSubmission.status;
        }
      }
    }

    let subjectConfig = null;
    let allSubjectsConfig = [];
    if (exam && schoolClass && exam.classSubjectConfig) {
      const classConfig = exam.classSubjectConfig.find(
        (c) => String(c.classId) === String(schoolClass._id)
      );
      if (classConfig) {
        allSubjectsConfig = (classConfig.subjects || []).filter(
          (s) => !allowedSubjectNames || allowedSubjectNames.has(String(s.name || '').toLowerCase())
        );
        if (subjectName) {
          subjectConfig = allSubjectsConfig.find(
            (s) => s.name.toLowerCase() === subjectName.toLowerCase()
          ) || null;
        } else {
          subjectConfig = allSubjectsConfig;
        }
      }
    }

    return sendSuccess(res, 200, 'Marks fetched', { marks, submissionStatus, subjectConfig });
  } catch (error) {
    return sendError(res, error);
  }
};

// ─── saveMarks ─────────────────────────────────────────────────────────────
const saveMarks = async (req, res) => {
  try {
    const { className, examName, subjectName, entries = [], rollNumbers = {}, isSubmit } = req.body;
    const rawSection = req.body.section === undefined || req.body.section === null
      ? ''
      : String(req.body.section).trim();

    if (!className || !examName) {
      const error = new Error('className and examName are required');
      error.statusCode = 400;
      throw error;
    }

    if (!Array.isArray(entries)) {
      throw Object.assign(new Error('entries must be an array'), { statusCode: 400 });
    }

    if (rollNumbers !== null && (typeof rollNumbers !== 'object' || Array.isArray(rollNumbers))) {
      throw Object.assign(new Error('rollNumbers must be an object map'), { statusCode: 400 });
    }

    const rawStudentIds = entries.map((entry) => String(entry?.studentId || '').trim());
    for (const sid of rawStudentIds) {
      if (!isValidObjectId(sid)) {
        throw Object.assign(new Error('Invalid studentId in entries'), { statusCode: 400 });
      }
    }

    const rollEntries = rollNumbers ? Object.entries(rollNumbers) : [];
    const rollStudentIds = rollEntries.map(([sid]) => String(sid).trim());
    for (const sid of rollStudentIds) {
      if (!isValidObjectId(sid)) {
        throw Object.assign(new Error('Invalid studentId in rollNumbers'), { statusCode: 400 });
      }
    }

    const parsedRollUpdates = rollEntries.map(([studentId, rn]) => {
      let normalizedRoll = null;
      if (rn !== '' && rn !== null && rn !== undefined) {
        const parsedRoll = Number(rn);
        if (Number.isNaN(parsedRoll) || parsedRoll < 1) {
          throw Object.assign(new Error('Roll number must be a positive number'), { statusCode: 400 });
        }
        normalizedRoll = parsedRoll;
      }
      return { studentId, normalizedRoll };
    });

    const entrySubjects = [
      ...new Set(
        entries
          .map((e) => String(subjectName || e?.subjectName || '').trim())
          .filter(Boolean)
      ),
    ];
    const requestedSubjects = [...new Set(subjectName ? [String(subjectName).trim(), ...entrySubjects] : entrySubjects)];

    const { Exam } = require('../models/Exam');

    await runInMarksTransaction(async (session) => {
      const exam = await Exam.findOne({ name: examName }).session(session).lean();
      if (!exam) throw Object.assign(new Error('Exam not found'), { statusCode: 404 });

      if (['Closed', 'Published'].includes(exam.status)) {
        throw Object.assign(new Error('Exam is ' + exam.status + ' and cannot be modified'), { statusCode: 400 });
      }

      const schoolClass = await SchoolClassModel.findOne({ name: className }).session(session).lean();
      if (!schoolClass) throw Object.assign(new Error('Class not found'), { statusCode: 404 });

      const { normalizedSection, allowedSubjectNames } = await resolveTeacherMarksScope({
        user: req.user,
        schoolClass,
        section: rawSection,
        requestedSubjects,
        session,
      });

      const rollOps = parsedRollUpdates.map(({ studentId, normalizedRoll }) => ({
        updateOne: {
          filter: { _id: studentId, 'academic.class': className, 'academic.section': normalizedSection },
          update: { $set: { 'academic.rollNumber': normalizedRoll } },
        },
      }));

      const targetStatus = isSubmit ? 'Submitted' : 'Draft';
      let subjectsToUpdate = [];

      const getSubjectConfig = (sName) => {
        const confMax = exam.maxMarks || 100;
        if (exam.classSubjectConfig) {
          const classConfig = exam.classSubjectConfig.find(
            (c) => String(c.classId) === String(schoolClass._id)
          );
          if (classConfig && classConfig.subjects) {
            const subjectConfig = classConfig.subjects.find(
              (s) => s.name.toLowerCase() === sName.toLowerCase()
            );
            if (subjectConfig) {
              return subjectConfig;
            }
          }
        }
        return { name: sName, maxMarks: confMax, passMarks: 35 };
      };

      if (subjectName) {
        subjectsToUpdate.push(String(subjectName).trim());
      } else if (entrySubjects.length > 0) {
        subjectsToUpdate = entrySubjects;
      } else if (exam.classSubjectConfig) {
        const classConfig = exam.classSubjectConfig.find(
          (c) => String(c.classId) === String(schoolClass._id)
        );
        if (classConfig && classConfig.subjects) {
          subjectsToUpdate = classConfig.subjects
            .map((s) => s.name)
            .filter((sName) => !allowedSubjectNames || allowedSubjectNames.has(String(sName).toLowerCase()));
        }
      }

      // Check submission state & ownership inside transaction before updating
      for (const sName of subjectsToUpdate) {
        const existingSubmission = exam.subjectSubmissions?.find((s) =>
          String(s.classId) === String(schoolClass._id) &&
          s.section === normalizedSection &&
          (s.subjectName || '').toLowerCase() === sName.toLowerCase()
        );
        if (existingSubmission && ['Submitted', 'Approved'].includes(existingSubmission.status)) {
          throw Object.assign(
            new Error('Marks for ' + sName + ' are already ' + existingSubmission.status + ' and cannot be modified'),
            { statusCode: 400 }
          );
        }
        if (req.user.role === 'teacher' && existingSubmission) {
          if (!existingSubmission.teacherId || String(existingSubmission.teacherId) !== String(req.user._id)) {
            throw Object.assign(
              new Error(`You do not have permission to modify another teacher's or unowned submission for ${sName}`),
              { statusCode: 403 }
            );
          }
        }
      }

      const examGradingScale = exam.gradingScale || [];
      let bulkOps = [];

      if (entries.length > 0) {
        const uniqueStudentIds = [...new Set(rawStudentIds)];
        const students = await Student.find({
          _id: { $in: uniqueStudentIds },
          'academic.class': className,
          'academic.section': normalizedSection,
        })
          .select('_id')
          .session(session)
          .lean();

        const validStudentIds = new Set(students.map((student) => String(student._id)));
        if (validStudentIds.size !== uniqueStudentIds.length) {
          const missingErr = new Error('One or more students do not belong to selected class and section');
          missingErr.statusCode = req.user.role === 'teacher' ? 403 : 400;
          throw missingErr;
        }

        if (req.user.role === 'teacher') {
          const existingMarks = await Mark.find({
            examName,
            className,
            section: normalizedSection,
            studentId: { $in: uniqueStudentIds },
            subjectName: { $in: entrySubjects },
          })
            .select('teacherId subjectName studentId')
            .session(session)
            .lean();

          const blockedMark = existingMarks.find(
            (m) => !m.teacherId || String(m.teacherId) !== String(req.user._id)
          );
          if (blockedMark) {
            const msg = !blockedMark.teacherId
              ? 'Legacy marks without an assigned teacher cannot be claimed or modified by a teacher'
              : 'You do not have permission to overwrite another teacher\'s marks';
            throw Object.assign(new Error(msg), { statusCode: 403 });
          }
        }

        bulkOps = entries.map((entry) => {
          const studentId = String(entry.studentId || '').trim();
          const entrySubjectName = String(subjectName || entry.subjectName || '').trim();

          if (!entrySubjectName) {
            throw Object.assign(new Error('subjectName is missing in entry'), { statusCode: 400 });
          }

          const attendanceStatus = entry.attendanceStatus || 'Present';
          const marks = attendanceStatus === 'Present' ? Number(entry.marks) : 0;

          if (attendanceStatus === 'Present' && (Number.isNaN(marks) || marks < 0)) {
            throw Object.assign(new Error('Each marks value must be a valid number >= 0 when present'), { statusCode: 400 });
          }

          const conf = getSubjectConfig(entrySubjectName);
          if (attendanceStatus === 'Present' && marks > conf.maxMarks) {
            throw Object.assign(
              new Error(`Marks (${marks}) cannot exceed maximum marks (${conf.maxMarks}) for subject "${entrySubjectName}"`),
              { statusCode: 400 }
            );
          }

          const gradeForMark = (m) => {
            const pct = conf.maxMarks > 0 ? (m / conf.maxMarks) * 100 : 0;
            return applyGradingScale(pct, examGradingScale);
          };

          const updateData = {
            examName,
            className,
            section: normalizedSection,
            subjectName: entrySubjectName,
            studentId,
            teacherId: req.user._id,
            attendanceStatus,
            grade: attendanceStatus === 'Present' ? gradeForMark(marks) : '-',
          };

          if (attendanceStatus === 'Present') {
            updateData.marks = marks;
          }

          // Teachers may ONLY update marks already owned by themselves (never missing/null teacherId).
          const filter = {
            examName,
            className,
            section: normalizedSection,
            subjectName: entrySubjectName,
            studentId,
            ...(req.user.role === 'teacher' ? { teacherId: req.user._id } : {}),
          };

          return {
            updateOne: {
              filter,
              update: { $set: updateData },
              upsert: true,
            },
          };
        });
      }

      if (rollEntries.length > 0) {
        const uniqueRollIds = [...new Set(rollStudentIds)];
        const rollStudents = await Student.find({
          _id: { $in: uniqueRollIds },
          'academic.class': className,
          'academic.section': normalizedSection,
        })
          .select('_id')
          .session(session)
          .lean();

        if (rollStudents.length !== uniqueRollIds.length) {
          const rollErr = new Error('One or more students in rollNumbers do not belong to selected class and section');
          rollErr.statusCode = req.user.role === 'teacher' ? 403 : 400;
          throw rollErr;
        }
      }

      // Perform conditional Exam lock/state check FIRST inside transaction to prevent TOCTOU
      if (subjectsToUpdate.length > 0) {
        for (const sName of subjectsToUpdate) {
          const existingSubmission = exam.subjectSubmissions?.find((s) =>
            String(s.classId) === String(schoolClass._id) &&
            s.section === normalizedSection &&
            (s.subjectName || '').toLowerCase() === sName.toLowerCase()
          );

          const updatePayload = {
            'subjectSubmissions.$.status': targetStatus,
            'subjectSubmissions.$.teacherId': req.user._id,
          };
          if (isSubmit) updatePayload['subjectSubmissions.$.submittedAt'] = new Date();

          if (existingSubmission) {
            const subMatch = {
              classId: schoolClass._id,
              section: normalizedSection,
              subjectName: sName,
              status: { $nin: ['Submitted', 'Approved'] },
              ...(req.user.role === 'teacher' ? { teacherId: req.user._id } : {}),
            };
            const examRes = await Exam.updateOne(
              {
                _id: exam._id,
                status: { $nin: ['Closed', 'Published'] },
                subjectSubmissions: { $elemMatch: subMatch },
              },
              { $set: updatePayload },
              { session }
            );
            if (!examRes || examRes.matchedCount === 0) {
              throw Object.assign(
                new Error(`Concurrent exam modification conflict for subject "${sName}"`),
                { statusCode: 409 }
              );
            }
          } else {
            const examRes = await Exam.updateOne(
              {
                _id: exam._id,
                status: { $nin: ['Closed', 'Published'] },
                subjectSubmissions: {
                  $not: {
                    $elemMatch: { classId: schoolClass._id, section: normalizedSection, subjectName: sName },
                  },
                },
              },
              {
                $push: {
                  subjectSubmissions: {
                    classId: schoolClass._id,
                    section: normalizedSection,
                    subjectName: sName,
                    teacherId: req.user._id,
                    status: targetStatus,
                    submittedAt: isSubmit ? new Date() : null,
                  },
                },
              },
              { session }
            );
            if (!examRes || examRes.matchedCount === 0) {
              throw Object.assign(
                new Error(`Concurrent exam submission conflict for subject "${sName}"`),
                { statusCode: 409 }
              );
            }
          }
        }
      } else {
        // Still assert Exam wasn't concurrently Closed/Published even when no submission entry changed
        const examGuardRes = await Exam.updateOne(
          { _id: exam._id, status: { $nin: ['Closed', 'Published'] } },
          { $set: { updatedAt: new Date() } },
          { session }
        );
        if (!examGuardRes || examGuardRes.matchedCount === 0) {
          throw Object.assign(
            new Error('Exam was concurrently closed or published and cannot be modified'),
            { statusCode: 409 }
          );
        }
      }

      if (bulkOps.length > 0) {
        try {
          await Mark.bulkWrite(bulkOps, { session });
        } catch (writeErr) {
          if (writeErr && writeErr.code === 11000) {
            throw Object.assign(
              new Error('Legacy or another teacher\'s marks cannot be overwritten by a teacher'),
              { statusCode: 403 }
            );
          }
          throw writeErr;
        }
      }

      if (rollOps.length > 0) {
        await Student.bulkWrite(rollOps, { session });
      }
    });

    return require('../services/academic.service').sendSuccess(res, 200, 'Marks saved', null);
  } catch (error) {
    return require('../services/academic.service').sendError(res, error);
  }
};

// ─── unlockSubmission ────────────────────────────────────────────────────────
const unlockSubmission = async (req, res) => {
  try {
    const { className, section, examName, subjectName } = req.body;
    const rawSection = section === undefined || section === null ? '' : String(section).trim();
    const targetSubjectName = subjectName ? String(subjectName).trim() : null;

    if (!className || !examName) {
      const error = new Error('className and examName are required');
      error.statusCode = 400;
      throw error;
    }

    const { Exam } = require('../models/Exam');
    const exam = await Exam.findOne({ name: examName }).lean();
    const schoolClass = await SchoolClassModel.findOne({ name: className }).lean();

    if (!exam || !schoolClass) {
      const error = new Error('Exam or Class not found');
      error.statusCode = 404;
      throw error;
    }

    if (['Closed', 'Published'].includes(exam.status)) {
      throw Object.assign(new Error('Exam is ' + exam.status + ' and cannot be modified'), { statusCode: 400 });
    }

    const { normalizedSection, allowedSubjectNames } = await resolveTeacherMarksScope({
      user: req.user,
      schoolClass,
      section: rawSection,
      requestedSubjects: targetSubjectName ? [targetSubjectName] : [],
    });

    const classSubmissions = (exam.subjectSubmissions || []).filter(
      (sub) =>
        String(sub.classId) === String(schoolClass._id) &&
        sub.section === normalizedSection &&
        (!targetSubjectName || String(sub.subjectName || '').toLowerCase() === targetSubjectName.toLowerCase())
    );

    for (const sub of classSubmissions) {
      if (sub.status === 'Approved') {
        throw Object.assign(new Error('Cannot unlock because marks are already Approved by Admin'), { statusCode: 400 });
      }
      if (req.user.role === 'teacher' && sub.status === 'Submitted') {
        const isOwner = sub.teacherId && String(sub.teacherId) === String(req.user._id);
        const isSubjectAllowed = allowedSubjectNames && allowedSubjectNames.has(String(sub.subjectName || '').toLowerCase());
        if (!isOwner || !isSubjectAllowed) {
          throw Object.assign(
            new Error('You do not have permission to unlock another teacher\'s or unassigned submission'),
            { statusCode: 403 }
          );
        }
      }
    }

    const hasUnlockable = classSubmissions.some(
      (sub) =>
        sub.status === 'Submitted' &&
        (req.user.role !== 'teacher' || (sub.teacherId && String(sub.teacherId) === String(req.user._id)))
    );

    if (!hasUnlockable) {
      return require('../services/academic.service').sendSuccess(res, 200, 'Nothing to unlock', null);
    }

    const arrayFilterCond = {
      'sub.classId': schoolClass._id,
      'sub.section': normalizedSection,
      'sub.status': 'Submitted',
      ...(targetSubjectName ? { 'sub.subjectName': targetSubjectName } : {}),
      ...(req.user.role === 'teacher' ? { 'sub.teacherId': req.user._id } : {}),
    };

    const elemMatchCond = {
      classId: schoolClass._id,
      section: normalizedSection,
      status: 'Submitted',
      ...(targetSubjectName ? { subjectName: targetSubjectName } : {}),
      ...(req.user.role === 'teacher' ? { teacherId: req.user._id } : {}),
    };

    const updateRes = await Exam.updateOne(
      {
        _id: exam._id,
        status: { $nin: ['Closed', 'Published'] },
        subjectSubmissions: { $elemMatch: elemMatchCond },
      },
      {
        $set: {
          'subjectSubmissions.$[sub].status': 'Draft',
          'subjectSubmissions.$[sub].submittedAt': null,
        },
      },
      { arrayFilters: [arrayFilterCond] }
    );

    if (!updateRes || updateRes.matchedCount === 0) {
      throw Object.assign(
        new Error('Concurrent submission state change; marks could not be unlocked'),
        { statusCode: 409 }
      );
    }

    return require('../services/academic.service').sendSuccess(res, 200, 'Marks unlocked successfully', null);
  } catch (error) {
    return require('../services/academic.service').sendError(res, error);
  }
};

// ─── getStudentMarks ───────────────────────────────────────────────────────
const getStudentMarks = async (req, res) => {
  try {
    const { studentId, examName } = req.params;

    if (!studentId || !examName) {
      const error = new Error('studentId and examName are required');
      error.statusCode = 400;
      throw error;
    }

    if (!isValidObjectId(studentId)) {
      const error = new Error('Invalid studentId');
      error.statusCode = 400;
      throw error;
    }

    const { Exam } = require('../models/Exam');
    const exam = await Exam.findOne({ name: examName }).lean();
    if (!exam) {
      const error = new Error('Exam not found');
      error.statusCode = 404;
      throw error;
    }

    let allowedSubjectExactNames = null;
    if (req.user?.role === 'teacher') {
      const student = await Student.findById(studentId).select('academic').lean();
      if (!student) {
        throw Object.assign(new Error('Student not found'), { statusCode: 404 });
      }
      const schoolClass = await SchoolClassModel.findOne({ name: student.academic?.class }).lean();
      if (!schoolClass) {
        throw Object.assign(new Error('Teacher is not assigned to this student\'s class'), { statusCode: 403 });
      }
      const scope = await resolveTeacherMarksScope({
        user: req.user,
        schoolClass,
        section: student.academic?.section,
      });
      allowedSubjectExactNames = scope.allowedSubjectExactNames;
    }

    const markFilter = {
      studentId: studentId,
      examName: examName,
    };

    if (req.user?.role === 'teacher') {
      markFilter.teacherId = req.user._id;
      if (allowedSubjectExactNames) {
        markFilter.subjectName = { $in: allowedSubjectExactNames };
      }
    }

    const marks = await Mark.find(markFilter).lean();

    return sendSuccess(res, 200, 'Student marks fetched', marks);
  } catch (error) {
    return sendError(res, error);
  }
};

// ─── getClassResultSheet ───────────────────────────────────────────────────
// Generates the class-wise result sheet dynamically.
// Uses result.service.js for all calculations — no stored results.
const getClassResultSheet = async (req, res) => {
  try {
    const examName = String(req.query.examName || '').trim();
    const className = String(req.query.className || '').trim();
    const section = String(req.query.section || 'A').trim();

    if (!examName || !className) {
      const error = new Error('examName and className are required');
      error.statusCode = 400;
      throw error;
    }

    const { Exam } = require('../models/Exam');

    const exam = await Exam.findOne({ name: examName }).lean();
    if (!exam) {
      const error = new Error('Exam not found');
      error.statusCode = 404;
      throw error;
    }

    // ── NEW: Get per-class subject config ─────────────────────────────────
    const schoolClass = await SchoolClassModel.findOne({ name: className }).lean();
    let subjectConfigs = null; // null = use legacy fallback
    if (schoolClass && Array.isArray(exam.classSubjectConfig) && exam.classSubjectConfig.length > 0) {
      const classConfig = exam.classSubjectConfig.find(
        (c) => String(c.classId) === String(schoolClass._id)
      );
      if (classConfig && classConfig.subjects.length > 0) {
        subjectConfigs = classConfig.subjects; // [{ name, maxMarks, passMarks }]
      }
    }

    const gradingScale = exam.gradingScale || []; // [] = legacy fallback in service

    // 1. Fetch Students
    const students = await Student.find({
      'academic.class': className,
      'academic.section': section,
      status: 'active',
    }).select('name studentId generalRegisterNumber prnNumber academic').lean();

    const studentMap = {};
    students.forEach((s) => {
      studentMap[String(s._id)] = {
        ...s,
        subjects: {}, // { subjectName: { marks, grade, attendanceStatus } }
      };
    });

    // 2. Fetch Marks
    const marks = await Mark.find({ examName, className, section }).lean();

    // 3. Aggregate marks per student
    marks.forEach((m) => {
      const sid = String(m.studentId);
      if (studentMap[sid]) {
        studentMap[sid].subjects[m.subjectName] = {
          marks: m.marks,
          grade: m.grade,
          attendanceStatus: m.attendanceStatus,
        };
      }
    });

    // ── NEW: Build subjects list with max/pass marks ──────────────────────
    let subjectsList;
    if (subjectConfigs) {
      // Configured exam: use admin-defined order and metadata
      subjectsList = subjectConfigs.map((s) => ({
        name: s.name,
        maxMarks: s.maxMarks,
        passMarks: s.passMarks,
      }));
    } else {
      // Legacy fallback: discover subject names from mark records
      const subjectSet = new Set();
      marks.forEach((m) => subjectSet.add(m.subjectName));
      subjectsList = Array.from(subjectSet)
        .sort()
        .map((name) => ({
          name,
          maxMarks: exam.maxMarks || 100,
          passMarks: null, // legacy — no per-subject passing marks
        }));
    }

    // 4. Calculate results using result.service.js — no DB storage
    const resultSheet = Object.values(studentMap).map((student) => {
      const result = calculateStudentResult(
        student.subjects,
        subjectConfigs,
        gradingScale,
        exam.maxMarks || 100,
      );

      return {
        _id: student._id,
        name: student.name,
        rollNumber: student.academic?.rollNumber || null,
        prnNumber: student.prnNumber,
        studentId: student.studentId,
        subjects: student.subjects,
        totalObtained: result.totalObtained,
        totalMaxMarks: result.totalMaxMarks,
        percentage: result.percentage,
        grade: result.grade,
        result: result.result,
        failedSubjects: result.failedSubjects,
        // Backward compat aliases
        totalMarks: result.totalObtained,
        overallGrade: result.grade,
        overallStatus: result.result,
      };
    });

    return sendSuccess(res, 200, 'Class result sheet fetched', {
      examDetails: {
        name: exam.name,
        academicYear: exam.academicYear,
        maxMarks: exam.maxMarks,
        hasSubjectConfig: !!subjectConfigs,
        hasGradingScale: gradingScale.length > 0,
      },
      subjects: subjectsList,
      results: resultSheet,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

module.exports = {
  getMarks,
  saveMarks,
  getStudentMarks,
  getClassResultSheet,
  unlockSubmission,
};

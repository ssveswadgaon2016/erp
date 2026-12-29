const mongoose = require('mongoose');
const Assignment = require('../models/Assignment');
const SchoolClass = require('../models/SchoolClass');
const Subject = require('../models/Subject');
const { User } = require('../models/User');
const { isValidObjectId } = require('./academic.service');

const createHttpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const attachSession = (query, session) => (session ? query.session(session) : query);

const isUnsupportedTransactionError = (error) => {
  const msg = String(error?.message || '');
  return (
    msg.includes('Transaction numbers are only allowed on a replica set member or mongos') ||
    msg.includes('Sessions are not supported') ||
    msg.includes('transactions are not supported')
  );
};

const runInAssignmentTransaction = async (work) => {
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
        'MongoDB transactions require a replica set or sharded cluster; cannot modify assignments safely without transaction support'
      );
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

/**
 * Normalize and strictly validate sections against the target SchoolClass.
 * - Classes with configured sections require >= 1 valid section.
 * - Unsectioned classes must not be assigned arbitrary section names.
 */
const normalizeSectionsForClass = (sectionsInput, schoolClass) => {
  const classSections = Array.isArray(schoolClass.sections)
    ? schoolClass.sections.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const hasSections = classSections.length > 0;

  if (sectionsInput !== undefined && !Array.isArray(sectionsInput)) {
    throw createHttpError(400, 'sections must be an array');
  }

  const normalized = Array.isArray(sectionsInput)
    ? [...new Set(sectionsInput.map((s) => String(s || '').trim()).filter(Boolean))]
    : [];

  if (hasSections) {
    if (normalized.length === 0) {
      throw createHttpError(400, `At least one valid section is required for class "${schoolClass.name}"`);
    }
    const invalid = normalized.filter((sec) => !classSections.includes(sec));
    if (invalid.length > 0) {
      throw createHttpError(
        400,
        `Invalid section(s) [${invalid.join(', ')}] for class "${schoolClass.name}"`
      );
    }
  } else if (normalized.length > 0) {
    throw createHttpError(
      400,
      `Class "${schoolClass.name}" has no sections; sections must be empty`
    );
  }

  return normalized;
};

/**
 * Validate teacher, class, subject-in-class, and sections for an assignment operation.
 */
const validateAssignmentInput = async ({ teacherId, classId, subjectId, sections, isClassTeacher }, session = null) => {
  if (!teacherId || !classId || !subjectId) {
    throw createHttpError(400, 'teacherId, classId and subjectId are required');
  }

  if (!isValidObjectId(teacherId) || !isValidObjectId(classId) || !isValidObjectId(subjectId)) {
    throw createHttpError(400, 'teacherId, classId and subjectId must be valid ids');
  }

  const [teacher, schoolClass, subject] = await Promise.all([
    attachSession(User.findById(teacherId), session).lean(),
    attachSession(SchoolClass.findById(classId), session).lean(),
    attachSession(Subject.findById(subjectId), session).lean(),
  ]);

  if (!teacher) {
    throw createHttpError(404, 'Teacher not found');
  }
  if (teacher.role !== 'teacher') {
    throw createHttpError(400, 'teacherId must belong to a teacher user');
  }
  if (teacher.status === 'inactive') {
    throw createHttpError(400, 'Cannot assign classes to an inactive teacher');
  }

  if (!schoolClass) {
    throw createHttpError(404, 'Class not found');
  }

  if (!subject) {
    throw createHttpError(404, 'Subject not found');
  }
  if (String(subject.classId) !== String(schoolClass._id)) {
    throw createHttpError(
      400,
      `Subject "${subject.name}" does not belong to class "${schoolClass.name}"`
    );
  }

  const normalizedSections = normalizeSectionsForClass(sections, schoolClass);

  return {
    teacher,
    schoolClass,
    subject,
    sections: normalizedSections,
    isClassTeacher: Boolean(isClassTeacher),
  };
};

/**
 * Recompute User.assignedClasses and User.subject cleanly from authoritative Assignment records
 * so non-marks modules (Attendance, Students, Classes, Dashboard) stay synchronized without
 * requiring manual dual-entry or allowing profile fields to grant marks permissions.
 */
const syncTeacherDerivedProfile = async (teacherId, session = null) => {
  if (!teacherId || !isValidObjectId(teacherId)) return null;

  const assignments = await attachSession(Assignment.find({ teacherId }), session)
    .populate('classId', 'name sections')
    .populate('subjectId', 'name classId')
    .lean();

  const classLabels = new Set();
  const subjectNames = new Set();

  for (const assignment of assignments) {
    const cls = assignment.classId;
    const sub = assignment.subjectId;
    if (!cls || !cls.name || !sub || !sub.name) continue;
    if (sub.classId && String(sub.classId) !== String(cls._id)) continue;

    subjectNames.add(String(sub.name).trim());

    const classSections = Array.isArray(cls.sections)
      ? cls.sections.map((s) => String(s || '').trim()).filter(Boolean)
      : [];

    if (classSections.length === 0) {
      classLabels.add(cls.name);
    } else if (Array.isArray(assignment.sections)) {
      for (const sec of assignment.sections) {
        const trimmed = String(sec || '').trim();
        if (trimmed && classSections.includes(trimmed)) {
          classLabels.add(`${cls.name}-${trimmed}`);
        }
      }
    }
  }

  const assignedClasses = Array.from(classLabels).sort();
  const subjectSummary = Array.from(subjectNames).sort().join(', ');

  await User.updateOne(
    { _id: teacherId, role: 'teacher' },
    { $set: { assignedClasses, subject: subjectSummary } },
    session ? { session } : {}
  );

  return { assignedClasses, subject: subjectSummary };
};

const populateAssignmentById = (id, session = null) =>
  attachSession(Assignment.findById(id), session)
    .populate('teacherId', 'name email role status')
    .populate('classId', 'name sections')
    .populate('subjectId', 'name classId')
    .lean();

const createValidatedAssignment = async ({ teacherId, classId, subjectId, sections, isClassTeacher }) => {
  return runInAssignmentTransaction(async (session) => {
    const validated = await validateAssignmentInput(
      {
        teacherId,
        classId,
        subjectId,
        sections,
        isClassTeacher,
      },
      session
    );

    const createdDocs = await Assignment.create(
      [
        {
          teacherId: validated.teacher._id,
          classId: validated.schoolClass._id,
          subjectId: validated.subject._id,
          sections: validated.sections,
          isClassTeacher: validated.isClassTeacher,
          version: 0,
        },
      ],
      { session }
    );
    const assignment = Array.isArray(createdDocs) ? createdDocs[0] : createdDocs;

    await syncTeacherDerivedProfile(validated.teacher._id, session);
    return populateAssignmentById(assignment._id, session);
  });
};

const updateValidatedAssignment = async (id, payload = {}) => {
  if (!isValidObjectId(id)) {
    throw createHttpError(400, 'Invalid assignment id');
  }

  let expectedVersion = null;
  if (payload.version !== undefined && payload.version !== null) {
    const parsedVersion = Number(payload.version);
    if (!Number.isInteger(parsedVersion) || parsedVersion < 0) {
      throw createHttpError(400, 'version must be a non-negative integer');
    }
    expectedVersion = parsedVersion;
  }

  return runInAssignmentTransaction(async (session) => {
    const existing = await attachSession(Assignment.findById(id), session).lean();
    if (!existing) {
      throw createHttpError(404, 'Assignment not found');
    }

    const currentVersion = existing.version === undefined || existing.version === null ? 0 : Number(existing.version);
    if (expectedVersion !== null && expectedVersion !== currentVersion) {
      throw createHttpError(
        409,
        'Assignment was modified concurrently by another administrator; please refresh and retry'
      );
    }

    const merged = {
      teacherId: payload.teacherId !== undefined ? payload.teacherId : existing.teacherId,
      classId: payload.classId !== undefined ? payload.classId : existing.classId,
      subjectId: payload.subjectId !== undefined ? payload.subjectId : existing.subjectId,
      sections: payload.sections !== undefined ? payload.sections : existing.sections,
      isClassTeacher:
        payload.isClassTeacher !== undefined ? payload.isClassTeacher : Boolean(existing.isClassTeacher),
    };

    const validated = await validateAssignmentInput(merged, session);

    const casFilter = existing.version === undefined || existing.version === null
      ? { _id: id, $or: [{ version: { $exists: false } }, { version: 0 }] }
      : { _id: id, version: currentVersion };

    const updated = await Assignment.findOneAndUpdate(
      casFilter,
      {
        $set: {
          teacherId: validated.teacher._id,
          classId: validated.schoolClass._id,
          subjectId: validated.subject._id,
          sections: validated.sections,
          isClassTeacher: validated.isClassTeacher,
          version: currentVersion + 1,
        },
      },
      { new: true, runValidators: true, session }
    );

    if (!updated) {
      throw createHttpError(
        409,
        'Concurrent assignment update conflict; please refresh and retry'
      );
    }

    await syncTeacherDerivedProfile(validated.teacher._id, session);
    if (String(existing.teacherId) !== String(validated.teacher._id)) {
      await syncTeacherDerivedProfile(existing.teacherId, session);
    }

    return populateAssignmentById(updated._id, session);
  });
};

const deleteValidatedAssignment = async (id) => {
  if (!isValidObjectId(id)) {
    throw createHttpError(400, 'Invalid assignment id');
  }

  return runInAssignmentTransaction(async (session) => {
    const existing = await populateAssignmentById(id, session);

    if (!existing) {
      throw createHttpError(404, 'Assignment not found');
    }

    const delRes = await Assignment.deleteOne({ _id: id }, { session });
    if (!delRes || delRes.deletedCount === 0) {
      throw createHttpError(409, 'Concurrent assignment deletion conflict; please refresh and retry');
    }

    await syncTeacherDerivedProfile(existing.teacherId?._id || existing.teacherId, session);
    return existing;
  });
};

/**
 * Pure read-only reconciliation analyzer identifying assignment inconsistencies
 * across User.assignedClasses, Assignment, SchoolClass, and Subject collections.
 */
const auditAssignmentConsistency = ({ users = [], classes = [], subjects = [], assignments = [] }) => {
  const teacherUsers = users.filter((u) => u.role === 'teacher');
  const teacherById = new Map(teacherUsers.map((t) => [String(t._id), t]));
  const classById = new Map(classes.map((c) => [String(c._id), c]));
  const classByName = new Map(classes.map((c) => [String(c.name || '').trim(), c]));
  const subjectById = new Map(subjects.map((s) => [String(s._id), s]));

  const assignmentsByTeacher = new Map();
  for (const a of assignments) {
    const tid = String(a.teacherId?._id || a.teacherId || '');
    if (!assignmentsByTeacher.has(tid)) assignmentsByTeacher.set(tid, []);
    assignmentsByTeacher.get(tid).push(a);
  }

  const report = {
    teachersWithAssignedClassesOnly: [],
    assignmentsWithoutUserAssignedClass: [],
    assignmentsMissingSections: [],
    invalidClassOrSectionReferences: [],
    invalidSubjectReferences: [],
    conflictingAssignments: [],
    teachersLosingMarksAccess: [],
  };

  // Check teacher records against Assignment records
  for (const teacher of teacherUsers) {
    const tid = String(teacher._id);
    const assigned = Array.isArray(teacher.assignedClasses) ? teacher.assignedClasses.filter(Boolean) : [];
    const teacherAssigns = assignmentsByTeacher.get(tid) || [];

    if (assigned.length > 0 && teacherAssigns.length === 0) {
      report.teachersWithAssignedClassesOnly.push({
        teacherId: tid,
        name: teacher.name,
        email: teacher.email,
        assignedClasses: assigned,
        legacySubject: teacher.subject || '',
      });
    }

    // Validate each assignedClasses token against SchoolClass
    for (const token of assigned) {
      const exactClass = classByName.get(token);
      if (exactClass) {
        if (Array.isArray(exactClass.sections) && exactClass.sections.length > 0) {
          report.invalidClassOrSectionReferences.push({
            source: 'User.assignedClasses',
            teacherId: tid,
            email: teacher.email,
            value: token,
            reason: 'Bare class name used for sectioned class',
          });
        }
        continue;
      }

      const lastDash = token.lastIndexOf('-');
      if (lastDash <= 0) {
        report.invalidClassOrSectionReferences.push({
          source: 'User.assignedClasses',
          teacherId: tid,
          email: teacher.email,
          value: token,
          reason: 'Unknown class reference',
        });
        continue;
      }
      const clsName = token.slice(0, lastDash);
      const secName = token.slice(lastDash + 1);
      const cls = classByName.get(clsName);
      if (!cls || !Array.isArray(cls.sections) || !cls.sections.includes(secName)) {
        report.invalidClassOrSectionReferences.push({
          source: 'User.assignedClasses',
          teacherId: tid,
          email: teacher.email,
          value: token,
          reason: cls ? `Section "${secName}" not in class "${clsName}"` : `Class "${clsName}" not found`,
        });
      }
    }

    // Teacher loses marks access if active and has zero valid section-matched class+subject assignments
    if (teacher.status !== 'inactive') {
      const hasValidMarksScope = teacherAssigns.some((a) => {
        const cls = classById.get(String(a.classId?._id || a.classId || ''));
        const sub = subjectById.get(String(a.subjectId?._id || a.subjectId || ''));
        if (!cls || !sub || String(sub.classId) !== String(cls._id)) return false;
        const clsSections = Array.isArray(cls.sections) ? cls.sections : [];
        if (clsSections.length === 0) return true;
        return Array.isArray(a.sections) && a.sections.some((sec) => clsSections.includes(sec));
      });
      if (!hasValidMarksScope) {
        report.teachersLosingMarksAccess.push({
          teacherId: tid,
          name: teacher.name,
          email: teacher.email,
          assignedClasses: assigned,
          assignmentCount: teacherAssigns.length,
        });
      }
    }
  }

  // Track (classId, section, subjectId) multi-teacher conflicts
  const slotTeachers = new Map();

  for (const a of assignments) {
    const aid = String(a._id);
    const tid = String(a.teacherId?._id || a.teacherId || '');
    const cid = String(a.classId?._id || a.classId || '');
    const sid = String(a.subjectId?._id || a.subjectId || '');

    const teacher = teacherById.get(tid);
    const cls = classById.get(cid);
    const sub = subjectById.get(sid);

    if (!teacher) {
      report.conflictingAssignments.push({
        assignmentId: aid,
        teacherId: tid,
        reason: 'Assignment points to missing or non-teacher user',
      });
    }

    if (!cls) {
      report.invalidClassOrSectionReferences.push({
        source: 'Assignment',
        assignmentId: aid,
        teacherId: tid,
        classId: cid,
        reason: 'Missing SchoolClass record',
      });
    }

    if (!sub) {
      report.invalidSubjectReferences.push({
        assignmentId: aid,
        teacherId: tid,
        subjectId: sid,
        reason: 'Missing Subject record',
      });
    } else if (cls && String(sub.classId) !== String(cls._id)) {
      report.invalidSubjectReferences.push({
        assignmentId: aid,
        teacherId: tid,
        classId: cid,
        subjectId: sid,
        subjectName: sub.name,
        reason: `Subject belongs to classId=${sub.classId}, not ${cls._id}`,
      });
    }

    if (cls) {
      const clsSections = Array.isArray(cls.sections) ? cls.sections.filter(Boolean) : [];
      const aSections = Array.isArray(a.sections) ? a.sections.filter(Boolean) : [];

      if (clsSections.length > 0 && aSections.length === 0) {
        report.assignmentsMissingSections.push({
          assignmentId: aid,
          teacherId: tid,
          className: cls.name,
          subjectName: sub?.name || sid,
          teacherAssignedClasses: teacher?.assignedClasses || [],
        });
      }

      if (clsSections.length === 0 && aSections.length > 0) {
        report.invalidClassOrSectionReferences.push({
          source: 'Assignment',
          assignmentId: aid,
          teacherId: tid,
          className: cls.name,
          sections: aSections,
          reason: 'Sections specified on unsectioned class',
        });
      }

      for (const sec of aSections) {
        if (!clsSections.includes(sec)) {
          report.invalidClassOrSectionReferences.push({
            source: 'Assignment',
            assignmentId: aid,
            teacherId: tid,
            className: cls.name,
            section: sec,
            reason: `Section "${sec}" not in class "${cls.name}"`,
          });
        } else if (teacher) {
          const expectedToken = `${cls.name}-${sec}`;
          const tClasses = Array.isArray(teacher.assignedClasses) ? teacher.assignedClasses : [];
          if (!tClasses.includes(expectedToken)) {
            report.assignmentsWithoutUserAssignedClass.push({
              assignmentId: aid,
              teacherId: tid,
              email: teacher.email,
              expectedToken,
              actualAssignedClasses: tClasses,
            });
          }
        }

        if (clsSections.includes(sec) && sub) {
          const slotKey = `${cid}::${sec}::${sid}`;
          if (!slotTeachers.has(slotKey)) slotTeachers.set(slotKey, new Set());
          slotTeachers.get(slotKey).add(tid);
        }
      }

      if (clsSections.length === 0 && teacher) {
        const tClasses = Array.isArray(teacher.assignedClasses) ? teacher.assignedClasses : [];
        if (!tClasses.includes(cls.name)) {
          report.assignmentsWithoutUserAssignedClass.push({
            assignmentId: aid,
            teacherId: tid,
            email: teacher.email,
            expectedToken: cls.name,
            actualAssignedClasses: tClasses,
          });
        }
      }
    }
  }

  for (const [slotKey, teachersSet] of slotTeachers.entries()) {
    if (teachersSet.size > 1) {
      const [cid, sec, sid] = slotKey.split('::');
      report.conflictingAssignments.push({
        classId: cid,
        className: classById.get(cid)?.name || cid,
        section: sec,
        subjectId: sid,
        subjectName: subjectById.get(sid)?.name || sid,
        teacherIds: Array.from(teachersSet),
        reason: 'Multiple teachers assigned to the same class, section, and subject',
      });
    }
  }

  return report;
};

module.exports = {
  normalizeSectionsForClass,
  validateAssignmentInput,
  syncTeacherDerivedProfile,
  createValidatedAssignment,
  updateValidatedAssignment,
  deleteValidatedAssignment,
  auditAssignmentConsistency,
};

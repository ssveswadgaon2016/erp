const Assignment = require('../models/Assignment');
const {
  isValidObjectId,
  sendSuccess,
  sendError,
} = require('../services/academic.service');
const {
  createValidatedAssignment,
  updateValidatedAssignment,
  deleteValidatedAssignment,
} = require('../services/assignment.service');

const assignTeacher = async (req, res) => {
  try {
    const { teacherId, classId, subjectId, sections, isClassTeacher } = req.body;
    const populatedAssignment = await createValidatedAssignment({
      teacherId,
      classId,
      subjectId,
      sections,
      isClassTeacher,
    });

    return sendSuccess(res, 201, 'Assignment created successfully', populatedAssignment);
  } catch (error) {
    if (error.code === 11000) {
      error.statusCode = 409;
      error.message = 'Duplicate teacher assignment';
    }

    return sendError(res, error);
  }
};

const updateAssignment = async (req, res) => {
  try {
    const updated = await updateValidatedAssignment(req.params.id, req.body);
    return sendSuccess(res, 200, 'Assignment updated successfully', updated);
  } catch (error) {
    if (error.code === 11000) {
      error.statusCode = 409;
      error.message = 'Duplicate teacher assignment';
    }

    return sendError(res, error);
  }
};

const deleteAssignment = async (req, res) => {
  try {
    const deleted = await deleteValidatedAssignment(req.params.id);
    return sendSuccess(res, 200, 'Assignment deleted successfully', deleted);
  } catch (error) {
    return sendError(res, error);
  }
};

const getAssignments = async (req, res) => {
  try {
    const filter = {};
    if (req.query.teacherId) {
      if (!isValidObjectId(req.query.teacherId)) {
        const error = new Error('Invalid teacherId');
        error.statusCode = 400;
        throw error;
      }
      filter.teacherId = req.query.teacherId;
    }

    const assignments = await Assignment.find(filter)
      .populate('teacherId', 'name email role status')
      .populate('classId', 'name sections')
      .populate('subjectId', 'name classId')
      .sort({ createdAt: -1 })
      .lean();

    return sendSuccess(res, 200, 'Operation successful', assignments);
  } catch (error) {
    return sendError(res, error);
  }
};

const getTeacherAssignments = async (req, res) => {
  try {
    const teacherId = req.params.teacherId || req.user._id.toString();

    if (!isValidObjectId(teacherId)) {
      const error = new Error('Invalid teacher id');
      error.statusCode = 400;
      throw error;
    }

    // Teacher can only fetch own assignments.
    if (req.user.role === 'teacher' && String(req.user._id) !== String(teacherId)) {
      const error = new Error('Teachers can only view their own assignments');
      error.statusCode = 403;
      throw error;
    }

    const assignments = await Assignment.find({ teacherId })
      .populate('teacherId', 'name email role status')
      .populate('classId', 'name sections')
      .populate('subjectId', 'name classId')
      .sort({ createdAt: -1 })
      .lean();

    return sendSuccess(res, 200, 'Operation successful', assignments);
  } catch (error) {
    return sendError(res, error);
  }
};

module.exports = {
  assignTeacher,
  updateAssignment,
  deleteAssignment,
  getAssignments,
  getTeacherAssignments,
};

const mongoose = require('mongoose');

const ENROLLMENT_STATUSES = ['enrolled', 'promoted', 'retained', 'left', 'graduated', 'corrected'];

const studentEnrollmentSchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
      index: true,
    },
    academicYear: {
      type: String,
      required: true,
      trim: true,
    },
    classId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SchoolClass',
      default: null,
    },
    className: {
      type: String,
      required: true,
      trim: true,
    },
    section: {
      type: String,
      trim: true,
      default: '',
    },
    rollNumber: {
      type: Number,
      default: null,
    },
    status: {
      type: String,
      enum: ENROLLMENT_STATUSES,
      default: 'enrolled',
    },
    promotedFromYear: {
      type: String,
      trim: true,
      default: '',
    },
    promotedToYear: {
      type: String,
      trim: true,
      default: '',
    },
    promotionBatchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PromotionBatch',
      default: null,
    },
    remarks: {
      type: String,
      trim: true,
      default: '',
    },
    recordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    correctedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    correctedAt: {
      type: Date,
      default: null,
    },
    correctionReason: {
      type: String,
      trim: true,
      default: '',
    },
  },
  {
    timestamps: true,
  }
);

studentEnrollmentSchema.index(
  { studentId: 1, academicYear: 1 },
  { unique: true, name: 'unique_enrollment_student_year' }
);
studentEnrollmentSchema.index({ academicYear: 1, className: 1, section: 1 });

const StudentEnrollment = mongoose.model('StudentEnrollment', studentEnrollmentSchema);

module.exports = {
  StudentEnrollment,
  ENROLLMENT_STATUSES,
};

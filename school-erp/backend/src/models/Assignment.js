const mongoose = require('mongoose');

const assignmentSchema = new mongoose.Schema(
  {
    teacherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    classId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SchoolClass',
      required: true,
    },
    subjectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Subject',
      required: true,
    },
    sections: {
      type: [String],
      default: [],
    },
    isClassTeacher: {
      type: Boolean,
      default: false,
    },
    version: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
  }
);

assignmentSchema.pre('save', function normalizeSections() {
  if (Array.isArray(this.sections)) {
    this.sections = [...new Set(this.sections.map((section) => String(section || '').trim()).filter(Boolean))];
  }
});

assignmentSchema.index({ teacherId: 1, classId: 1, subjectId: 1 }, { unique: true });

const Assignment = mongoose.model('Assignment', assignmentSchema);

module.exports = Assignment;
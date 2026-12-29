/**
 * Read-only Teacher Assignment Reconciliation & Consistency Audit
 *
 * Usage:
 *   MONGO_URI="..." node backend/scripts/auditAssignments.js
 *
 * Never mutates any database collection. Outputs JSON summary identifying:
 *  - Teachers with User.assignedClasses but no Assignment records
 *  - Assignment records missing corresponding User.assignedClasses tokens
 *  - Legacy Assignment records missing sections on sectioned classes
 *  - Invalid class, section, or subject references
 *  - Multi-teacher conflicts or orphaned references
 *  - Active teachers who lose marks access under fail-closed Assignment checks
 */

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const mongoose = require('mongoose');
const { User } = require('../src/models/User');
const SchoolClass = require('../src/models/SchoolClass');
const Subject = require('../src/models/Subject');
const Assignment = require('../src/models/Assignment');
const { auditAssignmentConsistency } = require('../src/services/assignment.service');

async function runAudit() {
  if (!process.env.MONGO_URI) {
    console.error('MONGO_URI environment variable is required.');
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGO_URI);
  try {
    const [users, classes, subjects, assignments] = await Promise.all([
      User.find({ role: 'teacher' }).select('name email role status subject assignedClasses').lean(),
      SchoolClass.find().select('name sections').lean(),
      Subject.find().select('name classId').lean(),
      Assignment.find().select('teacherId classId subjectId sections isClassTeacher').lean(),
    ]);

    const report = auditAssignmentConsistency({ users, classes, subjects, assignments });
    console.log(JSON.stringify({
      auditedAt: new Date().toISOString(),
      totals: {
        teachers: users.length,
        classes: classes.length,
        subjects: subjects.length,
        assignments: assignments.length,
      },
      findings: report,
    }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

runAudit().catch((err) => {
  console.error('Audit failed:', err.message);
  process.exit(1);
});

const { Student } = require('../models/Student');
const { User } = require('../models/User');
const Attendance = require('../models/Attendance');
const Fee = require('../models/Fee');
const Payment = require('../models/Payment');
const { Expense } = require('../models/Expense');
const { Notice } = require('../models/Notice');
const { Exam } = require('../models/Exam');
const Assignment = require('../models/Assignment');
const { Homework } = require('../models/Homework');
const Mark = require('../models/Mark');
const { sendSuccess, sendError } = require('../services/academic.service');
const {
  calculateSchoolFeeSnapshot,
  isSuccessfulPayment,
} = require('../services/feeCalculation.service');

const toStartOfDay = (date) => {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
};

const toEndOfDay = (date) => {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
};

const getAttendancePercent = async () => {
  const records = await Attendance.find({}, { students: 1 }).lean();

  let present = 0;
  let marked = 0;

  records.forEach((record) => {
    (record.students || []).forEach((entry) => {
      if (entry.status === 'present') present += 1;
      marked += 1;
    });
  });

  if (!marked) return 0;
  return Number(((present / marked) * 100).toFixed(1));
};

const getTodayAttendanceTotals = async (startOfDay, endOfDay) => {
  const summary = await Attendance.aggregate([
    {
      $match: {
        date: {
          $gte: startOfDay,
          $lte: endOfDay,
        },
      },
    },
    { $unwind: '$students' },
    {
      $group: {
        _id: null,
        presentStudents: {
          $sum: {
            $cond: [{ $eq: ['$students.status', 'present'] }, 1, 0],
          },
        },
        totalMarked: { $sum: 1 },
      },
    },
  ]);

  return {
    presentStudents: summary[0]?.presentStudents || 0,
    totalMarked: summary[0]?.totalMarked || 0,
  };
};

const getTodayPresentTeachers = async (startOfDay, endOfDay) => {
  const classSummary = await Attendance.aggregate([
    {
      $match: {
        date: {
          $gte: startOfDay,
          $lte: endOfDay,
        },
      },
    },
    {
      $group: {
        _id: null,
        classIds: { $addToSet: '$classId' },
      },
    },
  ]);

  const classIds = classSummary[0]?.classIds || [];
  if (!classIds.length) {
    return 0;
  }

  const SchoolClass = require('../models/SchoolClass');
  const classes = await SchoolClass.find({ _id: { $in: classIds } }).lean();
  const classNames = classes.map(c => c.name);

  const activeTeachers = await User.find({ role: 'teacher', status: 'active' }).lean();
  let presentCount = 0;
  for (const teacher of activeTeachers) {
    const assigned = teacher.assignedClasses || [];
    const isPresent = assigned.some(a => classNames.some(cName => a.startsWith(cName)));
    if (isPresent) presentCount++;
  }

  return presentCount;
};

const getDashboardStats = async (req, res) => {
  try {
    const role = String(req.user?.role || '').trim().toUpperCase();
    const today = new Date();
    const startOfDay = toStartOfDay(today);
    const endOfDay = toEndOfDay(today);

    if (role === 'ADMIN') {
      const [
        totalStudents,
        totalTeachers,
        attendancePercent,
        feeSnapshot,
        todayAttendanceSummary,
        presentTeachersToday,
      ] = await Promise.all([
        Student.countDocuments({ status: 'active' }),
        User.countDocuments({ role: 'teacher', status: 'active' }),
        getAttendancePercent(),
        calculateSchoolFeeSnapshot({ status: 'active', includePaymentHistory: false }),
        getTodayAttendanceTotals(startOfDay, endOfDay),
        getTodayPresentTeachers(startOfDay, endOfDay),
      ]);

      return sendSuccess(res, 200, 'Dashboard stats fetched', {
        totalStudents,
        presentStudents: todayAttendanceSummary.presentStudents,
        todayMarkedStudents: todayAttendanceSummary.totalMarked,
        totalTeachers,
        presentTeachersToday,
        attendancePercent,
        academicYear: feeSnapshot.academicYear,
        pendingFees: feeSnapshot.schoolTotals.pendingFees,
        activeExpectedFees: feeSnapshot.schoolTotals.totalFees,
        activeCollectedFees: feeSnapshot.schoolTotals.collectedFees,
        unconfiguredFeeStudents: feeSnapshot.schoolTotals.unconfiguredCount,
      });
    }

    if (role === 'CLERK') {
      const [todayAdmissions, todayPayments, pendingDocuments] = await Promise.all([
        Student.countDocuments({ createdAt: { $gte: startOfDay, $lte: endOfDay } }),
        Payment.find({ date: { $gte: startOfDay, $lte: endOfDay } })
          .select('amount status feeCategory')
          .lean(),
        Student.countDocuments({
          $or: [
            { documents: { $exists: false } },
            { documents: { $size: 0 } },
          ],
        }),
      ]);

      const successfulToday = todayPayments.filter(isSuccessfulPayment);
      let todayCurrentYearCollection = 0;
      let todayOldFeesCollection = 0;
      for (const p of successfulToday) {
        const amt = Number(p.amount) || 0;
        const cat = String(p.feeCategory || 'current_year').trim().toLowerCase();
        if (cat === 'old_dues') todayOldFeesCollection += amt;
        else todayCurrentYearCollection += amt;
      }
      const todayCollection = todayCurrentYearCollection + todayOldFeesCollection;

      return sendSuccess(res, 200, 'Dashboard stats fetched', {
        todayAdmissions,
        todayCollection,
        todayCurrentYearCollection,
        todayOldFeesCollection,
        todayReceiptsCount: successfulToday.length,
        pendingDocuments,
      });
    }

    if (role === 'TEACHER') {
      const assigned = req.user.assignedClasses || [];
      const SchoolClass = require('../models/SchoolClass');
      const allClasses = await SchoolClass.find().lean();
      const validClassIds = allClasses
        .filter((c) => {
          const exactMatch = assigned.includes(c.name);
          const sectionMatch = c.sections && c.sections.some((sec) => assigned.includes(`${c.name}-${sec}`));
          return exactMatch || sectionMatch;
        })
        .map((c) => c._id);

      const [todayAttendanceRecords, activeHomework] = await Promise.all([
        Attendance.countDocuments({
          date: { $gte: startOfDay, $lte: endOfDay },
          classId: { $in: validClassIds },
        }),
        Homework.countDocuments({ teacherId: req.user._id, status: 'Active' }),
      ]);

      const teacherAssignments = assigned.length;
      return sendSuccess(res, 200, 'Dashboard stats fetched', {
        todayClasses: teacherAssignments,
        pendingAttendance: Math.max(0, teacherAssignments - todayAttendanceRecords),
        pendingHomework: activeHomework,
      });
    }

    const error = new Error('You do not have permission to access dashboard stats');
    error.statusCode = 403;
    throw error;
  } catch (error) {
    return sendError(res, error);
  }
};

const getRecentActivity = async (req, res) => {
  try {
    const role = String(req.user?.role || '').trim().toUpperCase();
    const includeFinancial = role === 'ADMIN' || role === 'CLERK';

    const [recentStudents, recentPayments, recentNotices, recentExams] = await Promise.all([
      includeFinancial ? Student.find().sort({ createdAt: -1 }).limit(3).lean() : Promise.resolve([]),
      includeFinancial
        ? Payment.find({ status: { $nin: ['failed', 'cancelled', 'reversed'] } })
            .sort({ date: -1, createdAt: -1 })
            .limit(3)
            .populate('studentId', 'name academic')
            .lean()
        : Promise.resolve([]),
      Notice.find().sort({ createdAt: -1 }).limit(3).lean(),
      Exam.find().sort({ createdAt: -1 }).limit(3).lean(),
    ]);

    const items = [];

    recentStudents.forEach((student) => {
      items.push({
        id: `student-${student._id}`,
        action: 'New student admitted',
        detail: `${student.name} — Class ${student.academic?.class || ''}-${student.academic?.section || ''}`,
        createdAt: student.createdAt,
      });
    });

    recentPayments.filter(isSuccessfulPayment).forEach((payment) => {
      const isOldDues = String(payment.feeCategory || 'current_year').trim().toLowerCase() === 'old_dues';
      items.push({
        id: `payment-${payment._id}`,
        action: isOldDues ? 'Old fee collected' : 'Fee collected',
        detail: `Rs. ${payment.amount} from ${payment.studentId?.name || 'Student'}`,
        createdAt: payment.date || payment.createdAt,
      });
    });

    recentNotices.forEach((notice) => {
      items.push({
        id: `notice-${notice._id}`,
        action: 'Notice published',
        detail: notice.title,
        createdAt: notice.createdAt,
      });
    });

    recentExams.forEach((exam) => {
      items.push({
        id: `exam-${exam._id}`,
        action: 'Exam schedule updated',
        detail: exam.name,
        createdAt: exam.updatedAt || exam.createdAt,
      });
    });

    items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const now = Date.now();
    const formatted = items.slice(0, 10).map((item) => {
      const diffMs = Math.max(0, now - new Date(item.createdAt).getTime());
      const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
      const diffDays = Math.floor(diffHours / 24);

      let time = 'just now';
      if (diffDays > 0) {
        time = `${diffDays} day${diffDays > 1 ? 's' : ''} ago`;
      } else if (diffHours > 0) {
        time = `${diffHours} hour${diffHours > 1 ? 's' : ''} ago`;
      }

      return {
        id: item.id,
        action: item.action,
        detail: item.detail,
        time,
      };
    });

    return sendSuccess(res, 200, 'Recent activity fetched', formatted);
  } catch (error) {
    return sendError(res, error);
  }
};

module.exports = {
  getDashboardStats,
  getRecentActivity,
};

import { useCallback, useEffect, useState } from 'react';
import {
  getAllStudentsForReports,
  getAttendance,
  getExpenses,
  getFeeReceiptsAnalytics,
  getPendingFeesOverview,
  getTeachers,
  mapFeeStatus,
} from '../../services/api';
import PageHeader from '../../components/PageHeader';
import Button from '../../components/Button';
import { Download, BarChart3, TrendingUp, Users, Wallet } from 'lucide-react';
import { exportRowsToPdf } from '../../utils/pdfExport';
import { formatCurrency } from '../../utils/helpers';

const REPORT_CARDS = [
  { key: 'student-performance', title: 'Student Performance Report', desc: 'View detailed academic performance reports for all students.', icon: TrendingUp, color: 'bg-blue-50 text-blue-600' },
  { key: 'attendance', title: 'Attendance Report', desc: 'Class-wise and student-wise attendance analysis.', icon: BarChart3, color: 'bg-emerald-50 text-emerald-600' },
  { key: 'fees', title: 'Fee Collection Report', desc: 'Comprehensive fee collection and defaulter reports.', icon: Download, color: 'bg-amber-50 text-amber-600' },
  { key: 'expenses', title: 'Expense Report', desc: 'Posted and reversed school expenses, strictly separate from fee collections.', icon: Wallet, color: 'bg-rose-50 text-rose-600' },
  { key: 'staff', title: 'Staff Report', desc: 'Teacher and staff information reports.', icon: Users, color: 'bg-violet-50 text-violet-600' },
];

const AdminReports = () => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expenseSummary, setExpenseSummary] = useState(null);
  const [activeReport, setActiveReport] = useState('');

  const loadExpenseSummary = useCallback(async () => {
    setLoading(true);
    setError('');

    try {
      const data = await getExpenses();
      setExpenseSummary(data?.summary || null);
    } catch (err) {
      setError(err.message || 'Unable to load expense summary.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadExpenseSummary();
  }, [loadExpenseSummary]);

  const handleExportAll = () => {
    exportRowsToPdf({
      title: 'Admin Reports Summary',
      fileName: `admin-reports-${Date.now()}.pdf`,
      summaryLines: [
        `Total Expenses: ${expenseSummary?.totalExpense || 0}`,
        `Total Records: ${expenseSummary?.count || 0}`,
      ],
      columns: [
        { header: 'Report Name', key: 'title' },
        { header: 'Description', key: 'desc' },
      ],
      rows: REPORT_CARDS,
    });
  };

  const handleGenerateReport = async (reportKey) => {
    setActiveReport(reportKey);
    setError('');

    try {
      if (reportKey === 'student-performance') {
        const [students, feeOverview] = await Promise.all([
          getAllStudentsForReports({ pageSize: 100 }),
          getPendingFeesOverview().catch(() => null),
        ]);

        const feeStatusByStudent = new Map(
          (feeOverview?.studentWiseDetails || []).map((row) => [
            row.id,
            mapFeeStatus(row.status) || 'N/A',
          ])
        );

        const rows = students.map((student) => ({
          ...student,
          feeStatus: feeStatusByStudent.get(student.id) || student.feeStatus || 'N/A',
        }));

        exportRowsToPdf({
          title: 'Student Performance Report',
          fileName: `student-performance-${Date.now()}.pdf`,
          summaryLines: [`Total Students: ${rows.length}`],
          columns: [
            { header: 'Student Name', key: 'name' },
            { header: 'Class', key: 'class' },
            { header: 'Gender', key: 'gender' },
            { header: 'Status', key: 'status' },
            { header: 'Fee Status', key: 'feeStatus' },
          ],
          rows,
        });

        return;
      }

      if (reportKey === 'attendance') {
        const attendance = await getAttendance();
        const avgAttendance = attendance.length
          ? (attendance.reduce((sum, row) => sum + row.percentage, 0) / attendance.length).toFixed(1)
          : '0.0';

        exportRowsToPdf({
          title: 'Attendance Report',
          fileName: `attendance-report-${Date.now()}.pdf`,
          summaryLines: [
            `Total Classes: ${attendance.length}`,
            `Average Attendance: ${avgAttendance}%`,
          ],
          columns: [
            { header: 'Class', key: 'class' },
            { header: 'Date', key: 'date' },
            { header: 'Present', key: 'present' },
            { header: 'Absent', key: 'absent' },
            { header: 'Total', key: 'total' },
            { header: 'Attendance %', key: 'percentageText' },
          ],
          rows: attendance.map((item) => ({
            ...item,
            percentageText: `${item.percentage}%`,
          })),
        });

        return;
      }

      if (reportKey === 'fees') {
        const [analytics, feeOverview] = await Promise.all([
          getFeeReceiptsAnalytics({ academicYear: 'all' }),
          getPendingFeesOverview().catch(() => null),
        ]);

        const receipts = analytics?.receipts || [];
        const summary = analytics?.summary || {};
        const summaryLines = [
          `Total Receipts (All-Time, Incl. Inactive/TC): ${summary.receiptCount ?? receipts.length}`,
          `Total Collected (All-Time): ${formatCurrency(summary.allTimeTotal || 0)}`,
          `Active Students Collected: ${formatCurrency(summary.activeCollected || 0)}`,
          `Inactive / TC Collected: ${formatCurrency(summary.inactiveCollected || 0)}`,
        ];

        if (feeOverview?.schoolTotals) {
          summaryLines.push(
            `Current Active Expected (${feeOverview.academicYear}): ${formatCurrency(feeOverview.schoolTotals.totalFees || 0)}`,
            `Current Active Pending (${feeOverview.academicYear}): ${formatCurrency(feeOverview.schoolTotals.pendingFees || 0)}`
          );
        }

        exportRowsToPdf({
          title: 'Fee Collection Report (Payment-Backed)',
          fileName: `fee-collection-${Date.now()}.pdf`,
          summaryLines,
          columns: [
            { header: 'Receipt No', key: 'receiptText' },
            { header: 'Student', key: 'student' },
            { header: 'Student Status', key: 'studentStatusLabel' },
            { header: 'Class', key: 'class' },
            { header: 'Amount', key: 'amountText' },
            { header: 'Date', key: 'dateText' },
            { header: 'Mode', key: 'mode' },
            { header: 'Category', key: 'feeCategory' },
          ],
          rows: receipts.map((item) => ({
            ...item,
            receiptText: `#${item.receiptNo}`,
            studentStatusLabel:
              item.studentStatus === 'inactive'
                ? item.isTCIssued
                  ? 'Inactive (TC)'
                  : 'Inactive'
                : item.studentStatus || '-',
            amountText: formatCurrency(item.amount),
            dateText: item.date ? new Date(item.date).toISOString().split('T')[0] : '-',
            feeCategory: item.feeCategory || 'current_year',
          })),
        });

        return;
      }

      if (reportKey === 'expenses') {
        const expData = await getExpenses();
        const rows = expData?.expenses || [];
        const sum = expData?.summary || {};
        exportRowsToPdf({
          title: 'School Expense Report (Separate from Fee Collections)',
          fileName: `expense-report-${Date.now()}.pdf`,
          summaryLines: [
            `Net Posted Expenses: ${formatCurrency(sum.totalExpense || 0)} (${sum.count || 0} posted)`,
            `Reversed Expenses (Excluded from Net): ${formatCurrency(sum.reversedTotal || 0)} (${sum.reversedCount || 0} reversed)`,
          ],
          columns: [
            { header: 'Voucher', key: 'voucherNo' },
            { header: 'Date', key: 'dateText' },
            { header: 'Title', key: 'title' },
            { header: 'Category', key: 'catLabel' },
            { header: 'Vendor', key: 'vendorName' },
            { header: 'Mode', key: 'paymentMode' },
            { header: 'Amount', key: 'amountText' },
            { header: 'Status', key: 'statusText' },
          ],
          rows: rows.map((item) => ({
            ...item,
            voucherNo: item.voucherNo || '-',
            dateText: item.date ? new Date(item.date).toISOString().split('T')[0] : '-',
            catLabel: item.categoryLabel || item.category,
            vendorName: item.vendor?.name || '-',
            amountText: formatCurrency(item.amount),
            statusText: String(item.status || 'posted').toUpperCase(),
          })),
        });
        return;
      }

      if (reportKey === 'staff') {
        const teachers = await getTeachers();

        exportRowsToPdf({
          title: 'Staff Report',
          fileName: `staff-report-${Date.now()}.pdf`,
          summaryLines: [`Total Teachers: ${teachers.length}`],
          columns: [
            { header: 'Teacher Name', key: 'name' },
            { header: 'Subject', key: 'subject' },
            { header: 'Phone', key: 'phone' },
            { header: 'Email', key: 'email' },
            { header: 'Classes', key: 'classesText' },
            { header: 'Status', key: 'status' },
          ],
          rows: teachers.map((item) => ({
            ...item,
            classesText: item.classes?.join(', ') || '—',
          })),
        });
      }
    } catch (err) {
      setError(err.message || 'Unable to generate report.');
    } finally {
      setActiveReport('');
    }
  };

  return (
    <div>
      {error && (
        <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg">
          {error}
        </div>
      )}

      <PageHeader
        title="Reports"
        subtitle={loading ? 'Loading report summary...' : `Net Posted Expenses: ${formatCurrency(expenseSummary?.totalExpense || 0)}`}
      >
        <Button variant="secondary" onClick={handleExportAll}><Download className="w-4 h-4" /> Export All</Button>
      </PageHeader>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {REPORT_CARDS.map((report) => (
          <div key={report.title} className="card p-6 hover:shadow-md transition-shadow cursor-pointer">
            <div className="flex items-start gap-4">
              <div className={`p-3 rounded-xl ${report.color}`}>
                <report.icon className="w-6 h-6" />
              </div>
              <div className="flex-1">
                <h3 className="text-base font-semibold text-slate-800">{report.title}</h3>
                <p className="text-sm text-slate-500 mt-1">{report.desc}</p>
                <button
                  onClick={() => handleGenerateReport(report.key)}
                  disabled={activeReport === report.key}
                  className="text-sm text-slate-700 font-medium mt-3 hover:underline disabled:text-slate-400 disabled:no-underline"
                >
                  {activeReport === report.key ? 'Generating...' : 'Generate Report →'}
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

export default AdminReports;

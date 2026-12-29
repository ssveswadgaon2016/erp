import { useState, useCallback, useEffect } from 'react';
import { getFeeReceiptHtml, getFeeReceiptsAnalytics } from '../../services/api';
import PageHeader from '../../components/PageHeader';
import Button from '../../components/Button';
import { Printer, Download, TrendingUp, Calendar, CreditCard, Filter } from 'lucide-react';
import { formatCurrency } from '../../utils/helpers';
import { exportRowsToPdf } from '../../utils/pdfExport';

const EMPTY_SUMMARY = {
  todayTotal: 0,
  weekTotal: 0,
  monthTotal: 0,
  allTimeTotal: 0,
  overallCollected: 0,
  currentYearCollected: 0,
  oldFeesCollected: 0,
  activeCollected: 0,
  inactiveCollected: 0,
  receiptCount: 0,
  todayReceiptCount: 0,
  reversedCount: 0,
  reversedTotal: 0,
};

const AdminFeeAnalytics = () => {
  const [receipts, setReceipts] = useState([]);
  const [summary, setSummary] = useState(EMPTY_SUMMARY);
  const [loading, setLoading] = useState(true);
  const [downloadingId, setDownloadingId] = useState('');
  const [error, setError] = useState('');
  const [timeFilter, setTimeFilter] = useState('all'); // 'today', 'week', 'month', 'all'

  const loadReceipts = useCallback(async (period = 'all') => {
    setLoading(true);
    setError('');

    try {
      const analytics = await getFeeReceiptsAnalytics({ academicYear: 'all', period });
      const allReceipts = (analytics?.receipts || []).map((payment) => ({
        id: payment.id,
        receiptNo: payment.receiptNo,
        studentId: payment.studentId,
        student: payment.student,
        studentStatus: payment.studentStatus,
        class: payment.class,
        amount: payment.amount,
        dateObj: new Date(payment.date),
        date: new Date(payment.date).toISOString().split('T')[0],
        mode: String(payment.mode || '').toUpperCase(),
        obligationAcademicYear: payment.obligationAcademicYear || payment.academicYear || '',
        collectionAcademicYear: payment.collectionAcademicYear || payment.academicYear || '',
        feeCategory: payment.feeCategory || 'current_year',
        status: payment.status || 'successful',
        isReversed: Boolean(payment.isReversed),
      }));

      setSummary({ ...EMPTY_SUMMARY, ...(analytics?.summary || {}) });
      setReceipts(allReceipts);
    } catch (err) {
      setError(err.message || 'Unable to load receipts.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadReceipts(timeFilter);
  }, [loadReceipts, timeFilter]);

  const filteredReceipts = receipts;

  const handleDownloadReceipt = async (receipt) => {
    setError('');
    setDownloadingId(receipt.id);

    try {
      const html = await getFeeReceiptHtml(receipt.studentId, receipt.id);
      const printWindow = window.open('', '_blank', 'width=1000,height=800');
      if (printWindow) {
        printWindow.document.open();
        printWindow.document.write(html);
        printWindow.document.close();
      } else {
        alert('Please allow popups for this site to print the receipt.');
      }
    } catch (err) {
      setError(err.message || 'Unable to download receipt.');
    } finally {
      setDownloadingId('');
    }
  };

  const handleExport = () => {
    let filterTitle = 'All Time';
    let totalExportAmount = summary.allTimeTotal;
    if (timeFilter === 'today') {
      filterTitle = 'Today';
      totalExportAmount = summary.todayTotal;
    } else if (timeFilter === 'week') {
      filterTitle = 'This Week';
      totalExportAmount = summary.weekTotal;
    } else if (timeFilter === 'month') {
      filterTitle = 'This Month';
      totalExportAmount = summary.monthTotal;
    }

    exportRowsToPdf({
      title: `Fee Analytics Report - ${filterTitle}`,
      fileName: `fee-analytics-${timeFilter}-${Date.now()}.pdf`,
      summaryLines: [
        `Period: ${filterTitle}`,
        `Total Transactions: ${filteredReceipts.length}`,
        `Total Revenue: ${formatCurrency(totalExportAmount)}`,
      ],
      columns: [
        { header: 'Receipt No', key: 'receiptText' },
        { header: 'Student', key: 'student' },
        { header: 'Class', key: 'class' },
        { header: 'Amount', key: 'amountText' },
        { header: 'Date', key: 'dateText' },
        { header: 'Payment Mode', key: 'mode' },
      ],
      rows: filteredReceipts.map((row) => ({
        ...row,
        receiptText: `#${row.receiptNo}`,
        amountText: formatCurrency(row.amount),
        dateText: row.dateObj.toLocaleDateString(),
      })),
    });
  };

  if (loading) return <div className="flex items-center justify-center h-64"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-slate-800" /></div>;

  return (
    <div>
      {error && (
        <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg">
          {error}
        </div>
      )}

      <PageHeader title="Fee Analytics" subtitle="Track and analyze fee collections across periods">
        <Button variant="secondary" onClick={handleExport}><Download className="w-4 h-4" /> Export Report</Button>
      </PageHeader>

      <div className="grid grid-cols-1 sm:grid-cols-4 gap-4 mb-6">
        <div className="card p-5">
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 bg-emerald-50 rounded-lg text-emerald-600">
              <Calendar className="w-5 h-5" />
            </div>
            <p className="text-sm font-medium text-slate-500">Today's Collection</p>
          </div>
          <p className="text-2xl font-bold text-slate-800">{formatCurrency(summary.todayTotal)}</p>
        </div>
        
        <div className="card p-5">
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 bg-blue-50 rounded-lg text-blue-600">
              <TrendingUp className="w-5 h-5" />
            </div>
            <p className="text-sm font-medium text-slate-500">This Week's Collection</p>
          </div>
          <p className="text-2xl font-bold text-slate-800">{formatCurrency(summary.weekTotal)}</p>
        </div>
        
        <div className="card p-5">
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 bg-indigo-50 rounded-lg text-indigo-600">
              <CreditCard className="w-5 h-5" />
            </div>
            <p className="text-sm font-medium text-slate-500">This Month's Collection</p>
          </div>
          <p className="text-2xl font-bold text-slate-800">{formatCurrency(summary.monthTotal)}</p>
        </div>

        <div className="card p-5">
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 bg-slate-100 rounded-lg text-slate-600">
              <Filter className="w-5 h-5" />
            </div>
            <p className="text-sm font-medium text-slate-500">All-Time Collection</p>
          </div>
          <p className="text-2xl font-bold text-slate-800">{formatCurrency(summary.allTimeTotal)}</p>
          <p className="text-[11px] text-slate-500 mt-1">
            Current: {formatCurrency(summary.currentYearCollected)} · Old: {formatCurrency(summary.oldFeesCollected)}
          </p>
        </div>
      </div>

      <div className="card overflow-hidden">
        <div className="p-4 border-b border-slate-100 flex items-center justify-between">
          <h3 className="font-semibold text-slate-800">Transaction History</h3>
          <div className="flex bg-slate-100 p-1 rounded-lg">
            <button
              onClick={() => setTimeFilter('today')}
              className={`px-3 py-1.5 text-sm font-medium rounded-md transition-colors ${timeFilter === 'today' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500 hover:text-slate-700'}`}
            >
              Today
            </button>
            <button
              onClick={() => setTimeFilter('week')}
              className={`px-3 py-1.5 text-sm font-medium rounded-md transition-colors ${timeFilter === 'week' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500 hover:text-slate-700'}`}
            >
              This Week
            </button>
            <button
              onClick={() => setTimeFilter('month')}
              className={`px-3 py-1.5 text-sm font-medium rounded-md transition-colors ${timeFilter === 'month' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500 hover:text-slate-700'}`}
            >
              This Month
            </button>
            <button
              onClick={() => setTimeFilter('all')}
              className={`px-3 py-1.5 text-sm font-medium rounded-md transition-colors ${timeFilter === 'all' ? 'bg-white shadow-sm text-slate-800' : 'text-slate-500 hover:text-slate-700'}`}
            >
              All Time
            </button>
          </div>
        </div>
        
        {filteredReceipts.length > 0 ? (
          <table className="w-full">
            <thead className="bg-slate-50 border-b border-slate-100">
              <tr>
                <th className="table-header">Receipt No</th>
                <th className="table-header">Student</th>
                <th className="table-header">Class</th>
                <th className="table-header">Amount</th>
                <th className="table-header">Date</th>
                <th className="table-header">Payment Mode</th>
                <th className="table-header text-center">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredReceipts.map((r) => (
                <tr key={r.id} className="hover:bg-slate-50 transition-colors">
                  <td className="table-cell font-medium text-slate-800">#{r.receiptNo}</td>
                  <td className="table-cell">
                    {r.student}
                    {r.feeCategory === 'old_dues' && (
                      <span className="ml-2 px-1.5 py-0.5 text-[10px] font-semibold bg-amber-100 text-amber-700 rounded">Old Dues ({r.obligationAcademicYear})</span>
                    )}
                    {r.isReversed && (
                      <span className="ml-2 px-1.5 py-0.5 text-[10px] font-semibold bg-red-100 text-red-700 rounded">Reversed</span>
                    )}
                    {r.studentStatus === 'inactive' && (
                      <span className="ml-2 px-1.5 py-0.5 text-[10px] font-semibold bg-slate-100 text-slate-500 rounded">TC / Inactive</span>
                    )}
                  </td>
                  <td className="table-cell">{r.class}</td>
                  <td className="table-cell font-medium text-emerald-600">{formatCurrency(r.amount)}</td>
                  <td className="table-cell">{r.dateObj.toLocaleDateString()}</td>
                  <td className="table-cell">
                    <span className="px-2 py-1 bg-slate-100 text-slate-600 text-xs font-semibold rounded-md uppercase">
                      {r.mode}
                    </span>
                  </td>
                  <td className="table-cell text-center">
                    <button
                      className="p-1.5 rounded-lg hover:bg-slate-200 text-slate-600 transition-colors inline-flex items-center justify-center disabled:opacity-50"
                      title="Print Receipt"
                      onClick={() => handleDownloadReceipt(r)}
                      disabled={downloadingId === r.id}
                    >
                      <Printer className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="p-8 text-center text-slate-500">
            No transactions found for the selected period.
          </div>
        )}
      </div>
    </div>
  );
};

export default AdminFeeAnalytics;

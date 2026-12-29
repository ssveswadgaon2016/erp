import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getOldFees,
  searchOldFeeStudents,
  assignOldFee,
  adjustOldFee,
  collectOldFeePayment,
  getFeeReceiptHtml,
} from '../../services/api';
import PageHeader from '../../components/PageHeader';
import StatCard from '../../components/StatCard';
import DataTable from '../../components/DataTable';
import Modal from '../../components/Modal';
import FormInput from '../../components/FormInput';
import SelectInput from '../../components/SelectInput';
import Button from '../../components/Button';
import StatusBadge from '../../components/StatusBadge';
import { Plus, IndianRupee, History, Printer, Edit, ClipboardList, RefreshCw } from 'lucide-react';
import { formatCurrency } from '../../utils/helpers';

const generateAttemptKey = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `oldfee-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const AdminOldFees = () => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [data, setData] = useState({
    activeAcademicYear: '',
    summary: { totalAssigned: 0, totalCollected: 0, totalRemaining: 0, ledgerCount: 0 },
    overallCollection: { currentYearCollected: 0, oldFeesCollected: 0, overallCollected: 0 },
    records: [],
  });
  const [filterYear, setFilterYear] = useState('all');
  const [filterStatus, setFilterStatus] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');

  // Assign Old Dues Modal
  const [assignOpen, setAssignOpen] = useState(false);
  const [studentQuery, setStudentQuery] = useState('');
  const [studentOptions, setStudentOptions] = useState([]);
  const [assignForm, setAssignForm] = useState({
    studentId: '',
    obligationAcademicYear: '2024-2025',
    amount: '',
    remarks: '',
  });
  const [assignSaving, setAssignSaving] = useState(false);

  // Collect Old Fee Modal (idempotent + synchronous double-submit guard)
  const [collectOpen, setCollectOpen] = useState(false);
  const [selectedLedger, setSelectedLedger] = useState(null);
  const [collectForm, setCollectForm] = useState({ amount: '', mode: 'cash', date: '', remarks: '' });
  const [collectSaving, setCollectSaving] = useState(false);
  const collectSavingRef = useRef(false);
  const attemptKeyRef = useRef('');

  // Adjust Modal
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustForm, setAdjustForm] = useState({ amount: '', reason: '' });
  const [adjustSaving, setAdjustSaving] = useState(false);

  // History / Audit Modal
  const [historyOpen, setHistoryOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);

  const loadOldFees = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = {};
      if (filterYear && filterYear !== 'all') params.academicYear = filterYear;
      if (filterStatus && filterStatus !== 'all') params.status = filterStatus;
      if (searchTerm.trim()) params.search = searchTerm.trim();
      const res = await getOldFees(params);
      if (res) setData(res);
    } catch (err) {
      setError(err.message || 'Unable to load old fees.');
    } finally {
      setLoading(false);
    }
  }, [filterYear, filterStatus, searchTerm]);

  useEffect(() => {
    loadOldFees();
  }, [loadOldFees]);

  const handleLoadStudents = async (query = '') => {
    try {
      const list = await searchOldFeeStudents(query);
      setStudentOptions(
        list.map((s) => ({
          value: s._id,
          label: `${s.name} ${s.surname || ''}`.trim() + ` (${s.studentId} • ${s.academic?.class || ''}${s.academic?.section ? '-' + s.academic.section : ''})`,
        }))
      );
    } catch (err) {
      setError(err.message || 'Unable to search students.');
    }
  };

  const openAssignModal = () => {
    setError('');
    setSuccessMsg('');
    setAssignForm({ studentId: '', obligationAcademicYear: '2024-2025', amount: '', remarks: '' });
    setStudentQuery('');
    setAssignOpen(true);
    handleLoadStudents('');
  };

  const handleAssignSubmit = async () => {
    setError('');
    const amt = Number(assignForm.amount);
    if (!assignForm.studentId) return setError('Please select a student.');
    if (!Number.isInteger(amt) || amt < 1) return setError('Amount must be a whole rupee integer >= 1.');
    setAssignSaving(true);
    try {
      await assignOldFee({
        studentId: assignForm.studentId,
        obligationAcademicYear: assignForm.obligationAcademicYear.trim(),
        amount: amt,
        remarks: assignForm.remarks.trim(),
      });
      setAssignOpen(false);
      setSuccessMsg('Previous-year outstanding fee assigned successfully.');
      await loadOldFees();
    } catch (err) {
      setError(err.message || 'Unable to assign old fee.');
    } finally {
      setAssignSaving(false);
    }
  };

  const openCollectModal = (ledger) => {
    setError('');
    setSuccessMsg('');
    setSelectedLedger(ledger);
    setCollectForm({
      amount: String(ledger.remainingAmount || ''),
      mode: 'cash',
      date: new Date().toISOString().split('T')[0],
      remarks: '',
    });
    attemptKeyRef.current = generateAttemptKey();
    setCollectOpen(true);
  };

  const closeCollectModal = () => {
    if (collectSavingRef.current) return;
    attemptKeyRef.current = '';
    setCollectOpen(false);
  };

  const handleCollectFieldChange = (patch) => {
    attemptKeyRef.current = generateAttemptKey();
    setCollectForm((prev) => ({ ...prev, ...patch }));
  };

  const handleCollectSubmit = async () => {
    if (collectSavingRef.current || !selectedLedger) return;
    setError('');
    const amt = Number(collectForm.amount);
    if (!Number.isInteger(amt) || amt < 1) {
      setError('Payment amount must be a whole rupee integer >= 1.');
      return;
    }
    if (amt > selectedLedger.remainingAmount) {
      setError(`Payment cannot exceed remaining old balance (${formatCurrency(selectedLedger.remainingAmount)}).`);
      return;
    }
    if (!attemptKeyRef.current) {
      attemptKeyRef.current = generateAttemptKey();
    }

    collectSavingRef.current = true;
    setCollectSaving(true);
    try {
      await collectOldFeePayment(
        selectedLedger.feeId,
        {
          amount: amt,
          mode: collectForm.mode,
          date: collectForm.date || undefined,
          settlementReason:
            String(selectedLedger.studentStatus || '').toLowerCase() === 'inactive'
              ? (collectForm.remarks.trim() || 'Admin-authorized historical old-dues settlement')
              : undefined,
          breakdown: collectForm.remarks ? { other: 0, note: collectForm.remarks.trim() } : {},
        },
        attemptKeyRef.current
      );
      attemptKeyRef.current = '';
      setCollectOpen(false);
      setSuccessMsg('Old fee payment recorded successfully.');
      await loadOldFees();
    } catch (err) {
      // Preserve attemptKeyRef so an exact retry reuses the same idempotency key!
      setError(err.message || 'Unable to record old fee payment.');
    } finally {
      collectSavingRef.current = false;
      setCollectSaving(false);
    }
  };

  const openAdjustModal = (ledger) => {
    setError('');
    setSelectedLedger(ledger);
    setAdjustForm({ amount: String(ledger.assignedAmount), reason: '' });
    setAdjustOpen(true);
  };

  const handleAdjustSubmit = async () => {
    setError('');
    const amt = Number(adjustForm.amount);
    if (!Number.isInteger(amt) || amt < 0) return setError('Adjusted amount must be a whole rupee integer >= 0.');
    if (!adjustForm.reason.trim()) return setError('A reason is required for adjustment.');
    setAdjustSaving(true);
    try {
      await adjustOldFee(selectedLedger.feeId, {
        amount: amt,
        reason: adjustForm.reason.trim(),
        expectedVersion: selectedLedger.version,
      });
      setAdjustOpen(false);
      setSuccessMsg('Old fee ledger adjusted.');
      await loadOldFees();
    } catch (err) {
      setError(err.message || 'Unable to adjust old fee.');
    } finally {
      setAdjustSaving(false);
    }
  };

  const handlePrintReceipt = async (ledger, payment) => {
    setError('');
    try {
      const html = await getFeeReceiptHtml(ledger.studentMongoId, payment._id);
      const win = window.open('', '_blank', 'width=1000,height=800');
      if (win) {
        win.document.open();
        win.document.write(html);
        win.document.close();
      } else {
        setError('Please allow popups to print the receipt.');
      }
    } catch (err) {
      setError(err.message || 'Unable to print old fee receipt.');
    }
  };

  const statusLabel = (st) => {
    if (st === 'paid') return 'Paid';
    if (st === 'partial') return 'Partial';
    return 'Pending';
  };

  const yearOptions = [
    { value: 'all', label: 'All Previous Years' },
    ...Array.from(new Set(data.records.map((r) => r.obligationAcademicYear).filter(Boolean))).map((y) => ({
      value: y,
      label: y,
    })),
  ];

  const columns = [
    {
      key: 'studentName',
      label: 'Student',
      render: (val, row) => (
        <div>
          <p className="font-medium text-slate-800 flex items-center gap-2">
            <span>{val}</span>
            {String(row.studentStatus || '').toLowerCase() === 'inactive' && (
              <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-amber-100 text-amber-800">
                Inactive / TC
              </span>
            )}
          </p>
          <p className="text-xs text-slate-500">{row.studentId} • {row.classLabel || '—'}</p>
        </div>
      ),
    },
    { key: 'obligationAcademicYear', label: 'Dues Year' },
    { key: 'assignedAmount', label: 'Assigned', render: (v) => formatCurrency(v) },
    { key: 'collectedAmount', label: 'Collected', render: (v) => <span className="text-emerald-600 font-medium">{formatCurrency(v)}</span> },
    { key: 'remainingAmount', label: 'Remaining', render: (v) => <span className={v > 0 ? 'text-red-600 font-semibold' : 'text-slate-500'}>{formatCurrency(v)}</span> },
    { key: 'status', label: 'Status', render: (v) => <StatusBadge status={statusLabel(v)} /> },
    {
      key: 'actions',
      label: 'Actions',
      render: (_, row) => (
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => openCollectModal(row)}
            disabled={row.remainingAmount <= 0}
            className="p-1.5 rounded hover:bg-emerald-50 text-emerald-600 disabled:opacity-40"
            title="Collect Old Fee"
          >
            <IndianRupee className="w-4 h-4" />
          </button>
          <button
            onClick={() => openAdjustModal(row)}
            className="p-1.5 rounded hover:bg-blue-50 text-blue-600"
            title="Adjust Amount"
          >
            <Edit className="w-4 h-4" />
          </button>
          <button
            onClick={() => { setSelectedLedger(row); setHistoryOpen(true); }}
            className="p-1.5 rounded hover:bg-slate-100 text-slate-600"
            title="Receipts & Payment History"
          >
            <History className="w-4 h-4" />
          </button>
          <button
            onClick={() => { setSelectedLedger(row); setAuditOpen(true); }}
            className="p-1.5 rounded hover:bg-amber-50 text-amber-600"
            title="Audit Trail"
          >
            <ClipboardList className="w-4 h-4" />
          </button>
        </div>
      ),
    },
  ];

  return (
    <div>
      <PageHeader
        title="Old Fees Collection"
        subtitle={`Previous academic-year outstanding dues (Active Session: ${data.activeAcademicYear || '—'})`}
      >
        <Button variant="secondary" onClick={loadOldFees}><RefreshCw className="w-4 h-4" /> Refresh</Button>
        <Button onClick={openAssignModal}><Plus className="w-4 h-4" /> Assign Old Dues</Button>
      </PageHeader>

      {error && <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg">{error}</div>}
      {successMsg && <div className="mb-4 p-3 bg-emerald-50 border border-emerald-200 text-emerald-700 text-sm rounded-lg">{successMsg}</div>}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <StatCard title="Old Dues Assigned" value={formatCurrency(data.summary.totalAssigned)} icon={ClipboardList} color="bg-slate-700" />
        <StatCard title="Old Dues Collected" value={formatCurrency(data.summary.totalCollected)} icon={IndianRupee} color="bg-emerald-600" />
        <StatCard title="Old Dues Remaining" value={formatCurrency(data.summary.totalRemaining)} icon={History} color="bg-amber-600" />
        <StatCard
          title={`Overall Cash (${data.activeAcademicYear || 'Session'})`}
          value={formatCurrency(data.overallCollection.overallCollected)}
          trend="up"
          trendValue={`Cur: ${formatCurrency(data.overallCollection.currentYearCollected)} • Old: ${formatCurrency(data.overallCollection.oldFeesCollected)}`}
          color="bg-indigo-600"
        />
      </div>

      <div className="card p-4 mb-4 grid grid-cols-1 sm:grid-cols-3 gap-3">
        <FormInput
          label="Search Student / ID / GR"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          placeholder="Search name, code, GR..."
        />
        <SelectInput
          label="Dues Year"
          value={filterYear}
          onChange={(e) => setFilterYear(e.target.value)}
          options={yearOptions}
        />
        <SelectInput
          label="Status"
          value={filterStatus}
          onChange={(e) => setFilterStatus(e.target.value)}
          options={[
            { value: 'all', label: 'All' },
            { value: 'unpaid', label: 'Pending' },
            { value: 'partial', label: 'Partial' },
            { value: 'paid', label: 'Paid' },
          ]}
        />
      </div>

      <div className="card p-4">
        {loading ? (
          <div className="flex justify-center py-10"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-slate-800" /></div>
        ) : (
          <DataTable columns={columns} data={data.records} searchable={false} pageSize={10} />
        )}
      </div>

      {/* Assign Old Dues Modal */}
      <Modal isOpen={assignOpen} onClose={() => !assignSaving && setAssignOpen(false)} title="Assign Previous-Year Old Dues">
        <div className="space-y-4">
          <div className="flex gap-2 items-end">
            <div className="flex-1">
              <FormInput label="Filter Students" value={studentQuery} onChange={(e) => setStudentQuery(e.target.value)} placeholder="Type name, ID, or GR" />
            </div>
            <Button variant="secondary" onClick={() => handleLoadStudents(studentQuery)}>Search</Button>
          </div>
          <SelectInput
            label="Student"
            value={assignForm.studentId}
            onChange={(e) => setAssignForm((f) => ({ ...f, studentId: e.target.value }))}
            options={studentOptions}
            placeholder="Select student"
            required
          />
          <FormInput
            label="Obligation Academic Year (YYYY-YYYY)"
            value={assignForm.obligationAcademicYear}
            onChange={(e) => setAssignForm((f) => ({ ...f, obligationAcademicYear: e.target.value }))}
            placeholder="e.g. 2024-2025"
            required
          />
          <FormInput
            label="Outstanding Amount (Whole Rupees)"
            type="number"
            min="1"
            step="1"
            value={assignForm.amount}
            onChange={(e) => setAssignForm((f) => ({ ...f, amount: e.target.value }))}
            required
          />
          <FormInput
            label="Remarks"
            value={assignForm.remarks}
            onChange={(e) => setAssignForm((f) => ({ ...f, remarks: e.target.value }))}
            placeholder="Previous-year pending tuition / reason"
          />
        </div>
        <div className="flex justify-end gap-3 mt-6 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setAssignOpen(false)} disabled={assignSaving}>Cancel</Button>
          <Button onClick={handleAssignSubmit} disabled={assignSaving}>{assignSaving ? 'Saving...' : 'Assign Dues'}</Button>
        </div>
      </Modal>

      {/* Collect Old Fee Modal */}
      <Modal isOpen={collectOpen} onClose={closeCollectModal} title={`Collect Old Fee — ${selectedLedger?.studentName || ''}`}>
        <div className="space-y-4">
          <p className="text-sm text-slate-600">
            Session: <strong>{selectedLedger?.obligationAcademicYear}</strong> (Old Dues) • Remaining: <strong className="text-red-600">{formatCurrency(selectedLedger?.remainingAmount || 0)}</strong>
          </p>
          {String(selectedLedger?.studentStatus || '').toLowerCase() === 'inactive' && (
            <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800">
              Admin-only historical settlement exception: this student is <strong>inactive/TC-issued</strong>. Recording payment settles only <strong>{selectedLedger?.obligationAcademicYear}</strong> old dues and will <strong>not</strong> reactivate the student.
            </div>
          )}
          <FormInput
            label="Payment Amount (₹, Whole Rupees)"
            type="number"
            min="1"
            step="1"
            value={collectForm.amount}
            onChange={(e) => handleCollectFieldChange({ amount: e.target.value })}
            required
          />
          <SelectInput
            label="Payment Mode"
            value={collectForm.mode}
            onChange={(e) => handleCollectFieldChange({ mode: e.target.value })}
            options={[
              { value: 'cash', label: 'Cash' },
              { value: 'upi', label: 'UPI' },
              { value: 'bank', label: 'Bank Transfer' },
            ]}
            required
          />
          <FormInput
            label="Payment Date"
            type="date"
            value={collectForm.date}
            onChange={(e) => handleCollectFieldChange({ date: e.target.value })}
          />
          <FormInput
            label="Remarks (optional)"
            value={collectForm.remarks}
            onChange={(e) => handleCollectFieldChange({ remarks: e.target.value })}
          />
        </div>
        <div className="flex justify-end gap-3 mt-6 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={closeCollectModal} disabled={collectSaving}>Cancel</Button>
          <Button onClick={handleCollectSubmit} disabled={collectSaving}>{collectSaving ? 'Recording...' : 'Record Payment'}</Button>
        </div>
      </Modal>

      {/* Adjust Old Fee Modal */}
      <Modal isOpen={adjustOpen} onClose={() => !adjustSaving && setAdjustOpen(false)} title={`Adjust Old Dues — ${selectedLedger?.studentName || ''}`}>
        <div className="space-y-4">
          <p className="text-sm text-slate-600">
            Current Assigned: <strong>{formatCurrency(selectedLedger?.assignedAmount || 0)}</strong> • Collected: <strong>{formatCurrency(selectedLedger?.collectedAmount || 0)}</strong>
          </p>
          <FormInput
            label="New Assigned Amount (₹, Whole Rupees)"
            type="number"
            min="0"
            step="1"
            value={adjustForm.amount}
            onChange={(e) => setAdjustForm((f) => ({ ...f, amount: e.target.value }))}
            required
          />
          <FormInput
            label="Reason for Adjustment"
            value={adjustForm.reason}
            onChange={(e) => setAdjustForm((f) => ({ ...f, reason: e.target.value }))}
            placeholder="Mandatory audit reason"
            required
          />
        </div>
        <div className="flex justify-end gap-3 mt-6 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setAdjustOpen(false)} disabled={adjustSaving}>Cancel</Button>
          <Button onClick={handleAdjustSubmit} disabled={adjustSaving}>{adjustSaving ? 'Saving...' : 'Save Adjustment'}</Button>
        </div>
      </Modal>

      {/* Payment History & Receipts Modal */}
      <Modal isOpen={historyOpen} onClose={() => setHistoryOpen(false)} title={`Old Fee Receipts — ${selectedLedger?.studentName || ''}`}>
        <div className="space-y-3 max-h-[60vh] overflow-y-auto">
          {selectedLedger?.paymentHistory?.length ? (
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  <th className="px-3 py-2">Receipt</th>
                  <th className="px-3 py-2">Date</th>
                  <th className="px-3 py-2">Mode</th>
                  <th className="px-3 py-2">Amount</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2 text-center">Print</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {selectedLedger.paymentHistory.map((p) => (
                  <tr key={p._id}>
                    <td className="px-3 py-2 font-medium">#{p.receiptNo}</td>
                    <td className="px-3 py-2">{new Date(p.date).toLocaleDateString()}</td>
                    <td className="px-3 py-2 uppercase">{p.mode}</td>
                    <td className="px-3 py-2 font-medium">{formatCurrency(p.amount)}</td>
                    <td className="px-3 py-2">
                      <span className={`px-2 py-0.5 text-xs rounded ${p.status === 'reversed' ? 'bg-red-100 text-red-700' : 'bg-emerald-50 text-emerald-700'}`}>
                        {p.status || 'successful'}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-center">
                      <button onClick={() => handlePrintReceipt(selectedLedger, p)} className="p-1 rounded hover:bg-slate-100">
                        <Printer className="w-4 h-4" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-sm text-slate-500 py-4 text-center">No payments recorded yet.</p>
          )}
        </div>
      </Modal>

      {/* Audit Trail Modal */}
      <Modal isOpen={auditOpen} onClose={() => setAuditOpen(false)} title={`Audit Trail — ${selectedLedger?.studentName || ''}`}>
        <div className="space-y-2 max-h-[60vh] overflow-y-auto text-sm">
          {selectedLedger?.adjustments?.length ? (
            selectedLedger.adjustments.map((adj, idx) => (
              <div key={adj._id || idx} className="p-3 border border-slate-200 rounded-lg">
                <div className="flex justify-between">
                  <span className="font-semibold uppercase text-xs text-slate-700">{adj.type}</span>
                  <span className="text-xs text-slate-500">{adj.appliedAt ? new Date(adj.appliedAt).toLocaleString() : '—'}</span>
                </div>
                <p className="text-slate-800 mt-1">{adj.reason || '—'}</p>
                <p className="text-xs text-slate-500 mt-0.5">Amount: {formatCurrency(adj.amount)}</p>
              </div>
            ))
          ) : (
            <p className="text-sm text-slate-500 py-4 text-center">No audit entries found.</p>
          )}
        </div>
      </Modal>
    </div>
  );
};

export default AdminOldFees;

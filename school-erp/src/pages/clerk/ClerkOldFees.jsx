import { useCallback, useEffect, useRef, useState } from 'react';
import { getOldFees, collectOldFeePayment, getFeeReceiptHtml } from '../../services/api';
import PageHeader from '../../components/PageHeader';
import StatCard from '../../components/StatCard';
import DataTable from '../../components/DataTable';
import Modal from '../../components/Modal';
import FormInput from '../../components/FormInput';
import SelectInput from '../../components/SelectInput';
import Button from '../../components/Button';
import StatusBadge from '../../components/StatusBadge';
import { IndianRupee, History, Printer, ClipboardList, RefreshCw } from 'lucide-react';
import { formatCurrency } from '../../utils/helpers';

const generateAttemptKey = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `clerk-oldfee-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const ClerkOldFees = () => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [data, setData] = useState({
    activeAcademicYear: '',
    summary: { totalAssigned: 0, totalCollected: 0, totalRemaining: 0 },
    records: [],
  });
  const [searchTerm, setSearchTerm] = useState('');
  const [filterStatus, setFilterStatus] = useState('all');

  const [collectOpen, setCollectOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectedLedger, setSelectedLedger] = useState(null);
  const [collectForm, setCollectForm] = useState({ amount: '', mode: 'cash', date: '', remarks: '' });
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const attemptKeyRef = useRef('');

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = {};
      if (searchTerm.trim()) params.search = searchTerm.trim();
      if (filterStatus && filterStatus !== 'all') params.status = filterStatus;
      const res = await getOldFees(params);
      if (res) setData(res);
    } catch (err) {
      setError(err.message || 'Unable to load old fees.');
    } finally {
      setLoading(false);
    }
  }, [searchTerm, filterStatus]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const openCollect = (ledger) => {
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

  const closeCollect = () => {
    if (savingRef.current) return;
    attemptKeyRef.current = '';
    setCollectOpen(false);
  };

  const updateForm = (patch) => {
    attemptKeyRef.current = generateAttemptKey();
    setCollectForm((prev) => ({ ...prev, ...patch }));
  };

  const handleSave = async () => {
    if (savingRef.current || !selectedLedger) return;
    setError('');
    const amt = Number(collectForm.amount);
    if (!Number.isInteger(amt) || amt < 1) {
      setError('Payment amount must be a whole rupee integer >= 1.');
      return;
    }
    if (amt > selectedLedger.remainingAmount) {
      setError(`Payment cannot exceed remaining balance (${formatCurrency(selectedLedger.remainingAmount)}).`);
      return;
    }
    if (!attemptKeyRef.current) attemptKeyRef.current = generateAttemptKey();

    savingRef.current = true;
    setSaving(true);
    try {
      await collectOldFeePayment(
        selectedLedger.feeId,
        {
          amount: amt,
          mode: collectForm.mode,
          date: collectForm.date || undefined,
          breakdown: collectForm.remarks ? { note: collectForm.remarks.trim() } : {},
        },
        attemptKeyRef.current
      );
      attemptKeyRef.current = '';
      setCollectOpen(false);
      setSuccessMsg('Old fee payment recorded successfully.');
      await loadData();
    } catch (err) {
      setError(err.message || 'Unable to record old fee payment.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handlePrint = async (ledger, payment) => {
    setError('');
    try {
      const html = await getFeeReceiptHtml(ledger.studentMongoId, payment._id);
      const win = window.open('', '_blank', 'width=1000,height=800');
      if (win) {
        win.document.open();
        win.document.write(html);
        win.document.close();
      } else {
        setError('Please allow popups to print receipts.');
      }
    } catch (err) {
      setError(err.message || 'Unable to print receipt.');
    }
  };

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
    { key: 'collectedAmount', label: 'Collected', render: (v) => formatCurrency(v) },
    { key: 'remainingAmount', label: 'Remaining', render: (v) => <span className={v > 0 ? 'text-red-600 font-semibold' : 'text-slate-500'}>{formatCurrency(v)}</span> },
    { key: 'status', label: 'Status', render: (v) => <StatusBadge status={v === 'paid' ? 'Paid' : v === 'partial' ? 'Partial' : 'Pending'} /> },
    {
      key: 'actions',
      label: 'Actions',
      render: (_, row) => (
        <div className="flex gap-1.5">
          <button
            onClick={() => openCollect(row)}
            disabled={row.remainingAmount <= 0 || String(row.studentStatus || '').toLowerCase() === 'inactive'}
            className="p-1.5 rounded hover:bg-emerald-50 text-emerald-600 disabled:opacity-40"
            title={
              String(row.studentStatus || '').toLowerCase() === 'inactive'
                ? 'Admin authorization required to settle inactive/TC-issued student old dues'
                : 'Collect Old Fee'
            }
          >
            <IndianRupee className="w-4 h-4" />
          </button>
          <button
            onClick={() => { setSelectedLedger(row); setHistoryOpen(true); }}
            className="p-1.5 rounded hover:bg-slate-100 text-slate-600"
            title="Receipts"
          >
            <History className="w-4 h-4" />
          </button>
        </div>
      ),
    },
  ];

  return (
    <div>
      <PageHeader title="Old Fees Collection" subtitle="Collect assigned previous-year dues and reprint receipts">
        <Button variant="secondary" onClick={loadData}><RefreshCw className="w-4 h-4" /> Refresh</Button>
      </PageHeader>

      {error && <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg">{error}</div>}
      {successMsg && <div className="mb-4 p-3 bg-emerald-50 border border-emerald-200 text-emerald-700 text-sm rounded-lg">{successMsg}</div>}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
        <StatCard title="Assigned" value={formatCurrency(data.summary.totalAssigned)} icon={ClipboardList} color="bg-slate-700" />
        <StatCard title="Collected" value={formatCurrency(data.summary.totalCollected)} icon={IndianRupee} color="bg-emerald-600" />
        <StatCard title="Remaining" value={formatCurrency(data.summary.totalRemaining)} icon={History} color="bg-amber-600" />
      </div>

      <div className="card p-4 mb-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormInput label="Search Student" value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)} placeholder="Name, ID, GR..." />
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

      <Modal isOpen={collectOpen} onClose={closeCollect} title={`Collect Old Fee — ${selectedLedger?.studentName || ''}`}>
        <div className="space-y-4">
          <p className="text-sm text-slate-600">
            Session: <strong>{selectedLedger?.obligationAcademicYear}</strong> • Remaining: <strong className="text-red-600">{formatCurrency(selectedLedger?.remainingAmount || 0)}</strong>
          </p>
          <FormInput label="Amount (₹, Whole Rupees)" type="number" min="1" step="1" value={collectForm.amount} onChange={(e) => updateForm({ amount: e.target.value })} required />
          <SelectInput
            label="Mode"
            value={collectForm.mode}
            onChange={(e) => updateForm({ mode: e.target.value })}
            options={[
              { value: 'cash', label: 'Cash' },
              { value: 'upi', label: 'UPI' },
              { value: 'bank', label: 'Bank Transfer' },
            ]}
            required
          />
          <FormInput label="Payment Date" type="date" value={collectForm.date} onChange={(e) => updateForm({ date: e.target.value })} />
          <FormInput label="Remarks" value={collectForm.remarks} onChange={(e) => updateForm({ remarks: e.target.value })} />
        </div>
        <div className="flex justify-end gap-3 mt-6 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={closeCollect} disabled={saving}>Cancel</Button>
          <Button onClick={handleSave} disabled={saving}>{saving ? 'Recording...' : 'Record Payment'}</Button>
        </div>
      </Modal>

      <Modal isOpen={historyOpen} onClose={() => setHistoryOpen(false)} title={`Receipts — ${selectedLedger?.studentName || ''}`}>
        {selectedLedger?.paymentHistory?.length ? (
          <table className="w-full text-sm text-left">
            <thead className="bg-slate-50 border-b border-slate-200">
              <tr>
                <th className="px-3 py-2">Receipt</th>
                <th className="px-3 py-2">Date</th>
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
                  <td className="px-3 py-2">{formatCurrency(p.amount)}</td>
                  <td className="px-3 py-2">{p.status || 'successful'}</td>
                  <td className="px-3 py-2 text-center">
                    <button onClick={() => handlePrint(selectedLedger, p)} className="p-1 rounded hover:bg-slate-100">
                      <Printer className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-sm text-slate-500 text-center py-4">No payments yet.</p>
        )}
      </Modal>
    </div>
  );
};

export default ClerkOldFees;

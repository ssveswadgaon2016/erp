import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getExpenses,
  createExpense,
  getExpenseCategories,
  getFinancialAccounts,
  getExpenseAttachment,
  addExpenseAttachment,
} from '../../services/api';
import PageHeader from '../../components/PageHeader';
import StatCard from '../../components/StatCard';
import DataTable from '../../components/DataTable';
import Modal from '../../components/Modal';
import FormInput from '../../components/FormInput';
import SelectInput from '../../components/SelectInput';
import Button from '../../components/Button';
import { Plus, Wallet, RefreshCw, ClipboardList, Paperclip, Upload, Printer } from 'lucide-react';
import { formatCurrency } from '../../utils/helpers';
import { openPrintWindowShell, printExpenseLedgerBill } from '../../utils/printHtml';

const generateAttemptKey = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `clerk-exp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const PAYMENT_MODE_OPTIONS = [
  { value: 'cash', label: 'Cash' },
  { value: 'upi', label: 'UPI' },
  { value: 'bank', label: 'Bank Transfer' },
  { value: 'cheque', label: 'Cheque' },
  { value: 'other', label: 'Other' },
];

const readFileAsDataUrl = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read file.'));
    reader.readAsDataURL(file);
  });

const emptyForm = () => ({
  title: '',
  category: 'other',
  amount: '',
  date: new Date().toISOString().split('T')[0],
  paymentMode: 'cash',
  accountId: '',
  voucherNo: '',
  vendorName: '',
  vendorContact: '',
  vendorInvoiceNo: '',
  notes: '',
  attachment: null,
});

const ClerkExpenses = () => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [expenses, setExpenses] = useState([]);
  const [summary, setSummary] = useState({ totalExpense: 0, count: 0, reversedCount: 0 });
  const [categories, setCategories] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [filters, setFilters] = useState({ search: '', category: 'all', from: '', to: '' });

  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [lastCreatedExpense, setLastCreatedExpense] = useState(null);
  const [printingBillId, setPrintingBillId] = useState('');
  const savingRef = useRef(false);
  const attemptKeyRef = useRef('');

  const [detailOpen, setDetailOpen] = useState(false);
  const [selectedExpense, setSelectedExpense] = useState(null);
  const [uploading, setUploading] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = {};
      if (filters.search.trim()) params.search = filters.search.trim();
      if (filters.category !== 'all') params.category = filters.category;
      if (filters.from) params.from = filters.from;
      if (filters.to) params.to = filters.to;
      const [expRes, catRes, accRes] = await Promise.all([
        getExpenses(params),
        getExpenseCategories(),
        getFinancialAccounts(),
      ]);
      setExpenses(expRes?.expenses || []);
      setSummary(expRes?.summary || { totalExpense: 0, count: 0, reversedCount: 0 });
      setCategories(catRes || []);
      setAccounts(accRes || []);
    } catch (err) {
      setError(err.message || 'Unable to load your expenses.');
    } finally {
      setLoading(false);
    }
  }, [filters]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const openCreate = () => {
    setError('');
    setSuccessMsg('');
    setForm(emptyForm());
    attemptKeyRef.current = generateAttemptKey();
    setCreateOpen(true);
  };

  const closeCreate = () => {
    if (savingRef.current) return;
    attemptKeyRef.current = '';
    setCreateOpen(false);
  };

  const patchForm = (patch) => {
    attemptKeyRef.current = generateAttemptKey();
    setForm((prev) => ({ ...prev, ...patch }));
  };

  const handleFilePick = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 3 * 1024 * 1024) {
      setError('Bill attachment must not exceed 3MB.');
      event.target.value = '';
      return;
    }
    try {
      const fileData = await readFileAsDataUrl(file);
      patchForm({
        attachment: { fileName: file.name, fileMimeType: file.type, fileSize: file.size, fileData },
      });
    } catch (err) {
      setError(err.message || 'Unable to read attachment file.');
    }
  };

  const handlePrintBill = async (expenseId, existingWindow = null) => {
    if (!expenseId) return;
    setError('');
    setPrintingBillId(String(expenseId));
    try {
      await printExpenseLedgerBill(expenseId, existingWindow);
    } catch (err) {
      setError(err.message || 'Unable to print expense ledger bill.');
    } finally {
      setPrintingBillId('');
    }
  };

  const handleSubmit = async (shouldPrint = false) => {
    if (savingRef.current) return;
    setError('');
    if (!form.title.trim()) return setError('Title is required.');
    const amt = Number(form.amount);
    if (!Number.isFinite(amt) || amt <= 0) return setError('Amount must be greater than 0.');
    if (form.accountId && amt < 1) return setError('Account-linked expenses must be at least ₹1.');
    if (!attemptKeyRef.current) attemptKeyRef.current = generateAttemptKey();

    // Open print window synchronously on user click to avoid popup blockers
    const printWin = shouldPrint ? openPrintWindowShell() : null;
    if (shouldPrint && !printWin) {
      return setError('Please allow popups for this site to print the ledger bill.');
    }

    savingRef.current = true;
    setSaving(true);
    try {
      const created = await createExpense(
        {
          title: form.title.trim(),
          category: form.category,
          amount: amt,
          date: form.date,
          paymentMode: form.paymentMode,
          accountId: form.accountId || null,
          voucherNo: form.voucherNo.trim() || undefined,
          vendor: {
            name: form.vendorName.trim(),
            contact: form.vendorContact.trim(),
            invoiceNo: form.vendorInvoiceNo.trim(),
          },
          notes: form.notes.trim(),
          ...(form.attachment ? { attachment: form.attachment } : {}),
        },
        attemptKeyRef.current
      );
      attemptKeyRef.current = '';
      setCreateOpen(false);
      setLastCreatedExpense(created || null);
      setSuccessMsg(
        created?.voucherNo
          ? `Expense posted (Voucher: ${created.voucherNo}). Contact Admin if any correction or reversal is needed.`
          : 'Expense posted. Contact Admin if any correction or reversal is needed.'
      );
      if (shouldPrint && created?._id) {
        await handlePrintBill(created._id, printWin);
      } else if (printWin) {
        printWin.close();
      }
      await loadData();
    } catch (err) {
      if (printWin) {
        try { printWin.close(); } catch { /* ignore */ }
      }
      setError(err.message || 'Unable to submit expense.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleOpenAttachment = async (expenseId, att) => {
    try {
      const full = await getExpenseAttachment(expenseId, att._id);
      const win = window.open('', '_blank', 'width=900,height=700');
      if (!win) return setError('Please allow popups to preview attachments.');
      win.document.body.style.margin = '0';
      if (String(full.fileMimeType).startsWith('image/')) {
        const img = win.document.createElement('img');
        img.src = full.fileData;
        img.alt = String(full.fileName || 'attachment');
        img.style.maxWidth = '100%';
        img.style.height = 'auto';
        win.document.body.appendChild(img);
      } else {
        const iframe = win.document.createElement('iframe');
        iframe.src = full.fileData;
        iframe.style.width = '100%';
        iframe.style.height = '100vh';
        iframe.style.border = '0';
        win.document.body.appendChild(iframe);
      }
    } catch (err) {
      setError(err.message || 'Unable to open attachment.');
    }
  };

  const handleAddAttachment = async (event) => {
    const file = event.target.files?.[0];
    if (!file || !selectedExpense) return;
    if (file.size > 3 * 1024 * 1024) return setError('Attachment must not exceed 3MB.');
    setUploading(true);
    try {
      const fileData = await readFileAsDataUrl(file);
      const updated = await addExpenseAttachment(selectedExpense._id, {
        fileName: file.name,
        fileMimeType: file.type,
        fileSize: file.size,
        fileData,
      });
      setSelectedExpense(updated);
      setSuccessMsg('Attachment uploaded.');
      await loadData();
    } catch (err) {
      setError(err.message || 'Unable to upload attachment.');
    } finally {
      setUploading(false);
      event.target.value = '';
    }
  };

  const columns = [
    {
      key: 'title',
      label: 'Voucher / Expense',
      render: (val, row) => (
        <div>
          <p className="font-medium text-slate-800">{val}</p>
          <p className="text-xs text-slate-500">{row.voucherNo || '—'} {row.vendor?.name ? `• ${row.vendor.name}` : ''}</p>
        </div>
      ),
    },
    { key: 'date', label: 'Date', render: (v) => (v ? new Date(v).toLocaleDateString() : '—') },
    { key: 'category', label: 'Category', render: (v, r) => r.categoryLabel || v },
    { key: 'paymentMode', label: 'Mode', render: (v) => <span className="uppercase text-xs">{v || 'cash'}</span> },
    { key: 'amount', label: 'Amount', render: (v, r) => (
      <span className={String(r.status || 'posted') === 'reversed' ? 'line-through text-slate-400' : 'font-semibold'}>
        {formatCurrency(v)}
      </span>
    )},
    {
      key: 'status',
      label: 'Status',
      render: (v) => (
        <span className={`px-2 py-0.5 text-xs rounded-full ${String(v || 'posted') === 'reversed' ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}`}>
          {String(v || 'posted') === 'reversed' ? 'Reversed' : 'Posted'}
        </span>
      ),
    },
    {
      key: 'actions',
      label: 'Details',
      render: (_, row) => (
        <div className="flex items-center gap-1">
          <button onClick={() => handlePrintBill(row._id)} disabled={printingBillId === String(row._id)} className="p-1.5 rounded hover:bg-slate-100 text-slate-700 disabled:opacity-40" title="Print Ledger Bill">
            <Printer className="w-4 h-4" />
          </button>
          <button onClick={() => { setSelectedExpense(row); setDetailOpen(true); }} className="p-1.5 rounded hover:bg-slate-100 text-slate-600" title="View Details & Bills">
            <ClipboardList className="w-4 h-4" />
          </button>
        </div>
      ),
    },
  ];

  return (
    <div>
      <PageHeader title="My Expenses" subtitle="Submit new expenses and review your own expense history (other clerks' expenses are private)">
        <Button variant="secondary" onClick={loadData}><RefreshCw className="w-4 h-4" /> Refresh</Button>
        <Button onClick={openCreate}><Plus className="w-4 h-4" /> Add Expense</Button>
      </PageHeader>

      {error && <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg">{error}</div>}
      {successMsg && (
        <div className="mb-4 p-3 bg-emerald-50 border border-emerald-200 text-emerald-700 text-sm rounded-lg flex flex-wrap items-center justify-between gap-2">
          <span>{successMsg}</span>
          {lastCreatedExpense?._id && (
            <Button
              variant="secondary"
              onClick={() => handlePrintBill(lastCreatedExpense._id)}
              disabled={printingBillId === String(lastCreatedExpense._id)}
            >
              <Printer className="w-4 h-4" /> {printingBillId === String(lastCreatedExpense._id) ? 'Opening...' : 'Print Ledger Bill'}
            </Button>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
        <StatCard title="My Posted Total" value={formatCurrency(summary.totalExpense)} icon={Wallet} color="bg-rose-600" />
        <StatCard title="My Posted Entries" value={String(summary.count)} icon={ClipboardList} color="bg-slate-700" />
        <StatCard title="Reversed by Admin" value={String(summary.reversedCount || 0)} icon={Paperclip} color="bg-amber-600" />
      </div>

      <div className="card p-4 mb-4 grid grid-cols-1 sm:grid-cols-4 gap-3">
        <FormInput label="Search" value={filters.search} onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))} placeholder="Title, voucher, vendor..." />
        <SelectInput label="Category" value={filters.category} onChange={(e) => setFilters((f) => ({ ...f, category: e.target.value }))} options={[{ value: 'all', label: 'All' }, ...categories.map((c) => ({ value: c.key, label: c.label }))]} />
        <FormInput label="From Date" type="date" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
        <FormInput label="To Date" type="date" value={filters.to} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} />
      </div>

      <div className="card p-4">
        {loading ? (
          <div className="flex justify-center py-10"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-slate-800" /></div>
        ) : expenses.length === 0 ? (
          <p className="text-sm text-slate-500 text-center py-8">You have not submitted any expenses yet.</p>
        ) : (
          <DataTable columns={columns} data={expenses} searchable={false} pageSize={10} />
        )}
      </div>

      <Modal isOpen={createOpen} onClose={closeCreate} title="Submit Expense">
        <div className="space-y-3 max-h-[70vh] overflow-y-auto pr-1">
          <FormInput label="Title" value={form.title} onChange={(e) => patchForm({ title: e.target.value })} required />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <SelectInput label="Category" value={form.category} onChange={(e) => patchForm({ category: e.target.value })} options={categories.filter((c) => c.isActive !== false).map((c) => ({ value: c.key, label: c.label }))} required />
            <FormInput label="Amount (₹)" type="number" step="0.01" min="0.01" value={form.amount} onChange={(e) => patchForm({ amount: e.target.value })} required />
            <FormInput label="Date" type="date" value={form.date} onChange={(e) => patchForm({ date: e.target.value })} required />
            <SelectInput label="Payment Mode" value={form.paymentMode} onChange={(e) => patchForm({ paymentMode: e.target.value })} options={PAYMENT_MODE_OPTIONS} required />
            <SelectInput label="Account" value={form.accountId} onChange={(e) => patchForm({ accountId: e.target.value })} options={[{ value: '', label: 'None (Unlinked)' }, ...accounts.map((a) => ({ value: a._id, label: a.name }))]} />
            <FormInput label="Voucher No (optional)" value={form.voucherNo} onChange={(e) => patchForm({ voucherNo: e.target.value })} placeholder="Auto-generated if blank" />
            <FormInput label="Vendor Name" value={form.vendorName} onChange={(e) => patchForm({ vendorName: e.target.value })} />
            <FormInput label="Vendor Invoice No" value={form.vendorInvoiceNo} onChange={(e) => patchForm({ vendorInvoiceNo: e.target.value })} />
          </div>
          <FormInput label="Notes" value={form.notes} onChange={(e) => patchForm({ notes: e.target.value })} />
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Bill Attachment (PDF/JPG/PNG/WebP, max 3MB)</label>
            <input type="file" accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={handleFilePick} className="text-sm text-slate-600" />
            {form.attachment && <p className="text-xs text-emerald-600 mt-1">Attached: {form.attachment.fileName}</p>}
          </div>
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={closeCreate} disabled={saving}>Cancel</Button>
          <Button variant="secondary" onClick={() => handleSubmit(true)} disabled={saving}>
            <Printer className="w-4 h-4" /> {saving ? 'Posting...' : 'Submit & Print Bill'}
          </Button>
          <Button onClick={() => handleSubmit(false)} disabled={saving}>{saving ? 'Posting...' : 'Submit Expense'}</Button>
        </div>
      </Modal>

      <Modal isOpen={detailOpen} onClose={() => setDetailOpen(false)} title={`Expense Details — ${selectedExpense?.voucherNo || ''}`}>
        {selectedExpense && (
          <div className="space-y-3 text-sm">
            <p className="text-slate-600">Edits and reversals are Admin-only to preserve audit integrity. Contact your Admin if this entry needs correction.</p>
            <div className="bg-slate-50 rounded p-3 space-y-1 text-xs">
              <p><strong>Title:</strong> {selectedExpense.title}</p>
              <p><strong>Amount:</strong> {formatCurrency(selectedExpense.amount)} • <strong>Status:</strong> {selectedExpense.status || 'posted'}</p>
              <p><strong>Notes:</strong> {selectedExpense.notes || '—'}</p>
            </div>
            <div className="flex justify-end">
              <Button
                variant="secondary"
                onClick={() => handlePrintBill(selectedExpense._id)}
                disabled={printingBillId === String(selectedExpense._id)}
              >
                <Printer className="w-4 h-4" /> {printingBillId === String(selectedExpense._id) ? 'Opening...' : 'Print Ledger Bill'}
              </Button>
            </div>
            <div>
              <div className="flex justify-between items-center mb-1">
                <p className="font-medium text-slate-700">Attachments ({selectedExpense.attachments?.length || 0}/5)</p>
                <label className="text-xs text-blue-600 cursor-pointer flex items-center gap-1 hover:underline">
                  <Upload className="w-3.5 h-3.5" /> {uploading ? 'Uploading...' : 'Add Bill'}
                  <input type="file" accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={handleAddAttachment} className="hidden" disabled={uploading} />
                </label>
              </div>
              {selectedExpense.attachments?.length ? (
                selectedExpense.attachments.map((att) => (
                  <div key={att._id} className="flex justify-between items-center p-2 border border-slate-200 rounded mb-1">
                    <span className="text-xs truncate">{att.fileName}</span>
                    <button onClick={() => handleOpenAttachment(selectedExpense._id, att)} className="text-xs text-blue-600 hover:underline">Open</button>
                  </div>
                ))
              ) : (
                <p className="text-xs text-slate-500">No attachments uploaded.</p>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};

export default ClerkExpenses;

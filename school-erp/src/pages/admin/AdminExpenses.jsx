import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getExpenses,
  createExpense,
  updateExpenseById,
  reverseExpenseById,
  getExpenseAttachment,
  addExpenseAttachment,
  getExpenseCategories,
  createExpenseCategory,
  updateExpenseCategory,
  getFinancialAccounts,
  createFinancialAccount,
  updateFinancialAccount,
  getFinancialAccountLedger,
  getExpenseAnalytics,
  getCashflowDashboard,
  getCashflowTransactions,
  getExpenseCredits,
  getLoanRepayments,
  getAccountTransfers,
} from '../../services/api';
import CashflowOverviewTab from './expenses/CashflowOverviewTab';
import { CreditsTab, RepaymentsTab, TransfersTab, TransactionHistoryTab } from './expenses/CashflowTabs';
import PageHeader from '../../components/PageHeader';
import StatCard from '../../components/StatCard';
import DataTable from '../../components/DataTable';
import Modal from '../../components/Modal';
import FormInput from '../../components/FormInput';
import SelectInput from '../../components/SelectInput';
import Button from '../../components/Button';
import {
  Plus, Wallet, RotateCcw, Edit, ClipboardList, Paperclip, Download, Printer,
  RefreshCw, Landmark, Tag, Upload, LayoutDashboard, HandCoins, ArrowLeftRight, History,
} from 'lucide-react';
import { exportRowsToPdf } from '../../utils/pdfExport';
import { formatCurrency } from '../../utils/helpers';
import { openPrintWindowShell, printExpenseLedgerBill } from '../../utils/printHtml';

const generateAttemptKey = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `exp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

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
    reader.onerror = () => reject(new Error('Failed to read selected file.'));
    reader.readAsDataURL(file);
  });

const emptyCreateForm = () => ({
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

const AdminExpenses = () => {
  const [activeTab, setActiveTab] = useState('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  const [expenses, setExpenses] = useState([]);
  const [summary, setSummary] = useState({ totalExpense: 0, count: 0, reversedTotal: 0, reversedCount: 0, byCategory: {}, byMonth: {}, byPaymentMode: {} });
  const [categories, setCategories] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [analytics, setAnalytics] = useState(null);
  const [dashboard, setDashboard] = useState(null);
  const [credits, setCredits] = useState([]);
  const [creditSummary, setCreditSummary] = useState({});
  const [repayments, setRepayments] = useState([]);
  const [transfers, setTransfers] = useState([]);
  const [txData, setTxData] = useState({ transactions: [], pagination: { page: 1, limit: 25, total: 0, totalPages: 1 } });
  const [activeAcademicYear, setActiveAcademicYear] = useState('');

  // Overview date range
  const [overviewRange, setOverviewRange] = useState({ from: '', to: '' });

  // Unified transaction history filters
  const [txFilters, setTxFilters] = useState({
    from: '', to: '', accountId: 'all', transactionType: 'all', category: 'all', paymentMode: 'all', loanStatus: 'all', creditSource: '', page: 1,
  });

  // Filters
  const [filters, setFilters] = useState({ search: '', category: 'all', paymentMode: 'all', status: 'all', accountId: 'all', from: '', to: '' });

  // Create Expense Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState(emptyCreateForm);
  const [creating, setCreating] = useState(false);
  const [lastCreatedExpense, setLastCreatedExpense] = useState(null);
  const [printingBillId, setPrintingBillId] = useState('');
  const createSavingRef = useRef(false);
  const attemptKeyRef = useRef('');

  // Correct Expense Modal
  const [editOpen, setEditOpen] = useState(false);
  const [selectedExpense, setSelectedExpense] = useState(null);
  const [editForm, setEditForm] = useState({ title: '', category: 'other', amount: '', date: '', paymentMode: 'cash', accountId: '', voucherNo: '', vendorName: '', vendorContact: '', vendorInvoiceNo: '', notes: '', reason: '' });
  const [editing, setEditing] = useState(false);

  // Reverse Expense Modal
  const [reverseOpen, setReverseOpen] = useState(false);
  const [reverseReason, setReverseReason] = useState('');
  const [reversing, setReversing] = useState(false);

  // Audit & Attachments Modal
  const [auditOpen, setAuditOpen] = useState(false);
  const [uploadingAtt, setUploadingAtt] = useState(false);

  // Category Modal
  const [catOpen, setCatOpen] = useState(false);
  const [catForm, setCatForm] = useState({ label: '', description: '' });
  const [catSaving, setCatSaving] = useState(false);

  // Account Modal & Ledger
  const [accOpen, setAccOpen] = useState(false);
  const [accForm, setAccForm] = useState({ name: '', type: 'cash', openingBalance: '0', description: '' });
  const [accSaving, setAccSaving] = useState(false);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [ledgerData, setLedgerData] = useState(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = {};
      if (filters.search.trim()) params.search = filters.search.trim();
      if (filters.category !== 'all') params.category = filters.category;
      if (filters.paymentMode !== 'all') params.paymentMode = filters.paymentMode;
      if (filters.status !== 'all') params.status = filters.status;
      if (filters.accountId !== 'all') params.accountId = filters.accountId;
      if (filters.from) params.from = filters.from;
      if (filters.to) params.to = filters.to;

      const [expData, catList, accList, analyticsData, dashData, creditData, repList, trfList] = await Promise.all([
        getExpenses(params),
        getExpenseCategories(),
        getFinancialAccounts(),
        getExpenseAnalytics(params),
        getCashflowDashboard({
          ...(overviewRange.from ? { from: overviewRange.from } : {}),
          ...(overviewRange.to ? { to: overviewRange.to } : {}),
        }),
        getExpenseCredits(),
        getLoanRepayments(),
        getAccountTransfers(),
      ]);

      setExpenses(expData?.expenses || []);
      setSummary(expData?.summary || { totalExpense: 0, count: 0, reversedTotal: 0, reversedCount: 0 });
      setActiveAcademicYear(expData?.activeAcademicYear || '');
      setCategories(catList || []);
      setAccounts(accList || []);
      setAnalytics(analyticsData || null);
      setDashboard(dashData || null);
      setCredits(creditData?.credits || []);
      setCreditSummary(creditData?.summary || {});
      setRepayments(repList || []);
      setTransfers(trfList || []);
    } catch (err) {
      setError(err.message || 'Unable to load expense tracker.');
    } finally {
      setLoading(false);
    }
  }, [filters, overviewRange]);

  const loadTransactions = useCallback(async (overrideFilters = null) => {
    const f = overrideFilters || txFilters;
    try {
      const q = { page: f.page || 1, limit: 25 };
      if (f.from) q.from = f.from;
      if (f.to) q.to = f.to;
      if (f.accountId && f.accountId !== 'all') q.accountId = f.accountId;
      if (f.transactionType && f.transactionType !== 'all') q.transactionType = f.transactionType;
      if (f.category && f.category !== 'all') q.category = f.category;
      if (f.paymentMode && f.paymentMode !== 'all') q.paymentMode = f.paymentMode;
      if (f.loanStatus && f.loanStatus !== 'all') q.loanStatus = f.loanStatus;
      if (f.creditSource && f.creditSource.trim()) q.creditSource = f.creditSource.trim();
      const data = await getCashflowTransactions(q);
      setTxData(data || { transactions: [], pagination: { page: 1, limit: 25, total: 0, totalPages: 1 } });
    } catch (err) {
      setError(err.message || 'Unable to load transaction history.');
    }
  }, [txFilters]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (activeTab === 'history') {
      loadTransactions();
    }
  }, [activeTab, loadTransactions]);

  const activeCategoryOptions = categories
    .filter((c) => c.isActive !== false)
    .map((c) => ({ value: c.key, label: c.label }));

  const activeAccountOptions = [
    { value: '', label: 'None (Unlinked)' },
    ...accounts.filter((a) => a.isActive !== false).map((a) => ({ value: a._id, label: `${a.name} (${a.type.toUpperCase()})` })),
  ];

  const openCreateModal = () => {
    setError('');
    setSuccessMsg('');
    setCreateForm(emptyCreateForm());
    attemptKeyRef.current = generateAttemptKey();
    setCreateOpen(true);
  };

  const closeCreateModal = () => {
    if (createSavingRef.current) return;
    attemptKeyRef.current = '';
    setCreateOpen(false);
  };

  const patchCreateForm = (patch) => {
    attemptKeyRef.current = generateAttemptKey();
    setCreateForm((prev) => ({ ...prev, ...patch }));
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
      patchCreateForm({
        attachment: {
          fileName: file.name,
          fileMimeType: file.type,
          fileSize: file.size,
          fileData,
        },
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

  const handleCreateSubmit = async (shouldPrint = false) => {
    if (createSavingRef.current) return;
    setError('');
    if (!createForm.title.trim()) return setError('Title is required.');
    const amt = Number(createForm.amount);
    if (!Number.isFinite(amt) || amt <= 0) return setError('Amount must be greater than 0.');
    if (createForm.accountId && amt < 1) return setError('Account-linked expenses must be at least ₹1.');
    if (!attemptKeyRef.current) attemptKeyRef.current = generateAttemptKey();

    // Open print window synchronously on user click to avoid popup blockers
    const printWin = shouldPrint ? openPrintWindowShell() : null;
    if (shouldPrint && !printWin) {
      return setError('Please allow popups for this site to print the ledger bill.');
    }

    createSavingRef.current = true;
    setCreating(true);
    try {
      const created = await createExpense(
        {
          title: createForm.title.trim(),
          category: createForm.category,
          amount: amt,
          date: createForm.date,
          paymentMode: createForm.paymentMode,
          accountId: createForm.accountId || null,
          voucherNo: createForm.voucherNo.trim() || undefined,
          vendor: {
            name: createForm.vendorName.trim(),
            contact: createForm.vendorContact.trim(),
            invoiceNo: createForm.vendorInvoiceNo.trim(),
          },
          notes: createForm.notes.trim(),
          ...(createForm.attachment ? { attachment: createForm.attachment } : {}),
        },
        attemptKeyRef.current
      );
      attemptKeyRef.current = '';
      setCreateOpen(false);
      setLastCreatedExpense(created || null);
      setSuccessMsg(
        created?.voucherNo
          ? `Expense posted successfully (Voucher: ${created.voucherNo}).`
          : 'Expense posted successfully.'
      );
      if (shouldPrint && created?._id) {
        await handlePrintBill(created._id, printWin);
      } else if (printWin) {
        printWin.close();
      }
      await loadAll();
    } catch (err) {
      if (printWin) {
        try { printWin.close(); } catch { /* ignore */ }
      }
      setError(err.message || 'Unable to post expense.');
    } finally {
      createSavingRef.current = false;
      setCreating(false);
    }
  };

  const openEditModal = (row) => {
    setError('');
    setSelectedExpense(row);
    setEditForm({
      title: row.title || '',
      category: row.category || 'other',
      amount: String(row.amount ?? ''),
      date: row.date ? new Date(row.date).toISOString().split('T')[0] : '',
      paymentMode: row.paymentMode || 'cash',
      accountId: row.accountId ? String(row.accountId) : '',
      voucherNo: row.voucherNo || '',
      vendorName: row.vendor?.name || '',
      vendorContact: row.vendor?.contact || '',
      vendorInvoiceNo: row.vendor?.invoiceNo || '',
      notes: row.notes || '',
      reason: '',
    });
    setEditOpen(true);
  };

  const handleEditSubmit = async () => {
    if (!selectedExpense) return;
    setError('');
    if (!editForm.reason.trim()) return setError('A correction reason is required.');
    const amt = Number(editForm.amount);
    if (!Number.isFinite(amt) || amt <= 0) return setError('Amount must be greater than 0.');
    setEditing(true);
    try {
      await updateExpenseById(selectedExpense._id, {
        title: editForm.title.trim(),
        category: editForm.category,
        amount: amt,
        date: editForm.date,
        paymentMode: editForm.paymentMode,
        accountId: editForm.accountId || null,
        voucherNo: editForm.voucherNo.trim(),
        vendor: {
          name: editForm.vendorName.trim(),
          contact: editForm.vendorContact.trim(),
          invoiceNo: editForm.vendorInvoiceNo.trim(),
        },
        notes: editForm.notes.trim(),
        reason: editForm.reason.trim(),
        expectedVersion: selectedExpense.version ?? 0,
      });
      setEditOpen(false);
      setSuccessMsg('Expense corrected with immutable audit history.');
      await loadAll();
    } catch (err) {
      setError(err.message || 'Unable to correct expense.');
    } finally {
      setEditing(false);
    }
  };

  const handleReverseSubmit = async () => {
    if (!selectedExpense) return;
    setError('');
    if (!reverseReason.trim()) return setError('A reversal reason is required.');
    setReversing(true);
    try {
      await reverseExpenseById(selectedExpense._id, reverseReason.trim());
      setReverseOpen(false);
      setReverseReason('');
      setSuccessMsg('Expense reversed cleanly; original record preserved.');
      await loadAll();
    } catch (err) {
      setError(err.message || 'Unable to reverse expense.');
    } finally {
      setReversing(false);
    }
  };

  const handleViewAttachment = async (expenseId, att) => {
    setError('');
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

  const handleExtraAttachment = async (event) => {
    const file = event.target.files?.[0];
    if (!file || !selectedExpense) return;
    if (file.size > 3 * 1024 * 1024) return setError('Attachment must not exceed 3MB.');
    setUploadingAtt(true);
    try {
      const fileData = await readFileAsDataUrl(file);
      const updated = await addExpenseAttachment(selectedExpense._id, {
        fileName: file.name,
        fileMimeType: file.type,
        fileSize: file.size,
        fileData,
      });
      setSelectedExpense(updated);
      setSuccessMsg('Bill attachment uploaded.');
      await loadAll();
    } catch (err) {
      setError(err.message || 'Unable to upload attachment.');
    } finally {
      setUploadingAtt(false);
      event.target.value = '';
    }
  };

  const handleCreateCategory = async () => {
    setError('');
    if (!catForm.label.trim()) return setError('Category label is required.');
    setCatSaving(true);
    try {
      await createExpenseCategory(catForm);
      setCatOpen(false);
      setCatForm({ label: '', description: '' });
      setSuccessMsg('Custom expense category created.');
      await loadAll();
    } catch (err) {
      setError(err.message || 'Unable to create category.');
    } finally {
      setCatSaving(false);
    }
  };

  const handleToggleCategory = async (cat) => {
    if (cat.isSystem || !cat._id) return;
    try {
      await updateExpenseCategory(cat._id, { isActive: !cat.isActive });
      await loadAll();
    } catch (err) {
      setError(err.message || 'Unable to update category.');
    }
  };

  const handleCreateAccount = async () => {
    setError('');
    if (!accForm.name.trim()) return setError('Account name is required.');
    setAccSaving(true);
    try {
      await createFinancialAccount({
        name: accForm.name.trim(),
        type: accForm.type,
        openingBalance: Number(accForm.openingBalance || 0),
        description: accForm.description.trim(),
      });
      setAccOpen(false);
      setAccForm({ name: '', type: 'cash', openingBalance: '0', description: '' });
      setSuccessMsg('Financial account created.');
      await loadAll();
    } catch (err) {
      setError(err.message || 'Unable to create financial account.');
    } finally {
      setAccSaving(false);
    }
  };

  const handleToggleAccount = async (acc) => {
    try {
      await updateFinancialAccount(acc._id, { isActive: !acc.isActive });
      await loadAll();
    } catch (err) {
      setError(err.message || 'Unable to update financial account.');
    }
  };

  const handleViewLedger = async (acc) => {
    setError('');
    try {
      const data = await getFinancialAccountLedger(acc._id);
      setLedgerData(data);
      setLedgerOpen(true);
    } catch (err) {
      setError(err.message || 'Unable to fetch account ledger.');
    }
  };

  const handleExportPdf = () => {
    exportRowsToPdf({
      title: 'School Expense Report (Separate from Fee Collections)',
      fileName: `expense-report-${Date.now()}.pdf`,
      summaryLines: [
        `Active Session: ${activeAcademicYear || 'N/A'}`,
        `Net Posted Expenses: ${formatCurrency(summary.totalExpense)} (${summary.count} records)`,
        `Reversed Expenses (Excluded from Net): ${formatCurrency(summary.reversedTotal)} (${summary.reversedCount} records)`,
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
      rows: expenses.map((e) => ({
        ...e,
        voucherNo: e.voucherNo || '—',
        dateText: e.date ? new Date(e.date).toISOString().split('T')[0] : '—',
        catLabel: e.categoryLabel || e.category,
        vendorName: e.vendor?.name || '—',
        amountText: formatCurrency(e.amount),
        statusText: String(e.status || 'posted').toUpperCase(),
      })),
    });
  };

  const columns = [
    {
      key: 'title',
      label: 'Voucher / Expense',
      render: (val, row) => (
        <div>
          <p className="font-medium text-slate-800">{val}</p>
          <p className="text-xs text-slate-500">
            {row.voucherNo || 'No voucher'} {row.vendor?.name ? `• ${row.vendor.name}` : ''}
          </p>
        </div>
      ),
    },
    { key: 'date', label: 'Date', render: (v) => (v ? new Date(v).toLocaleDateString() : '—') },
    { key: 'category', label: 'Category', render: (v, r) => r.categoryLabel || v },
    { key: 'paymentMode', label: 'Mode / Account', render: (v, r) => (
      <div className="text-xs">
        <span className="uppercase font-medium text-slate-700">{v || 'cash'}</span>
        <p className="text-slate-500">{r.accountNameSnapshot || 'Unlinked'}</p>
      </div>
    )},
    {
      key: 'amount',
      label: 'Amount',
      render: (v, r) => (
        <span className={String(r.status || 'posted') === 'reversed' ? 'line-through text-slate-400' : 'font-semibold text-slate-800'}>
          {formatCurrency(v)}
        </span>
      ),
    },
    {
      key: 'status',
      label: 'Status',
      render: (v) => {
        const reversed = String(v || 'posted') === 'reversed';
        return (
          <span className={`px-2 py-0.5 text-xs font-medium rounded-full ${reversed ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}`}>
            {reversed ? 'Reversed' : 'Posted'}
          </span>
        );
      },
    },
    {
      key: 'createdBy',
      label: 'Recorded By',
      render: (v) => <span className="text-xs text-slate-600">{v?.name || 'Legacy'}</span>,
    },
    {
      key: 'actions',
      label: 'Actions',
      render: (_, row) => {
        const isReversed = String(row.status || 'posted') === 'reversed';
        return (
          <div className="flex items-center gap-1">
            <button onClick={() => handlePrintBill(row._id)} disabled={printingBillId === String(row._id)} className="p-1.5 rounded hover:bg-slate-100 text-slate-700 disabled:opacity-40" title="Print Ledger Bill">
              <Printer className="w-4 h-4" />
            </button>
            <button onClick={() => openEditModal(row)} disabled={isReversed} className="p-1.5 rounded hover:bg-blue-50 text-blue-600 disabled:opacity-30" title="Correct Expense">
              <Edit className="w-4 h-4" />
            </button>
            <button onClick={() => { setSelectedExpense(row); setReverseReason(''); setReverseOpen(true); }} disabled={isReversed} className="p-1.5 rounded hover:bg-red-50 text-red-600 disabled:opacity-30" title="Reverse Expense">
              <RotateCcw className="w-4 h-4" />
            </button>
            <button onClick={() => { setSelectedExpense(row); setAuditOpen(true); }} className="p-1.5 rounded hover:bg-slate-100 text-slate-600" title="Audit & Attachments">
              <ClipboardList className="w-4 h-4" />
            </button>
          </div>
        );
      },
    },
  ];

  const totalAccountBalance = accounts.reduce((sum, a) => sum + Number(a.currentBalance || 0), 0);

  return (
    <div>
      <PageHeader
        title="Expense & Cashflow Management"
        subtitle={`Expenses, credits/loans received, repayments, transfers & reconciled balances — separate from fee collections (Session: ${activeAcademicYear || '—'})`}
      >
        <Button variant="secondary" onClick={() => { loadAll(); if (activeTab === 'history') loadTransactions(); }}><RefreshCw className="w-4 h-4" /> Refresh</Button>
        <Button variant="secondary" onClick={handleExportPdf}><Download className="w-4 h-4" /> Export PDF</Button>
        <Button onClick={openCreateModal}><Plus className="w-4 h-4" /> Add Expense</Button>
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

      {activeTab !== 'overview' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
          <StatCard title="Net Posted Expenses" value={formatCurrency(summary.totalExpense)} icon={Wallet} color="bg-rose-600" />
          <StatCard title="Posted Records" value={String(summary.count)} icon={ClipboardList} color="bg-slate-700" />
          <StatCard title="Reversed (Excluded)" value={formatCurrency(summary.reversedTotal)} trend="neutral" trendValue={`${summary.reversedCount} reversed`} icon={RotateCcw} color="bg-amber-600" />
          <StatCard title="Reconciled Accounts Balance" value={formatCurrency(totalAccountBalance)} icon={Landmark} color="bg-indigo-600" />
        </div>
      )}

      {/* Tabs */}
      <div className="flex flex-wrap gap-2 mb-4 border-b border-slate-200 pb-2">
        {[
          { key: 'overview', label: 'Overview', icon: LayoutDashboard },
          { key: 'expenses', label: 'Expenses', icon: Wallet },
          { key: 'credits', label: 'Money Received', icon: HandCoins },
          { key: 'repayments', label: 'Loan Repayments', icon: RotateCcw },
          { key: 'transfers', label: 'Account Transfers', icon: ArrowLeftRight },
          { key: 'history', label: 'Transaction History', icon: History },
          { key: 'categories', label: 'Categories', icon: Tag },
          { key: 'accounts', label: 'Financial Accounts', icon: Landmark },
        ].map((tab) => (
          <button
            key={tab.key}
            onClick={() => { setError(''); setActiveTab(tab.key); }}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-sm font-medium transition-colors ${
              activeTab === tab.key ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <tab.icon className="w-4 h-4" /> {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'overview' && (
        <CashflowOverviewTab
          dashboard={dashboard}
          dateRange={overviewRange}
          onDateRangeChange={setOverviewRange}
          onApplyFilter={(customRange) => {
            if (customRange && customRange.from === '' && customRange.to === '') {
              setOverviewRange({ from: '', to: '' });
            } else {
              loadAll();
            }
          }}
          onViewLedger={handleViewLedger}
        />
      )}

      {activeTab === 'credits' && (
        <CreditsTab
          credits={credits}
          summary={creditSummary}
          accounts={accounts}
          onRefresh={async () => { await loadAll(); }}
          onError={(m) => setError(m)}
          onSuccess={(m) => { setError(''); setSuccessMsg(m); }}
        />
      )}

      {activeTab === 'repayments' && (
        <RepaymentsTab
          credits={credits}
          repayments={repayments}
          accounts={accounts}
          onRefresh={async () => { await loadAll(); }}
          onError={(m) => setError(m)}
          onSuccess={(m) => { setError(''); setSuccessMsg(m); }}
        />
      )}

      {activeTab === 'transfers' && (
        <TransfersTab
          transfers={transfers}
          accounts={accounts}
          onRefresh={async () => { await loadAll(); }}
          onError={(m) => setError(m)}
          onSuccess={(m) => { setError(''); setSuccessMsg(m); }}
        />
      )}

      {activeTab === 'history' && (
        <TransactionHistoryTab
          data={txData}
          filters={txFilters}
          accounts={accounts}
          categories={categories}
          onFilterChange={(patch) => setTxFilters((prev) => ({ ...prev, ...patch, page: 1 }))}
          onPageChange={(nextPage) => setTxFilters((prev) => ({ ...prev, page: nextPage }))}
        />
      )}

      {activeTab === 'expenses' && (
        <>
          <div className="card p-4 mb-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
            <FormInput label="Search" value={filters.search} onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))} placeholder="Title, voucher, vendor..." />
            <SelectInput label="Category" value={filters.category} onChange={(e) => setFilters((f) => ({ ...f, category: e.target.value }))} options={[{ value: 'all', label: 'All' }, ...categories.map((c) => ({ value: c.key, label: c.label }))]} />
            <SelectInput label="Payment Mode" value={filters.paymentMode} onChange={(e) => setFilters((f) => ({ ...f, paymentMode: e.target.value }))} options={[{ value: 'all', label: 'All' }, ...PAYMENT_MODE_OPTIONS]} />
            <SelectInput label="Status" value={filters.status} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))} options={[{ value: 'all', label: 'All' }, { value: 'posted', label: 'Posted' }, { value: 'reversed', label: 'Reversed' }]} />
            <FormInput label="From Date" type="date" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
            <FormInput label="To Date" type="date" value={filters.to} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} />
          </div>
          <div className="card p-4">
            {loading ? (
              <div className="flex justify-center py-10"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-slate-800" /></div>
            ) : expenses.length === 0 ? (
              <p className="text-sm text-slate-500 text-center py-8">No expenses match the selected filters.</p>
            ) : (
              <DataTable columns={columns} data={expenses} searchable={false} pageSize={10} />
            )}
          </div>
        </>
      )}

      {activeTab === 'analytics' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="card p-5">
            <h3 className="text-base font-semibold text-slate-800 mb-3">Spend by Category</h3>
            <div className="space-y-2 text-sm">
              {Object.entries(analytics?.summary?.byCategory || summary.byCategory || {}).map(([k, val]) => (
                <div key={k} className="flex justify-between py-1 border-b border-slate-100">
                  <span className="capitalize text-slate-700">{categories.find((c) => c.key === k)?.label || k}</span>
                  <span className="font-semibold text-slate-900">{formatCurrency(val)}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="card p-5">
            <h3 className="text-base font-semibold text-slate-800 mb-3">Spend by Payment Mode & Top Vendors</h3>
            <div className="space-y-2 text-sm mb-4">
              {Object.entries(analytics?.summary?.byPaymentMode || {}).map(([k, val]) => (
                <div key={k} className="flex justify-between py-1 border-b border-slate-100">
                  <span className="uppercase text-slate-700">{k}</span>
                  <span className="font-semibold">{formatCurrency(val)}</span>
                </div>
              ))}
            </div>
            <h4 className="text-sm font-semibold text-slate-700 mb-2">Top Vendors</h4>
            {(analytics?.topVendors || []).length ? (
              analytics.topVendors.map((v) => (
                <div key={v.name} className="flex justify-between text-sm py-1">
                  <span className="text-slate-600">{v.name}</span>
                  <span className="font-medium">{formatCurrency(v.total)}</span>
                </div>
              ))
            ) : (
              <p className="text-xs text-slate-500">No vendor-tagged expenses yet.</p>
            )}
          </div>
        </div>
      )}

      {activeTab === 'categories' && (
        <div className="card p-5">
          <div className="flex justify-between items-center mb-4">
            <h3 className="text-base font-semibold text-slate-800">Expense Categories</h3>
            <Button onClick={() => setCatOpen(true)}><Plus className="w-4 h-4" /> New Custom Category</Button>
          </div>
          <div className="divide-y divide-slate-100">
            {categories.map((cat) => (
              <div key={cat.key} className="flex items-center justify-between py-3 text-sm">
                <div>
                  <p className="font-medium text-slate-800">{cat.label} <span className="text-xs text-slate-400">({cat.key})</span></p>
                  <p className="text-xs text-slate-500">{cat.description || (cat.isSystem ? 'Built-in' : 'Custom category')}</p>
                </div>
                <div className="flex items-center gap-3">
                  <span className={`px-2 py-0.5 text-xs rounded-full ${cat.isActive ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'}`}>
                    {cat.isActive ? 'Active' : 'Inactive'}
                  </span>
                  {!cat.isSystem && (
                    <Button variant="secondary" onClick={() => handleToggleCategory(cat)}>
                      {cat.isActive ? 'Deactivate' : 'Activate'}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeTab === 'accounts' && (
        <div className="card p-5">
          <div className="flex justify-between items-center mb-4">
            <h3 className="text-base font-semibold text-slate-800">Financial Accounts & Reconciled Balances</h3>
            <Button onClick={() => setAccOpen(true)}><Plus className="w-4 h-4" /> Add Account</Button>
          </div>
          {accounts.length === 0 ? (
            <p className="text-sm text-slate-500 py-6 text-center">No financial accounts configured yet. Add Cash, Bank, or UPI accounts to track reconciled balances.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-left">
                <thead className="bg-slate-50 border-b border-slate-200">
                  <tr>
                    <th className="px-3 py-2">Account</th>
                    <th className="px-3 py-2">Opening</th>
                    <th className="px-3 py-2">Credits</th>
                    <th className="px-3 py-2">Expense Debits</th>
                    <th className="px-3 py-2">Current Balance</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {accounts.map((acc) => (
                    <tr key={acc._id}>
                      <td className="px-3 py-2 font-medium">{acc.name} <span className="text-xs text-slate-400 uppercase">({acc.type})</span></td>
                      <td className="px-3 py-2">{formatCurrency(acc.openingBalance)}</td>
                      <td className="px-3 py-2 text-emerald-700">{formatCurrency(acc.totalCredits)}</td>
                      <td className="px-3 py-2 text-rose-700">{formatCurrency(acc.netExpenseOutflow)}</td>
                      <td className="px-3 py-2 font-semibold">{formatCurrency(acc.currentBalance)}</td>
                      <td className="px-3 py-2">{acc.isActive ? 'Active' : 'Inactive'}</td>
                      <td className="px-3 py-2 text-right space-x-2">
                        <button onClick={() => handleViewLedger(acc)} className="text-xs text-blue-600 hover:underline">Ledger</button>
                        <button onClick={() => handleToggleAccount(acc)} className="text-xs text-slate-600 hover:underline">{acc.isActive ? 'Deactivate' : 'Activate'}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Add Expense Modal */}
      <Modal isOpen={createOpen} onClose={closeCreateModal} title="Post New Expense">
        <div className="space-y-3 max-h-[70vh] overflow-y-auto pr-1">
          <FormInput label="Title" value={createForm.title} onChange={(e) => patchCreateForm({ title: e.target.value })} required />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <SelectInput label="Category" value={createForm.category} onChange={(e) => patchCreateForm({ category: e.target.value })} options={activeCategoryOptions} required />
            <FormInput label="Amount (₹)" type="number" step="0.01" min="0.01" value={createForm.amount} onChange={(e) => patchCreateForm({ amount: e.target.value })} required />
            <FormInput label="Date" type="date" value={createForm.date} onChange={(e) => patchCreateForm({ date: e.target.value })} required />
            <SelectInput label="Payment Mode" value={createForm.paymentMode} onChange={(e) => patchCreateForm({ paymentMode: e.target.value })} options={PAYMENT_MODE_OPTIONS} required />
            <SelectInput label="Financial Account" value={createForm.accountId} onChange={(e) => patchCreateForm({ accountId: e.target.value })} options={activeAccountOptions} />
            <FormInput label="Voucher No (auto if blank)" value={createForm.voucherNo} onChange={(e) => patchCreateForm({ voucherNo: e.target.value })} placeholder="Auto-generated" />
            <FormInput label="Vendor Name" value={createForm.vendorName} onChange={(e) => patchCreateForm({ vendorName: e.target.value })} />
            <FormInput label="Vendor Contact" value={createForm.vendorContact} onChange={(e) => patchCreateForm({ vendorContact: e.target.value })} />
            <FormInput label="Vendor Invoice No" value={createForm.vendorInvoiceNo} onChange={(e) => patchCreateForm({ vendorInvoiceNo: e.target.value })} />
          </div>
          <FormInput label="Notes" value={createForm.notes} onChange={(e) => patchCreateForm({ notes: e.target.value })} />
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Bill Attachment (PDF/JPG/PNG/WebP, max 3MB)</label>
            <input type="file" accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={handleFilePick} className="text-sm text-slate-600" />
            {createForm.attachment && <p className="text-xs text-emerald-600 mt-1">Attached: {createForm.attachment.fileName}</p>}
          </div>
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={closeCreateModal} disabled={creating}>Cancel</Button>
          <Button variant="secondary" onClick={() => handleCreateSubmit(true)} disabled={creating}>
            <Printer className="w-4 h-4" /> {creating ? 'Posting...' : 'Post & Print Bill'}
          </Button>
          <Button onClick={() => handleCreateSubmit(false)} disabled={creating}>{creating ? 'Posting...' : 'Post Expense'}</Button>
        </div>
      </Modal>

      {/* Auditable Correction Modal */}
      <Modal isOpen={editOpen} onClose={() => !editing && setEditOpen(false)} title={`Correct Expense — ${selectedExpense?.voucherNo || ''}`}>
        <div className="space-y-3 max-h-[70vh] overflow-y-auto pr-1">
          <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 p-2 rounded">
            Original snapshot is preserved immutably. Ledger account/amount changes post compensating entries.
          </p>
          <FormInput label="Title" value={editForm.title} onChange={(e) => setEditForm((f) => ({ ...f, title: e.target.value }))} required />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <SelectInput label="Category" value={editForm.category} onChange={(e) => setEditForm((f) => ({ ...f, category: e.target.value }))} options={activeCategoryOptions} required />
            <FormInput label="Amount (₹)" type="number" step="0.01" min="0.01" value={editForm.amount} onChange={(e) => setEditForm((f) => ({ ...f, amount: e.target.value }))} required />
            <FormInput label="Date" type="date" value={editForm.date} onChange={(e) => setEditForm((f) => ({ ...f, date: e.target.value }))} required />
            <SelectInput label="Payment Mode" value={editForm.paymentMode} onChange={(e) => setEditForm((f) => ({ ...f, paymentMode: e.target.value }))} options={PAYMENT_MODE_OPTIONS} required />
            <SelectInput label="Financial Account" value={editForm.accountId} onChange={(e) => setEditForm((f) => ({ ...f, accountId: e.target.value }))} options={activeAccountOptions} />
            <FormInput label="Voucher No" value={editForm.voucherNo} onChange={(e) => setEditForm((f) => ({ ...f, voucherNo: e.target.value }))} />
          </div>
          <FormInput label="Correction Reason (required)" value={editForm.reason} onChange={(e) => setEditForm((f) => ({ ...f, reason: e.target.value }))} placeholder="Explain why this expense is being corrected" required />
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setEditOpen(false)} disabled={editing}>Cancel</Button>
          <Button onClick={handleEditSubmit} disabled={editing}>{editing ? 'Saving...' : 'Save Correction'}</Button>
        </div>
      </Modal>

      {/* Reverse Expense Modal */}
      <Modal isOpen={reverseOpen} onClose={() => !reversing && setReverseOpen(false)} title={`Reverse Expense — ${selectedExpense?.voucherNo || ''}`}>
        <div className="space-y-3">
          <p className="text-sm text-slate-600">
            Reversing <strong>{selectedExpense?.title}</strong> ({formatCurrency(selectedExpense?.amount || 0)}) preserves the original record and posts a compensating credit if linked to an account. Posted expenses are never hard-deleted.
          </p>
          <FormInput label="Reversal Reason (required)" value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} required />
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setReverseOpen(false)} disabled={reversing}>Cancel</Button>
          <Button onClick={handleReverseSubmit} disabled={reversing}>{reversing ? 'Reversing...' : 'Confirm Reversal'}</Button>
        </div>
      </Modal>

      {/* Audit & Attachments Modal */}
      <Modal isOpen={auditOpen} onClose={() => setAuditOpen(false)} title={`Audit & Attachments — ${selectedExpense?.voucherNo || ''}`}>
        {selectedExpense && (
          <div className="space-y-4 max-h-[70vh] overflow-y-auto pr-1 text-sm">
            {selectedExpense.originalSnapshot && (
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                <p className="font-semibold text-slate-700 mb-1">Original Posted Snapshot (Immutable)</p>
                <p className="text-xs text-slate-600">
                  {selectedExpense.originalSnapshot.title} • {formatCurrency(selectedExpense.originalSnapshot.amount)} • {selectedExpense.originalSnapshot.categoryLabel || selectedExpense.originalSnapshot.category} • {selectedExpense.originalSnapshot.paymentMode}
                </p>
              </div>
            )}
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
              <div className="flex items-center justify-between mb-2">
                <p className="font-semibold text-slate-700 flex items-center gap-1.5"><Paperclip className="w-4 h-4" /> Attachments ({selectedExpense.attachments?.length || 0}/5)</p>
                <label className="text-xs text-blue-600 cursor-pointer flex items-center gap-1 hover:underline">
                  <Upload className="w-3.5 h-3.5" /> {uploadingAtt ? 'Uploading...' : 'Add File'}
                  <input type="file" accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={handleExtraAttachment} className="hidden" disabled={uploadingAtt} />
                </label>
              </div>
              {selectedExpense.attachments?.length ? (
                <div className="space-y-1.5">
                  {selectedExpense.attachments.map((att) => (
                    <div key={att._id} className="flex justify-between items-center p-2 border border-slate-200 rounded">
                      <span className="truncate text-xs">{att.fileName} ({Math.round((att.fileSize || 0) / 1024)} KB)</span>
                      <button onClick={() => handleViewAttachment(selectedExpense._id, att)} className="text-xs text-blue-600 hover:underline">Open</button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500">No bill attachments uploaded.</p>
              )}
            </div>
            <div>
              <p className="font-semibold text-slate-700 mb-2">Audit History</p>
              {(selectedExpense.auditHistory || []).length ? (
                <div className="space-y-2">
                  {selectedExpense.auditHistory.map((ev, i) => (
                    <div key={ev._id || i} className="p-2 bg-slate-50 rounded border border-slate-100 text-xs">
                      <p className="font-medium capitalize">{ev.action.replace('_', ' ')} — {ev.actorName || 'System'} ({ev.actorRole || ''})</p>
                      <p className="text-slate-600">{ev.reason}</p>
                      <p className="text-slate-400">{ev.at ? new Date(ev.at).toLocaleString() : ''}</p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500">Legacy record — no prior audit entries.</p>
              )}
            </div>
          </div>
        )}
      </Modal>

      {/* New Custom Category Modal */}
      <Modal isOpen={catOpen} onClose={() => !catSaving && setCatOpen(false)} title="Create Custom Expense Category">
        <div className="space-y-3">
          <FormInput label="Category Label" value={catForm.label} onChange={(e) => setCatForm((f) => ({ ...f, label: e.target.value }))} placeholder="e.g. Lab Equipment" required />
          <FormInput label="Description" value={catForm.description} onChange={(e) => setCatForm((f) => ({ ...f, description: e.target.value }))} />
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setCatOpen(false)} disabled={catSaving}>Cancel</Button>
          <Button onClick={handleCreateCategory} disabled={catSaving}>{catSaving ? 'Saving...' : 'Create Category'}</Button>
        </div>
      </Modal>

      {/* New Financial Account Modal */}
      <Modal isOpen={accOpen} onClose={() => !accSaving && setAccOpen(false)} title="Add Financial Account">
        <div className="space-y-3">
          <FormInput label="Account Name" value={accForm.name} onChange={(e) => setAccForm((f) => ({ ...f, name: e.target.value }))} placeholder="e.g. Main Cash Drawer / HDFC Current" required />
          <SelectInput label="Account Type" value={accForm.type} onChange={(e) => setAccForm((f) => ({ ...f, type: e.target.value }))} options={[{ value: 'cash', label: 'Cash' }, { value: 'bank', label: 'Bank' }, { value: 'upi', label: 'UPI' }, { value: 'other', label: 'Other' }]} required />
          <FormInput label="Opening Balance (₹)" type="number" step="0.01" min="0" value={accForm.openingBalance} onChange={(e) => setAccForm((f) => ({ ...f, openingBalance: e.target.value }))} />
          <FormInput label="Description" value={accForm.description} onChange={(e) => setAccForm((f) => ({ ...f, description: e.target.value }))} />
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setAccOpen(false)} disabled={accSaving}>Cancel</Button>
          <Button onClick={handleCreateAccount} disabled={accSaving}>{accSaving ? 'Saving...' : 'Create Account'}</Button>
        </div>
      </Modal>

      {/* Account Ledger Modal */}
      <Modal isOpen={ledgerOpen} onClose={() => setLedgerOpen(false)} title={`Account Ledger — ${ledgerData?.account?.name || ''}`}>
        {ledgerData && (
          <div className="space-y-3 text-sm max-h-[65vh] overflow-y-auto">
            <div className="grid grid-cols-3 gap-2 text-xs bg-slate-50 p-2 rounded">
              <div>Opening: <strong>{formatCurrency(ledgerData.account.openingBalance)}</strong></div>
              <div>Credits: <strong className="text-emerald-700">{formatCurrency(ledgerData.account.totalCredits)}</strong></div>
              <div>Balance: <strong>{formatCurrency(ledgerData.account.currentBalance)}</strong></div>
            </div>
            {ledgerData.entries.length === 0 ? (
              <p className="text-xs text-slate-500 text-center py-4">No ledger entries posted yet.</p>
            ) : (
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 border-b">
                  <tr><th className="px-2 py-1">Date</th><th className="px-2 py-1">Type</th><th className="px-2 py-1">Dir</th><th className="px-2 py-1">Amount</th><th className="px-2 py-1">Description</th></tr>
                </thead>
                <tbody className="divide-y">
                  {ledgerData.entries.map((entry) => (
                    <tr key={entry._id}>
                      <td className="px-2 py-1">{new Date(entry.entryDate).toLocaleDateString()}</td>
                      <td className="px-2 py-1">{entry.sourceType}</td>
                      <td className="px-2 py-1 uppercase">{entry.direction}</td>
                      <td className={`px-2 py-1 font-medium ${entry.direction === 'credit' ? 'text-emerald-700' : 'text-rose-700'}`}>{formatCurrency(entry.amount)}</td>
                      <td className="px-2 py-1">{entry.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
};

export default AdminExpenses;

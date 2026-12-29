import { useRef, useState } from 'react';
import {
  createExpenseCredit,
  getCreditAttachment,
  reverseExpenseCredit,
  createLoanRepayment,
  reverseLoanRepayment,
  createAccountTransfer,
  reverseAccountTransfer,
} from '../../../services/api';
import DataTable from '../../../components/DataTable';
import Modal from '../../../components/Modal';
import FormInput from '../../../components/FormInput';
import SelectInput from '../../../components/SelectInput';
import Button from '../../../components/Button';
import { Plus, RotateCcw, Paperclip, ArrowLeftRight, ChevronLeft, ChevronRight } from 'lucide-react';
import { formatCurrency } from '../../../utils/helpers';

const genKey = (p) =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const MODE_OPTIONS = [
  { value: 'cash', label: 'Cash' },
  { value: 'bank', label: 'Bank Transfer' },
  { value: 'upi', label: 'UPI' },
  { value: 'cheque', label: 'Cheque' },
  { value: 'other', label: 'Other' },
];

const CLASSIFICATION_OPTIONS = [
  { value: 'repayable_loan', label: 'Repayable Loan (Liability)' },
  { value: 'contribution', label: 'Non-repayable Contribution / Savings' },
  { value: 'other_credit', label: 'Other Credit' },
];

const CLASSIFICATION_LABEL = {
  repayable_loan: 'Repayable Loan',
  contribution: 'Contribution / Savings',
  other_credit: 'Other Credit',
};

const SOURCE_TYPE_OPTIONS = [
  { value: 'all', label: 'All Types' },
  { value: 'expense', label: 'Expense' },
  { value: 'expense_reversal', label: 'Expense Reversal' },
  { value: 'credit_received', label: 'Money Received' },
  { value: 'credit_reversal', label: 'Credit Reversal' },
  { value: 'loan_repayment', label: 'Loan Principal Repayment' },
  { value: 'loan_repayment_reversal', label: 'Repayment Reversal' },
  { value: 'transfer_out', label: 'Transfer Out' },
  { value: 'transfer_in', label: 'Transfer In' },
  { value: 'transfer_reversal_out', label: 'Transfer Reversal Out' },
  { value: 'transfer_reversal_in', label: 'Transfer Reversal In' },
];

const readFileAsDataUrl = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read selected file.'));
    reader.readAsDataURL(file);
  });

/* ============================================================
   1. MONEY RECEIVED / CREDITS TAB
   ============================================================ */

export const CreditsTab = ({ credits, summary, accounts, onRefresh, onError, onSuccess }) => {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const keyRef = useRef('');
  const [form, setForm] = useState({
    sourceName: '',
    classification: 'repayable_loan',
    amount: '',
    date: new Date().toISOString().split('T')[0],
    accountId: '',
    paymentMode: 'cash',
    referenceNo: '',
    contactDetails: '',
    description: '',
    attachment: null,
  });

  const [revTarget, setRevTarget] = useState(null);
  const [revReason, setRevReason] = useState('');
  const [reversing, setReversing] = useState(false);

  const activeAccountOpts = [
    { value: '', label: 'Select receiving account...' },
    ...accounts
      .filter((a) => a.isActive !== false)
      .map((a) => ({ value: a._id, label: `${a.name} (${formatCurrency(a.currentBalance || 0)})` })),
  ];

  const openModal = () => {
    setForm({
      sourceName: '',
      classification: 'repayable_loan',
      amount: '',
      date: new Date().toISOString().split('T')[0],
      accountId: accounts.find((a) => a.isActive !== false)?._id || '',
      paymentMode: 'cash',
      referenceNo: '',
      contactDetails: '',
      description: '',
      attachment: null,
    });
    keyRef.current = genKey('cr');
    setOpen(true);
  };

  const handleFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 3 * 1024 * 1024) {
      onError('Attachment must not exceed 3MB.');
      return;
    }
    try {
      const fileData = await readFileAsDataUrl(file);
      keyRef.current = genKey('cr');
      setForm((f) => ({ ...f, attachment: { fileName: file.name, fileMimeType: file.type, fileSize: file.size, fileData } }));
    } catch (err) {
      onError(err.message || 'Unable to read attachment.');
    }
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    const amt = Number(form.amount);
    if (!form.sourceName.trim()) return onError('Source name is required.');
    if (!Number.isInteger(amt) || amt < 1) return onError('Amount must be a whole rupee integer of at least ₹1.');
    if (!form.accountId) return onError('Please select a receiving account.');

    savingRef.current = true;
    setSaving(true);
    try {
      await createExpenseCredit(
        {
          sourceName: form.sourceName.trim(),
          classification: form.classification,
          amount: amt,
          date: form.date,
          accountId: form.accountId,
          paymentMode: form.paymentMode,
          referenceNo: form.referenceNo.trim() || undefined,
          contactDetails: form.contactDetails.trim(),
          description: form.description.trim(),
          ...(form.attachment ? { attachment: form.attachment } : {}),
        },
        keyRef.current || genKey('cr')
      );
      setOpen(false);
      onSuccess('Money received entry recorded successfully.');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Unable to record credit.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleReverse = async () => {
    if (!revTarget || !revReason.trim()) return onError('A reversal reason is required.');
    setReversing(true);
    try {
      await reverseExpenseCredit(revTarget._id, revReason.trim());
      setRevTarget(null);
      setRevReason('');
      onSuccess('Credit reversed cleanly.');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Unable to reverse credit.');
    } finally {
      setReversing(false);
    }
  };

  const openAttachment = async (creditId, att) => {
    try {
      const full = await getCreditAttachment(creditId, att._id);
      const win = window.open('', '_blank', 'width=900,height=700');
      if (!win) return onError('Please allow popups to view attachments.');
      win.document.body.style.margin = '0';
      if (String(full.fileMimeType).startsWith('image/')) {
        const img = win.document.createElement('img');
        img.src = full.fileData;
        img.alt = String(full.fileName || 'attachment');
        img.style.maxWidth = '100%';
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
      onError(err.message || 'Unable to open attachment.');
    }
  };

  const columns = [
    {
      key: 'sourceName',
      label: 'Source / Ref',
      render: (v, r) => (
        <div>
          <p className="font-medium text-slate-800">{v}</p>
          <p className="text-xs text-slate-500">
            {r.referenceNo || '—'} {r.contactDetails ? `• ${r.contactDetails}` : ''}
          </p>
        </div>
      ),
    },
    {
      key: 'classification',
      label: 'Classification',
      render: (v) => (
        <span
          className={`px-2 py-0.5 text-xs rounded-full font-medium ${
            v === 'repayable_loan'
              ? 'bg-amber-100 text-amber-800'
              : v === 'contribution'
                ? 'bg-sky-100 text-sky-800'
                : 'bg-slate-100 text-slate-700'
          }`}
        >
          {CLASSIFICATION_LABEL[v] || v}
        </span>
      ),
    },
    { key: 'date', label: 'Date', render: (v) => (v ? new Date(v).toLocaleDateString() : '—') },
    {
      key: 'accountNameSnapshot',
      label: 'Account / Mode',
      render: (v, r) => (
        <div className="text-xs">
          <p className="text-slate-700 font-medium">{v || '—'}</p>
          <p className="uppercase text-slate-500">{r.paymentMode}</p>
        </div>
      ),
    },
    {
      key: 'amount',
      label: 'Received',
      render: (v, r) => (
        <span className={r.status === 'reversed' ? 'line-through text-slate-400' : 'font-semibold text-emerald-700'}>
          {formatCurrency(v)}
        </span>
      ),
    },
    {
      key: 'outstandingPrincipal',
      label: 'Repaid / Outstanding',
      render: (_, r) =>
        r.classification === 'repayable_loan' && r.status !== 'reversed' ? (
          <div className="text-xs">
            <p className="text-slate-600">Repaid: {formatCurrency(r.repaidAmount || 0)}</p>
            <p className="font-semibold text-amber-700">Due: {formatCurrency(r.outstandingPrincipal || 0)}</p>
          </div>
        ) : (
          <span className="text-xs text-slate-400">N/A</span>
        ),
    },
    {
      key: 'status',
      label: 'Status',
      render: (v) => (
        <span className={`px-2 py-0.5 text-xs rounded-full font-medium ${v === 'reversed' ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}`}>
          {v === 'reversed' ? 'Reversed' : 'Posted'}
        </span>
      ),
    },
    {
      key: 'actions',
      label: 'Actions',
      render: (_, r) => (
        <div className="flex items-center gap-1.5">
          {r.attachments?.length > 0 && (
            <button onClick={() => openAttachment(r._id, r.attachments[0])} className="p-1.5 rounded hover:bg-slate-100 text-slate-600" title="View Attachment">
              <Paperclip className="w-4 h-4" />
            </button>
          )}
          <button
            onClick={() => { setRevTarget(r); setRevReason(''); }}
            disabled={r.status === 'reversed' || Number(r.repaidAmount || 0) > 0}
            className="p-1.5 rounded hover:bg-red-50 text-red-600 disabled:opacity-30"
            title={Number(r.repaidAmount || 0) > 0 ? 'Reverse repayments first' : 'Reverse Credit'}
          >
            <RotateCcw className="w-4 h-4" />
          </button>
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 card p-4">
        <div className="flex flex-wrap gap-4 text-xs text-slate-600">
          <span>Total Credits: <strong className="text-slate-900">{formatCurrency(summary?.totalCreditsReceived || 0)}</strong></span>
          <span>Repayable Loans: <strong className="text-amber-700">{formatCurrency(summary?.repayableLoansReceived || 0)}</strong></span>
          <span>Contributions: <strong className="text-sky-700">{formatCurrency(summary?.contributionsReceived || 0)}</strong></span>
          <span>Outstanding Liability: <strong className="text-rose-700">{formatCurrency(summary?.totalOutstandingLoanLiability || 0)}</strong></span>
        </div>
        <Button onClick={openModal}><Plus className="w-4 h-4" /> Record Money Received</Button>
      </div>

      <div className="card p-4">
        {credits.length === 0 ? (
          <p className="text-sm text-slate-500 text-center py-8">No money received / credit entries recorded yet.</p>
        ) : (
          <DataTable columns={columns} data={credits} searchable pageSize={10} />
        )}
      </div>

      <Modal isOpen={open} onClose={() => !saving && setOpen(false)} title="Record Money Received (Credit)">
        <div className="space-y-3 max-h-[70vh] overflow-y-auto pr-1">
          <FormInput
            label="Source Name (flexible)"
            value={form.sourceName}
            onChange={(e) => { keyRef.current = genKey('cr'); setForm((f) => ({ ...f, sourceName: e.target.value })); }}
            placeholder="e.g. Hand Loan from Trustee, Savings Contribution"
            required
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <SelectInput
              label="Classification"
              value={form.classification}
              onChange={(e) => { keyRef.current = genKey('cr'); setForm((f) => ({ ...f, classification: e.target.value })); }}
              options={CLASSIFICATION_OPTIONS}
              required
            />
            <FormInput
              label="Amount (₹ whole rupees)"
              type="number"
              step="1"
              min="1"
              value={form.amount}
              onChange={(e) => { keyRef.current = genKey('cr'); setForm((f) => ({ ...f, amount: e.target.value })); }}
              required
            />
            <FormInput
              label="Transaction Date"
              type="date"
              value={form.date}
              onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))}
              required
            />
            <SelectInput
              label="Receiving Account"
              value={form.accountId}
              onChange={(e) => setForm((f) => ({ ...f, accountId: e.target.value }))}
              options={activeAccountOpts}
              required
            />
            <SelectInput
              label="Payment Mode"
              value={form.paymentMode}
              onChange={(e) => setForm((f) => ({ ...f, paymentMode: e.target.value }))}
              options={MODE_OPTIONS}
            />
            <FormInput
              label="Reference No (auto if blank)"
              value={form.referenceNo}
              onChange={(e) => setForm((f) => ({ ...f, referenceNo: e.target.value }))}
            />
          </div>
          <FormInput
            label="Lender / Source Contact Details (optional)"
            value={form.contactDetails}
            onChange={(e) => setForm((f) => ({ ...f, contactDetails: e.target.value }))}
          />
          <FormInput
            label="Description / Remarks"
            value={form.description}
            onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
          />
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Attachment (PDF/JPG/PNG/WebP, max 3MB)</label>
            <input type="file" accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={handleFile} className="text-sm text-slate-600" />
            {form.attachment && <p className="text-xs text-emerald-600 mt-1">Attached: {form.attachment.fileName}</p>}
          </div>
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setOpen(false)} disabled={saving}>Cancel</Button>
          <Button onClick={handleSave} disabled={saving}>{saving ? 'Posting...' : 'Post Money Received'}</Button>
        </div>
      </Modal>

      <Modal isOpen={Boolean(revTarget)} onClose={() => !reversing && setRevTarget(null)} title={`Reverse Credit — ${revTarget?.referenceNo || ''}`}>
        <div className="space-y-3">
          <p className="text-sm text-slate-600">
            Reverse <strong>{revTarget?.sourceName}</strong> ({formatCurrency(revTarget?.amount || 0)})? An offsetting debit will be posted to <strong>{revTarget?.accountNameSnapshot}</strong>.
          </p>
          <FormInput label="Reversal Reason (required)" value={revReason} onChange={(e) => setRevReason(e.target.value)} required />
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setRevTarget(null)} disabled={reversing}>Cancel</Button>
          <Button onClick={handleReverse} disabled={reversing}>{reversing ? 'Reversing...' : 'Confirm Reversal'}</Button>
        </div>
      </Modal>
    </div>
  );
};

/* ============================================================
   2. LOAN REPAYMENTS & INTEREST TAB
   ============================================================ */

export const RepaymentsTab = ({ credits, repayments, accounts, onRefresh, onError, onSuccess }) => {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const keyRef = useRef('');
  const [form, setForm] = useState({
    creditId: '',
    principalAmount: '',
    interestAmount: '',
    date: new Date().toISOString().split('T')[0],
    accountId: '',
    paymentMode: 'cash',
    referenceNo: '',
    remarks: '',
  });
  const [revTarget, setRevTarget] = useState(null);
  const [revReason, setRevReason] = useState('');
  const [reversing, setReversing] = useState(false);

  const loanOptions = credits.filter((c) => c.classification === 'repayable_loan' && c.status !== 'reversed');
  const selectedLoan = loanOptions.find((l) => l._id === form.creditId) || null;

  const openModal = () => {
    setForm({
      creditId: loanOptions.find((l) => l.outstandingPrincipal > 0)?._id || loanOptions[0]?._id || '',
      principalAmount: '',
      interestAmount: '',
      date: new Date().toISOString().split('T')[0],
      accountId: accounts.find((a) => a.isActive !== false)?._id || '',
      paymentMode: 'cash',
      referenceNo: '',
      remarks: '',
    });
    keyRef.current = genKey('lrp');
    setOpen(true);
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    if (!form.creditId) return onError('Select a repayable loan.');
    const principal = form.principalAmount === '' ? 0 : Number(form.principalAmount);
    const interest = form.interestAmount === '' ? 0 : Number(form.interestAmount);
    if (!Number.isInteger(principal) || principal < 0 || !Number.isInteger(interest) || interest < 0) {
      return onError('Principal and interest must be non-negative whole rupee integers.');
    }
    if (principal + interest < 1) return onError('Enter at least ₹1 of principal or interest.');
    if (selectedLoan && principal > selectedLoan.outstandingPrincipal) {
      return onError(`Principal exceeds remaining loan balance (${formatCurrency(selectedLoan.outstandingPrincipal)}).`);
    }
    if (!form.accountId) return onError('Select a paying account.');

    savingRef.current = true;
    setSaving(true);
    try {
      await createLoanRepayment(
        {
          creditId: form.creditId,
          principalAmount: principal,
          interestAmount: interest,
          date: form.date,
          accountId: form.accountId,
          paymentMode: form.paymentMode,
          referenceNo: form.referenceNo.trim() || undefined,
          remarks: form.remarks.trim(),
        },
        keyRef.current || genKey('lrp')
      );
      setOpen(false);
      onSuccess('Loan repayment / interest posted successfully.');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Unable to record repayment.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleReverse = async () => {
    if (!revTarget || !revReason.trim()) return onError('A reversal reason is required.');
    setReversing(true);
    try {
      await reverseLoanRepayment(revTarget._id, revReason.trim());
      setRevTarget(null);
      setRevReason('');
      onSuccess('Repayment reversed cleanly.');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Unable to reverse repayment.');
    } finally {
      setReversing(false);
    }
  };

  const columns = [
    { key: 'referenceNo', label: 'Ref No', render: (v) => <span className="text-xs font-medium text-slate-700">{v || '—'}</span> },
    { key: 'sourceNameSnapshot', label: 'Loan / Source' },
    { key: 'date', label: 'Date', render: (v) => (v ? new Date(v).toLocaleDateString() : '—') },
    { key: 'accountNameSnapshot', label: 'Account / Mode', render: (v, r) => <div className="text-xs"><p>{v}</p><p className="uppercase text-slate-500">{r.paymentMode}</p></div> },
    { key: 'principalAmount', label: 'Principal', render: (v, r) => <span className={r.status === 'reversed' ? 'line-through text-slate-400' : 'font-semibold text-slate-900'}>{formatCurrency(v || 0)}</span> },
    { key: 'interestAmount', label: 'Interest (Expense)', render: (v, r) => <span className={r.status === 'reversed' ? 'line-through text-slate-400' : 'text-rose-700 font-medium'}>{formatCurrency(v || 0)}</span> },
    {
      key: 'status',
      label: 'Status',
      render: (v) => (
        <span className={`px-2 py-0.5 text-xs rounded-full ${v === 'reversed' ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}`}>
          {v === 'reversed' ? 'Reversed' : 'Posted'}
        </span>
      ),
    },
    {
      key: 'actions',
      label: 'Actions',
      render: (_, r) => (
        <button onClick={() => { setRevTarget(r); setRevReason(''); }} disabled={r.status === 'reversed'} className="p-1.5 rounded hover:bg-red-50 text-red-600 disabled:opacity-30" title="Reverse Repayment">
          <RotateCcw className="w-4 h-4" />
        </button>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="card p-4 flex flex-wrap justify-between items-center gap-3">
        <p className="text-xs text-slate-600">
          Principal repayments reduce loan liability. Interest is automatically posted as a separate <strong>Loan Interest</strong> expense and does not reduce principal.
        </p>
        <Button onClick={openModal} disabled={loanOptions.length === 0}><Plus className="w-4 h-4" /> Record Repayment / Interest</Button>
      </div>

      {/* Loan Balances Snapshot */}
      {loanOptions.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {loanOptions.map((loan) => (
            <div key={loan._id} className="card p-4 text-xs space-y-1">
              <p className="font-semibold text-sm text-slate-800">{loan.sourceName}</p>
              <p className="text-slate-400">{loan.referenceNo}</p>
              <div className="flex justify-between pt-2"><span>Original Loan</span><strong>{formatCurrency(loan.amount)}</strong></div>
              <div className="flex justify-between"><span>Principal Repaid</span><strong className="text-emerald-700">{formatCurrency(loan.repaidAmount)}</strong></div>
              <div className="flex justify-between border-t pt-1"><span>Remaining Balance</span><strong className="text-amber-700">{formatCurrency(loan.outstandingPrincipal)}</strong></div>
            </div>
          ))}
        </div>
      )}

      <div className="card p-4">
        {repayments.length === 0 ? (
          <p className="text-sm text-slate-500 text-center py-8">No loan repayments recorded yet.</p>
        ) : (
          <DataTable columns={columns} data={repayments} searchable pageSize={10} />
        )}
      </div>

      <Modal isOpen={open} onClose={() => !saving && setOpen(false)} title="Record Loan Repayment / Interest">
        <div className="space-y-3">
          <SelectInput
            label="Repayable Loan"
            value={form.creditId}
            onChange={(e) => { keyRef.current = genKey('lrp'); setForm((f) => ({ ...f, creditId: e.target.value })); }}
            options={loanOptions.map((l) => ({ value: l._id, label: `${l.sourceName} (${l.referenceNo}) — Due: ${formatCurrency(l.outstandingPrincipal)}` }))}
            required
          />
          {selectedLoan && (
            <div className="p-2.5 bg-amber-50 border border-amber-200 rounded text-xs text-amber-900">
              Original: <strong>{formatCurrency(selectedLoan.amount)}</strong> • Repaid: <strong>{formatCurrency(selectedLoan.repaidAmount)}</strong> • Remaining: <strong>{formatCurrency(selectedLoan.outstandingPrincipal)}</strong>
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <FormInput label="Principal Repayment (₹)" type="number" step="1" min="0" value={form.principalAmount} onChange={(e) => { keyRef.current = genKey('lrp'); setForm((f) => ({ ...f, principalAmount: e.target.value })); }} placeholder="0" />
            <FormInput label="Interest Payment (₹, Expense)" type="number" step="1" min="0" value={form.interestAmount} onChange={(e) => { keyRef.current = genKey('lrp'); setForm((f) => ({ ...f, interestAmount: e.target.value })); }} placeholder="0" />
            <FormInput label="Payment Date" type="date" value={form.date} onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))} required />
            <SelectInput
              label="Paying Account"
              value={form.accountId}
              onChange={(e) => setForm((f) => ({ ...f, accountId: e.target.value }))}
              options={accounts.filter((a) => a.isActive !== false).map((a) => ({ value: a._id, label: `${a.name} (${formatCurrency(a.currentBalance || 0)})` }))}
              required
            />
            <SelectInput label="Payment Mode" value={form.paymentMode} onChange={(e) => setForm((f) => ({ ...f, paymentMode: e.target.value }))} options={MODE_OPTIONS} />
            <FormInput label="Reference No (auto if blank)" value={form.referenceNo} onChange={(e) => setForm((f) => ({ ...f, referenceNo: e.target.value }))} />
          </div>
          <FormInput label="Remarks" value={form.remarks} onChange={(e) => setForm((f) => ({ ...f, remarks: e.target.value }))} />
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setOpen(false)} disabled={saving}>Cancel</Button>
          <Button onClick={handleSave} disabled={saving}>{saving ? 'Posting...' : 'Post Payment'}</Button>
        </div>
      </Modal>

      <Modal isOpen={Boolean(revTarget)} onClose={() => !reversing && setRevTarget(null)} title={`Reverse Repayment — ${revTarget?.referenceNo || ''}`}>
        <div className="space-y-3">
          <p className="text-sm text-slate-600">
            Reverses principal ({formatCurrency(revTarget?.principalAmount || 0)}) and any linked interest expense ({formatCurrency(revTarget?.interestAmount || 0)}).
          </p>
          <FormInput label="Reversal Reason (required)" value={revReason} onChange={(e) => setRevReason(e.target.value)} required />
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setRevTarget(null)} disabled={reversing}>Cancel</Button>
          <Button onClick={handleReverse} disabled={reversing}>{reversing ? 'Reversing...' : 'Confirm Reversal'}</Button>
        </div>
      </Modal>
    </div>
  );
};

/* ============================================================
   3. INTERNAL ACCOUNT TRANSFERS TAB
   ============================================================ */

export const TransfersTab = ({ transfers, accounts, onRefresh, onError, onSuccess }) => {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const keyRef = useRef('');
  const activeAccounts = accounts.filter((a) => a.isActive !== false);
  const [form, setForm] = useState({
    fromAccountId: '',
    toAccountId: '',
    amount: '',
    date: new Date().toISOString().split('T')[0],
    paymentMode: 'bank',
    transferRef: '',
    remarks: '',
  });
  const [revTarget, setRevTarget] = useState(null);
  const [revReason, setRevReason] = useState('');
  const [reversing, setReversing] = useState(false);

  const openModal = () => {
    setForm({
      fromAccountId: activeAccounts[0]?._id || '',
      toAccountId: activeAccounts[1]?._id || '',
      amount: '',
      date: new Date().toISOString().split('T')[0],
      paymentMode: 'bank',
      transferRef: '',
      remarks: '',
    });
    keyRef.current = genKey('trf');
    setOpen(true);
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    if (!form.fromAccountId || !form.toAccountId) return onError('Select both source and destination accounts.');
    if (form.fromAccountId === form.toAccountId) return onError('Source and destination accounts must differ.');
    const amt = Number(form.amount);
    if (!Number.isInteger(amt) || amt < 1) return onError('Transfer amount must be a whole rupee integer of at least ₹1.');

    savingRef.current = true;
    setSaving(true);
    try {
      await createAccountTransfer(
        {
          fromAccountId: form.fromAccountId,
          toAccountId: form.toAccountId,
          amount: amt,
          date: form.date,
          paymentMode: form.paymentMode,
          transferRef: form.transferRef.trim() || undefined,
          remarks: form.remarks.trim(),
        },
        keyRef.current || genKey('trf')
      );
      setOpen(false);
      onSuccess('Internal transfer completed atomically.');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Unable to complete transfer.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleReverse = async () => {
    if (!revTarget || !revReason.trim()) return onError('A reversal reason is required.');
    setReversing(true);
    try {
      await reverseAccountTransfer(revTarget._id, revReason.trim());
      setRevTarget(null);
      setRevReason('');
      onSuccess('Transfer reversed atomically.');
      await onRefresh();
    } catch (err) {
      onError(err.message || 'Unable to reverse transfer.');
    } finally {
      setReversing(false);
    }
  };

  const columns = [
    { key: 'transferRef', label: 'Transfer Ref', render: (v) => <span className="font-medium text-xs">{v}</span> },
    { key: 'date', label: 'Date', render: (v) => (v ? new Date(v).toLocaleDateString() : '—') },
    { key: 'fromAccountNameSnapshot', label: 'From' },
    { key: 'toAccountNameSnapshot', label: 'To' },
    { key: 'paymentMode', label: 'Mode', render: (v) => <span className="uppercase text-xs">{v}</span> },
    { key: 'amount', label: 'Amount', render: (v, r) => <span className={r.status === 'reversed' ? 'line-through text-slate-400' : 'font-semibold'}>{formatCurrency(v)}</span> },
    { key: 'status', label: 'Status', render: (v) => <span className={`px-2 py-0.5 text-xs rounded-full ${v === 'reversed' ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}`}>{v === 'reversed' ? 'Reversed' : 'Posted'}</span> },
    {
      key: 'actions',
      label: 'Actions',
      render: (_, r) => (
        <button onClick={() => { setRevTarget(r); setRevReason(''); }} disabled={r.status === 'reversed'} className="p-1.5 rounded hover:bg-red-50 text-red-600 disabled:opacity-30" title="Reverse Transfer">
          <RotateCcw className="w-4 h-4" />
        </button>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="card p-4 flex flex-wrap justify-between items-center gap-3">
        <p className="text-xs text-slate-600">Internal transfers move money between school accounts with zero net impact on total balance, income, or expenses.</p>
        <Button onClick={openModal} disabled={activeAccounts.length < 2}><ArrowLeftRight className="w-4 h-4" /> New Transfer</Button>
      </div>
      <div className="card p-4">
        {transfers.length === 0 ? (
          <p className="text-sm text-slate-500 text-center py-8">No internal account transfers recorded yet.</p>
        ) : (
          <DataTable columns={columns} data={transfers} searchable pageSize={10} />
        )}
      </div>

      <Modal isOpen={open} onClose={() => !saving && setOpen(false)} title="Internal Account Transfer">
        <div className="space-y-3">
          <SelectInput
            label="From Account"
            value={form.fromAccountId}
            onChange={(e) => { keyRef.current = genKey('trf'); setForm((f) => ({ ...f, fromAccountId: e.target.value })); }}
            options={activeAccounts.map((a) => ({ value: a._id, label: `${a.name} (Available: ${formatCurrency(a.currentBalance || 0)})` }))}
            required
          />
          <SelectInput
            label="To Account"
            value={form.toAccountId}
            onChange={(e) => { keyRef.current = genKey('trf'); setForm((f) => ({ ...f, toAccountId: e.target.value })); }}
            options={activeAccounts.map((a) => ({ value: a._id, label: `${a.name} (Available: ${formatCurrency(a.currentBalance || 0)})` }))}
            required
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <FormInput label="Amount (₹)" type="number" step="1" min="1" value={form.amount} onChange={(e) => { keyRef.current = genKey('trf'); setForm((f) => ({ ...f, amount: e.target.value })); }} required />
            <FormInput label="Date" type="date" value={form.date} onChange={(e) => setForm((f) => ({ ...f, date: e.target.value }))} required />
            <SelectInput label="Mode" value={form.paymentMode} onChange={(e) => setForm((f) => ({ ...f, paymentMode: e.target.value }))} options={MODE_OPTIONS} />
            <FormInput label="Transfer Ref (auto if blank)" value={form.transferRef} onChange={(e) => setForm((f) => ({ ...f, transferRef: e.target.value }))} />
          </div>
          <FormInput label="Remarks" value={form.remarks} onChange={(e) => setForm((f) => ({ ...f, remarks: e.target.value }))} />
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setOpen(false)} disabled={saving}>Cancel</Button>
          <Button onClick={handleSave} disabled={saving}>{saving ? 'Transferring...' : 'Transfer Funds'}</Button>
        </div>
      </Modal>

      <Modal isOpen={Boolean(revTarget)} onClose={() => !reversing && setRevTarget(null)} title={`Reverse Transfer — ${revTarget?.transferRef || ''}`}>
        <div className="space-y-3">
          <p className="text-sm text-slate-600">Returns {formatCurrency(revTarget?.amount || 0)} from <strong>{revTarget?.toAccountNameSnapshot}</strong> back to <strong>{revTarget?.fromAccountNameSnapshot}</strong>.</p>
          <FormInput label="Reversal Reason (required)" value={revReason} onChange={(e) => setRevReason(e.target.value)} required />
        </div>
        <div className="flex justify-end gap-3 mt-5 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setRevTarget(null)} disabled={reversing}>Cancel</Button>
          <Button onClick={handleReverse} disabled={reversing}>{reversing ? 'Reversing...' : 'Confirm Reversal'}</Button>
        </div>
      </Modal>
    </div>
  );
};

/* ============================================================
   4. UNIFIED TRANSACTION HISTORY TAB (Paginated + Running Balance)
   ============================================================ */

export const TransactionHistoryTab = ({ data, filters, onFilterChange, onPageChange, accounts, categories }) => {
  const transactions = data?.transactions || [];
  const pagination = data?.pagination || { page: 1, totalPages: 1, total: 0 };

  return (
    <div className="space-y-4">
      <div className="card p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-8 gap-3">
        <FormInput label="From" type="date" value={filters.from} onChange={(e) => onFilterChange({ from: e.target.value })} />
        <FormInput label="To" type="date" value={filters.to} onChange={(e) => onFilterChange({ to: e.target.value })} />
        <SelectInput label="Account" value={filters.accountId} onChange={(e) => onFilterChange({ accountId: e.target.value })} options={[{ value: 'all', label: 'All' }, ...accounts.map((a) => ({ value: a._id, label: a.name }))]} />
        <SelectInput label="Type" value={filters.transactionType} onChange={(e) => onFilterChange({ transactionType: e.target.value })} options={SOURCE_TYPE_OPTIONS} />
        <SelectInput label="Category" value={filters.category} onChange={(e) => onFilterChange({ category: e.target.value })} options={[{ value: 'all', label: 'All' }, ...categories.map((c) => ({ value: c.key, label: c.label }))]} />
        <SelectInput label="Mode" value={filters.paymentMode} onChange={(e) => onFilterChange({ paymentMode: e.target.value })} options={[{ value: 'all', label: 'All' }, ...MODE_OPTIONS]} />
        <SelectInput label="Loan Status" value={filters.loanStatus} onChange={(e) => onFilterChange({ loanStatus: e.target.value })} options={[{ value: 'all', label: 'All' }, { value: 'outstanding', label: 'Outstanding' }, { value: 'settled', label: 'Settled' }, { value: 'reversed', label: 'Reversed' }]} />
        <FormInput label="Source" value={filters.creditSource} onChange={(e) => onFilterChange({ creditSource: e.target.value })} placeholder="Search source..." />
      </div>

      <div className="card p-4 overflow-x-auto">
        {transactions.length === 0 ? (
          <p className="text-sm text-slate-500 text-center py-8">No ledger transactions match the selected filters.</p>
        ) : (
          <table className="w-full text-xs text-left">
            <thead className="bg-slate-50 border-b border-slate-200">
              <tr>
                <th className="px-2 py-2">Date</th>
                <th className="px-2 py-2">Type</th>
                <th className="px-2 py-2">Description / Source</th>
                <th className="px-2 py-2">Account</th>
                <th className="px-2 py-2 text-right">Credit</th>
                <th className="px-2 py-2 text-right">Debit</th>
                <th className="px-2 py-2 text-right">Running Balance</th>
                <th className="px-2 py-2">Ref / Mode</th>
                <th className="px-2 py-2">By</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {transactions.map((t) => (
                <tr key={t._id}>
                  <td className="px-2 py-2 whitespace-nowrap">{new Date(t.entryDate).toLocaleDateString()}</td>
                  <td className="px-2 py-2 capitalize whitespace-nowrap">{String(t.sourceType || '').replace(/_/g, ' ')}</td>
                  <td className="px-2 py-2">{t.description || t.partyName || '—'}</td>
                  <td className="px-2 py-2 whitespace-nowrap">{t.accountName}</td>
                  <td className="px-2 py-2 text-right text-emerald-700 font-medium">{t.creditAmount > 0 ? formatCurrency(t.creditAmount) : '—'}</td>
                  <td className="px-2 py-2 text-right text-rose-700 font-medium">{t.debitAmount > 0 ? formatCurrency(t.debitAmount) : '—'}</td>
                  <td className="px-2 py-2 text-right font-semibold text-slate-900">{formatCurrency(t.runningBalance)}</td>
                  <td className="px-2 py-2 whitespace-nowrap">
                    <p>{t.referenceNo || '—'}</p>
                    <p className="uppercase text-[10px] text-slate-400">{t.paymentMode || ''}</p>
                  </td>
                  <td className="px-2 py-2 whitespace-nowrap text-slate-500">
                    <p>{t.createdBy?.name || 'System'}</p>
                    <p className="text-[10px] text-slate-400">{t.createdAt ? new Date(t.createdAt).toLocaleString() : ''}</p>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <div className="flex items-center justify-between pt-3 mt-3 border-t border-slate-100 text-xs text-slate-600">
          <span>Showing {transactions.length} of {pagination.total} entries (Page {pagination.page} / {pagination.totalPages})</span>
          <div className="flex gap-2">
            <Button variant="secondary" disabled={pagination.page <= 1} onClick={() => onPageChange(pagination.page - 1)}><ChevronLeft className="w-3.5 h-3.5" /> Prev</Button>
            <Button variant="secondary" disabled={pagination.page >= pagination.totalPages} onClick={() => onPageChange(pagination.page + 1)}>Next <ChevronRight className="w-3.5 h-3.5" /></Button>
          </div>
        </div>
      </div>
    </div>
  );
};

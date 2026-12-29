import { useEffect, useState, useMemo, useRef } from 'react';
import {
  getStudents,
  getSchoolSettings,
  updateStudentSpecialFee,
  previewFeeStructureImpact,
} from '../../services/api';
import PageHeader from '../../components/PageHeader';
import DataTable from '../../components/DataTable';
import Modal from '../../components/Modal';
import Button from '../../components/Button';
import FormInput from '../../components/FormInput';
import SelectInput from '../../components/SelectInput';
import { formatCurrency } from '../../utils/helpers';
import { Search, Edit, UserCheck, DollarSign, History } from 'lucide-react';

const getYearOverride = (rawStudent, year) => {
  if (!rawStudent || !year || !Array.isArray(rawStudent.customFeeOverrides)) return null;
  return rawStudent.customFeeOverrides.find((o) => o && o.academicYear === year) || null;
};

const AdminSpecialFees = () => {
  const [students, setStudents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [activeAcademicYear, setActiveAcademicYear] = useState('');
  const [selectedYear, setSelectedYear] = useState('');
  const [customYearInput, setCustomYearInput] = useState('');

  // Search
  const [searchQuery, setSearchQuery] = useState('');

  // Edit Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [modalError, setModalError] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [selectedStudent, setSelectedStudent] = useState(null);
  const [form, setForm] = useState({ customFee: '', customFeeReason: '' });
  const [enableSpecialFee, setEnableSpecialFee] = useState(false);
  const [impactPreview, setImpactPreview] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  // Audit Modal
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditStudent, setAuditStudent] = useState(null);

  useEffect(() => {
    initialize();
  }, []);

  const initialize = async () => {
    setLoading(true);
    setError('');
    try {
      const [settings, response] = await Promise.all([
        getSchoolSettings().catch(() => null),
        getStudents({ status: 'active', limit: 1000 }),
      ]);
      const session = settings?.session || '';
      setActiveAcademicYear(session);
      setSelectedYear((prev) => prev || session);
      setStudents(Array.isArray(response) ? response : (response.students || []));
    } catch (err) {
      setError(err.message || 'Unable to load students.');
    } finally {
      setLoading(false);
    }
  };

  const fetchStudents = async () => {
    setLoading(true);
    setError('');
    try {
      const response = await getStudents({ status: 'active', limit: 1000 });
      setStudents(Array.isArray(response) ? response : (response.students || []));
    } catch (err) {
      setError(err.message || 'Unable to load students.');
    } finally {
      setLoading(false);
    }
  };

  const yearOptions = useMemo(() => {
    const years = new Set();
    if (activeAcademicYear) years.add(activeAcademicYear);
    if (selectedYear) years.add(selectedYear);
    for (const s of students) {
      const raw = s.raw || s;
      for (const ov of raw.customFeeOverrides || []) {
        if (ov?.academicYear) years.add(ov.academicYear);
      }
    }
    return Array.from(years)
      .sort((a, b) => b.localeCompare(a))
      .map((y) => ({
        value: y,
        label: y === activeAcademicYear ? `${y} (Active Session)` : y,
      }));
  }, [activeAcademicYear, selectedYear, students]);

  const handleApplyCustomYear = () => {
    const y = customYearInput.trim();
    if (!/^\d{4}-\d{4}$/.test(y)) {
      setError('Academic year must use YYYY-YYYY format (e.g., 2027-2028).');
      return;
    }
    setError('');
    setSelectedYear(y);
    setCustomYearInput('');
  };

  const filteredStudents = useMemo(() => {
    const q = searchQuery.toLowerCase();
    return students.filter((student) =>
      (student.name || '').toLowerCase().includes(q) ||
      (student.studentId || '').toLowerCase().includes(q)
    );
  }, [students, searchQuery]);

  const handleEdit = (student) => {
    setModalError('');
    setSuccessMsg('');
    setImpactPreview(null);
    setSelectedStudent(student);
    const rawStudent = student.raw || student;
    const yearOv = getYearOverride(rawStudent, selectedYear);

    if (yearOv) {
      const active = yearOv.customFee !== null && yearOv.customFee !== undefined;
      setEnableSpecialFee(active);
      setForm({
        customFee: active ? String(yearOv.customFee) : '',
        customFeeReason: yearOv.reason || '',
      });
    } else {
      setEnableSpecialFee(false);
      setForm({ customFee: '', customFeeReason: '' });
    }
    setModalOpen(true);
  };

  const handleCloseModal = () => {
    if (savingRef.current) return;
    setModalOpen(false);
    setModalError('');
    setImpactPreview(null);
  };

  const handlePreviewImpact = async () => {
    if (!selectedStudent) return;
    setModalError('');
    const studentId = selectedStudent.id || selectedStudent._id;
    let proposedCustomFee = null;
    if (enableSpecialFee) {
      const parsed = Number(form.customFee);
      if (form.customFee.trim() === '' || !Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
        setModalError('Custom fee must be a non-negative whole rupee integer.');
        return;
      }
      proposedCustomFee = parsed;
    }

    setPreviewLoading(true);
    try {
      const preview = await previewFeeStructureImpact({
        academicYear: selectedYear || undefined,
        changeType: 'student_override',
        studentId,
        customFee: proposedCustomFee,
      });
      setImpactPreview(preview);
    } catch (err) {
      setModalError(err.message || 'Unable to preview fee impact.');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!selectedStudent || savingRef.current) return;

    setModalError('');
    if (!selectedYear || !/^\d{4}-\d{4}$/.test(selectedYear)) {
      setModalError('Select a valid canonical academic year (YYYY-YYYY).');
      return;
    }

    const rawStudent = selectedStudent.raw || selectedStudent;
    const existingYearOv = getYearOverride(rawStudent, selectedYear);

    let finalCustomFee = null;
    if (enableSpecialFee) {
      const trimmed = String(form.customFee).trim();
      const parsed = Number(trimmed);
      if (trimmed === '' || !Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
        setModalError('Custom fee must be a non-negative whole rupee integer.');
        return;
      }
      if (!form.customFeeReason.trim()) {
        setModalError('A reason is required when setting a special fee structure.');
        return;
      }
      finalCustomFee = parsed;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      const payload = {
        academicYear: selectedYear,
        scope: 'year',
        customFee: finalCustomFee,
        customFeeReason: enableSpecialFee ? form.customFeeReason.trim() : '',
        expectedCustomFee:
          existingYearOv && existingYearOv.customFee !== undefined
            ? existingYearOv.customFee
            : null,
        expectedUpdatedAt: rawStudent.updatedAt || undefined,
      };
      const updated = await updateStudentSpecialFee(selectedStudent.id || selectedStudent._id, payload);
      await fetchStudents();
      setModalOpen(false);
      setImpactPreview(null);
      if (updated?.warning) {
        setSuccessMsg(`Saved for ${selectedYear}. Note: ${updated.warning}`);
      } else if (updated?.syncedFee) {
        const creditNote =
          updated.syncedFee.overpaidCredit > 0
            ? ` (Overpaid credit: ${formatCurrency(updated.syncedFee.overpaidCredit)})`
            : '';
        setSuccessMsg(
          `Special fee for ${selectedYear} saved and synced with ledger (${formatCurrency(updated.syncedFee.newFeeTotal)})${creditNote}.`
        );
      } else {
        setSuccessMsg(`Year-specific special fee updated for ${selectedYear}.`);
      }
    } catch (err) {
      setModalError(err.message || 'Unable to update special fee structure.');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const studentColumns = [
    { key: 'studentId', label: 'Student ID', render: (val) => <span className="font-medium text-indigo-600">{val}</span> },
    {
      key: 'name',
      label: 'Name',
      render: (val, row) => (
        <div>
          <div className="font-semibold text-slate-800">{val} {row.surname}</div>
          <div className="text-xs text-slate-500">Roll No: {(row.raw?.academic || row.academic)?.rollNumber || '-'}</div>
        </div>
      ),
    },
    {
      key: 'className',
      label: 'Class',
      render: (_, row) => {
        const acad = row.raw?.academic || row.academic;
        return `${acad?.class || row.class} ${acad?.section ? `- ${acad.section}` : ''}`;
      },
    },
    {
      key: 'feeType',
      label: `Fee Structure (${selectedYear || '—'})`,
      render: (_, row) => {
        const rawStudent = row.raw || row;
        if (rawStudent.isRTE) {
          return <span className="px-2 py-1 bg-emerald-100 text-emerald-700 rounded-md text-xs font-semibold">RTE (Zero Fee)</span>;
        }
        const yearOv = getYearOverride(rawStudent, selectedYear);
        if (yearOv) {
          if (yearOv.customFee !== null && yearOv.customFee !== undefined) {
            return (
              <div className="flex flex-col items-start gap-0.5">
                <span className="px-2 py-0.5 bg-indigo-100 text-indigo-800 rounded-md text-xs font-semibold">
                  Year Override ({selectedYear}): {formatCurrency(yearOv.customFee)}
                </span>
                <span className="text-xs text-slate-500 italic">{yearOv.reason}</span>
              </div>
            );
          }
          return (
            <span className="px-2 py-1 bg-slate-100 text-slate-600 rounded-md text-xs font-medium">
              Standard Class Fee (Year Override Disabled)
            </span>
          );
        }
        if (rawStudent.customFee !== null && rawStudent.customFee !== undefined) {
          return (
            <div className="flex flex-col items-start gap-0.5">
              <span className="px-2 py-0.5 bg-amber-100 text-amber-800 rounded-md text-xs font-semibold">
                Legacy Global Override: {formatCurrency(rawStudent.customFee)}
              </span>
              <span className="text-[11px] text-slate-500 italic">
                {rawStudent.customFeeReason || 'No reason recorded'} (does not carry forward after promotion)
              </span>
            </div>
          );
        }
        return <span className="px-2 py-1 bg-slate-100 text-slate-600 rounded-md text-xs font-medium">Standard Class Fee</span>;
      },
    },
    {
      key: 'actions',
      label: 'Actions',
      render: (_, row) => (
        <div className="flex items-center gap-1">
          <button
            onClick={() => handleEdit(row)}
            className="p-2 text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors"
            title={`Set / Edit ${selectedYear} Special Fee`}
          >
            <Edit className="w-4 h-4" />
          </button>
          <button
            onClick={() => { setAuditStudent(row.raw || row); setAuditOpen(true); }}
            className="p-2 text-slate-600 hover:bg-slate-100 rounded-lg transition-colors"
            title="Special Fee Audit History"
          >
            <History className="w-4 h-4" />
          </button>
        </div>
      ),
    },
  ];

  const rawSelected = selectedStudent ? (selectedStudent.raw || selectedStudent) : null;
  const isSelectedRTE = Boolean(rawSelected?.isRTE);
  const previewRow = impactPreview?.affectedStudents?.[0] || null;
  const hasLegacyGlobal =
    rawSelected && rawSelected.customFee !== null && rawSelected.customFee !== undefined;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Special Fees & Discounts"
        subtitle="Manage academic-year-specific fixed fee overrides (never carried forward automatically on promotion)"
      />

      {error && (
        <div className="bg-red-50 text-red-600 p-4 rounded-xl border border-red-100 text-sm">
          {error}
        </div>
      )}
      {successMsg && (
        <div className="bg-emerald-50 text-emerald-700 p-4 rounded-xl border border-emerald-100 text-sm">
          {successMsg}
        </div>
      )}

      {/* Academic Year Selector */}
      <div className="card p-4 grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
        <SelectInput
          label="Academic Year Scope"
          value={selectedYear}
          onChange={(e) => setSelectedYear(e.target.value)}
          options={yearOptions}
        />
        <FormInput
          label="Switch / Add Year (YYYY-YYYY)"
          value={customYearInput}
          onChange={(e) => setCustomYearInput(e.target.value)}
          placeholder="e.g. 2027-2028"
        />
        <div>
          <Button variant="secondary" onClick={handleApplyCustomYear}>Select Year</Button>
        </div>
      </div>

      {/* Student List */}
      <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
        <div className="p-6 border-b border-slate-200 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <h3 className="font-semibold text-slate-800 flex items-center gap-2">
            <UserCheck className="w-5 h-5 text-indigo-500" />
            Manage Student Fees — {selectedYear || 'Select Year'}
          </h3>

          <div className="relative w-full sm:w-64">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 w-4 h-4" />
            <input
              type="text"
              placeholder="Search student name or ID..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-4 py-2 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent text-sm"
            />
          </div>
        </div>

        <DataTable
          columns={studentColumns}
          data={filteredStudents}
          loading={loading}
          emptyMessage="No students found."
        />
      </div>

      <Modal
        isOpen={modalOpen}
        onClose={handleCloseModal}
        title={`Override Student Fee — ${selectedYear}`}
        icon={DollarSign}
      >
        <form onSubmit={handleSave} className="space-y-5">
          {modalError && (
            <div className="bg-red-50 text-red-700 p-3 rounded-lg border border-red-200 text-sm">
              {modalError}
            </div>
          )}

          {selectedStudent && rawSelected && (
            <div className="bg-slate-50 p-4 rounded-lg border border-slate-200 space-y-1">
              <div className="font-semibold text-slate-800">{selectedStudent.name} {selectedStudent.surname}</div>
              <div className="text-sm text-slate-500">
                {selectedStudent.studentId} | Class: {rawSelected.academic?.class} {rawSelected.academic?.section} | Year: <strong>{selectedYear}</strong>
              </div>
              {hasLegacyGlobal && (
                <div className="mt-2 p-2 bg-amber-50 border border-amber-200 rounded text-xs text-amber-800">
                  Legacy global override on file: <strong>{formatCurrency(rawSelected.customFee)}</strong>. Saving below creates/updates a <strong>year-specific {selectedYear}</strong> override without modifying legacy history.
                </div>
              )}
              {isSelectedRTE && (
                <div className="mt-2 text-sm text-red-600 font-medium">
                  Note: This student is flagged as RTE. Effective payable fee is forced to ₹0 regardless of custom settings.
                </div>
              )}
            </div>
          )}

          <div className="flex items-center gap-3 p-4 bg-indigo-50 border border-indigo-100 rounded-lg">
            <input
              type="checkbox"
              id="enableSpecialFee"
              checked={enableSpecialFee}
              disabled={isSelectedRTE && !enableSpecialFee}
              onChange={(e) => {
                setEnableSpecialFee(e.target.checked);
                setImpactPreview(null);
              }}
              className="w-5 h-5 text-indigo-600 rounded focus:ring-indigo-500"
            />
            <label htmlFor="enableSpecialFee" className="font-medium text-indigo-900 cursor-pointer">
              Enable Special Fee Override for {selectedYear}
            </label>
          </div>

          {enableSpecialFee && (
            <div className="space-y-4 pt-1">
              <FormInput
                label={`Special Total Fee Amount for ${selectedYear} (₹, Whole Rupees)`}
                type="number"
                min="0"
                step="1"
                required
                disabled={isSelectedRTE}
                value={form.customFee}
                onChange={(e) => {
                  setForm({ ...form, customFee: e.target.value });
                  setImpactPreview(null);
                }}
                placeholder="e.g. 25000"
              />
              <FormInput
                label="Reason / Note"
                type="text"
                required
                disabled={isSelectedRTE}
                value={form.customFeeReason}
                onChange={(e) => setForm({ ...form, customFeeReason: e.target.value })}
                placeholder="e.g. Staff child discount, Scholarship..."
              />
            </div>
          )}

          {!enableSpecialFee && (
            <div className="text-sm text-slate-500 pt-1">
              When disabled, {selectedYear} uses the standard {selectedYear} ClassFee (overrides any legacy global custom fee).
            </div>
          )}

          {!isSelectedRTE && (
            <div className="space-y-2">
              <Button
                type="button"
                variant="secondary"
                onClick={handlePreviewImpact}
                disabled={previewLoading || saving}
              >
                {previewLoading ? 'Calculating Preview...' : 'Preview Balance Impact'}
              </Button>
              {impactPreview && (
                previewRow ? (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 space-y-1">
                    <div>Current Expected: <strong>{formatCurrency(previewRow.currentExpectedFee)}</strong> → Proposed: <strong>{formatCurrency(previewRow.proposedExpectedFee)}</strong></div>
                    <div>Paid Preserved: <strong>{formatCurrency(previewRow.paidAmountPreserved)}</strong> | New Pending: <strong>{formatCurrency(previewRow.proposedPending)}</strong></div>
                    {previewRow.proposedOverpaidCredit > 0 && (
                      <div className="text-red-700 font-semibold">
                        Overpaid Credit Generated: {formatCurrency(previewRow.proposedOverpaidCredit)}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600">
                    No balance change from current expected obligation.
                  </div>
                )
              )}
            </div>
          )}

          <div className="flex justify-end gap-3 pt-4 border-t border-slate-100">
            <Button type="button" variant="secondary" onClick={handleCloseModal} disabled={saving}>Cancel</Button>
            <Button type="submit" disabled={saving}>{saving ? 'Saving...' : `Save for ${selectedYear}`}</Button>
          </div>
        </form>
      </Modal>

      <Modal isOpen={auditOpen} onClose={() => setAuditOpen(false)} title={`Special Fee Audit — ${auditStudent?.name || ''}`}>
        <div className="space-y-2 max-h-[60vh] overflow-y-auto text-xs">
          {(auditStudent?.customFeeAuditHistory || []).length === 0 ? (
            <p className="text-slate-500 text-center py-4">No special-fee audit entries recorded yet.</p>
          ) : (
            auditStudent.customFeeAuditHistory.map((ev, i) => (
              <div key={ev._id || i} className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <p className="font-semibold capitalize">
                  {ev.action} ({ev.scope === 'year' ? `Year: ${ev.academicYear}` : 'Legacy Global'})
                </p>
                <p className="text-slate-700">
                  {ev.previousCustomFee === null || ev.previousCustomFee === undefined ? 'Standard' : formatCurrency(ev.previousCustomFee)} →{' '}
                  {ev.newCustomFee === null || ev.newCustomFee === undefined ? 'Standard' : formatCurrency(ev.newCustomFee)}
                </p>
                <p className="text-slate-600">{ev.newReason}</p>
                <p className="text-slate-400">{ev.actorName || ev.actorRole} • {ev.at ? new Date(ev.at).toLocaleString() : ''}</p>
              </div>
            ))
          )}
        </div>
      </Modal>
    </div>
  );
};

export default AdminSpecialFees;

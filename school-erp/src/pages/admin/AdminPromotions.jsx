import { useCallback, useEffect, useState } from 'react';
import {
  getClasses,
  getSchoolSettings,
  getPromotionCandidates,
  previewPromotions,
  commitPromotions,
  getPromotionHistory,
  correctPromotionEntry,
} from '../../services/api';
import PageHeader from '../../components/PageHeader';
import Button from '../../components/Button';
import FormInput from '../../components/FormInput';
import SelectInput from '../../components/SelectInput';
import Modal from '../../components/Modal';
import StatusBadge from '../../components/StatusBadge';
import { ArrowUpCircle, CheckCircle2, Eye, History, Edit } from 'lucide-react';
import { formatCurrency } from '../../utils/helpers';

const computeNextYear = (yearStr) => {
  const m = String(yearStr || '').trim().match(/^(\d{4})-(\d{4})$/);
  if (!m) return '2026-2027';
  const nextStart = Number(m[1]) + 1;
  return `${nextStart}-${nextStart + 1}`;
};

const AdminPromotions = () => {
  const [activeTab, setActiveTab] = useState('promote'); // promote | history
  const [classes, setClasses] = useState([]);
  const [fromYear, setFromYear] = useState('2025-2026');
  const [toYear, setToYear] = useState('2026-2027');
  const [sourceClass, setSourceClass] = useState('');
  const [sourceSection, setSourceSection] = useState('');
  const [batchRemarks, setBatchRemarks] = useState('');

  const [candidates, setCandidates] = useState([]);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState(null);
  const [committing, setCommitting] = useState(false);

  const [history, setHistory] = useState([]);
  const [correctOpen, setCorrectOpen] = useState(false);
  const [correctTarget, setCorrectTarget] = useState(null);
  const [correctForm, setCorrectForm] = useState({ action: 'promote', toClassName: '', toSection: '', toRollNumber: '', reason: '' });
  const [correcting, setCorrecting] = useState(false);

  const bootstrap = useCallback(async () => {
    try {
      const [clsList, settings] = await Promise.all([getClasses(), getSchoolSettings().catch(() => null)]);
      setClasses(clsList || []);
      if (settings?.session) {
        setFromYear(settings.session);
        setToYear(computeNextYear(settings.session));
      }
      if (clsList?.length) setSourceClass((prev) => prev || clsList[0].name);
    } catch (err) {
      setError(err.message || 'Unable to load classes.');
    }
  }, []);

  useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  const loadHistory = useCallback(async () => {
    try {
      const data = await getPromotionHistory();
      setHistory(data);
    } catch (err) {
      setError(err.message || 'Unable to load promotion history.');
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'history') loadHistory();
  }, [activeTab, loadHistory]);

  const loadCandidates = async () => {
    setError('');
    setSuccessMsg('');
    if (!sourceClass) return setError('Please select a source class.');
    setLoading(true);
    try {
      const res = await getPromotionCandidates({
        fromAcademicYear: fromYear,
        toAcademicYear: toYear,
        className: sourceClass,
        section: sourceSection,
      });
      setCandidates(res?.candidates || []);
      setRows(
        (res?.candidates || []).map((c) => ({
          ...c,
          selected: !c.alreadyProcessed,
          action: c.suggestedAction || 'promote',
          toClassName: c.suggestedToClassName || '',
          toSection: c.suggestedSections?.[0] || '',
          toRollNumber: '',
          remarks: '',
        }))
      );
    } catch (err) {
      setError(err.message || 'Unable to load students.');
    } finally {
      setLoading(false);
    }
  };

  const getClassSections = (clsName) => {
    const found = classes.find((c) => c.name === clsName);
    return found?.sections || [];
  };

  const applyBulkClass = (targetClassName) => {
    const sections = getClassSections(targetClassName);
    setRows((prev) =>
      prev.map((r) =>
        r.selected && r.action === 'promote'
          ? { ...r, toClassName: targetClassName, toSection: sections[0] || '' }
          : r
      )
    );
  };

  const applyBulkSection = (targetSection) => {
    setRows((prev) =>
      prev.map((r) => (r.selected && (r.action === 'promote' || r.action === 'retain') ? { ...r, toSection: targetSection } : r))
    );
  };

  const applyBulkAction = (action) => {
    setRows((prev) =>
      prev.map((r) => {
        if (!r.selected) return r;
        if (action === 'retain') {
          const secs = getClassSections(r.fromClassName);
          return { ...r, action, toClassName: r.fromClassName, toSection: secs.includes(r.fromSection) ? r.fromSection : secs[0] || '' };
        }
        return { ...r, action };
      })
    );
  };

  const selectedEntries = () =>
    rows
      .filter((r) => r.selected && !r.alreadyProcessed)
      .map((r) => ({
        studentId: r.studentId,
        action: r.action,
        toClassName: r.action === 'retain' ? r.fromClassName : r.toClassName,
        toSection: r.toSection,
        toRollNumber: r.toRollNumber || null,
        remarks: r.remarks,
      }));

  const handlePreview = async () => {
    setError('');
    const entries = selectedEntries();
    if (entries.length === 0) return setError('Select at least one unprocessed student.');
    try {
      const preview = await previewPromotions({
        fromAcademicYear: fromYear,
        toAcademicYear: toYear,
        entries,
      });
      setPreviewData(preview);
      setPreviewOpen(true);
    } catch (err) {
      setError(err.message || 'Unable to generate promotion preview.');
    }
  };

  const handleCommit = async () => {
    setError('');
    setCommitting(true);
    try {
      await commitPromotions({
        fromAcademicYear: fromYear,
        toAcademicYear: toYear,
        sourceClassName: sourceClass,
        sourceSection,
        remarks: batchRemarks,
        entries: selectedEntries(),
      });
      setPreviewOpen(false);
      setSuccessMsg(`Promotion batch committed for ${fromYear} → ${toYear}. Historical fees & receipts remain untouched.`);
      await loadCandidates();
    } catch (err) {
      setError(err.message || 'Unable to commit promotion batch.');
    } finally {
      setCommitting(false);
    }
  };

  const openCorrectModal = (batch, entry) => {
    setError('');
    setCorrectTarget({ batch, entry });
    setCorrectForm({
      action: entry.action,
      toClassName: entry.toClassName || entry.fromClassName || '',
      toSection: entry.toSection || '',
      toRollNumber: entry.toRollNumber ?? '',
      reason: '',
    });
    setCorrectOpen(true);
  };

  const handleCorrectSubmit = async () => {
    if (!correctTarget) return;
    if (!correctForm.reason.trim()) return setError('Correction reason is required.');
    setCorrecting(true);
    setError('');
    try {
      await correctPromotionEntry(correctTarget.batch._id, correctTarget.entry.studentId, {
        action: correctForm.action,
        toClassName: correctForm.toClassName,
        toSection: correctForm.toSection,
        toRollNumber: correctForm.toRollNumber || null,
        reason: correctForm.reason.trim(),
      });
      setCorrectOpen(false);
      setSuccessMsg('Promotion entry corrected with full audit trail.');
      await loadHistory();
    } catch (err) {
      setError(err.message || 'Unable to correct promotion entry.');
    } finally {
      setCorrecting(false);
    }
  };

  const classOptions = classes.map((c) => ({ value: c.name, label: c.name }));
  const sourceSectionOptions = [
    { value: '', label: 'All Sections' },
    ...getClassSections(sourceClass).map((s) => ({ value: s, label: s })),
  ];

  return (
    <div>
      <PageHeader
        title="Student Promotion & Section Assignment"
        subtitle="Academic-year transition preserving historical fee ledgers, receipts, and enrollment snapshots"
      />

      {error && <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg">{error}</div>}
      {successMsg && <div className="mb-4 p-3 bg-emerald-50 border border-emerald-200 text-emerald-700 text-sm rounded-lg">{successMsg}</div>}

      <div className="card p-2 mb-6 inline-flex gap-2">
        <button
          onClick={() => setActiveTab('promote')}
          className={`px-4 py-2 text-sm font-medium rounded-lg ${activeTab === 'promote' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
        >
          <ArrowUpCircle className="w-4 h-4 inline mr-1.5" /> Promote Students
        </button>
        <button
          onClick={() => setActiveTab('history')}
          className={`px-4 py-2 text-sm font-medium rounded-lg ${activeTab === 'history' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
        >
          <History className="w-4 h-4 inline mr-1.5" /> Promotion History
        </button>
      </div>

      {activeTab === 'promote' && (
        <div className="space-y-4">
          <div className="card p-4 grid grid-cols-1 sm:grid-cols-5 gap-3 items-end">
            <FormInput label="Source Year" value={fromYear} onChange={(e) => setFromYear(e.target.value)} placeholder="2025-2026" />
            <FormInput label="Destination Year" value={toYear} onChange={(e) => setToYear(e.target.value)} placeholder="2026-2027" />
            <SelectInput label="Source Class" value={sourceClass} onChange={(e) => { setSourceClass(e.target.value); setSourceSection(''); }} options={classOptions} />
            <SelectInput label="Source Section" value={sourceSection} onChange={(e) => setSourceSection(e.target.value)} options={sourceSectionOptions} />
            <Button onClick={loadCandidates} disabled={loading}>{loading ? 'Loading...' : 'Load Students'}</Button>
          </div>

          {rows.length > 0 && (
            <>
              <div className="card p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap gap-2 items-center text-sm">
                  <span className="font-medium text-slate-700">Bulk Set Selected:</span>
                  <select className="border rounded px-2 py-1" onChange={(e) => e.target.value && applyBulkAction(e.target.value)} defaultValue="">
                    <option value="">Action...</option>
                    <option value="promote">Promote</option>
                    <option value="retain">Retain</option>
                    <option value="left">Left</option>
                    <option value="graduated">Graduated</option>
                  </select>
                  <select className="border rounded px-2 py-1" onChange={(e) => e.target.value && applyBulkClass(e.target.value)} defaultValue="">
                    <option value="">Destination Class...</option>
                    {classes.map((c) => <option key={c._id} value={c.name}>{c.name}</option>)}
                  </select>
                  <input
                    className="border rounded px-2 py-1 w-28"
                    placeholder="Section..."
                    onBlur={(e) => e.target.value.trim() && applyBulkSection(e.target.value.trim())}
                  />
                </div>
                <Button onClick={handlePreview}><Eye className="w-4 h-4" /> Preview & Confirm</Button>
              </div>

              <div className="card overflow-x-auto">
                <table className="w-full text-sm text-left">
                  <thead className="bg-slate-50 border-b border-slate-200">
                    <tr>
                      <th className="px-3 py-2">Sel</th>
                      <th className="px-3 py-2">Student</th>
                      <th className="px-3 py-2">Current</th>
                      <th className="px-3 py-2">Pending Fee</th>
                      <th className="px-3 py-2">Action</th>
                      <th className="px-3 py-2">Dest Class</th>
                      <th className="px-3 py-2">Dest Section</th>
                      <th className="px-3 py-2">New Roll</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.map((r, idx) => {
                      const destSections = getClassSections(r.action === 'retain' ? r.fromClassName : r.toClassName);
                      return (
                        <tr key={r.studentId} className={r.alreadyProcessed ? 'bg-slate-50 opacity-70' : ''}>
                          <td className="px-3 py-2">
                            <input
                              type="checkbox"
                              checked={r.selected}
                              disabled={r.alreadyProcessed}
                              onChange={(e) => setRows((prev) => prev.map((x, i) => (i === idx ? { ...x, selected: e.target.checked } : x)))}
                            />
                          </td>
                          <td className="px-3 py-2">
                            <p className="font-medium text-slate-800">{r.name}</p>
                            <p className="text-xs text-slate-500">{r.studentCode}</p>
                            {r.alreadyProcessed && <span className="text-[10px] px-1.5 py-0.5 bg-amber-100 text-amber-700 rounded">Already enrolled in {toYear}</span>}
                            {r.hasPriorCustomFee && (
                              <span className="block mt-0.5 text-[10px] px-1.5 py-0.5 bg-indigo-50 text-indigo-700 rounded w-fit" title={r.priorCustomFeeNote}>
                                Prior override won&apos;t carry forward
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2">{r.fromClassName}{r.fromSection ? `-${r.fromSection}` : ''}</td>
                          <td className="px-3 py-2 text-xs">{r.pendingCurrentFee > 0 ? <span className="text-amber-700">{formatCurrency(r.pendingCurrentFee)}</span> : '—'}</td>
                          <td className="px-3 py-2">
                            <select
                              className="border rounded px-2 py-1"
                              value={r.action}
                              disabled={r.alreadyProcessed}
                              onChange={(e) => {
                                const act = e.target.value;
                                const nextCls = act === 'retain' ? r.fromClassName : r.toClassName;
                                const secs = getClassSections(nextCls);
                                setRows((prev) => prev.map((x, i) => (i === idx ? { ...x, action: act, toClassName: nextCls, toSection: secs[0] || '' } : x)));
                              }}
                            >
                              <option value="promote">Promote</option>
                              <option value="retain">Retain</option>
                              <option value="left">Left</option>
                              <option value="graduated">Graduated</option>
                            </select>
                          </td>
                          <td className="px-3 py-2">
                            {r.action === 'promote' ? (
                              <select
                                className="border rounded px-2 py-1"
                                value={r.toClassName}
                                disabled={r.alreadyProcessed}
                                onChange={(e) => {
                                  const nextCls = e.target.value;
                                  const secs = getClassSections(nextCls);
                                  setRows((prev) => prev.map((x, i) => (i === idx ? { ...x, toClassName: nextCls, toSection: secs[0] || '' } : x)));
                                }}
                              >
                                <option value="">Select</option>
                                {classes.map((c) => <option key={c._id} value={c.name}>{c.name}</option>)}
                              </select>
                            ) : r.action === 'retain' ? r.fromClassName : '—'}
                          </td>
                          <td className="px-3 py-2">
                            {(r.action === 'promote' || r.action === 'retain') && destSections.length > 0 ? (
                              <select
                                className="border rounded px-2 py-1"
                                value={r.toSection}
                                disabled={r.alreadyProcessed}
                                onChange={(e) => setRows((prev) => prev.map((x, i) => (i === idx ? { ...x, toSection: e.target.value } : x)))}
                              >
                                <option value="">Select</option>
                                {destSections.map((s) => <option key={s} value={s}>{s}</option>)}
                              </select>
                            ) : (r.action === 'promote' || r.action === 'retain') ? <span className="text-xs text-slate-400">No sections</span> : '—'}
                          </td>
                          <td className="px-3 py-2">
                            {(r.action === 'promote' || r.action === 'retain') ? (
                              <input
                                type="number"
                                min="1"
                                className="border rounded px-2 py-1 w-20"
                                value={r.toRollNumber}
                                disabled={r.alreadyProcessed}
                                onChange={(e) => setRows((prev) => prev.map((x, i) => (i === idx ? { ...x, toRollNumber: e.target.value } : x)))}
                              />
                            ) : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="card p-4">
                <FormInput label="Batch Remarks (optional)" value={batchRemarks} onChange={(e) => setBatchRemarks(e.target.value)} placeholder="Annual promotion batch note..." />
              </div>
            </>
          )}

          {!loading && candidates.length === 0 && (
            <div className="card p-8 text-center text-slate-500 text-sm">Select source year, destination year, and class, then click Load Students.</div>
          )}
        </div>
      )}

      {activeTab === 'history' && (
        <div className="space-y-4">
          {history.length === 0 ? (
            <div className="card p-8 text-center text-slate-500 text-sm">No promotion batches recorded yet.</div>
          ) : (
            history.map((batch) => (
              <div key={batch._id} className="card p-4 space-y-3">
                <div className="flex flex-wrap justify-between items-center gap-2 border-b border-slate-100 pb-2">
                  <div>
                    <p className="font-semibold text-slate-800">{batch.sourceClassName}{batch.sourceSection ? `-${batch.sourceSection}` : ''} • {batch.fromAcademicYear} → {batch.toAcademicYear}</p>
                    <p className="text-xs text-slate-500">
                      Promoted: {batch.counts?.promoted || 0} • Retained: {batch.counts?.retained || 0} • Left: {batch.counts?.left || 0} • Graduated: {batch.counts?.graduated || 0}
                    </p>
                  </div>
                  <StatusBadge status={batch.status === 'partially_corrected' ? 'Partial' : 'Completed'} />
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50">
                      <tr>
                        <th className="px-2 py-1.5">Student</th>
                        <th className="px-2 py-1.5">From</th>
                        <th className="px-2 py-1.5">Action</th>
                        <th className="px-2 py-1.5">To</th>
                        <th className="px-2 py-1.5">Corrections</th>
                        <th className="px-2 py-1.5">Edit</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {batch.entries.map((entry) => (
                        <tr key={entry.studentId}>
                          <td className="px-2 py-1.5 font-medium">{entry.studentName} ({entry.studentCode})</td>
                          <td className="px-2 py-1.5">{entry.fromClassName}{entry.fromSection ? `-${entry.fromSection}` : ''}</td>
                          <td className="px-2 py-1.5 uppercase">{entry.action}</td>
                          <td className="px-2 py-1.5">{entry.toClassName ? `${entry.toClassName}${entry.toSection ? '-' + entry.toSection : ''}` : '—'}</td>
                          <td className="px-2 py-1.5">{entry.correctionHistory?.length || 0}</td>
                          <td className="px-2 py-1.5">
                            <button onClick={() => openCorrectModal(batch, entry)} className="p-1 rounded hover:bg-blue-50 text-blue-600" title="Correct entry">
                              <Edit className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Preview Modal */}
      <Modal isOpen={previewOpen} onClose={() => !committing && setPreviewOpen(false)} title={`Confirm Promotion Preview (${fromYear} → ${toYear})`}>
        {previewData && (
          <div className="space-y-4">
            <div className="grid grid-cols-4 gap-2 text-center text-xs">
              <div className="p-2 bg-emerald-50 rounded"><strong>{previewData.counts.promoted}</strong><br />Promoted</div>
              <div className="p-2 bg-amber-50 rounded"><strong>{previewData.counts.retained}</strong><br />Retained</div>
              <div className="p-2 bg-slate-100 rounded"><strong>{previewData.counts.left}</strong><br />Left</div>
              <div className="p-2 bg-blue-50 rounded"><strong>{previewData.counts.graduated}</strong><br />Graduated</div>
            </div>
            {previewData.blockers?.length > 0 && (
              <div className="p-3 bg-red-50 border border-red-200 rounded text-xs text-red-700 space-y-1">
                <p className="font-semibold">Blockers (fix before committing):</p>
                {previewData.blockers.map((b) => (
                  <p key={b.studentId}>{b.studentCode}: {b.errors.join('; ')}</p>
                ))}
              </div>
            )}
            <div className="max-h-56 overflow-y-auto border rounded">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50"><tr><th className="px-2 py-1">Student</th><th className="px-2 py-1">Action</th><th className="px-2 py-1">Destination</th></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {previewData.results.map((r) => (
                    <tr key={r.studentId}>
                      <td className="px-2 py-1">{r.studentName}</td>
                      <td className="px-2 py-1 uppercase">{r.action}</td>
                      <td className="px-2 py-1">{r.toClassName ? `${r.toClassName}${r.toSection ? '-' + r.toSection : ''}` : 'Inactive / Archived'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-slate-500">Previous-year fee balances will NOT merge into {toYear}. Historical receipts remain immutable.</p>
          </div>
        )}
        <div className="flex justify-end gap-3 mt-6 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setPreviewOpen(false)} disabled={committing}>Cancel</Button>
          <Button onClick={handleCommit} disabled={committing || !previewData?.canCommit}>
            <CheckCircle2 className="w-4 h-4" /> {committing ? 'Committing...' : 'Confirm & Commit'}
          </Button>
        </div>
      </Modal>

      {/* Correction Modal */}
      <Modal isOpen={correctOpen} onClose={() => !correcting && setCorrectOpen(false)} title={`Correct Promotion — ${correctTarget?.entry?.studentName || ''}`}>
        <div className="space-y-3">
          <SelectInput
            label="Corrected Action"
            value={correctForm.action}
            onChange={(e) => setCorrectForm((f) => ({ ...f, action: e.target.value }))}
            options={[
              { value: 'promote', label: 'Promote' },
              { value: 'retain', label: 'Retain' },
              { value: 'left', label: 'Left' },
              { value: 'graduated', label: 'Graduated' },
            ]}
          />
          {(correctForm.action === 'promote' || correctForm.action === 'retain') && (
            <>
              <SelectInput
                label="Destination Class"
                value={correctForm.action === 'retain' ? correctTarget?.entry?.fromClassName || '' : correctForm.toClassName}
                disabled={correctForm.action === 'retain'}
                onChange={(e) => setCorrectForm((f) => ({ ...f, toClassName: e.target.value, toSection: '' }))}
                options={classOptions}
              />
              <SelectInput
                label="Destination Section"
                value={correctForm.toSection}
                onChange={(e) => setCorrectForm((f) => ({ ...f, toSection: e.target.value }))}
                options={getClassSections(correctForm.action === 'retain' ? correctTarget?.entry?.fromClassName : correctForm.toClassName).map((s) => ({ value: s, label: s }))}
                placeholder="Empty if unsectioned"
              />
              <FormInput
                label="Roll Number (optional)"
                type="number"
                min="1"
                value={correctForm.toRollNumber}
                onChange={(e) => setCorrectForm((f) => ({ ...f, toRollNumber: e.target.value }))}
              />
            </>
          )}
          <FormInput
            label="Mandatory Correction Reason"
            value={correctForm.reason}
            onChange={(e) => setCorrectForm((f) => ({ ...f, reason: e.target.value }))}
            required
          />
        </div>
        <div className="flex justify-end gap-3 mt-6 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={() => setCorrectOpen(false)} disabled={correcting}>Cancel</Button>
          <Button onClick={handleCorrectSubmit} disabled={correcting}>{correcting ? 'Saving...' : 'Save Correction'}</Button>
        </div>
      </Modal>
    </div>
  );
};

export default AdminPromotions;

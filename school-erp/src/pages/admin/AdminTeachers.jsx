import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  createAssignment,
  createStaff,
  createSubject,
  deleteAssignmentById,
  deleteStaffById,
  getAssignments,
  getClasses,
  getSubjects,
  getTeachers,
  updateAssignmentById,
  updateStaffById,
} from '../../services/api';
import PageHeader from '../../components/PageHeader';
import DataTable from '../../components/DataTable';
import StatusBadge from '../../components/StatusBadge';
import Modal from '../../components/Modal';
import FormInput from '../../components/FormInput';
import SelectInput from '../../components/SelectInput';
import Button from '../../components/Button';
import { BookOpen, Download, Pencil, Plus, Trash2 } from 'lucide-react';
import { exportRowsToPdf } from '../../utils/pdfExport';

const formatAssignmentLabel = (assignment) => {
  const clsName = assignment?.classId?.name || 'Unknown Class';
  const subName = assignment?.subjectId?.name || 'Unknown Subject';
  const sections = Array.isArray(assignment?.sections) && assignment.sections.length > 0
    ? ` (${assignment.sections.join(', ')})`
    : '';
  const ct = assignment?.isClassTeacher ? ' [Class Teacher]' : '';
  return `${clsName}${sections} · ${subName}${ct}`;
};

const AdminTeachers = () => {
  const [teachers, setTeachers] = useState([]);
  const [classesList, setClassesList] = useState([]);
  const [subjectsList, setSubjectsList] = useState([]);
  const [assignments, setAssignments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Teacher Account Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editTeacher, setEditTeacher] = useState(null);
  const [form, setForm] = useState({ name: '', phone: '', email: '', password: '', status: 'Active' });

  // Authoritative Assignment Management Modal
  const [assignModalOpen, setAssignModalOpen] = useState(false);
  const [assignTeacherId, setAssignTeacherId] = useState('');
  const [editingAssignmentId, setEditingAssignmentId] = useState(null);
  const [editingAssignmentVersion, setEditingAssignmentVersion] = useState(null);
  const [assignForm, setAssignForm] = useState({
    classId: '',
    sections: [],
    subjectIds: [],
    isClassTeacher: false,
  });
  const [newSubjectName, setNewSubjectName] = useState('');
  const [assignSaving, setAssignSaving] = useState(false);
  const [assignError, setAssignError] = useState('');

  const loadAllData = useCallback(async () => {
    setLoading(true);
    setError('');

    try {
      const [teachersData, classesData, subjectsData, assignmentsData] = await Promise.all([
        getTeachers(),
        getClasses(),
        getSubjects(),
        getAssignments(),
      ]);

      setTeachers(teachersData);
      setClassesList(classesData);
      setSubjectsList(subjectsData);
      setAssignments(assignmentsData);
    } catch (err) {
      setError(err.message || 'Unable to load teachers and assignments.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAllData();
  }, [loadAllData]);

  const assignmentsByTeacher = useMemo(() => {
    const map = new Map();
    for (const item of assignments) {
      const tid = String(item?.teacherId?._id || item?.teacherId || '');
      if (!tid) continue;
      if (!map.has(tid)) map.set(tid, []);
      map.get(tid).push(item);
    }
    return map;
  }, [assignments]);

  const enrichedTeachers = useMemo(() => {
    return teachers.map((teacher) => {
      const teacherAssigns = assignmentsByTeacher.get(String(teacher.id)) || [];
      const subjectsSummary = [...new Set(
        teacherAssigns.map((a) => a?.subjectId?.name).filter(Boolean)
      )].sort().join(', ');

      const classTokens = new Set();
      for (const a of teacherAssigns) {
        const clsName = a?.classId?.name;
        if (!clsName) continue;
        if (Array.isArray(a.sections) && a.sections.length > 0) {
          a.sections.forEach((sec) => classTokens.add(`${clsName}-${sec}`));
        } else {
          classTokens.add(clsName);
        }
      }

      return {
        ...teacher,
        assignments: teacherAssigns,
        subject: subjectsSummary || 'No subjects assigned',
        classes: Array.from(classTokens).sort(),
      };
    });
  }, [teachers, assignmentsByTeacher]);

  const selectedClassObj = useMemo(
    () => classesList.find((c) => String(c.id) === String(assignForm.classId)) || null,
    [classesList, assignForm.classId]
  );

  const classSubjects = useMemo(() => {
    if (!assignForm.classId) return [];
    return subjectsList.filter((s) => {
      const subClassId = String(s?.classId?._id || s?.classId || '');
      return subClassId === String(assignForm.classId);
    });
  }, [subjectsList, assignForm.classId]);

  const selectedTeacherAssignments = useMemo(
    () => assignmentsByTeacher.get(String(assignTeacherId)) || [],
    [assignmentsByTeacher, assignTeacherId]
  );

  const resetForm = () => {
    setForm({ name: '', phone: '', email: '', password: '', status: 'Active' });
    setEditTeacher(null);
    setModalOpen(false);
  };

  const resetAssignmentEditor = (nextClassId = classesList[0]?.id || '') => {
    setEditingAssignmentId(null);
    setEditingAssignmentVersion(null);
    setAssignError('');
    setNewSubjectName('');
    setAssignForm({
      classId: nextClassId,
      sections: [],
      subjectIds: [],
      isClassTeacher: false,
    });
  };

  const openManageAssignments = (teacherId = '') => {
    const resolvedTeacherId = teacherId || teachers[0]?.id || '';
    setAssignTeacherId(resolvedTeacherId);
    resetAssignmentEditor(classesList[0]?.id || '');
    setAssignModalOpen(true);
  };

  const closeManageAssignments = () => {
    setAssignModalOpen(false);
    setAssignTeacherId('');
    resetAssignmentEditor('');
  };

  const handleSaveTeacher = async () => {
    setSaving(true);
    setError('');

    try {
      if (editTeacher) {
        await updateStaffById(editTeacher.id, {
          name: form.name,
          contact: form.phone,
        });
        resetForm();
        await loadAllData();
      } else {
        const created = await createStaff({
          name: form.name,
          email: form.email,
          password: form.password,
          role: 'teacher',
          contact: form.phone,
        });
        resetForm();
        await loadAllData();
        if (created?.id) {
          openManageAssignments(created.id);
        }
      }
    } catch (err) {
      setError(err.message || `Unable to ${editTeacher ? 'update' : 'create'} teacher.`);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteTeacher = async (id) => {
    if (!window.confirm('Are you sure you want to deactivate this teacher?')) return;

    setError('');
    try {
      await deleteStaffById(id);
      await loadAllData();
    } catch (err) {
      setError(err.message || 'Unable to deactivate teacher.');
    }
  };

  const openEditTeacher = (t) => {
    setEditTeacher(t);
    setForm({
      name: t.name,
      phone: t.phone === '-' ? '' : t.phone,
      email: t.email,
      password: '',
      status: t.status,
    });
    setModalOpen(true);
  };

  const handleClassChange = (classId) => {
    setAssignForm((prev) => ({
      ...prev,
      classId,
      sections: [],
      subjectIds: [],
    }));
  };

  const toggleSection = (sec) => {
    setAssignForm((prev) => ({
      ...prev,
      sections: prev.sections.includes(sec)
        ? prev.sections.filter((item) => item !== sec)
        : [...prev.sections, sec],
    }));
  };

  const toggleSubject = (subjectId) => {
    if (editingAssignmentId) {
      setAssignForm((prev) => ({ ...prev, subjectIds: [subjectId] }));
      return;
    }

    setAssignForm((prev) => ({
      ...prev,
      subjectIds: prev.subjectIds.includes(subjectId)
        ? prev.subjectIds.filter((item) => item !== subjectId)
        : [...prev.subjectIds, subjectId],
    }));
  };

  const handleQuickAddSubject = async () => {
    const trimmed = newSubjectName.trim();
    if (!trimmed || !assignForm.classId) return;

    setAssignSaving(true);
    setAssignError('');
    try {
      const created = await createSubject({ name: trimmed, classId: assignForm.classId });
      const updatedSubjects = await getSubjects();
      setSubjectsList(updatedSubjects);
      setNewSubjectName('');
      if (created?._id) {
        setAssignForm((prev) => ({
          ...prev,
          subjectIds: editingAssignmentId ? [created._id] : [...new Set([...prev.subjectIds, created._id])],
        }));
      }
    } catch (err) {
      setAssignError(err.message || 'Unable to add subject.');
    } finally {
      setAssignSaving(false);
    }
  };

  const handleStartEditAssignment = (assignment) => {
    setEditingAssignmentId(assignment._id);
    setEditingAssignmentVersion(assignment?.version ?? 0);
    setAssignError('');
    setAssignForm({
      classId: String(assignment?.classId?._id || assignment?.classId || ''),
      sections: Array.isArray(assignment?.sections) ? assignment.sections : [],
      subjectIds: [String(assignment?.subjectId?._id || assignment?.subjectId || '')].filter(Boolean),
      isClassTeacher: Boolean(assignment?.isClassTeacher),
    });
  };

  const handleSaveAssignment = async () => {
    if (assignSaving) return;
    setAssignError('');

    if (!assignTeacherId) {
      setAssignError('Please select a teacher.');
      return;
    }
    if (!assignForm.classId) {
      setAssignError('Please select a class.');
      return;
    }
    const classSections = selectedClassObj?.sections || [];
    if (classSections.length > 0 && assignForm.sections.length === 0) {
      setAssignError(`Please select at least one section for ${selectedClassObj.name}.`);
      return;
    }
    if (assignForm.subjectIds.length === 0) {
      setAssignError('Please select at least one subject.');
      return;
    }

    setAssignSaving(true);
    const succeededSubjectIds = [];
    const succeededSubjectNames = [];
    const subjectNameMap = new Map(classSubjects.map((s) => [String(s._id), s.name]));

    try {
      if (editingAssignmentId) {
        await updateAssignmentById(editingAssignmentId, {
          teacherId: assignTeacherId,
          classId: assignForm.classId,
          subjectId: assignForm.subjectIds[0],
          sections: assignForm.sections,
          isClassTeacher: assignForm.isClassTeacher,
          ...(editingAssignmentVersion !== null ? { version: editingAssignmentVersion } : {}),
        });
      } else {
        for (const subjectId of assignForm.subjectIds) {
          try {
            await createAssignment({
              teacherId: assignTeacherId,
              classId: assignForm.classId,
              subjectId,
              sections: assignForm.sections,
              isClassTeacher: assignForm.isClassTeacher,
            });
            succeededSubjectIds.push(subjectId);
            succeededSubjectNames.push(subjectNameMap.get(String(subjectId)) || String(subjectId));
          } catch (subErr) {
            const failedName = subjectNameMap.get(String(subjectId)) || String(subjectId);
            const prefix = succeededSubjectNames.length > 0
              ? `Saved [${succeededSubjectNames.join(', ')}], but failed on "${failedName}": `
              : `Failed on "${failedName}": `;
            throw new Error(`${prefix}${subErr.message || 'Unable to save assignment.'}`);
          }
        }
      }

      const [teachersData, assignmentsData] = await Promise.all([getTeachers(), getAssignments()]);
      setTeachers(teachersData);
      setAssignments(assignmentsData);
      resetAssignmentEditor(assignForm.classId);
    } catch (err) {
      try {
        const [teachersData, assignmentsData] = await Promise.all([getTeachers(), getAssignments()]);
        setTeachers(teachersData);
        setAssignments(assignmentsData);
      } catch {
        // Preserve original assignment error message if refresh also fails
      }
      if (succeededSubjectIds.length > 0) {
        setAssignForm((prev) => ({
          ...prev,
          subjectIds: prev.subjectIds.filter((id) => !succeededSubjectIds.includes(id)),
        }));
      }
      setAssignError(err.message || 'Unable to save assignment.');
    } finally {
      setAssignSaving(false);
    }
  };

  const handleRevokeAssignment = async (assignmentId) => {
    if (!window.confirm('Revoke this class/subject assignment? Marks access for it will stop immediately.')) {
      return;
    }

    setAssignSaving(true);
    setAssignError('');
    try {
      await deleteAssignmentById(assignmentId);
      const [teachersData, assignmentsData] = await Promise.all([getTeachers(), getAssignments()]);
      setTeachers(teachersData);
      setAssignments(assignmentsData);
      if (editingAssignmentId === assignmentId) {
        resetAssignmentEditor(assignForm.classId);
      }
    } catch (err) {
      setAssignError(err.message || 'Unable to revoke assignment.');
    } finally {
      setAssignSaving(false);
    }
  };

  const columns = [
    { key: 'name', label: 'Teacher Name' },
    { key: 'subject', label: 'Assigned Subjects' },
    { key: 'phone', label: 'Phone' },
    { key: 'email', label: 'Email' },
    { key: 'classes', label: 'Assigned Classes', render: (val) => val?.join(', ') || '—' },
    { key: 'status', label: 'Status', render: (val) => <StatusBadge status={val} /> },
    {
      key: 'actions', label: 'Actions', sortable: false,
      render: (_, row) => (
        <div className="flex items-center gap-1">
          <button
            onClick={() => openManageAssignments(row.id)}
            title="Manage Assignments"
            className="p-1.5 rounded-lg hover:bg-indigo-50"
          >
            <BookOpen className="w-4 h-4 text-indigo-600" />
          </button>
          <button onClick={() => openEditTeacher(row)} title="Edit Teacher" className="p-1.5 rounded-lg hover:bg-slate-100">
            <Pencil className="w-4 h-4 text-slate-500" />
          </button>
          <button onClick={() => handleDeleteTeacher(row.id)} title="Deactivate Teacher" className="p-1.5 rounded-lg hover:bg-red-50">
            <Trash2 className="w-4 h-4 text-red-500" />
          </button>
        </div>
      ),
    },
  ];

  const handleExport = () => {
    exportRowsToPdf({
      title: 'Teachers Report',
      fileName: `teachers-${Date.now()}.pdf`,
      summaryLines: [`Total Teachers: ${enrichedTeachers.length}`],
      columns: [
        { header: 'Teacher Name', key: 'name' },
        { header: 'Assigned Subjects', key: 'subject' },
        { header: 'Phone', key: 'phone' },
        { header: 'Email', key: 'email' },
        { header: 'Assigned Classes', key: 'classesText' },
        { header: 'Status', key: 'status' },
      ],
      rows: enrichedTeachers.map((teacher) => ({
        ...teacher,
        classesText: teacher.classes?.join(', ') || '—',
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

      <PageHeader title="Teachers" subtitle={`${enrichedTeachers.length} total teachers · ${assignments.length} active assignments`}>
        <Button variant="secondary" onClick={handleExport}><Download className="w-4 h-4" /> Export</Button>
        <Button variant="secondary" onClick={() => openManageAssignments()}><BookOpen className="w-4 h-4" /> Manage Assignments</Button>
        <Button onClick={() => setModalOpen(true)}><Plus className="w-4 h-4" /> Add Teacher</Button>
      </PageHeader>
      <DataTable columns={columns} data={enrichedTeachers} />

      {/* Teacher Account Modal */}
      <Modal isOpen={modalOpen} onClose={resetForm} title={editTeacher ? 'Edit Teacher' : 'Add New Teacher'}>
        <div className="space-y-4">
          <FormInput label="Full Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          <FormInput label="Email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} disabled={Boolean(editTeacher)} required />
          {!editTeacher && (
            <FormInput
              label="Password"
              type="password"
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
              required
            />
          )}
          <FormInput label="Phone" type="tel" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
          <p className="text-xs text-slate-500 bg-slate-50 p-3 rounded-lg border border-slate-100">
            Class, section, and subject permissions are controlled separately via <strong>Manage Assignments</strong>.
          </p>
        </div>
        <div className="flex justify-end gap-3 mt-6 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={resetForm}>Cancel</Button>
          <Button onClick={handleSaveTeacher} disabled={saving}>{saving ? 'Saving...' : `${editTeacher ? 'Update' : 'Add'} Teacher`}</Button>
        </div>
      </Modal>

      {/* Authoritative Assignment Management Modal */}
      <Modal isOpen={assignModalOpen} onClose={closeManageAssignments} title="Manage Teacher Assignments" size="lg">
        <div className="space-y-5">
          {assignError && (
            <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg">
              {assignError}
            </div>
          )}

          <SelectInput
            label="Select Teacher"
            value={assignTeacherId}
            onChange={(e) => {
              setAssignTeacherId(e.target.value);
              resetAssignmentEditor(assignForm.classId || classesList[0]?.id || '');
            }}
            placeholder="Choose a teacher"
            options={teachers
              .filter((t) => t.status === 'Active')
              .map((t) => ({ value: t.id, label: `${t.name} (${t.email})` }))}
          />

          {/* Existing Assignments for Teacher */}
          <div className="border border-slate-200 rounded-xl p-4 bg-slate-50/70">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-3">
              Existing Assignments ({selectedTeacherAssignments.length})
            </h3>
            {selectedTeacherAssignments.length === 0 ? (
              <p className="text-sm text-slate-500">No active assignments. Teachers without assignments cannot access marks.</p>
            ) : (
              <div className="space-y-2 max-h-48 overflow-y-auto">
                {selectedTeacherAssignments.map((item) => (
                  <div key={item._id} className="flex items-center justify-between bg-white px-3 py-2 rounded-lg border border-slate-200 text-sm">
                    <span className="font-medium text-slate-700">{formatAssignmentLabel(item)}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleStartEditAssignment(item)}
                        className="px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 rounded"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRevokeAssignment(item._id)}
                        disabled={assignSaving}
                        className="px-2 py-1 text-xs font-medium text-red-600 hover:bg-red-50 rounded"
                      >
                        Revoke
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Add / Edit Assignment Form */}
          <div className="border border-slate-200 rounded-xl p-4 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-800">
                {editingAssignmentId ? 'Edit Selected Assignment' : 'Assign Class, Sections & Subjects'}
              </h3>
              {editingAssignmentId && (
                <button
                  type="button"
                  onClick={() => resetAssignmentEditor(assignForm.classId)}
                  className="text-xs text-slate-500 hover:text-slate-700 underline"
                >
                  Cancel edit
                </button>
              )}
            </div>

            <SelectInput
              label="Class"
              value={assignForm.classId}
              onChange={(e) => handleClassChange(e.target.value)}
              placeholder="Select class"
              options={classesList.map((c) => ({ value: c.id, label: c.name }))}
            />

            {selectedClassObj && (
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-2">
                  Valid Sections {selectedClassObj.sections?.length ? '(Required)' : '(Unsectioned Class)'}
                </label>
                {selectedClassObj.sections?.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {selectedClassObj.sections.map((sec) => {
                      const active = assignForm.sections.includes(sec);
                      return (
                        <button
                          key={sec}
                          type="button"
                          onClick={() => toggleSection(sec)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                            active
                              ? 'bg-slate-800 text-white border-slate-800'
                              : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          Section {sec}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-slate-500">This class has no configured sections.</p>
                )}
              </div>
            )}

            {assignForm.classId && (
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-2">
                  Permitted Subjects for {selectedClassObj?.name || 'Class'}
                </label>
                {classSubjects.length > 0 ? (
                  <div className="flex flex-wrap gap-2 mb-3">
                    {classSubjects.map((sub) => {
                      const active = assignForm.subjectIds.includes(sub._id);
                      return (
                        <button
                          key={sub._id}
                          type="button"
                          onClick={() => toggleSubject(sub._id)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                            active
                              ? 'bg-indigo-600 text-white border-indigo-600'
                              : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          {sub.name}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-amber-700 bg-amber-50 p-2 rounded border border-amber-200 mb-3">
                    No subjects defined yet for this class. Add a subject below first.
                  </p>
                )}

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={newSubjectName}
                    onChange={(e) => setNewSubjectName(e.target.value)}
                    placeholder="Add subject to this class (e.g. Mathematics)"
                    className="flex-1 px-3 py-1.5 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-slate-400"
                  />
                  <Button variant="secondary" onClick={handleQuickAddSubject} disabled={assignSaving || !newSubjectName.trim()}>
                    + Add Subject
                  </Button>
                </div>
              </div>
            )}

            <label className="flex items-center gap-2 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={assignForm.isClassTeacher}
                onChange={(e) => setAssignForm((prev) => ({ ...prev, isClassTeacher: e.target.checked }))}
                className="rounded border-slate-300"
              />
              Mark as Class Teacher for selected sections (does not grant unassigned subject marks access)
            </label>
          </div>
        </div>

        <div className="flex justify-end gap-3 mt-6 pt-4 border-t border-slate-100">
          <Button variant="secondary" onClick={closeManageAssignments}>Close</Button>
          <Button onClick={handleSaveAssignment} disabled={assignSaving || !assignTeacherId || !assignForm.classId}>
            {assignSaving ? 'Saving...' : editingAssignmentId ? 'Update Assignment' : 'Save Assignment'}
          </Button>
        </div>
      </Modal>
    </div>
  );
};

export default AdminTeachers;

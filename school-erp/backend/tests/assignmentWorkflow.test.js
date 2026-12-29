const { describe, it, beforeEach, afterEach } = require('node:test');
const { AsyncLocalStorage } = require('node:async_hooks');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const Module = require('module');
const path = require('path');
const jwt = require('jsonwebtoken');

const ROOT = path.resolve(__dirname, '../..');

const invokeApp = (app, { method = 'GET', url = '/', headers = {}, body = undefined } = {}) => {
  return new Promise((resolve, reject) => {
    const http = require('http');
    const socket = new PassThrough();
    socket.remoteAddress = '127.0.0.1';
    socket.encrypted = false;

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;

    const lowerHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      lowerHeaders[k.toLowerCase()] = v;
    }

    let rawBody = null;
    if (body !== undefined) {
      rawBody = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
      if (!lowerHeaders['content-type']) lowerHeaders['content-type'] = 'application/json';
      lowerHeaders['content-length'] = String(rawBody.length);
    }
    req.headers = lowerHeaders;

    const res = new http.ServerResponse(req);
    const chunks = [];
    res.assignSocket(socket);
    res.write = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    };
    const origEnd = res.end.bind(res);
    res.end = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch {}
      resolve({ status: res.statusCode, headers: res.getHeaders(), text, json });
      return origEnd(null, encoding, cb);
    };

    app.handle(req, res, (err) => { if (err) reject(err); });
    process.nextTick(() => {
      if (rawBody) req.push(rawBody);
      req.push(null);
    });
  });
};

describe('P0.6.3 teacher assignment architecture, API validation, and workflow compatibility', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  let db;
  let idSeq;
  let app;
  let tokens;
  let ids;
  let hooks;
  let auditAssignmentConsistency;
  const txStorage = new AsyncLocalStorage();

  const recordUndo = (fn) => {
    const undoStack = txStorage.getStore();
    if (Array.isArray(undoStack)) undoStack.push(fn);
  };

  const nextId = () => String(++idSeq).padStart(24, '0');
  const deepClone = (v) => JSON.parse(JSON.stringify(v));

  const matches = (doc, filter = {}) => {
    if (!filter || Object.keys(filter).length === 0) return true;
    for (const [k, v] of Object.entries(filter)) {
      if (k === '$or') {
        if (!v.some((s) => matches(doc, s))) return false;
        continue;
      }
      if (k === 'subjectSubmissions' && v && v.$elemMatch) {
        const subs = Array.isArray(doc.subjectSubmissions) ? doc.subjectSubmissions : [];
        if (!subs.some((s) => matches(s, v.$elemMatch))) return false;
        continue;
      }
      if (k === 'subjectSubmissions' && v && v.$not && v.$not.$elemMatch) {
        const subs = Array.isArray(doc.subjectSubmissions) ? doc.subjectSubmissions : [];
        if (subs.some((s) => matches(s, v.$not.$elemMatch))) return false;
        continue;
      }
      const val = k.split('.').reduce((o, p) => (o ? o[p] : undefined), doc);
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('$in' in v && !v.$in.map(String).includes(String(val))) return false;
        if ('$nin' in v && v.$nin.map(String).includes(String(val))) return false;
        if ('$ne' in v && String(val) === String(v.$ne)) return false;
        if ('$exists' in v && Boolean(val !== undefined) !== v.$exists) return false;
      } else if (String(val) !== String(v)) {
        return false;
      }
    }
    return true;
  };

  const applyPopulate = (doc, populateSpecs = []) => {
    if (!doc) return null;
    const copy = deepClone(doc);
    for (const spec of populateSpecs) {
      if (spec.path === 'teacherId') {
        const u = db.users.find((x) => String(x._id) === String(copy.teacherId));
        copy.teacherId = u ? deepClone(u) : copy.teacherId;
      } else if (spec.path === 'classId') {
        const c = db.schoolclasses.find((x) => String(x._id) === String(copy.classId));
        copy.classId = c ? deepClone(c) : copy.classId;
      } else if (spec.path === 'subjectId') {
        const s = db.subjects.find((x) => String(x._id) === String(copy.subjectId));
        copy.subjectId = s ? deepClone(s) : copy.subjectId;
      } else if (spec.path === 'studentId') {
        const st = db.students.find((x) => String(x._id) === String(copy.studentId));
        copy.studentId = st ? deepClone(st) : copy.studentId;
      }
    }
    return copy;
  };

  const makeChain = (getData) => {
    const populateSpecs = [];
    const chain = {
      select() { return chain; },
      sort() { return chain; },
      skip() { return chain; },
      limit() { return chain; },
      session() { return chain; },
      lean() { return chain; },
      populate(pathArg, selectArg) {
        populateSpecs.push({ path: pathArg, select: selectArg });
        return chain;
      },
      then(resolve, reject) {
        Promise.resolve()
          .then(() => getData())
          .then((res) => {
            if (Array.isArray(res)) return res.map((d) => applyPopulate(d, populateSpecs));
            return applyPopulate(res, populateSpecs);
          })
          .then(resolve, reject);
      },
    };
    return chain;
  };

  const makeModel = (col) => ({
    find(filter = {}) {
      return makeChain(() => db[col].filter((d) => matches(d, filter)));
    },
    findOne(filter = {}) {
      return makeChain(() => db[col].find((d) => matches(d, filter)) || null);
    },
    findById(id) {
      return makeChain(() => db[col].find((d) => String(d._id) === String(id)) || null);
    },
    async countDocuments(filter = {}) {
      return db[col].filter((d) => matches(d, filter)).length;
    },
    async create(payloadInput) {
      const isArrayInput = Array.isArray(payloadInput);
      const payloads = isArrayInput ? payloadInput : [payloadInput];
      const created = [];

      for (const payload of payloads) {
        if (col === 'assignments') {
          const dup = db.assignments.find(
            (a) =>
              String(a.teacherId) === String(payload.teacherId) &&
              String(a.classId) === String(payload.classId) &&
              String(a.subjectId) === String(payload.subjectId)
          );
          if (dup) {
            const err = new Error('E11000 duplicate key error collection: assignments');
            err.code = 11000;
            throw err;
          }
        }
        const normalized = deepClone(payload);
        if (col === 'assignments' && Array.isArray(normalized.sections)) {
          normalized.sections = [...new Set(normalized.sections.map((s) => String(s).trim()).filter(Boolean))];
        }
        const doc = { _id: nextId(), createdAt: new Date().toISOString(), ...normalized };
        db[col].push(doc);
        recordUndo(() => {
          const removeAt = db[col].findIndex((d) => d._id === doc._id);
          if (removeAt !== -1) db[col].splice(removeAt, 1);
        });
        created.push(deepClone(doc));
      }

      return isArrayInput ? created : created[0];
    },
    findOneAndUpdate(filter, update) {
      return makeChain(async () => {
        if (col === 'assignments' && hooks.beforeAssignmentCasUpdate) {
          const cb = hooks.beforeAssignmentCasUpdate;
          hooks.beforeAssignmentCasUpdate = null;
          await cb(db);
        }

        const idx = db[col].findIndex((d) => matches(d, filter));
        if (idx === -1) return null;

        const prevDoc = deepClone(db[col][idx]);
        const patch = update.$set ? deepClone(update.$set) : deepClone(update);
        if (col === 'assignments') {
          const merged = { ...db[col][idx], ...patch };
          const dup = db.assignments.find(
            (a, i) =>
              i !== idx &&
              String(a.teacherId) === String(merged.teacherId) &&
              String(a.classId) === String(merged.classId) &&
              String(a.subjectId) === String(merged.subjectId)
          );
          if (dup) {
            const err = new Error('E11000 duplicate key error collection: assignments');
            err.code = 11000;
            throw err;
          }
        }
        Object.assign(db[col][idx], patch);
        recordUndo(() => { db[col][idx] = prevDoc; });
        return db[col][idx];
      });
    },
    findByIdAndUpdate(id, update) {
      const idx = db[col].findIndex((d) => String(d._id) === String(id));
      if (idx === -1) return makeChain(() => null);
      const prevDoc = deepClone(db[col][idx]);
      const patch = update.$set ? deepClone(update.$set) : deepClone(update);
      if (col === 'assignments') {
        const merged = { ...db[col][idx], ...patch };
        const dup = db.assignments.find(
          (a, i) =>
            i !== idx &&
            String(a.teacherId) === String(merged.teacherId) &&
            String(a.classId) === String(merged.classId) &&
            String(a.subjectId) === String(merged.subjectId)
        );
        if (dup) {
          const err = new Error('E11000 duplicate key error collection: assignments');
          err.code = 11000;
          throw err;
        }
      }
      Object.assign(db[col][idx], patch);
      recordUndo(() => { db[col][idx] = prevDoc; });
      return makeChain(() => db[col][idx]);
    },
    async updateOne(filter, update, options = {}) {
      if (col === 'users' && hooks.failOnUserSync) {
        hooks.failOnUserSyncCount = (hooks.failOnUserSyncCount || 0) + 1;
        if (hooks.failOnUserSyncCount >= (hooks.failOnUserSyncAt || 1)) {
          throw new Error('Injected User profile sync failure');
        }
      }

      const idx = db[col].findIndex((d) => matches(d, filter));
      if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
      const target = db[col][idx];
      const prevTarget = deepClone(target);
      if (update.$set) {
        if (options.arrayFilters && options.arrayFilters.length > 0) {
          const af = options.arrayFilters[0];
          const subs = target.subjectSubmissions || [];
          let modified = 0;
          for (const sub of subs) {
            const subOk = Object.entries(af).every(([pathKey, expected]) => {
              const field = pathKey.replace(/^sub\./, '');
              return String(sub[field]) === String(expected);
            });
            if (subOk) {
              for (const [setKey, setVal] of Object.entries(update.$set)) {
                const subField = setKey.replace(/^subjectSubmissions\.\$\[sub\]\./, '');
                sub[subField] = setVal;
              }
              modified += 1;
            }
          }
          if (modified > 0) recordUndo(() => { db[col][idx] = prevTarget; });
          return { matchedCount: 1, modifiedCount: modified > 0 ? 1 : 0 };
        }
        if (filter.subjectSubmissions && filter.subjectSubmissions.$elemMatch) {
          const em = filter.subjectSubmissions.$elemMatch;
          const sub = (target.subjectSubmissions || []).find((s) => matches(s, em));
          if (!sub) return { matchedCount: 0, modifiedCount: 0 };
          for (const [k, v] of Object.entries(update.$set)) {
            const f = k.replace(/^subjectSubmissions\.\$\./, '');
            sub[f] = v;
          }
          recordUndo(() => { db[col][idx] = prevTarget; });
          return { matchedCount: 1, modifiedCount: 1 };
        }
        Object.assign(target, deepClone(update.$set));
      }
      if (update.$push && update.$push.subjectSubmissions) {
        if (!Array.isArray(target.subjectSubmissions)) target.subjectSubmissions = [];
        target.subjectSubmissions.push(deepClone(update.$push.subjectSubmissions));
      }
      recordUndo(() => { db[col][idx] = prevTarget; });
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(filter) {
      const idx = db[col].findIndex((d) => matches(d, filter));
      if (idx === -1) return { deletedCount: 0 };
      const removed = db[col].splice(idx, 1)[0];
      recordUndo(() => { db[col].splice(idx, 0, removed); });
      return { deletedCount: 1 };
    },
    async bulkWrite(ops) {
      for (const op of ops) {
        if (!op.updateOne) continue;
        const { filter, update, upsert } = op.updateOne;
        const idx = db[col].findIndex((d) => matches(d, filter));
        if (idx !== -1) {
          for (const [k, v] of Object.entries(update.$set || {})) {
            if (k.includes('.')) {
              const [top, nested] = k.split('.');
              db[col][idx][top] = db[col][idx][top] || {};
              db[col][idx][top][nested] = v;
            } else {
              db[col][idx][k] = v;
            }
          }
        } else if (upsert) {
          if (col === 'marks') {
            const collision = db.marks.find(
              (m) =>
                m.examName === filter.examName &&
                m.className === filter.className &&
                m.section === filter.section &&
                m.subjectName === filter.subjectName &&
                String(m.studentId) === String(filter.studentId)
            );
            if (collision) {
              const dupErr = new Error('E11000 duplicate key error collection: marks');
              dupErr.code = 11000;
              throw dupErr;
            }
          }
          const cleanFilter = {};
          for (const [k, v] of Object.entries(filter)) {
            if (!k.startsWith('$')) cleanFilter[k] = v;
          }
          db[col].push({ _id: nextId(), ...cleanFilter, ...deepClone(update.$set || {}) });
        }
      }
    },
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'p063-assignment-test-secret';
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    idSeq = 3000;
    hooks = {
      unsupportedTransactions: false,
      failOnUserSync: false,
      failOnUserSyncAt: 1,
      failOnUserSyncCount: 0,
      beforeAssignmentCasUpdate: null,
    };

    ids = {
      admin: '000000000000000000000001',
      clerk: '000000000000000000000002',
      teacherA: '000000000000000000000003',
      teacherB: '000000000000000000000004',
      inactiveTeacher: '000000000000000000000005',
      stu1A: '000000000000000000000101',
      stu1B: '000000000000000000000102',
      stu5: '000000000000000000000103',
      class1: '000000000000000000000201',
      class5: '000000000000000000000202',
      subMath1: '000000000000000000000301',
      subSci1: '000000000000000000000302',
      subEng5: '000000000000000000000303',
      examMid: '000000000000000000000401',
    };

    db = {
      users: [
        { _id: ids.admin, name: 'Admin', email: 'admin@school.in', role: 'admin', status: 'active', assignedClasses: [] },
        { _id: ids.clerk, name: 'Clerk', email: 'clerk@school.in', role: 'clerk', status: 'active', assignedClasses: [] },
        { _id: ids.teacherA, name: 'Teacher A', email: 'ta@school.in', role: 'teacher', status: 'active', subject: '', assignedClasses: [] },
        // Teacher B has stale/legacy User.assignedClasses without any Assignment doc!
        { _id: ids.teacherB, name: 'Teacher B', email: 'tb@school.in', role: 'teacher', status: 'active', subject: 'Math', assignedClasses: ['Class 1-A'] },
        { _id: ids.inactiveTeacher, name: 'Inactive', email: 'inactive@school.in', role: 'teacher', status: 'inactive', assignedClasses: [] },
      ],
      students: [
        { _id: ids.stu1A, studentId: 'SCH-1', name: 'Aarav', status: 'active', academic: { class: 'Class 1', section: 'A', rollNumber: 1, admissionDate: '2025-06-01' } },
        { _id: ids.stu1B, studentId: 'SCH-2', name: 'Diya', status: 'active', academic: { class: 'Class 1', section: 'B', rollNumber: 2, admissionDate: '2025-06-01' } },
        { _id: ids.stu5, studentId: 'SCH-3', name: 'Rohan', status: 'active', academic: { class: 'Class 5', section: '', rollNumber: 1, admissionDate: '2025-06-01' } },
      ],
      schoolclasses: [
        { _id: ids.class1, name: 'Class 1', sections: ['A', 'B'] },
        { _id: ids.class5, name: 'Class 5', sections: [] },
      ],
      subjects: [
        { _id: ids.subMath1, name: 'Math', classId: ids.class1 },
        { _id: ids.subSci1, name: 'Science', classId: ids.class1 },
        { _id: ids.subEng5, name: 'English', classId: ids.class5 },
      ],
      assignments: [],
      exams: [
        {
          _id: ids.examMid,
          name: 'Midterm',
          status: 'Active',
          maxMarks: 100,
          academicYear: '2025-26',
          classSubjectConfig: [
            { classId: ids.class1, subjects: [{ name: 'Math', maxMarks: 100, passMarks: 35 }, { name: 'Science', maxMarks: 100, passMarks: 35 }] },
            { classId: ids.class5, subjects: [{ name: 'English', maxMarks: 100, passMarks: 35 }] },
          ],
          subjectSubmissions: [],
        },
      ],
      marks: [],
    };

    class FakeSchema {
      pre() { return this; }
      post() { return this; }
      index() { return this; }
      set() { return this; }
      virtual() { return { get: () => this }; }
    }
    FakeSchema.Types = { ObjectId: String, Mixed: Object };

    const fakeMongoose = {
      Schema: FakeSchema,
      Types: { ObjectId: { isValid: (v) => /^[a-fA-F0-9]{24}$/.test(String(v || '')) } },
      model: (name) => makeModel(name.toLowerCase() + 's'),
      models: {},
      async startSession() {
        return {
          async withTransaction(fn) {
            if (hooks.unsupportedTransactions) {
              throw new Error('Transaction numbers are only allowed on a replica set member or mongos');
            }
            const undoStack = [];
            return txStorage.run(undoStack, async () => {
              try {
                return await fn();
              } catch (err) {
                while (undoStack.length > 0) {
                  undoStack.pop()();
                }
                throw err;
              }
            });
          },
          async endSession() {},
        };
      },
    };

    const modelsByName = {
      User: { User: makeModel('users'), USER_ROLES: ['admin', 'clerk', 'teacher'], USER_STATUSES: ['active', 'inactive'] },
      Student: { Student: makeModel('students'), GENDERS: ['male', 'female', 'other'], STATUSES: ['active', 'inactive'] },
      SchoolClass: makeModel('schoolclasses'),
      Subject: makeModel('subjects'),
      Assignment: makeModel('assignments'),
      Exam: { Exam: makeModel('exams') },
      Mark: makeModel('marks'),
    };

    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(path.join(ROOT, 'backend/src'))) delete require.cache[key];
    }

    Module._load = function (req, p, m) {
      if (req === 'mongoose') return fakeMongoose;
      const base = path.basename(req, '.js');
      if (req.includes('/models/') && modelsByName[base]) return modelsByName[base];
      return originalLoad.call(this, req, p, m);
    };

    ({ auditAssignmentConsistency } = require(path.join(ROOT, 'backend/src/services/assignment.service.js')));
    app = require(path.join(ROOT, 'backend/src/app.js'));

    tokens = {
      admin: jwt.sign({ sub: ids.admin, role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: ids.clerk, role: 'clerk' }, process.env.JWT_SECRET),
      teacherA: jwt.sign({ sub: ids.teacherA, role: 'teacher' }, process.env.JWT_SECRET),
      teacherB: jwt.sign({ sub: ids.teacherB, role: 'teacher' }, process.env.JWT_SECRET),
    };
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  it('1 & 2. Admin creates authoritative assignment (auto-syncing User.assignedClasses) and assigned teacher accesses permitted marks', async () => {
    const createRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/assignments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: {
        teacherId: ids.teacherA,
        classId: ids.class1,
        subjectId: ids.subMath1,
        sections: ['A'],
        isClassTeacher: true,
      },
    });
    assert.equal(createRes.status, 201);
    assert.deepEqual(createRes.json.data.sections, ['A']);
    assert.equal(createRes.json.data.isClassTeacher, true);

    const teacherUser = db.users.find((u) => u._id === ids.teacherA);
    assert.deepEqual(teacherUser.assignedClasses, ['Class 1-A']);
    assert.equal(teacherUser.subject, 'Math');

    // Teacher saves & submits permitted marks for Class 1-A Math
    const saveRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherA}` },
      body: {
        className: 'Class 1',
        section: 'A',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu1A, marks: 93, attendanceStatus: 'Present' }],
        isSubmit: true,
      },
    });
    assert.equal(saveRes.status, 200);

    const getRes = await invokeApp(app, {
      url: '/api/marks?examName=Midterm&class=Class%201&section=A',
      headers: { Authorization: `Bearer ${tokens.teacherA}` },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.data.marks.length, 1);
    assert.equal(getRes.json.data.marks[0].marks, 93);
  });

  it('3 & 4. Teacher cannot access unassigned subjects or unassigned sections (even across multi-section class)', async () => {
    // Assign Teacher A Math in 1-A, and Science in 1-B
    await invokeApp(app, {
      method: 'POST',
      url: '/api/assignments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subMath1, sections: ['A'] },
    });
    await invokeApp(app, {
      method: 'POST',
      url: '/api/assignments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subSci1, sections: ['B'] },
    });

    // Cannot save Science in 1-A
    const wrongSubInA = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherA}` },
      body: {
        className: 'Class 1',
        section: 'A',
        examName: 'Midterm',
        subjectName: 'Science',
        entries: [{ studentId: ids.stu1A, marks: 55, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(wrongSubInA.status, 403);

    // Cannot save Math in 1-B
    const wrongSecForMath = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherA}` },
      body: {
        className: 'Class 1',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu1B, marks: 55, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(wrongSecForMath.status, 403);

    // Can save Science in 1-B
    const okSciInB = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherA}` },
      body: {
        className: 'Class 1',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Science',
        entries: [{ studentId: ids.stu1B, marks: 81, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(okSciInB.status, 200);
  });

  it('5 & 6. Editing updates scope and revoking immediately terminates access + cleans derived profile', async () => {
    const created = await invokeApp(app, {
      method: 'POST',
      url: '/api/assignments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subMath1, sections: ['A'] },
    });
    const assignmentId = created.json.data._id;

    // Edit sections from ['A'] -> ['B']
    const editRes = await invokeApp(app, {
      method: 'PUT',
      url: `/api/assignments/${assignmentId}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { sections: ['B'] },
    });
    assert.equal(editRes.status, 200);
    assert.deepEqual(editRes.json.data.sections, ['B']);
    assert.deepEqual(db.users.find((u) => u._id === ids.teacherA).assignedClasses, ['Class 1-B']);

    // Old section A is immediately blocked
    const oldSecRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherA}` },
      body: {
        className: 'Class 1',
        section: 'A',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu1A, marks: 50, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(oldSecRes.status, 403);

    // New section B succeeds
    const newSecRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherA}` },
      body: {
        className: 'Class 1',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu1B, marks: 86, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(newSecRes.status, 200);

    // Revoke assignment -> immediate 403 & User.assignedClasses cleared
    const delRes = await invokeApp(app, {
      method: 'DELETE',
      url: `/api/assignments/${assignmentId}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(db.users.find((u) => u._id === ids.teacherA).assignedClasses, []);
    assert.equal(db.users.find((u) => u._id === ids.teacherA).subject, '');

    const postRevoke = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherA}` },
      body: {
        className: 'Class 1',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu1B, marks: 40, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(postRevoke.status, 403);
  });

  it('7. Rejects invalid assignment requests (bad section, cross-class subject, unsectioned sections, inactive/non-teacher)', async () => {
    const cases = [
      // Missing sections on sectioned class
      { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subMath1, sections: [] },
      // Invalid section 'Z' on Class 1
      { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subMath1, sections: ['Z'] },
      // Cross-class subject (Class 5 English assigned to Class 1)
      { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subEng5, sections: ['A'] },
      // Non-empty section passed for unsectioned Class 5
      { teacherId: ids.teacherA, classId: ids.class5, subjectId: ids.subEng5, sections: ['A'] },
      // Non-teacher user (Clerk)
      { teacherId: ids.clerk, classId: ids.class1, subjectId: ids.subMath1, sections: ['A'] },
      // Inactive teacher
      { teacherId: ids.inactiveTeacher, classId: ids.class1, subjectId: ids.subMath1, sections: ['A'] },
      // Nonexistent class
      { teacherId: ids.teacherA, classId: '000000000000000000000999', subjectId: ids.subMath1, sections: ['A'] },
    ];

    for (const payload of cases) {
      const res = await invokeApp(app, {
        method: 'POST',
        url: '/api/assignments',
        headers: { Authorization: `Bearer ${tokens.admin}` },
        body: payload,
      });
      assert.ok([400, 404].includes(res.status), `Expected 400/404 for ${JSON.stringify(payload)}, got ${res.status}`);
    }
    assert.equal(db.assignments.length, 0);

    // Unsectioned Class 5 valid assignment works with sections: []
    const validUnsectioned = await invokeApp(app, {
      method: 'POST',
      url: '/api/assignments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { teacherId: ids.teacherA, classId: ids.class5, subjectId: ids.subEng5, sections: [] },
    });
    assert.equal(validUnsectioned.status, 201);
    assert.deepEqual(db.users.find((u) => u._id === ids.teacherA).assignedClasses, ['Class 5']);
  });

  it('8 & 9. Preserves Admin marks/assignment workflows and keeps Clerk strictly read-only on assignments/marks', async () => {
    const clerkAssign = await invokeApp(app, {
      method: 'POST',
      url: '/api/assignments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subMath1, sections: ['A'] },
    });
    assert.equal(clerkAssign.status, 403);

    const clerkViewAssign = await invokeApp(app, {
      url: '/api/assignments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(clerkViewAssign.status, 200);

    const clerkSaveMarks = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { className: 'Class 1', section: 'A', examName: 'Midterm', subjectName: 'Math', entries: [] },
    });
    assert.equal(clerkSaveMarks.status, 403);

    const adminSave = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: {
        className: 'Class 1',
        section: 'A',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu1A, marks: 90, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(adminSave.status, 200);

    const clerkSheet = await invokeApp(app, {
      url: '/api/marks/class-sheet?examName=Midterm&className=Class%201&section=A',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(clerkSheet.status, 200);
  });

  it('10 & 11. Missing Assignment never grants marks access (even with User.assignedClasses) and teacher spoofing stays blocked', async () => {
    // Teacher B has assignedClasses: ['Class 1-A'] & subject: 'Math' but NO Assignment document
    const noAssignMarks = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherB}` },
      body: {
        className: 'Class 1',
        section: 'A',
        examName: 'Midterm',
        subjectName: 'Math',
        teacherId: ids.teacherA,
        entries: [{ studentId: ids.stu1A, marks: 12, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(noAssignMarks.status, 403);
    assert.equal(db.marks.length, 0);

    // Teacher A cannot view Teacher B's assignments via /api/assignments/teacher/:id or /api/academic/assignments
    const spoofGet = await invokeApp(app, {
      url: `/api/assignments/teacher/${ids.teacherB}`,
      headers: { Authorization: `Bearer ${tokens.teacherA}` },
    });
    assert.equal(spoofGet.status, 403);
  });

  it('12. Read-only reconciliation analyzer flags all 6 inconsistency categories without mutating records', () => {
    const users = [
      { _id: 't1', name: 'OnlyAssignedClass', email: 't1@s.in', role: 'teacher', status: 'active', assignedClasses: ['Class 1-A'], subject: 'Math' },
      { _id: 't2', name: 'LegacyAssignNoSec', email: 't2@s.in', role: 'teacher', status: 'active', assignedClasses: ['Class 1'] },
      { _id: 't3', name: 'ConflictTeacher', email: 't3@s.in', role: 'teacher', status: 'active', assignedClasses: [] },
    ];
    const classes = [
      { _id: 'c1', name: 'Class 1', sections: ['A', 'B'] },
    ];
    const subjects = [
      { _id: 's1', name: 'Math', classId: 'c1' },
      { _id: 's2', name: 'Bio', classId: 'c999' },
    ];
    const assignments = [
      { _id: 'a1', teacherId: 't2', classId: 'c1', subjectId: 's1', sections: [] },
      { _id: 'a2', teacherId: 't3', classId: 'c1', subjectId: 's1', sections: ['A', 'Z'] },
      { _id: 'a3', teacherId: 't2', classId: 'c1', subjectId: 's2', sections: ['A'] },
      { _id: 'a4', teacherId: 't3', classId: 'c1', subjectId: 's1', sections: ['A'] },
    ];

    const report = auditAssignmentConsistency({ users, classes, subjects, assignments });
    assert.equal(report.teachersWithAssignedClassesOnly.length, 1);
    assert.equal(report.assignmentsMissingSections.length, 1);
    assert.ok(report.assignmentsWithoutUserAssignedClass.length >= 1);
    assert.ok(report.invalidClassOrSectionReferences.some((r) => r.section === 'Z' || r.value === 'Class 1'));
    assert.ok(report.invalidSubjectReferences.some((r) => r.subjectId === 's2'));
    assert.ok(report.teachersLosingMarksAccess.some((t) => t.teacherId === 't1'));
  });

  it('13. Assignment create/update/reassignment/delete roll back cleanly on profile sync failure and reject unsupported topology (503)', async () => {
    const beforeUsers = deepClone(db.users);

    // 13a. Create rollback when User profile sync fails
    hooks.failOnUserSync = true;
    const failedCreate = await invokeApp(app, {
      method: 'POST',
      url: '/api/assignments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subMath1, sections: ['A'] },
    });
    assert.equal(failedCreate.status, 500);
    assert.equal(db.assignments.length, 0);
    assert.deepEqual(db.users, beforeUsers);

    // Valid create succeeds
    hooks.failOnUserSync = false;
    const okCreate = await invokeApp(app, {
      method: 'POST',
      url: '/api/assignments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subMath1, sections: ['A'] },
    });
    assert.equal(okCreate.status, 201);
    assert.equal(okCreate.json.data.version, 0);
    const aid = okCreate.json.data._id;

    // 13b. Reassignment Teacher A -> Teacher B fails when second sync (old teacher) throws: rolls back assignment AND new teacher profile
    hooks.failOnUserSync = true;
    hooks.failOnUserSyncAt = 2;
    hooks.failOnUserSyncCount = 0;
    const failedReassign = await invokeApp(app, {
      method: 'PUT',
      url: `/api/assignments/${aid}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { teacherId: ids.teacherB, version: 0 },
    });
    assert.equal(failedReassign.status, 500);
    assert.equal(String(db.assignments[0].teacherId), ids.teacherA);
    assert.equal(db.assignments[0].version, 0);
    assert.deepEqual(db.users.find((u) => u._id === ids.teacherA).assignedClasses, ['Class 1-A']);
    assert.deepEqual(db.users.find((u) => u._id === ids.teacherB).assignedClasses, ['Class 1-A']);

    // 13c. Successful reassignment updates both old and new teacher profiles
    hooks.failOnUserSync = false;
    const okReassign = await invokeApp(app, {
      method: 'PUT',
      url: `/api/assignments/${aid}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { teacherId: ids.teacherB, version: 0 },
    });
    assert.equal(okReassign.status, 200);
    assert.equal(okReassign.json.data.version, 1);
    assert.deepEqual(db.users.find((u) => u._id === ids.teacherA).assignedClasses, []);
    assert.equal(db.users.find((u) => u._id === ids.teacherA).subject, '');
    assert.deepEqual(db.users.find((u) => u._id === ids.teacherB).assignedClasses, ['Class 1-A']);
    assert.equal(db.users.find((u) => u._id === ids.teacherB).subject, 'Math');

    // 13d. Delete rollback when sync fails
    hooks.failOnUserSync = true;
    hooks.failOnUserSyncAt = 1;
    hooks.failOnUserSyncCount = 0;
    const failedDel = await invokeApp(app, {
      method: 'DELETE',
      url: `/api/assignments/${aid}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(failedDel.status, 500);
    assert.equal(db.assignments.length, 1);

    // 13e. Unsupported topology fails closed with 503 and zero writes
    hooks.failOnUserSync = false;
    hooks.unsupportedTransactions = true;
    const topoErrCreate = await invokeApp(app, {
      method: 'POST',
      url: '/api/assignments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subSci1, sections: ['B'] },
    });
    assert.equal(topoErrCreate.status, 503);
    assert.equal(db.assignments.length, 1);
  });

  it('14. Enforces optimistic concurrency control (409) on concurrent or stale assignment edits and 409 on /api/academic duplicates', async () => {
    const created = await invokeApp(app, {
      method: 'POST',
      url: '/api/academic/assignments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subMath1, sections: ['A'] },
    });
    assert.equal(created.status, 201);
    const aid = created.json.data.assignment._id;

    // Duplicate on /api/academic/assignments returns 409 (not 500)
    const dupAcademic = await invokeApp(app, {
      method: 'POST',
      url: '/api/academic/assignments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { teacherId: ids.teacherA, classId: ids.class1, subjectId: ids.subMath1, sections: ['B'] },
    });
    assert.equal(dupAcademic.status, 409);

    // Simulate concurrent edit bumping version inside DB right before CAS findOneAndUpdate
    hooks.beforeAssignmentCasUpdate = async (liveDb) => {
      liveDb.assignments[0].sections = ['B'];
      liveDb.assignments[0].version = 1;
    };
    const concurrentRace = await invokeApp(app, {
      method: 'PUT',
      url: `/api/assignments/${aid}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { sections: ['A', 'B'] },
    });
    assert.equal(concurrentRace.status, 409);
    // Newer concurrent edit remains intact (sections: ['B'], version: 1)
    assert.deepEqual(db.assignments[0].sections, ['B']);
    assert.equal(db.assignments[0].version, 1);

    // Stale explicit version from an older tab is also rejected with 409
    const staleVersion = await invokeApp(app, {
      method: 'PUT',
      url: `/api/assignments/${aid}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { sections: ['A'], version: 0 },
    });
    assert.equal(staleVersion.status, 409);
    assert.deepEqual(db.assignments[0].sections, ['B']);

    // Current version succeeds and bumps version to 2
    const freshVersion = await invokeApp(app, {
      method: 'PUT',
      url: `/api/assignments/${aid}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { sections: ['A', 'B'], version: 1 },
    });
    assert.equal(freshVersion.status, 200);
    assert.equal(freshVersion.json.data.version, 2);
    assert.deepEqual(db.assignments[0].sections, ['A', 'B']);
  });
});

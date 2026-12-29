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

const makeChain = (getData) => {
  const chain = {
    select() { return chain; },
    sort() { return chain; },
    skip() { return chain; },
    limit() { return chain; },
    populate() { return chain; },
    session() { return chain; },
    lean() { return chain; },
    then(resolve, reject) {
      Promise.resolve().then(() => getData()).then(resolve, reject);
    },
  };
  return chain;
};

describe('P0.6.2 marks transaction integrity, legacy ownership, assignment scope, and subject lookup', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  let db;
  let idSeq;
  let app;
  let tokens;
  let ids;
  let hooks;
  const txStorage = new AsyncLocalStorage();

  const recordUndo = (fn) => {
    const undoStack = txStorage.getStore();
    if (Array.isArray(undoStack)) undoStack.push(fn);
  };

  const nextId = () => String(++idSeq).padStart(24, '0');
  const deepClone = (v) => JSON.parse(JSON.stringify(v));

  const snapshotDb = () => ({
    marks: deepClone(db.marks),
    exams: deepClone(db.exams),
    students: deepClone(db.students),
  });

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

  const makeModel = (col) => ({
    find(filter = {}) {
      return makeChain(() => db[col].filter((d) => matches(d, filter)).map((d) => deepClone(d)));
    },
    findOne(filter = {}) {
      return makeChain(() => {
        const hit = db[col].find((d) => matches(d, filter));
        return hit ? deepClone(hit) : null;
      });
    },
    findById(id) {
      return makeChain(() => {
        const hit = db[col].find((d) => String(d._id) === String(id));
        return hit ? deepClone(hit) : null;
      });
    },
    async countDocuments(filter = {}) {
      return db[col].filter((d) => matches(d, filter)).length;
    },
    async create(payload) {
      const doc = { _id: nextId(), ...deepClone(payload) };
      db[col].push(doc);
      return deepClone(doc);
    },
    async updateOne(filter, update, options = {}) {
      if (col === 'exams' && hooks.beforeExamUpdate) {
        const cb = hooks.beforeExamUpdate;
        hooks.beforeExamUpdate = null;
        await cb(db);
      }
      if (col === 'exams' && hooks.failOnExamUpdate) {
        throw new Error('Injected Exam write failure');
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
    async bulkWrite(ops) {
      if (col === 'students' && hooks.failOnStudentWrite) {
        throw new Error('Injected Student.bulkWrite failure');
      }
      if (col === 'marks' && hooks.failOnMarkWrite) {
        throw new Error('Injected Mark.bulkWrite failure');
      }

      for (const op of ops) {
        if (!op.updateOne) continue;
        const { filter, update, upsert } = op.updateOne;
        const idx = db[col].findIndex((d) => matches(d, filter));
        if (idx !== -1) {
          const prevDoc = deepClone(db[col][idx]);
          for (const [k, v] of Object.entries(update.$set || {})) {
            if (k.includes('.')) {
              const [top, nested] = k.split('.');
              db[col][idx][top] = db[col][idx][top] || {};
              db[col][idx][top][nested] = v;
            } else {
              db[col][idx][k] = v;
            }
          }
          recordUndo(() => { db[col][idx] = prevDoc; });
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
          const inserted = { _id: nextId(), ...cleanFilter, ...deepClone(update.$set || {}) };
          db[col].push(inserted);
          recordUndo(() => {
            const removeAt = db[col].findIndex((d) => d._id === inserted._id);
            if (removeAt !== -1) db[col].splice(removeAt, 1);
          });
        }
      }
    },
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'p062-marks-test-secret';
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    idSeq = 2000;
    hooks = {
      unsupportedTransactions: false,
      failOnStudentWrite: false,
      failOnExamUpdate: false,
      failOnMarkWrite: false,
      beforeExamUpdate: null,
    };

    ids = {
      admin: '000000000000000000000001',
      clerk: '000000000000000000000002',
      teacher1A: '000000000000000000000003',
      teacher2B: '000000000000000000000004',
      teacherNoAssign: '000000000000000000000005',
      teacherAlt1A: '000000000000000000000006',
      teacherBareClass: '000000000000000000000007',
      stu1A: '000000000000000000000101',
      stu2A: '000000000000000000000102',
      stu2B: '000000000000000000000103',
      class1: '000000000000000000000201',
      class2: '000000000000000000000202',
      class5: '000000000000000000000205',
      subMath1: '000000000000000000000301',
      subSci1: '000000000000000000000302',
      subMath2: '000000000000000000000303',
      subEng1: '000000000000000000000304',
      subEng5: '000000000000000000000305',
      examMidterm: '000000000000000000000401',
      examFinal: '000000000000000000000402',
      mark1A: '000000000000000000000501',
      mark2B: '000000000000000000000502',
      markLegacyMissing: '000000000000000000000503',
      markLegacyNull: '000000000000000000000504',
    };

    db = {
      users: [
        { _id: ids.admin, name: 'Admin', email: 'admin@school.in', role: 'admin', status: 'active', assignedClasses: [] },
        { _id: ids.clerk, name: 'Clerk', email: 'clerk@school.in', role: 'clerk', status: 'active', assignedClasses: [] },
        { _id: ids.teacher1A, name: 'Teacher 1A', email: 't1a@school.in', role: 'teacher', status: 'active', assignedClasses: ['Class 1-A'] },
        { _id: ids.teacher2B, name: 'Teacher 2B', email: 't2b@school.in', role: 'teacher', status: 'active', assignedClasses: ['Class 2-B'] },
        { _id: ids.teacherNoAssign, name: 'Teacher NoAssign', email: 'tno@school.in', role: 'teacher', status: 'active', assignedClasses: ['Class 2-B'] },
        { _id: ids.teacherAlt1A, name: 'Teacher Alt1A', email: 'talt@school.in', role: 'teacher', status: 'active', assignedClasses: ['Class 1-A'] },
        { _id: ids.teacherBareClass, name: 'Teacher Bare', email: 'tbare@school.in', role: 'teacher', status: 'active', assignedClasses: ['Class 1'] },
      ],
      students: [
        { _id: ids.stu1A, studentId: 'SCH-101', name: 'Student 1A', status: 'active', academic: { class: 'Class 1', section: 'A', rollNumber: 11, admissionDate: '2025-06-01' } },
        { _id: ids.stu2A, studentId: 'SCH-102', name: 'Student 2A', status: 'active', academic: { class: 'Class 2', section: 'A', rollNumber: 21, admissionDate: '2025-06-01' } },
        { _id: ids.stu2B, studentId: 'SCH-103', name: 'Student 2B', status: 'active', academic: { class: 'Class 2', section: 'B', rollNumber: 31, admissionDate: '2025-06-01' } },
      ],
      schoolclasses: [
        { _id: ids.class1, name: 'Class 1', sections: ['A', 'B'] },
        { _id: ids.class2, name: 'Class 2', sections: ['A', 'B'] },
      ],
      subjects: [
        { _id: ids.subMath1, name: 'Math', classId: ids.class1 },
        { _id: ids.subSci1, name: 'Science', classId: ids.class1 },
        { _id: ids.subMath2, name: 'Math', classId: ids.class2 },
      ],
      assignments: [
        { _id: 'a1', teacherId: ids.teacher1A, classId: ids.class1, subjectId: ids.subMath1, sections: ['A'] },
        { _id: 'a2', teacherId: ids.teacherAlt1A, classId: ids.class1, subjectId: ids.subSci1, sections: ['A'] },
        { _id: 'a3', teacherId: ids.teacher2B, classId: ids.class2, subjectId: ids.subMath2, sections: ['B'] },
      ],
      exams: [
        {
          _id: ids.examMidterm,
          name: 'Midterm',
          status: 'Active',
          maxMarks: 100,
          academicYear: '2025-26',
          classSubjectConfig: [
            { classId: ids.class1, subjects: [{ name: 'Math', maxMarks: 100, passMarks: 35 }, { name: 'Science', maxMarks: 100, passMarks: 35 }] },
            { classId: ids.class2, subjects: [{ name: 'Math', maxMarks: 100, passMarks: 35 }] },
          ],
          subjectSubmissions: [
            { classId: ids.class1, section: 'A', subjectId: ids.subMath1, subjectName: 'Math', teacherId: ids.teacher1A, status: 'Submitted' },
            { classId: ids.class2, section: 'B', subjectId: ids.subMath2, subjectName: 'Math', teacherId: ids.teacher2B, status: 'Draft' },
          ],
        },
        {
          _id: ids.examFinal,
          name: 'Final',
          status: 'Active',
          maxMarks: 100,
          academicYear: '2025-26',
          classSubjectConfig: [
            { classId: ids.class1, subjects: [{ name: 'Math', maxMarks: 100, passMarks: 35 }] },
          ],
          subjectSubmissions: [
            { classId: ids.class1, section: 'A', subjectId: ids.subMath1, subjectName: 'Math', teacherId: ids.teacher1A, status: 'Approved' },
          ],
        },
      ],
      marks: [
        {
          _id: ids.mark1A,
          examName: 'Midterm',
          className: 'Class 1',
          section: 'A',
          subjectName: 'Math',
          studentId: ids.stu1A,
          teacherId: ids.teacher1A,
          marks: 91,
          grade: 'A+',
          attendanceStatus: 'Present',
        },
        {
          _id: ids.mark2B,
          examName: 'Midterm',
          className: 'Class 2',
          section: 'B',
          subjectName: 'Math',
          studentId: ids.stu2B,
          teacherId: ids.teacher2B,
          marks: 78,
          grade: 'B+',
          attendanceStatus: 'Present',
        },
        {
          _id: ids.markLegacyMissing,
          examName: 'Final',
          className: 'Class 2',
          section: 'B',
          subjectName: 'Math',
          studentId: ids.stu2B,
          marks: 65,
          grade: 'B',
          attendanceStatus: 'Present',
        },
        {
          _id: ids.markLegacyNull,
          examName: 'Final',
          className: 'Class 2',
          section: 'B',
          subjectName: 'Math',
          studentId: ids.stu2B,
          teacherId: null,
          marks: 66,
          grade: 'B',
          attendanceStatus: 'Present',
        },
      ],
    };

    class FakeSchema {
      pre() { return this; }
      post() { return this; }
      index() { return this; }
      set() { return this; }
      virtual() { return { get: () => this }; }
    }
    FakeSchema.Types = { ObjectId: String, Mixed: Object };

    const generic = new Map();
    const fakeMongoose = {
      Schema: FakeSchema,
      models: {},
      model: (n) => (generic.has(n) ? generic.get(n) : generic.set(n, makeModel(n.toLowerCase() + 's')).get(n)),
      Types: {
        ObjectId: Object.assign(
          (v) => v,
          { isValid: (v) => /^[0-9a-fA-F]{24}$/.test(String(v)) }
        ),
      },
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

    app = require(path.join(ROOT, 'backend/src/app.js'));
    tokens = {
      admin: jwt.sign({ sub: ids.admin, role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: ids.clerk, role: 'clerk' }, process.env.JWT_SECRET),
      teacher1A: jwt.sign({ sub: ids.teacher1A, role: 'teacher' }, process.env.JWT_SECRET),
      teacher2B: jwt.sign({ sub: ids.teacher2B, role: 'teacher' }, process.env.JWT_SECRET),
      teacherNoAssign: jwt.sign({ sub: ids.teacherNoAssign, role: 'teacher' }, process.env.JWT_SECRET),
      teacherAlt1A: jwt.sign({ sub: ids.teacherAlt1A, role: 'teacher' }, process.env.JWT_SECRET),
      teacherBareClass: jwt.sign({ sub: ids.teacherBareClass, role: 'teacher' }, process.env.JWT_SECRET),
    };
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  // ── TRANSACTION INTEGRITY (1–7) ────────────────────────────────────────────

  it('1. commits Mark, Student.rollNumber, and Exam.subjectSubmissions together on success', async () => {
    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 88, attendanceStatus: 'Present' }],
        rollNumbers: { [ids.stu2B]: 9 },
        isSubmit: true,
      },
    });
    assert.equal(res.status, 200);
    assert.equal(db.marks.find((m) => m._id === ids.mark2B).marks, 88);
    assert.equal(db.students.find((s) => s._id === ids.stu2B).academic.rollNumber, 9);
    assert.equal(db.exams[0].subjectSubmissions[1].status, 'Submitted');
  });

  it('2. rolls back Mark and Exam changes when Student.bulkWrite fails mid-transaction', async () => {
    const before = snapshotDb();
    hooks.failOnStudentWrite = true;

    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 99, attendanceStatus: 'Present' }],
        rollNumbers: { [ids.stu2B]: 99 },
        isSubmit: true,
      },
    });
    assert.equal(res.status, 500);
    assert.deepEqual(snapshotDb(), before);
  });

  it('3. rolls back all changes cleanly when Exam.updateOne fails mid-transaction', async () => {
    const before = snapshotDb();
    hooks.failOnExamUpdate = true;

    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 97, attendanceStatus: 'Present' }],
        rollNumbers: { [ids.stu2B]: 12 },
        isSubmit: true,
      },
    });
    assert.equal(res.status, 500);
    assert.deepEqual(snapshotDb(), before);
  });

  it('4. prevents marks write on concurrent Admin approval and aborts without partial write', async () => {
    hooks.beforeExamUpdate = async (liveDb) => {
      liveDb.exams[0].subjectSubmissions[1].status = 'Approved';
    };

    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 15, attendanceStatus: 'Present' }],
        rollNumbers: { [ids.stu2B]: 55 },
      },
    });
    assert.equal(res.status, 409);
    assert.equal(db.marks.find((m) => m._id === ids.mark2B).marks, 78);
    assert.equal(db.students.find((s) => s._id === ids.stu2B).academic.rollNumber, 31);
    assert.equal(db.exams[0].subjectSubmissions[1].status, 'Approved');
  });

  it('5. prevents marks write on concurrent Exam publication and aborts cleanly', async () => {
    hooks.beforeExamUpdate = async (liveDb) => {
      liveDb.exams[0].status = 'Published';
    };

    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 22, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(res.status, 409);
    assert.equal(db.marks.find((m) => m._id === ids.mark2B).marks, 78);
    assert.equal(db.exams[0].status, 'Published');
  });

  it('6. prevents inconsistent ownership under concurrent teacher saves on same student/subject', async () => {
    // Allow teacherAlt1A and teacher1A in same section while assigning Science only to teacherAlt1A; test concurrent save
    db.assignments.push({ _id: 'a4', teacherId: ids.teacher1A, classId: ids.class1, subjectId: ids.subSci1, sections: ['A'] });

    const [r1, r2] = await Promise.all([
      invokeApp(app, {
        method: 'POST',
        url: '/api/marks/bulk',
        headers: { Authorization: `Bearer ${tokens.teacher1A}` },
        body: {
          className: 'Class 1',
          section: 'A',
          examName: 'Midterm',
          subjectName: 'Science',
          entries: [{ studentId: ids.stu1A, marks: 90, attendanceStatus: 'Present' }],
        },
      }),
      invokeApp(app, {
        method: 'POST',
        url: '/api/marks/bulk',
        headers: { Authorization: `Bearer ${tokens.teacherAlt1A}` },
        body: {
          className: 'Class 1',
          section: 'A',
          examName: 'Midterm',
          subjectName: 'Science',
          entries: [{ studentId: ids.stu1A, marks: 15, attendanceStatus: 'Present' }],
        },
      }),
    ]);

    assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 409]);
    const winnerId = r1.status === 200 ? ids.teacher1A : ids.teacherAlt1A;
    const sciMarks = db.marks.filter((m) => m.subjectName === 'Science' && String(m.studentId) === ids.stu1A);
    assert.equal(sciMarks.length, 1);
    assert.equal(String(sciMarks[0].teacherId), winnerId);
  });

  it('7. fails safely with 503 and zero writes when MongoDB topology does not support transactions', async () => {
    const before = snapshotDb();
    hooks.unsupportedTransactions = true;

    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 85, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(res.status, 503);
    assert.match(res.json.message, /replica set/i);
    assert.deepEqual(snapshotDb(), before);
  });

  // ── LEGACY OWNERSHIP (8–10) ────────────────────────────────────────────────

  it('8. rejects teacher claiming or modifying a legacy Mark with missing teacherId', async () => {
    // Isolate solely missing-teacherId record
    db.marks = db.marks.filter((m) => m._id !== ids.markLegacyNull);
    const before = snapshotDb();

    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Final',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 99, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(res.status, 403);
    assert.deepEqual(snapshotDb(), before);
  });

  it('9. rejects teacher claiming or modifying a legacy Mark with teacherId: null', async () => {
    db.marks = db.marks.filter((m) => m._id !== ids.markLegacyMissing);
    const before = snapshotDb();

    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Final',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 98, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(res.status, 403);
    assert.deepEqual(snapshotDb(), before);
  });

  it('10. allows Admin to manage legacy marks cleanly without breaking existing workflow', async () => {
    db.marks = db.marks.filter((m) => m._id !== ids.markLegacyNull);
    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Final',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 72, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(res.status, 200);
    assert.equal(db.marks.find((m) => m._id === ids.markLegacyMissing).marks, 72);
  });

  // ── ASSIGNMENT SECURITY (11–16) ────────────────────────────────────────────

  it('11. blocks teacher without an Assignment record from automatically editing every subject', async () => {
    // teacherNoAssign has assignedClasses: ['Class 2-B'] but zero Assignment documents
    const before = snapshotDb();
    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherNoAssign}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 55, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(res.status, 403);
    assert.deepEqual(snapshotDb(), before);
  });

  it('12. blocks teacher from editing or unlocking an unassigned subject', async () => {
    const before = snapshotDb();
    // teacherAlt1A has Science in Class 1-A, NOT Math
    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherAlt1A}` },
      body: {
        className: 'Class 1',
        section: 'A',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu1A, marks: 10, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(res.status, 403);

    const unlockWrongSub = await invokeApp(app, {
      method: 'PUT',
      url: '/api/marks/unlock',
      headers: { Authorization: `Bearer ${tokens.teacherAlt1A}` },
      body: { className: 'Class 1', section: 'A', examName: 'Midterm', subjectName: 'Math' },
    });
    assert.equal(unlockWrongSub.status, 403);
    assert.deepEqual(snapshotDb(), before);
  });

  it('13. blocks teacher from accessing unassigned or invalid sections (and rejects bare class name for sectioned classes)', async () => {
    const before = snapshotDb();

    // Invalid section 'Z' on Class 2
    const invalidSec = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'Z',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 50, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(invalidSec.status, 400);

    // Unassigned section Class 2-A
    const unauthSec = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'A',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2A, marks: 50, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(unauthSec.status, 403);

    // Teacher with bare ['Class 1'] assignedClasses + Assignment on Class 1 cannot access sectioned Class 1-A
    db.assignments.push({ _id: 'a99', teacherId: ids.teacherBareClass, classId: ids.class1, subjectId: ids.subSci1 });
    const bareClassAttempt = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherBareClass}` },
      body: {
        className: 'Class 1',
        section: 'A',
        examName: 'Midterm',
        subjectName: 'Science',
        entries: [{ studentId: ids.stu1A, marks: 50, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(bareClassAttempt.status, 403);
    assert.deepEqual(snapshotDb(), before);
  });

  it('14. rejects mixed or foreign student IDs in entries and rollNumbers without partial writes', async () => {
    const before = snapshotDb();

    const mixedEntries = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [
          { studentId: ids.stu2B, marks: 90, attendanceStatus: 'Present' },
          { studentId: ids.stu1A, marks: 10, attendanceStatus: 'Present' },
        ],
      },
    });
    assert.equal(mixedEntries.status, 403);

    const foreignRoll = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 90, attendanceStatus: 'Present' }],
        rollNumbers: { [ids.stu2B]: 32, [ids.stu1A]: 99 },
      },
    });
    assert.equal(foreignRoll.status, 403);
    assert.deepEqual(snapshotDb(), before);
  });

  it('15. fails closed when Assignment references missing, stale, or cross-class Subject records', async () => {
    const before = snapshotDb();
    // Stale assignment on teacherNoAssign pointing to Class 2-B but referencing Class 1's subMath1!
    db.assignments.push({ _id: 'a-stale', teacherId: ids.teacherNoAssign, classId: ids.class2, subjectId: ids.subMath1, sections: ['B'] });

    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacherNoAssign}` },
      body: {
        className: 'Class 2',
        section: 'B',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu2B, marks: 55, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(res.status, 403);
    assert.deepEqual(snapshotDb(), before);
  });

  it('16. preserves legitimate assigned Teacher, Admin, and Clerk workflows end-to-end', async () => {
    // Teacher 1A reads own Class 1-A Math marks, unlocks own Midterm Math submission, edits, re-submits
    const getRes = await invokeApp(app, {
      url: '/api/marks?examName=Midterm&class=Class%201&section=A',
      headers: { Authorization: `Bearer ${tokens.teacher1A}` },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.data.marks.length, 1);
    assert.equal(getRes.json.data.submissionStatus, 'Submitted');
    assert.deepEqual(getRes.json.data.subjectConfig.map((s) => s.name), ['Math']);

    const unlockRes = await invokeApp(app, {
      method: 'PUT',
      url: '/api/marks/unlock',
      headers: { Authorization: `Bearer ${tokens.teacher1A}` },
      body: { className: 'Class 1', section: 'A', examName: 'Midterm', subjectName: 'Math' },
    });
    assert.equal(unlockRes.status, 200);

    const saveRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher1A}` },
      body: {
        className: 'Class 1',
        section: 'A',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu1A, marks: 95, attendanceStatus: 'Present' }],
        rollNumbers: { [ids.stu1A]: 1 },
        isSubmit: true,
      },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(db.marks.find((m) => m._id === ids.mark1A).marks, 95);
    assert.equal(db.students.find((s) => s._id === ids.stu1A).academic.rollNumber, 1);

    // Clerk sheet and student marks still work
    const clerkSheet = await invokeApp(app, {
      url: '/api/marks/class-sheet?examName=Midterm&className=Class%201&section=A',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(clerkSheet.status, 200);
  });

  // ── SUBJECT LOOKUP (17–18) ─────────────────────────────────────────────────

  it('17. prevents subject name in another class from satisfying class-scoped Subject lookup in getMarks', async () => {
    // Class 1 only defines 'English', while Class 2 defines 'Math'
    db.subjects = [
      { _id: ids.subEng1, name: 'English', classId: ids.class1 },
      { _id: ids.subMath2, name: 'Math', classId: ids.class2 },
    ];

    const res = await invokeApp(app, {
      url: '/api/marks?examName=Midterm&class=Class%201&section=A&subjectName=Math',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(res.status, 404);
    assert.match(res.json.message, /does not belong to class/i);
  });

  it('18. resolves class-scoped Subject lookup accurately when duplicate subject names exist across classes', async () => {
    // Both Class 1 and Class 2 have 'Math' with distinct Subject._ids; Class 1 submission matched by subMath1 ('Submitted'), Class 2 by subMath2 ('Draft')
    db.exams[0].subjectSubmissions = [
      { classId: ids.class1, section: 'A', subjectId: ids.subMath1, subjectName: 'Math', teacherId: ids.teacher1A, status: 'Submitted' },
      { classId: ids.class2, section: 'B', subjectId: ids.subMath2, subjectName: 'Math', teacherId: ids.teacher2B, status: 'Draft' },
    ];

    const resClass1 = await invokeApp(app, {
      url: '/api/marks?examName=Midterm&class=Class%201&section=A&subjectName=Math',
      headers: { Authorization: `Bearer ${tokens.teacher1A}` },
    });
    assert.equal(resClass1.status, 200);
    assert.equal(resClass1.json.data.submissionStatus, 'Submitted');

    const resClass2 = await invokeApp(app, {
      url: '/api/marks?examName=Midterm&class=Class%202&section=B&subjectName=Math',
      headers: { Authorization: `Bearer ${tokens.teacher2B}` },
    });
    assert.equal(resClass2.status, 200);
    assert.equal(resClass2.json.data.submissionStatus, 'Draft');
  });

  it('19. handles genuinely unsectioned classes with empty section and rejects missing section on sectioned classes', async () => {
    const stu5Id = '000000000000000000000105';
    db.schoolclasses.push({ _id: ids.class5, name: 'Class 5', sections: [] });
    db.subjects.push({ _id: ids.subEng5, name: 'English', classId: ids.class5 });
    db.students.push({
      _id: stu5Id,
      studentId: 'SCH-501',
      name: 'Student 5',
      status: 'active',
      academic: { class: 'Class 5', section: '', rollNumber: 4, admissionDate: '2025-06-01' },
    });
    db.assignments.push({
      _id: 'a-unsec',
      teacherId: ids.teacher1A,
      classId: ids.class5,
      subjectId: ids.subEng5,
      sections: [],
    });
    db.exams[0].classSubjectConfig.push({
      classId: ids.class5,
      subjects: [{ name: 'English', maxMarks: 100, passMarks: 35 }],
    });

    // Missing section on sectioned Class 1 must fail 400 (never silently default to 'A')
    const missingSecOnSectioned = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher1A}` },
      body: {
        className: 'Class 1',
        section: '',
        examName: 'Midterm',
        subjectName: 'Math',
        entries: [{ studentId: ids.stu1A, marks: 75, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(missingSecOnSectioned.status, 400);

    // Non-empty section 'A' on unsectioned Class 5 must fail 400
    const nonEmptyOnUnsectioned = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher1A}` },
      body: {
        className: 'Class 5',
        section: 'A',
        examName: 'Midterm',
        subjectName: 'English',
        entries: [{ studentId: stu5Id, marks: 80, attendanceStatus: 'Present' }],
      },
    });
    assert.equal(nonEmptyOnUnsectioned.status, 400);

    // Empty section '' on unsectioned Class 5 succeeds and preserves section === ''
    const saveUnsectioned = await invokeApp(app, {
      method: 'POST',
      url: '/api/marks/bulk',
      headers: { Authorization: `Bearer ${tokens.teacher1A}` },
      body: {
        className: 'Class 5',
        section: '',
        examName: 'Midterm',
        subjectName: 'English',
        entries: [{ studentId: stu5Id, marks: 89, attendanceStatus: 'Present' }],
        rollNumbers: { [stu5Id]: 2 },
        isSubmit: true,
      },
    });
    assert.equal(saveUnsectioned.status, 200);

    const savedMark = db.marks.find((m) => m.className === 'Class 5' && String(m.studentId) === stu5Id);
    assert.ok(savedMark);
    assert.equal(savedMark.section, '');
    assert.equal(savedMark.marks, 89);
    assert.equal(db.students.find((s) => s._id === stu5Id).academic.rollNumber, 2);

    const getUnsectioned = await invokeApp(app, {
      url: '/api/marks?examName=Midterm&class=Class%205&section=',
      headers: { Authorization: `Bearer ${tokens.teacher1A}` },
    });
    assert.equal(getUnsectioned.status, 200);
    assert.equal(getUnsectioned.json.data.marks.length, 1);
    assert.equal(getUnsectioned.json.data.submissionStatus, 'Submitted');

    const unlockUnsectioned = await invokeApp(app, {
      method: 'PUT',
      url: '/api/marks/unlock',
      headers: { Authorization: `Bearer ${tokens.teacher1A}` },
      body: { className: 'Class 5', section: '', examName: 'Midterm', subjectName: 'English' },
    });
    assert.equal(unlockUnsectioned.status, 200);
  });
});

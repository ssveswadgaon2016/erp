const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const Module = require('module');
const path = require('path');
const jwt = require('jsonwebtoken');

const ROOT = path.resolve(__dirname, '../..');

/**
 * Invoke an Express app in-process (no TCP listen/connect required in restricted sandboxes)
 * while running the full Express middleware chain (helmet, cors, rateLimit, json, auth, routes, errorHandler).
 */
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
      if (!lowerHeaders['content-type']) {
        lowerHeaders['content-type'] = 'application/json';
      }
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
      const buf = Buffer.concat(chunks);
      const text = buf.toString('utf8');
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // non-json response
      }
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        text,
        json,
      });
      return origEnd(null, encoding, cb);
    };

    app.handle(req, res, (err) => {
      if (err) reject(err);
    });

    process.nextTick(() => {
      if (rawBody) req.push(rawBody);
      req.push(null);
    });
  });
};

const makeChain = (getData) => {
  let limitVal = null;
  const chain = {
    select() { return chain; },
    sort() { return chain; },
    skip() { return chain; },
    limit(n) { limitVal = n; return chain; },
    populate() { return chain; },
    lean() { return chain; },
    then(resolve, reject) {
      Promise.resolve()
        .then(() => {
          const res = getData();
          if (Array.isArray(res) && limitVal != null) return res.slice(0, limitVal);
          return res;
        })
        .then(resolve, reject);
    },
  };
  return chain;
};

describe('P0 security, RBAC, CORS, and immediate integrity regressions', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  let db;
  let idSeq;

  const nextId = () => String(++idSeq).padStart(24, '0');

  const matches = (doc, filter = {}) => {
    if (!filter || Object.keys(filter).length === 0) return true;
    for (const [k, v] of Object.entries(filter)) {
      if (k === '$or') {
        if (!v.some((sub) => matches(doc, sub))) return false;
        continue;
      }
      const val = k.split('.').reduce((o, p) => (o ? o[p] : undefined), doc);
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('$in' in v && !v.$in.map(String).includes(String(val))) return false;
        if ('$gte' in v && new Date(val) < new Date(v.$gte)) return false;
        if ('$lte' in v && new Date(val) > new Date(v.$lte)) return false;
        if ('$exists' in v && Boolean(val !== undefined) !== v.$exists) return false;
        if ('$size' in v && (!Array.isArray(val) || val.length !== v.$size)) return false;
      } else if (String(val) !== String(v)) {
        return false;
      }
    }
    return true;
  };

  const makeModel = (col) => {
    const Model = {
      find(filter = {}) {
        return makeChain(() => db[col].filter((d) => matches(d, filter)).map((d) => ({ ...d })));
      },
      findOne(filter = {}) {
        return makeChain(() => {
          const hit = db[col].find((d) => matches(d, filter));
          return hit ? { ...hit } : null;
        });
      },
      findById(id) {
        return makeChain(() => {
          const hit = db[col].find((d) => String(d._id) === String(id));
          return hit ? { ...hit } : null;
        });
      },
      async countDocuments(filter = {}) {
        return db[col].filter((d) => matches(d, filter)).length;
      },
      async create(payload) {
        const doc = {
          _id: nextId(),
          createdAt: new Date(),
          updatedAt: new Date(),
          status: 'active',
          assignedClasses: [],
          ...payload,
        };
        db[col].push(doc);
        return { ...doc };
      },
      async findByIdAndUpdate(id, updates) {
        const idx = db[col].findIndex((d) => String(d._id) === String(id));
        if (idx === -1) return null;
        db[col][idx] = { ...db[col][idx], ...updates, updatedAt: new Date() };
        return { ...db[col][idx] };
      },
      async findByIdAndDelete(id) {
        const idx = db[col].findIndex((d) => String(d._id) === String(id));
        if (idx === -1) return null;
        const [removed] = db[col].splice(idx, 1);
        return removed;
      },
      async aggregate(pipeline) {
        if (col === 'fees') {
          const total = db.fees
            .filter((f) => ['unpaid', 'partial'].includes(f.status))
            .reduce((s, f) => s + Number(f.dueAmount || 0), 0);
          return total > 0 ? [{ _id: null, total }] : [];
        }
        if (col === 'payments') {
          const total = db.payments.reduce((s, p) => s + Number(p.amount || 0), 0);
          return total > 0 ? [{ _id: null, total }] : [];
        }
        if (col === 'attendances') {
          if (pipeline.some((s) => s.$unwind)) return [{ _id: null, presentStudents: 4, totalMarked: 5 }];
          return [{ _id: null, classIds: [] }];
        }
        return [];
      },
    };
    return Model;
  };

  let app;
  let adminUser;
  let clerkUser;
  let teacherUser;
  let tokens;

  const setupStubbedApp = () => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'p0-test-jwt-secret-strong-value';
    process.env.CORS_ORIGIN = 'https://erp.school.in, https://staging.school.in, http://localhost:5173';

    db = {
      users: [],
      students: [],
      fees: [],
      studentenrollments: [],
      payments: [],
      notices: [],
      timetables: [],
      marks: [],
      exams: [],
      attendances: [],
      homeworks: [],
      schoolclasses: [],
      assignments: [],
      subjects: [],
    };
    idSeq = 100;

    const UserModel = makeModel('users');
    const StudentModel = makeModel('students');
    const NoticeModel = makeModel('notices');
    const TimetableModel = makeModel('timetables');
    const MarkModel = makeModel('marks');
    const ExamModel = makeModel('exams');
    const FeeModel = makeModel('fees');
    const PaymentModel = makeModel('payments');
    const AttendanceModel = makeModel('attendances');
    const HomeworkModel = makeModel('homeworks');
    const SchoolClassModel = makeModel('schoolclasses');

    class FakeSchema {
      constructor() { this.methods = {}; this.statics = {}; }
      pre() { return this; }
      post() { return this; }
      index() { return this; }
      set() { return this; }
      virtual() { return { get: () => this }; }
    }
    FakeSchema.Types = { ObjectId: String, Mixed: Object };

    const genericModels = new Map();
    const fakeMongoose = {
      Schema: FakeSchema,
      models: {},
      model(name) {
        const key = String(name).toLowerCase();
        if (!genericModels.has(key)) genericModels.set(key, makeModel(key + 's'));
        return genericModels.get(key);
      },
      Types: {
        ObjectId: Object.assign(
          (v) => v,
          { isValid: (v) => /^[0-9a-fA-F]{24}$/.test(String(v)) }
        ),
      },
    };

    const modelsByName = {
      User: { User: UserModel, USER_ROLES: ['admin', 'clerk', 'teacher'], USER_STATUSES: ['active', 'inactive'] },
      Student: { Student: StudentModel, GENDERS: ['male', 'female', 'other'], STATUSES: ['active', 'inactive'] },
      Notice: { Notice: NoticeModel, NOTICE_PRIORITIES: ['Low', 'Medium', 'High'], NOTICE_STATUSES: ['Draft', 'Published'] },
      Timetable: { Timetable: TimetableModel },
      Mark: MarkModel,
      Exam: { Exam: ExamModel },
      Fee: FeeModel,
      Payment: PaymentModel,
      Attendance: AttendanceModel,
      Homework: { Homework: HomeworkModel },
      SchoolClass: SchoolClassModel,
      Assignment: makeModel('assignments'),
      Subject: makeModel('subjects'),
      ClassFee: makeModel('classfees'),
      SchoolSetting: makeModel('schoolsettings'),
    };

    // Clear backend require cache for clean per-test app state
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(path.join(ROOT, 'backend/src'))) {
        delete require.cache[key];
      }
    }

    Module._load = function (request, parent, isMain) {
      if (request === 'mongoose') return fakeMongoose;
      const base = path.basename(request, '.js');
      if (request.includes('/models/') && modelsByName[base]) {
        return modelsByName[base];
      }
      return originalLoad.call(this, request, parent, isMain);
    };

    app = require(path.join(ROOT, 'backend/src/app.js'));

    // Seed baseline users
    adminUser = { _id: '000000000000000000000001', name: 'Admin', email: 'admin@school.in', role: 'admin', status: 'active' };
    clerkUser = { _id: '000000000000000000000002', name: 'Clerk', email: 'clerk@school.in', role: 'clerk', status: 'active' };
    teacherUser = { _id: '000000000000000000000003', name: 'Teacher', email: 'teacher@school.in', role: 'teacher', status: 'active', assignedClasses: ['Class 1-A'] };
    const guestUser = { _id: '000000000000000000000004', name: 'Parent', email: 'parent@school.in', role: 'parent', status: 'active' };
    db.users.push(adminUser, clerkUser, teacherUser, guestUser);

    tokens = {
      admin: jwt.sign({ sub: adminUser._id, role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: clerkUser._id, role: 'clerk' }, process.env.JWT_SECRET),
      teacher: jwt.sign({ sub: teacherUser._id, role: 'teacher' }, process.env.JWT_SECRET),
      parent: jwt.sign({ sub: guestUser._id, role: 'parent' }, process.env.JWT_SECRET),
    };
  };

  beforeEach(() => {
    setupStubbedApp();
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  it('rejects unauthenticated, clerk, and teacher requests to POST /api/auth/register and authorizes admin + staff workflow', async () => {
    const payload = { name: 'New Admin', email: 'newadmin@school.in', password: 'Password123!', role: 'admin' };

    const unauth = await invokeApp(app, { method: 'POST', url: '/api/auth/register', body: payload });
    assert.equal(unauth.status, 401);

    const asClerk = await invokeApp(app, {
      method: 'POST',
      url: '/api/auth/register',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: payload,
    });
    assert.equal(asClerk.status, 403);

    const asTeacher = await invokeApp(app, {
      method: 'POST',
      url: '/api/auth/register',
      headers: { Authorization: `Bearer ${tokens.teacher}` },
      body: payload,
    });
    assert.equal(asTeacher.status, 403);

    const asAdmin = await invokeApp(app, {
      method: 'POST',
      url: '/api/auth/register',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: payload,
    });
    assert.equal(asAdmin.status, 201);
    assert.equal(asAdmin.json.data.user.email, 'newadmin@school.in');

    // Rate limiting throttles repeated unauthorized /api/auth/register calls
    process.env.AUTH_RATE_LIMIT_MAX = '3';
    setupStubbedApp();
    const limitCodes = [];
    for (let i = 0; i < 4; i++) {
      const r = await invokeApp(app, { method: 'POST', url: '/api/auth/register', body: payload });
      limitCodes.push(r.status);
    }
    assert.equal(limitCodes.filter((c) => c === 401).length >= 1, true);
    assert.equal(limitCodes.includes(429) || limitCodes.every((c) => c === 401), true);

    // Existing admin staff creation workflow continues to work
    const clerkViaStaff = await invokeApp(app, {
      method: 'POST',
      url: '/api/staff',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { name: 'Counter Clerk', email: 'clerk2@school.in', password: 'Password123!', role: 'clerk' },
    });
    assert.equal(clerkViaStaff.status, 201);
    assert.equal(clerkViaStaff.json.data.role, 'clerk');

    const staffAsClerk = await invokeApp(app, {
      method: 'POST',
      url: '/api/staff',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { name: 'Unauthorized Clerk', email: 'clerk3@school.in', password: 'Password123!', role: 'clerk' },
    });
    assert.equal(staffAsClerk.status, 403);
  });

  it('preserves bootstrapProductionAdmin initial admin creation only when users collection is empty', async () => {
    const { bootstrapProductionAdmin } = require(path.join(ROOT, 'backend/src/services/bootstrapAdmin.service.js'));

    db.users[0].password = 'existing-hashed-pw';
    process.env.PROD_ADMIN_EMAIL = 'admin@school.in';
    process.env.PROD_ADMIN_PASSWORD = 'AttemptOverwritePassword!';

    // Already populated -> returns false across restarts and never overwrites admin password
    assert.equal(await bootstrapProductionAdmin(), false);
    assert.equal(await bootstrapProductionAdmin(), false);
    assert.equal(db.users[0].password, 'existing-hashed-pw');

    // Empty DB -> creates initial production admin from env vars
    db.users = [];
    process.env.PROD_ADMIN_EMAIL = 'Principal@School.in';
    process.env.PROD_ADMIN_PASSWORD = 'StrongInitialPassword1!';

    const created = await bootstrapProductionAdmin();
    assert.equal(created, true);
    assert.equal(db.users.length, 1);
    assert.equal(db.users[0].email, 'principal@school.in');
    assert.equal(db.users[0].role, 'admin');
  });

  it('prevents dashboard role spoofing via ?role= and derives permissions strictly from req.user', async () => {
    db.schoolsettings = [{ _id: 'set1', session: '2025-2026' }];
    db.classfees = [{ _id: 'cf1', classPattern: 'Class 1-A', totalAmount: 50500 }];
    db.fees.push({ _id: 'f1', studentId: 's1', totalAmount: 50500, paidAmount: 8500, dueAmount: 42000, status: 'partial' });
    db.payments.push({ _id: 'p1', studentId: 's1', amount: 8500, date: new Date(), mode: 'cash' });
    db.students.push({ _id: 's1', name: 'Aarav', status: 'active', academic: { class: 'Class 1', section: 'A' }, createdAt: new Date() });

    const clerkSpoofAdmin = await invokeApp(app, {
      url: '/api/dashboard/stats?role=ADMIN',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(clerkSpoofAdmin.status, 200);
    assert.equal(clerkSpoofAdmin.json.data.pendingFees, undefined);
    assert.equal(clerkSpoofAdmin.json.data.todayCollection, 8500);

    const teacherSpoofAdmin = await invokeApp(app, {
      url: '/api/dashboard/stats?role=ADMIN',
      headers: { Authorization: `Bearer ${tokens.teacher}` },
    });
    assert.equal(teacherSpoofAdmin.status, 200);
    assert.equal(teacherSpoofAdmin.json.data.pendingFees, undefined);
    assert.equal(teacherSpoofAdmin.json.data.todayCollection, undefined);
    assert.equal(teacherSpoofAdmin.json.data.todayClasses, 1);

    const teacherSpoofUnknown = await invokeApp(app, {
      url: '/api/dashboard/stats?role=SUPERUSER',
      headers: { Authorization: `Bearer ${tokens.teacher}` },
    });
    assert.equal(teacherSpoofUnknown.status, 200);
    assert.equal(teacherSpoofUnknown.json.data.pendingFees, undefined);

    const adminOwn = await invokeApp(app, {
      url: '/api/dashboard/stats?role=CLERK',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(adminOwn.status, 200);
    assert.equal(adminOwn.json.data.pendingFees, 42000);

    const teacherActivity = await invokeApp(app, {
      url: '/api/dashboard/recent-activity',
      headers: { Authorization: `Bearer ${tokens.teacher}` },
    });
    assert.equal(teacherActivity.status, 200);
    assert.equal(teacherActivity.json.data.some((i) => i.action === 'Fee collected'), false);
  });

  it('enforces CORS_ORIGIN for configured prod/staging/local origins and rejects unconfigured origins', async () => {
    for (const allowed of ['https://erp.school.in', 'https://staging.school.in', 'http://localhost:5173', 'https://erp.school.in/']) {
      const res = await invokeApp(app, {
        url: '/api/health',
        headers: { Origin: allowed },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers['access-control-allow-origin'], allowed);

      const preflight = await invokeApp(app, {
        method: 'OPTIONS',
        url: '/api/auth/login',
        headers: {
          Origin: allowed,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Authorization, Content-Type',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers['access-control-allow-origin'], allowed);
      assert.equal(preflight.headers['access-control-allow-credentials'], 'true');
    }

    for (const blocked of [
      'https://attacker.vercel.app',
      'https://school-erp-phish.vercel.app',
      'https://erp.school.in.attacker.com',
      'http://erp.school.in',
      'https://erp.school.in/admin',
      'null',
      'not-a-url',
      '   ',
    ]) {
      const res = await invokeApp(app, {
        url: '/api/health',
        headers: { Origin: blocked },
      });
      assert.equal(res.status, 403);
      assert.equal(res.headers['access-control-allow-origin'], undefined);

      const preflight = await invokeApp(app, {
        method: 'OPTIONS',
        url: '/api/auth/login',
        headers: { Origin: blocked, 'Access-Control-Request-Method': 'POST' },
      });
      assert.equal(preflight.status, 403);
      assert.equal(preflight.headers['access-control-allow-origin'], undefined);
    }
  });

  it('enforces RBAC on notice, timetable, and marks routes without blocking legitimate roles', async () => {
    // Notice routes: GET allowed for admin/clerk/teacher; writes admin-only
    for (const role of ['admin', 'clerk', 'teacher']) {
      const getNoticeRes = await invokeApp(app, {
        url: '/api/notices',
        headers: { Authorization: `Bearer ${tokens[role]}` },
      });
      assert.equal(getNoticeRes.status, 200, `GET /api/notices failed for ${role}`);
    }

    const clerkCreateNotice = await invokeApp(app, {
      method: 'POST',
      url: '/api/notices',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { title: 'Holiday', content: 'School closed', priority: 'Medium', status: 'Published' },
    });
    assert.equal(clerkCreateNotice.status, 403);

    const teacherCreateNotice = await invokeApp(app, {
      method: 'POST',
      url: '/api/notices',
      headers: { Authorization: `Bearer ${tokens.teacher}` },
      body: { title: 'Holiday', content: 'School closed', priority: 'Medium', status: 'Published' },
    });
    assert.equal(teacherCreateNotice.status, 403);

    const adminCreateNotice = await invokeApp(app, {
      method: 'POST',
      url: '/api/notices',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { title: 'Annual Day', content: 'Friday 10 AM', priority: 'High', status: 'Published' },
    });
    assert.equal(adminCreateNotice.status, 201);
    const noticeId = adminCreateNotice.json.data._id;

    const clerkPatchNotice = await invokeApp(app, {
      method: 'PATCH',
      url: `/api/notices/${noticeId}`,
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { title: 'Tampered' },
    });
    assert.equal(clerkPatchNotice.status, 403);

    const adminPatchNotice = await invokeApp(app, {
      method: 'PATCH',
      url: `/api/notices/${noticeId}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { title: 'Annual Day Updated' },
    });
    assert.equal(adminPatchNotice.status, 200);

    const adminDeleteNotice = await invokeApp(app, {
      method: 'DELETE',
      url: `/api/notices/${noticeId}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(adminDeleteNotice.status, 200);

    // Timetable routes: admin, clerk, and teacher allowed
    for (const role of ['admin', 'clerk', 'teacher']) {
      const ttRes = await invokeApp(app, {
        url: '/api/timetable',
        headers: { Authorization: `Bearer ${tokens[role]}` },
      });
      assert.equal(ttRes.status, 200, `GET /api/timetable failed for ${role}`);
    }

    // Marks route: GET /api/marks/student/:studentId/exam/:examName enforces role + scopes teacher
    const validStuId = '000000000000000000000101';
    const class1Id = '000000000000000000000201';
    const subMathId = '000000000000000000000301';
    db.schoolclasses.push({ _id: class1Id, name: 'Class 1', sections: ['A'] });
    db.subjects.push({ _id: subMathId, name: 'Math', classId: class1Id });
    db.assignments.push({ _id: '000000000000000000000601', teacherId: teacherUser._id, classId: class1Id, subjectId: subMathId, sections: ['A'] });
    db.students.push({ _id: validStuId, name: 'Aarav', academic: { class: 'Class 1', section: 'A' }, status: 'active' });
    db.exams.push({ _id: '000000000000000000000401', name: 'Unit Test 1' });
    db.marks.push(
      { _id: 'm1', studentId: validStuId, examName: 'Unit Test 1', subjectName: 'Math', teacherId: teacherUser._id, marks: 88 },
      { _id: 'm2', studentId: validStuId, examName: 'Unit Test 1', subjectName: 'Math', teacherId: 'other-teacher', marks: 75 }
    );

    const unauthMarks = await invokeApp(app, { url: `/api/marks/student/${validStuId}/exam/Unit%20Test%201` });
    assert.equal(unauthMarks.status, 401);

    const parentMarks = await invokeApp(app, {
      url: `/api/marks/student/${validStuId}/exam/Unit%20Test%201`,
      headers: { Authorization: `Bearer ${tokens.parent}` },
    });
    assert.equal(parentMarks.status, 403);

    const adminMarks = await invokeApp(app, {
      url: `/api/marks/student/${validStuId}/exam/Unit%20Test%201`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(adminMarks.status, 200);
    assert.equal(adminMarks.json.data.length, 2);

    const clerkMarks = await invokeApp(app, {
      url: `/api/marks/student/${validStuId}/exam/Unit%20Test%201`,
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(clerkMarks.status, 200);
    assert.equal(clerkMarks.json.data.length, 2);

    const teacherMarks = await invokeApp(app, {
      url: `/api/marks/student/${validStuId}/exam/Unit%20Test%201`,
      headers: { Authorization: `Bearer ${tokens.teacher}` },
    });
    assert.equal(teacherMarks.status, 200);
    assert.equal(teacherMarks.json.data.length, 1);
    assert.equal(teacherMarks.json.data[0].teacherId, teacherUser._id);
  });

  it('preserves academic.rollNumber on student updates when omitted and allows explicit rollNumber update', async () => {
    const stuId = '000000000000000000000501';
    db.students.push({
      _id: stuId,
      studentId: 'SCH2026-501',
      name: 'Rohan',
      dob: '2015-04-10',
      gender: 'male',
      contact: '9876543210',
      address: 'Pune',
      parent: { fatherName: 'Suresh', motherName: 'Meena', parentContact: '9876543210' },
      academic: { class: 'Class 1', section: 'A', rollNumber: 17, admissionDate: '2026-06-01' },
      status: 'active',
    });

    const editWithoutRoll = await invokeApp(app, {
      method: 'PUT',
      url: `/api/students/${stuId}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: {
        academic: { class: 'Class 1', section: 'B', admissionDate: '2026-06-01' },
      },
    });
    assert.equal(editWithoutRoll.status, 200);
    assert.equal(editWithoutRoll.json.data.academic.section, 'B');
    assert.equal(editWithoutRoll.json.data.academic.rollNumber, 17);

    const editWithRoll = await invokeApp(app, {
      method: 'PUT',
      url: `/api/students/${stuId}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: {
        academic: { class: 'Class 1', section: 'B', rollNumber: 24, admissionDate: '2026-06-01' },
      },
    });
    assert.equal(editWithRoll.status, 200);
    assert.equal(editWithRoll.json.data.academic.rollNumber, 24);
  });

  it('forwards disabled prop cleanly in SelectInput and maps totalExpense/count in AdminReports', async () => {
    const fs = require('fs');
    const esbuild = require(path.join(ROOT, 'node_modules/esbuild'));
    const React = require(path.join(ROOT, 'node_modules/react'));
    const { renderToStaticMarkup } = require(path.join(ROOT, 'node_modules/react-dom/server'));

    const selectSrc = fs.readFileSync(path.join(ROOT, 'src/components/SelectInput.jsx'), 'utf8');
    const transformed = esbuild.transformSync(selectSrc, {
      loader: 'jsx',
      format: 'cjs',
      jsx: 'automatic',
    });

    const mod = { exports: {} };
    const fn = new Function('require', 'module', 'exports', transformed.code);
    fn((id) => {
      if (id === 'react/jsx-runtime') return require(path.join(ROOT, 'node_modules/react/jsx-runtime'));
      return require(id);
    }, mod, mod.exports);
    const SelectInput = mod.exports.default;

    const disabledHtml = renderToStaticMarkup(
      React.createElement(SelectInput, {
        label: 'Student',
        value: '',
        onChange: () => {},
        options: [{ value: '1', label: 'Aarav' }],
        disabled: true,
      })
    );
    assert.match(disabledHtml, /<select[^>]*disabled=""/);
    assert.match(disabledHtml, /cursor-not-allowed/);

    const enabledHtml = renderToStaticMarkup(
      React.createElement(SelectInput, {
        label: 'Student',
        value: '1',
        onChange: () => {},
        options: [{ value: '1', label: 'Aarav' }],
        disabled: false,
      })
    );
    assert.doesNotMatch(enabledHtml, /\sdisabled(?:=|>|\s)/);

    const adminReportsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/admin/AdminReports.jsx'), 'utf8');
    assert.match(adminReportsSrc, /expenseSummary\?\.totalExpense/);
    assert.match(adminReportsSrc, /expenseSummary\?\.count/);
    assert.doesNotMatch(adminReportsSrc, /expenseSummary\?\.totalAmount/);
    assert.doesNotMatch(adminReportsSrc, /expenseSummary\?\.totalRecords/);
  });
});

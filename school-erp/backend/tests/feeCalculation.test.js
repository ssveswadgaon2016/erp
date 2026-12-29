const { describe, it, beforeEach, afterEach } = require('node:test');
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
    for (const [k, v] of Object.entries(headers)) lowerHeaders[k.toLowerCase()] = v;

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

describe('Feature 1 Phase 1 — Shared Fee Calculation Engine & Read Unification', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  let db;
  let queryCounter;
  let app;
  let tokens;

  const deepClone = (v) => JSON.parse(JSON.stringify(v));

  const matches = (doc, filter = {}) => {
    if (!filter || Object.keys(filter).length === 0) return true;
    for (const [k, v] of Object.entries(filter)) {
      if (k === '$or') {
        if (!v.some((s) => matches(doc, s))) return false;
        continue;
      }
      const val = k.split('.').reduce((o, p) => (o ? o[p] : undefined), doc);
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('$in' in v && !v.$in.map(String).includes(String(val))) return false;
        if ('$nin' in v && v.$nin.map(String).includes(String(val))) return false;
        if ('$ne' in v && String(val) === String(v.$ne)) return false;
        if ('$gte' in v && !(new Date(val) >= new Date(v.$gte))) return false;
        if ('$lte' in v && !(new Date(val) <= new Date(v.$lte))) return false;
      } else if (v instanceof Date) {
        if (new Date(val).getTime() !== v.getTime()) return false;
      } else if (String(val) !== String(v)) {
        return false;
      }
    }
    return true;
  };

  const applyPopulate = (doc, specs = []) => {
    if (!doc) return null;
    const copy = deepClone(doc);
    for (const spec of specs) {
      if (spec.path === 'studentId') {
        const s = db.students.find((x) => String(x._id) === String(copy.studentId));
        copy.studentId = s ? deepClone(s) : null;
      }
    }
    return copy;
  };

  const makeChain = (col, getData) => {
    const specs = [];
    let counted = false;
    const chain = {
      select() { return chain; },
      sort() { return chain; },
      skip() { return chain; },
      limit() { return chain; },
      session() { return chain; },
      lean() { return chain; },
      populate(pathArg, selectArg) {
        specs.push({ path: pathArg, select: selectArg });
        return chain;
      },
      then(resolve, reject) {
        if (!counted) {
          counted = true;
          queryCounter[col] = (queryCounter[col] || 0) + 1;
          queryCounter.__total += 1;
        }
        Promise.resolve()
          .then(() => getData())
          .then((res) => {
            if (Array.isArray(res)) return res.map((d) => applyPopulate(d, specs));
            return applyPopulate(res, specs);
          })
          .then(resolve, reject);
      },
    };
    return chain;
  };

  const makeModel = (col) => ({
    find(filter = {}) {
      return makeChain(col, () => db[col].filter((d) => matches(d, filter)));
    },
    findOne(filter = {}) {
      return makeChain(col, () => db[col].find((d) => matches(d, filter)) || null);
    },
    findById(id) {
      return makeChain(col, () => db[col].find((d) => String(d._id) === String(id)) || null);
    },
    async countDocuments(filter = {}) {
      queryCounter[col] = (queryCounter[col] || 0) + 1;
      queryCounter.__total += 1;
      return db[col].filter((d) => matches(d, filter)).length;
    },
    async aggregate() {
      queryCounter[col] = (queryCounter[col] || 0) + 1;
      queryCounter.__total += 1;
      return [];
    },
    async create() {
      throw new Error(`Unexpected write in read-only Phase 1 calculation: ${col}.create`);
    },
    async updateOne() {
      throw new Error(`Unexpected write in read-only Phase 1 calculation: ${col}.updateOne`);
    },
  });

  const resetCounters = () => {
    queryCounter = { __total: 0 };
  };

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'feature1-phase1-secret';
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    resetCounters();

    const now = new Date();

    db = {
      schoolsettings: [{ _id: 'set-1', session: '2025-2026' }],
      users: [
        { _id: '000000000000000000000001', name: 'Admin', email: 'admin@school.in', role: 'admin', status: 'active' },
        { _id: '000000000000000000000002', name: 'Clerk', email: 'clerk@school.in', role: 'clerk', status: 'active' },
      ],
      schoolclasses: [
        { _id: 'c1', name: 'Class 1', sections: ['A', 'B'] },
        { _id: 'c2', name: 'Class 2', sections: ['A'] },
        { _id: 'c5', name: 'Class 5', sections: [] },
        { _id: 'c9', name: 'Class 9', sections: ['A'] },
      ],
      classfees: [
        { _id: 'cf-1a', classPattern: 'Class 1-A', totalAmount: 15000 },
        { _id: 'cf-1b', classPattern: 'Class 1-B', totalAmount: 18000 },
        { _id: 'cf-2', classPattern: 'Class 2', totalAmount: 20000 },
        { _id: 'cf-5', classPattern: 'Class 5', totalAmount: 12000 },
        // Prior year class fee must NOT leak into 2025-2026
        { _id: 'cf-1a-old', academicYear: '2024-2025', classPattern: 'Class 1-A', totalAmount: 9999 },
      ],
      students: [
        // Zero-payment student in sectioned Class 1-A (NO Fee doc!)
        { _id: 's1', studentId: 'SCH-001', name: 'ZeroPay 1A', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 1 }, createdAt: now },
        // Partial legacy payment in Class 1-B (no status field on payment -> successful)
        { _id: 's2', studentId: 'SCH-002', name: 'Partial 1B', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'B', rollNumber: 2 }, createdAt: now },
        // Class-level fallback in Class 2-A (no Class 2-A pattern, falls back to Class 2 = 20000), fully paid + old_dues + failed + reversed payments ignored
        { _id: 's3', studentId: 'SCH-003', name: 'Fallback 2A', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 2', section: 'A', rollNumber: 3 }, createdAt: now },
        // Unsectioned Class 5 with explicit ledger discount & late fee on Fee doc
        { _id: 's4', studentId: 'SCH-004', name: 'Unsec 5', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 5', section: '', rollNumber: 4 }, createdAt: now },
        // RTE + customFee conflict -> RTE MUST win (baseFee = 0, exempt)
        { _id: 's5', studentId: 'SCH-005', name: 'RTE Override', status: 'active', isRTE: true, customFee: 7000, customFeeReason: 'Should be ignored', academic: { class: 'Class 1', section: 'A', rollNumber: 5 }, createdAt: now },
        // Custom fee student
        { _id: 's6', studentId: 'SCH-006', name: 'Custom 1A', status: 'active', isRTE: false, customFee: 8000, customFeeReason: 'Staff child', academic: { class: 'Class 1', section: 'A', rollNumber: 6 }, createdAt: now },
        // Missing ClassFee -> unconfigured (NOT paid or exempt!)
        { _id: 's7', studentId: 'SCH-007', name: 'Unconfig 9A', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 9', section: 'A', rollNumber: 7 }, createdAt: now },
        // Inactive / TC-issued student with historical payment today
        { _id: 's8', studentId: 'SCH-008', name: 'TC Student', status: 'inactive', isRTE: false, customFee: null, tcCertificate: { downloadCount: 1 }, academic: { class: 'Class 1', section: 'A', rollNumber: 8 }, createdAt: now },
      ],
      fees: [
        // Stored Fee with stale totalAmount (10000 instead of 18000) to confirm non-mutating drift reporting
        { _id: 'f2', studentId: 's2', totalAmount: 10000, paidAmount: 6000, dueAmount: 4000, status: 'partial', updatedAt: now },
        // Unsectioned Class 5 ledger with explicit discount=2000, lateFee=500 -> expected = 12000 + 500 - 2000 = 10500
        { _id: 'f4', studentId: 's4', totalAmount: 10500, discountTotal: 2000, lateFeeTotal: 500, paidAmount: 5000, dueAmount: 5500, status: 'partial', updatedAt: now },
        // Old-year fee record must NOT mix into 2025-2026
        { _id: 'f1-old', studentId: 's1', academicYear: '2024-2025', feeCategory: 'old_dues', totalAmount: 5000, paidAmount: 0, dueAmount: 5000, status: 'unpaid', updatedAt: now },
      ],
      payments: [
        // s2: legacy payment without status -> counted (6000)
        { _id: 'p1', studentId: 's2', receiptNo: 101, amount: 6000, date: now, mode: 'cash', breakdown: { tuition: 6000 } },
        // s3: full current-year payment (20000) + failed (5000) + reversed (3000) + old_dues (4000) + prior year (2000)
        { _id: 'p2', studentId: 's3', receiptNo: 102, amount: 20000, status: 'successful', academicYear: '2025-2026', feeCategory: 'current_year', date: now, mode: 'upi' },
        { _id: 'p3', studentId: 's3', receiptNo: 103, amount: 5000, status: 'failed', academicYear: '2025-2026', date: now, mode: 'upi' },
        { _id: 'p4', studentId: 's3', receiptNo: 104, amount: 3000, status: 'reversed', academicYear: '2025-2026', date: now, mode: 'bank' },
        { _id: 'p5', studentId: 's3', receiptNo: 105, amount: 4000, status: 'successful', academicYear: '2024-2025', feeCategory: 'old_dues', date: now, mode: 'cash' },
        // s4: partial payment with reported breakdown discount/late (read separately, never rewriting historical breakdowns)
        { _id: 'p6', studentId: 's4', receiptNo: 106, amount: 5000, date: now, mode: 'bank', breakdown: { tuition: 5000, discount: 2000, late: 500 } },
        // s8: TC/inactive student historical payment made today (MUST remain visible in Analytics/Receipts & ClerkDashboard!)
        { _id: 'p7', studentId: 's8', receiptNo: 107, amount: 15000, date: now, mode: 'cash' },
      ],
      attendances: [],
      homeworks: [],
      notices: [],
      exams: [],
      studentenrollments: [],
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
      models: {},
      model: (name) => makeModel(name.toLowerCase() + 's'),
      Types: { ObjectId: { isValid: (v) => /^[a-fA-F0-9]{24}$/.test(String(v || '')) } },
    };

    const modelsByName = {
      User: { User: makeModel('users'), USER_ROLES: ['admin', 'clerk', 'teacher'], USER_STATUSES: ['active', 'inactive'] },
      Student: { Student: makeModel('students'), GENDERS: ['male', 'female', 'other'], STATUSES: ['active', 'inactive'] },
      SchoolClass: makeModel('schoolclasses'),
      ClassFee: makeModel('classfees'),
      Fee: makeModel('fees'),
      Payment: makeModel('payments'),
      SchoolSetting: makeModel('schoolsettings'),
      Attendance: makeModel('attendances'),
      Homework: { Homework: makeModel('homeworks') },
      Notice: { Notice: makeModel('notices') },
      Exam: { Exam: makeModel('exams') },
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
      admin: jwt.sign({ sub: '000000000000000000000001', role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: '000000000000000000000002', role: 'clerk' }, process.env.JWT_SECRET),
    };
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  it('computes unified rules (zero-payment, section, fallback, unsectioned, RTE>customFee, custom, unconfigured, adjustments, isolation) with zero dummy writes', async () => {
    const overviewRes = await invokeApp(app, {
      url: '/api/fees/pending-overview',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(overviewRes.status, 200);
    assert.equal(overviewRes.json.data.academicYear, '2025-2026');

    const byId = new Map(overviewRes.json.data.studentWiseDetails.map((s) => [s.studentId, s]));
    assert.equal(overviewRes.json.data.studentWiseDetails.length, 7); // 7 active students; s8 inactive excluded

    // s1: zero-payment student included virtually with exact section ClassFee (15000), old_dues excluded
    assert.equal(byId.get('SCH-001').totalFee, 15000);
    assert.equal(byId.get('SCH-001').collectedFee, 0);
    assert.equal(byId.get('SCH-001').pendingFee, 15000);
    assert.equal(byId.get('SCH-001').feeSource, 'class_section');
    assert.equal(byId.get('SCH-001').hasFeeDocument, false);
    assert.equal(byId.get('SCH-001').status, 'unpaid');

    // s2: exact Class 1-B (18000), legacy payment without status counted (6000), drift surfaced without mutating stored Fee
    assert.equal(byId.get('SCH-002').totalFee, 18000);
    assert.equal(byId.get('SCH-002').collectedFee, 6000);
    assert.equal(byId.get('SCH-002').pendingFee, 12000);
    assert.equal(byId.get('SCH-002').storedFeeDrift.obligationDelta, 8000);

    // s3: class-level fallback Class 2 (20000); failed/reversed/old_dues excluded -> paid=20000, pending=0
    assert.equal(byId.get('SCH-003').feeSource, 'class_fallback');
    assert.equal(byId.get('SCH-003').totalFee, 20000);
    assert.equal(byId.get('SCH-003').collectedFee, 20000);
    assert.equal(byId.get('SCH-003').pendingFee, 0);
    assert.equal(byId.get('SCH-003').status, 'paid');

    // s4: unsectioned Class 5 (12000) + ledger lateFee (500) - ledger discount (2000) = 10500; paid 5000; pending 5500
    assert.equal(byId.get('SCH-004').baseFee, 12000);
    assert.equal(byId.get('SCH-004').discountTotal, 2000);
    assert.equal(byId.get('SCH-004').lateFeeTotal, 500);
    assert.equal(byId.get('SCH-004').totalFee, 10500);
    assert.equal(byId.get('SCH-004').collectedFee, 5000);
    assert.equal(byId.get('SCH-004').pendingFee, 5500);
    assert.equal(byId.get('SCH-004').adjustments.paymentReportedDiscounts, 2000);
    assert.equal(byId.get('SCH-004').adjustments.paymentReportedLateFees, 500);

    // s5: RTE overrides customFee (7000) -> 0 exempt
    assert.equal(byId.get('SCH-005').totalFee, 0);
    assert.equal(byId.get('SCH-005').status, 'exempt');
    assert.equal(byId.get('SCH-005').feeSource, 'rte');

    // s6: custom fee 8000
    assert.equal(byId.get('SCH-006').totalFee, 8000);
    assert.equal(byId.get('SCH-006').pendingFee, 8000);
    assert.equal(byId.get('SCH-006').feeSource, 'custom');

    // s7: missing ClassFee -> unconfigured (NOT paid/exempt)
    assert.equal(byId.get('SCH-007').totalFee, 0);
    assert.equal(byId.get('SCH-007').status, 'unconfigured');
    assert.equal(byId.get('SCH-007').feeSource, 'unconfigured');

    // Expected totals: 15000 + 18000 + 20000 + 10500 + 0 + 8000 + 0 = 71500
    // Collected (active current-year): 0 + 6000 + 20000 + 5000 + 0 + 0 + 0 = 31000
    // Pending: 71500 - 31000 = 40500
    assert.equal(overviewRes.json.data.schoolTotals.totalFees, 71500);
    assert.equal(overviewRes.json.data.schoolTotals.collectedFees, 31000);
    assert.equal(overviewRes.json.data.schoolTotals.pendingFees, 40500);
    assert.equal(overviewRes.json.data.schoolTotals.unconfiguredCount, 1);
    assert.equal(overviewRes.json.data.schoolTotals.exemptCount, 1);

    // Cross-screen consistency: GET /api/fees, GET /api/fees/defaulters, GET /api/dashboard/stats
    const [feesRes, defaultersRes, adminDashRes] = await Promise.all([
      invokeApp(app, { url: '/api/fees', headers: { Authorization: `Bearer ${tokens.admin}` } }),
      invokeApp(app, { url: '/api/fees/defaulters', headers: { Authorization: `Bearer ${tokens.admin}` } }),
      invokeApp(app, { url: '/api/dashboard/stats', headers: { Authorization: `Bearer ${tokens.admin}` } }),
    ]);

    assert.equal(feesRes.status, 200);
    assert.equal(feesRes.json.data.length, 7);
    const feesTotalExpected = feesRes.json.data.reduce((s, r) => s + r.fee.totalAmount, 0);
    const feesTotalPaid = feesRes.json.data.reduce((s, r) => s + r.fee.paidAmount, 0);
    const feesTotalDue = feesRes.json.data.reduce((s, r) => s + r.fee.dueAmount, 0);
    assert.equal(feesTotalExpected, 71500);
    assert.equal(feesTotalPaid, 31000);
    assert.equal(feesTotalDue, 40500);

    // Defaulters includes zero-payment s1, partial s2 & s4, custom s6; excludes paid s3, exempt s5, unconfigured s7, inactive s8
    assert.equal(defaultersRes.status, 200);
    const defIds = defaultersRes.json.data.map((d) => d.studentId.studentId).sort();
    assert.deepEqual(defIds, ['SCH-001', 'SCH-002', 'SCH-004', 'SCH-006']);
    assert.equal(defaultersRes.json.data.reduce((s, d) => s + d.dueAmount, 0), 40500);

    // Admin Dashboard matches identically
    assert.equal(adminDashRes.status, 200);
    assert.equal(adminDashRes.json.data.pendingFees, 40500);
    assert.equal(adminDashRes.json.data.activeExpectedFees, 71500);
    assert.equal(adminDashRes.json.data.activeCollectedFees, 31000);
    assert.equal(adminDashRes.json.data.unconfiguredFeeStudents, 1);

    // Zero dummy records created in DB
    assert.equal(db.fees.length, 3);
    assert.equal(db.payments.length, 7);
  });

  it('preserves inactive/TC historical receipts in /api/fees/analytics & ClerkDashboard while isolating old_dues/failed/reversed', async () => {
    const [analyticsRes, clerkDashRes] = await Promise.all([
      invokeApp(app, { url: '/api/fees/analytics?academicYear=all', headers: { Authorization: `Bearer ${tokens.clerk}` } }),
      invokeApp(app, { url: '/api/dashboard/stats', headers: { Authorization: `Bearer ${tokens.clerk}` } }),
    ]);

    assert.equal(analyticsRes.status, 200);
    // Successful payments: p1(6000) + p2(20000) + p5(4000, old_dues) + p6(5000) + p7(15000, inactive TC) = 50000 (5 receipts)
    assert.equal(analyticsRes.json.data.summary.allTimeTotal, 50000);
    assert.equal(analyticsRes.json.data.summary.receiptCount, 5);
    assert.equal(analyticsRes.json.data.summary.activeCollected, 35000);
    assert.equal(analyticsRes.json.data.summary.inactiveCollected, 15000);
    assert.equal(analyticsRes.json.data.receipts.some((r) => r.studentCode === 'SCH-008' && r.isTCIssued), true);

    // Clerk Dashboard collection and receipt count come from same Payment source (1:1 parity)
    assert.equal(clerkDashRes.status, 200);
    assert.equal(clerkDashRes.json.data.todayCollection, 50000);
    assert.equal(clerkDashRes.json.data.todayReceiptsCount, 5);

    // Current-year filter excludes 2024-2025 old_dues payment p5
    const currentOnlyRes = await invokeApp(app, {
      url: '/api/fees/analytics?academicYear=2025-2026&feeCategory=current_year',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(currentOnlyRes.status, 200);
    assert.equal(currentOnlyRes.json.data.summary.allTimeTotal, 46000);
    assert.equal(currentOnlyRes.json.data.summary.receiptCount, 4);
  });

  it('fails closed (409) when SchoolSetting.session is unconfigured instead of guessing academic year', async () => {
    db.schoolsettings = [];
    const res = await invokeApp(app, {
      url: '/api/fees/pending-overview',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(res.status, 409);
    assert.match(res.json.message, /academic session/i);
  });

  it('computes read-only fee structure impact preview without mutating DB records', async () => {
    const beforeFees = deepClone(db.fees);
    const beforeClassFees = deepClone(db.classfees);

    const previewRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/fees/impact-preview',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { changeType: 'class_fee', classPattern: 'Class 1-A', totalAmount: 19000 },
    });
    assert.equal(previewRes.status, 200);
    // Only s1 (standard Class 1-A) changes; s5 (RTE) and s6 (customFee) are unaffected!
    assert.equal(previewRes.json.data.affectedCount, 1);
    assert.equal(previewRes.json.data.affectedStudents[0].studentId, 'SCH-001');
    assert.equal(previewRes.json.data.affectedStudents[0].currentExpectedFee, 15000);
    assert.equal(previewRes.json.data.affectedStudents[0].proposedExpectedFee, 19000);
    assert.equal(previewRes.json.data.affectedStudents[0].difference, 4000);
    assert.deepEqual(deepClone(db.fees), beforeFees);
    assert.deepEqual(deepClone(db.classfees), beforeClassFees);
  });

  it('processes 500 synthetic students in constant batched DB queries (zero N+1)', async () => {
    db.students = [];
    db.fees = [];
    db.payments = [];
    for (let i = 1; i <= 500; i++) {
      const sid = `stu-${i}`;
      db.students.push({
        _id: sid,
        studentId: `SCH-${String(i).padStart(4, '0')}`,
        name: `Student ${i}`,
        status: 'active',
        isRTE: i % 10 === 0,
        customFee: i % 7 === 0 ? 9000 : null,
        academic: { class: 'Class 1', section: i % 2 === 0 ? 'A' : 'B', rollNumber: i },
      });
      if (i % 3 === 0) {
        db.payments.push({ _id: `pay-${i}`, studentId: sid, amount: 5000, date: new Date(), mode: 'cash' });
      }
    }

    resetCounters();
    const res = await invokeApp(app, {
      url: '/api/fees/pending-overview',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.schoolTotals.studentCount, 500);
    // Auth middleware reads User once + 6 batched queries (SchoolSetting, Student, ClassFee, Fee, Payment, StudentEnrollment) = 7 total!
    assert.ok(queryCounter.__total <= 7, `Expected constant <= 7 queries for 500 students, got ${queryCounter.__total}: ${JSON.stringify(queryCounter)}`);
  });

  it('unifies GET /api/fees/:studentId for virtual zero-payment, invalid ID, missing student, RTE, customFee=0, unconfigured, and historical payments', async () => {
    const idZeroPay = '100000000000000000000001';
    const idCustomZero = '100000000000000000000002';
    const idRte = '100000000000000000000003';
    const idUnconfig = '100000000000000000000004';
    const idMissing = '100000000000000000000099';
    const now = new Date();

    db.students.push(
      { _id: idZeroPay, studentId: 'SCH-V1', name: 'Virtual Student', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 10 }, createdAt: now },
      { _id: idCustomZero, studentId: 'SCH-CZ', name: 'Custom Zero', status: 'active', isRTE: false, customFee: 0, customFeeReason: 'Full scholarship', academic: { class: 'Class 1', section: 'A', rollNumber: 11 }, createdAt: now },
      { _id: idRte, studentId: 'SCH-RTE1', name: 'RTE Student', status: 'active', isRTE: true, customFee: 5000, academic: { class: 'Class 1', section: 'B', rollNumber: 12 }, createdAt: now },
      { _id: idUnconfig, studentId: 'SCH-UNC1', name: 'No Fee Class', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 9', section: 'A', rollNumber: 13 }, createdAt: now }
    );
    db.payments.push(
      { _id: 'pv-failed', studentId: idZeroPay, receiptNo: 201, amount: 3000, status: 'failed', academicYear: '2025-2026', date: now, mode: 'upi' },
      { _id: 'pv-old', studentId: idZeroPay, receiptNo: 202, amount: 2500, status: 'successful', academicYear: '2024-2025', feeCategory: 'old_dues', date: now, mode: 'cash' }
    );

    const beforeFeesCount = db.fees.length;

    // Invalid ObjectId -> 400
    const badIdRes = await invokeApp(app, {
      url: '/api/fees/not-a-valid-id',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(badIdRes.status, 400);

    // Nonexistent valid ObjectId -> 404
    const missingRes = await invokeApp(app, {
      url: `/api/fees/${idMissing}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(missingRes.status, 404);

    // Zero-payment student without Fee doc -> 200 virtual fee; failed/old_dues excluded from paidAmount but preserved in paymentHistory
    const zeroPayRes = await invokeApp(app, {
      url: `/api/fees/${idZeroPay}`,
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(zeroPayRes.status, 200);
    assert.equal(zeroPayRes.json.data.fee.isVirtual, true);
    assert.equal(zeroPayRes.json.data.fee.hasFeeDocument, false);
    assert.equal(zeroPayRes.json.data.fee.feeSource, 'class_section');
    assert.equal(zeroPayRes.json.data.fee.totalAmount, 15000);
    assert.equal(zeroPayRes.json.data.fee.paidAmount, 0);
    assert.equal(zeroPayRes.json.data.fee.dueAmount, 15000);
    assert.equal(zeroPayRes.json.data.fee.status, 'unpaid');
    assert.equal(zeroPayRes.json.data.paymentHistory.length, 2);

    // customFee === 0 -> baseFee=0, feeSource='custom', status='paid'
    const customZeroRes = await invokeApp(app, {
      url: `/api/fees/${idCustomZero}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(customZeroRes.status, 200);
    assert.equal(customZeroRes.json.data.fee.feeSource, 'custom');
    assert.equal(customZeroRes.json.data.fee.baseFee, 0);
    assert.equal(customZeroRes.json.data.fee.totalAmount, 0);
    assert.equal(customZeroRes.json.data.fee.dueAmount, 0);
    assert.equal(customZeroRes.json.data.fee.status, 'paid');

    // RTE overrides customFee -> exempt
    const rteRes = await invokeApp(app, {
      url: `/api/fees/${idRte}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(rteRes.status, 200);
    assert.equal(rteRes.json.data.fee.feeSource, 'rte');
    assert.equal(rteRes.json.data.fee.totalAmount, 0);
    assert.equal(rteRes.json.data.fee.status, 'exempt');

    // Missing ClassFee -> unconfigured
    const unconfigRes = await invokeApp(app, {
      url: `/api/fees/${idUnconfig}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(unconfigRes.status, 200);
    assert.equal(unconfigRes.json.data.fee.feeSource, 'unconfigured');
    assert.equal(unconfigRes.json.data.fee.status, 'unconfigured');

    // Zero dummy Fee records created
    assert.equal(db.fees.length, beforeFeesCount);
  });

  it('hardens POST /api/fees/impact-preview validation, authorization, single ClassFee read, transfer, and overpayment previews', async () => {
    const idPartial = '200000000000000000000001';
    const idInactive = '200000000000000000000002';
    const idMissing = '200000000000000000000099';
    const now = new Date();

    db.students.push(
      { _id: idPartial, studentId: 'SCH-TP1', name: 'Partial Transfer', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'B', rollNumber: 21 }, createdAt: now },
      { _id: idInactive, studentId: 'SCH-INACT', name: 'Inactive Student', status: 'inactive', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 22 }, createdAt: now }
    );
    db.fees.push({ _id: 'f-tp1', studentId: idPartial, totalAmount: 18000, paidAmount: 6000, dueAmount: 12000, status: 'partial', updatedAt: now });
    db.payments.push({ _id: 'p-tp1', studentId: idPartial, receiptNo: 301, amount: 6000, date: now, mode: 'cash' });

    const beforeFees = deepClone(db.fees);
    const beforeStudents = deepClone(db.students);
    const beforeClassFees = deepClone(db.classfees);

    // Clerk rejected (admin-only)
    const clerkRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/fees/impact-preview',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { changeType: 'class_fee', classPattern: 'Class 1-A', totalAmount: 19000 },
    });
    assert.equal(clerkRes.status, 403);

    // Invalid payloads -> 400 / 404 (never misleading 200 or 500 CastError)
    const invalidCases = [
      [{ changeType: 'unknown' }, 400],
      [{ changeType: 'class_fee' }, 400],
      [{ changeType: 'class_fee', classPattern: 'Class 1-A' }, 400],
      [{ changeType: 'class_fee', classPattern: 'Class 1-A', totalAmount: -100 }, 400],
      [{ changeType: 'class_fee', classPattern: 'Class 1-A', totalAmount: 'not-a-number' }, 400],
      [{ changeType: 'class_fee', classPattern: 'Class 1-A', totalAmount: true }, 400],
      [{ changeType: 'class_fee_delete' }, 400],
      [{ changeType: 'student_override', studentId: 'bad-id', customFee: 5000 }, 400],
      [{ changeType: 'student_override', studentId: idPartial }, 400],
      [{ changeType: 'student_override', studentId: idPartial, customFee: -5 }, 400],
      [{ changeType: 'student_override', studentId: idPartial, customFee: '' }, 400],
      [{ changeType: 'student_override', studentId: idPartial, isRTE: 'yes' }, 400],
      [{ changeType: 'student_override', studentId: idMissing, customFee: 5000 }, 404],
      [{ changeType: 'student_override', studentId: idInactive, customFee: 5000 }, 400],
      [{ changeType: 'student_transfer', studentId: 'bad-id', targetClass: 'Class 1', targetSection: 'A' }, 400],
      [{ changeType: 'student_transfer', studentId: idPartial }, 400],
      [{ changeType: 'student_transfer', studentId: idPartial, targetClass: 'Class 99', targetSection: 'A' }, 404],
      [{ changeType: 'student_transfer', studentId: idPartial, targetClass: 'Class 1', targetSection: '' }, 400],
      [{ changeType: 'student_transfer', studentId: idPartial, targetClass: 'Class 1', targetSection: 'Z' }, 400],
      [{ changeType: 'student_transfer', studentId: idPartial, targetClass: 'Class 5', targetSection: 'A' }, 400],
    ];

    for (const [payload, expectedStatus] of invalidCases) {
      const res = await invokeApp(app, {
        method: 'POST',
        url: '/api/fees/impact-preview',
        headers: { Authorization: `Bearer ${tokens.admin}` },
        body: payload,
      });
      assert.equal(res.status, expectedStatus, `Expected ${expectedStatus} for ${JSON.stringify(payload)}, got ${res.status} (${res.text})`);
    }

    // Partially paid student transfer: Class 1-B (18000, paid 6000) -> Class 1-A (15000)
    resetCounters();
    const transferRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/fees/impact-preview',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { changeType: 'student_transfer', studentId: idPartial, targetClass: 'Class 1', targetSection: 'A' },
    });
    assert.equal(transferRes.status, 200);
    assert.equal(queryCounter.classfees, 1, `Expected single ClassFee query, got ${queryCounter.classfees}`);
    assert.equal(transferRes.json.data.affectedCount, 1);
    const tRow = transferRes.json.data.affectedStudents[0];
    assert.equal(tRow.currentExpectedFee, 18000);
    assert.equal(tRow.proposedExpectedFee, 15000);
    assert.equal(tRow.difference, -3000);
    assert.equal(tRow.paidAmountPreserved, 6000);
    assert.equal(tRow.currentPending, 12000);
    assert.equal(tRow.proposedPending, 9000);
    assert.equal(tRow.proposedOverpaidCredit, 0);

    // Valid unsectioned transfer: Class 1-B -> Class 5 (section '')
    const unsecTransferRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/fees/impact-preview',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { changeType: 'student_transfer', studentId: idPartial, targetClass: 'Class 5', targetSection: '' },
    });
    assert.equal(unsecTransferRes.status, 200);
    assert.equal(unsecTransferRes.json.data.affectedStudents[0].proposedExpectedFee, 12000);
    assert.equal(unsecTransferRes.json.data.affectedStudents[0].proposedPending, 6000);

    // Overpayment preview: partially paid student (paid 6000) overridden to customFee=4000 -> overpaidCredit=2000
    const overpayRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/fees/impact-preview',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { changeType: 'student_override', studentId: idPartial, customFee: 4000 },
    });
    assert.equal(overpayRes.status, 200);
    const oRow = overpayRes.json.data.affectedStudents[0];
    assert.equal(oRow.proposedFeeSource, 'custom');
    assert.equal(oRow.proposedExpectedFee, 4000);
    assert.equal(oRow.paidAmountPreserved, 6000);
    assert.equal(oRow.proposedPending, 0);
    assert.equal(oRow.proposedOverpaidCredit, 2000);

    // customFee=0 preview -> overpaidCredit=6000
    const zeroOverrideRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/fees/impact-preview',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { changeType: 'student_override', studentId: idPartial, customFee: 0 },
    });
    assert.equal(zeroOverrideRes.status, 200);
    assert.equal(zeroOverrideRes.json.data.affectedStudents[0].proposedExpectedFee, 0);
    assert.equal(zeroOverrideRes.json.data.affectedStudents[0].proposedOverpaidCredit, 6000);

    // Completely read-only
    assert.deepEqual(deepClone(db.fees), beforeFees);
    assert.deepEqual(deepClone(db.students), beforeStudents);
    assert.deepEqual(deepClone(db.classfees), beforeClassFees);
  });

  it('serves consistent server-side analytics summaries across period filters while retaining inactive/TC collections', async () => {
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    db.payments.push({
      _id: 'p-old-tc',
      studentId: 's8',
      receiptNo: 199,
      amount: 7500,
      date: oldDate,
      mode: 'bank',
    });

    const [allRes, todayRes] = await Promise.all([
      invokeApp(app, { url: '/api/fees/analytics?academicYear=all&period=all', headers: { Authorization: `Bearer ${tokens.admin}` } }),
      invokeApp(app, { url: '/api/fees/analytics?academicYear=all&period=today', headers: { Authorization: `Bearer ${tokens.admin}` } }),
    ]);

    assert.equal(allRes.status, 200);
    assert.equal(todayRes.status, 200);

    // Summary reflects server-computed buckets identically regardless of period table filter
    assert.equal(allRes.json.data.summary.allTimeTotal, 57500);
    assert.equal(allRes.json.data.summary.inactiveCollected, 22500); // p7(15000) + p-old-tc(7500)
    assert.equal(todayRes.json.data.summary.allTimeTotal, 57500);
    assert.equal(todayRes.json.data.summary.todayTotal, 50000);
    assert.equal(todayRes.json.data.summary.todayReceiptCount, 5);
    assert.equal(todayRes.json.data.receipts.length, 5); // 45-day-old payment filtered out of rows
    assert.equal(allRes.json.data.receipts.length, 6); // all successful incl. inactive/TC
    assert.equal(allRes.json.data.receipts.some((r) => r.id === 'p-old-tc' && r.isTCIssued), true);
  });
});

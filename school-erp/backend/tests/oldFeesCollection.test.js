const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const Module = require('node:module');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const ROOT = path.resolve(__dirname, '../..');
const deepClone = (v) => JSON.parse(JSON.stringify(v));
const getField = (doc, field) => field.split('.').reduce((o, p) => (o ? o[p] : undefined), doc);

const matches = (doc, filter = {}) => {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$or') {
      if (!v.some((s) => matches(doc, s))) return false;
      continue;
    }
    const val = getField(doc, k);
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      if ('$exists' in v && (val !== undefined) !== v.$exists) return false;
      if ('$in' in v && !v.$in.map(String).includes(String(val))) return false;
      if ('$nin' in v && v.$nin.map(String).includes(String(val))) return false;
      if ('$ne' in v && String(val) === String(v.$ne)) return false;
    } else if (v === null) {
      if (val !== null && val !== undefined) return false;
    } else if (String(val) !== String(v)) {
      return false;
    }
  }
  return true;
};

const invokeApp = (app, { method = 'GET', url = '/', headers = {}, body = undefined } = {}) =>
  new Promise((resolve, reject) => {
    const http = require('node:http');
    const socket = new PassThrough();
    socket.remoteAddress = '127.0.0.1';
    socket.encrypted = false;
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    const lh = {};
    for (const [k, v] of Object.entries(headers)) lh[k.toLowerCase()] = v;
    let raw = null;
    if (body !== undefined) {
      raw = Buffer.from(JSON.stringify(body), 'utf8');
      lh['content-type'] = 'application/json';
      lh['content-length'] = String(raw.length);
    }
    req.headers = lh;
    const res = new http.ServerResponse(req);
    const chunks = [];
    res.assignSocket(socket);
    res.write = (c) => { if (c) chunks.push(Buffer.from(c)); return true; };
    const origEnd = res.end.bind(res);
    res.end = (c, enc, cb) => {
      if (c) chunks.push(Buffer.from(c, enc));
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch {}
      resolve({ status: res.statusCode, json, text });
      return origEnd(null, enc, cb);
    };
    app.handle(req, res, (e) => { if (e) reject(e); });
    process.nextTick(() => { if (raw) req.push(raw); req.push(null); });
  });

describe('Workstream 2 — Old Fees Collection (Admin Assign, Adjust, Clerk Collect, Reports & Receipts)', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  let db;
  let app;
  let tokens;
  let seq;
  let oid;

  const allocId = () => (++oid).toString(16).padStart(24, '0');

  const applyPop = (doc, specs) => {
    if (!doc) return null;
    const copy = deepClone(doc);
    for (const s of specs) {
      if (s.path === 'studentId') copy.studentId = deepClone(db.students.find((x) => String(x._id) === String(copy.studentId)) || null);
      if (s.path === 'createdBy' || s.path === 'updatedBy') copy[s.path] = deepClone(db.users.find((x) => String(x._id) === String(copy[s.path])) || null);
    }
    return copy;
  };

  const makeChain = (getData) => {
    const specs = [];
    const chain = {
      select() { return chain; },
      sort() { return chain; },
      limit() { return chain; },
      session() { return chain; },
      lean() { return chain; },
      populate(p, s) { specs.push({ path: p, select: s }); return chain; },
      then(res, rej) {
        Promise.resolve().then(() => {
          const d = getData();
          return Array.isArray(d) ? d.map((x) => applyPop(x, specs)) : applyPop(d, specs);
        }).then(res, rej);
      },
    };
    return chain;
  };

  const mk = (col, extra = {}) => ({
    find: (f = {}) => makeChain(() => db[col].filter((d) => matches(d, f))),
    findOne: (f = {}) => makeChain(() => db[col].find((d) => matches(d, f)) || null),
    findById: (id) => makeChain(() => db[col].find((d) => String(d._id) === String(id)) || null),
    create: async (input) => {
      const isArr = Array.isArray(input);
      const out = (isArr ? input : [input]).map((raw) => {
        const d = { _id: raw._id || allocId(), ...deepClone(raw), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        db[col].push(deepClone(d));
        return d;
      });
      return isArr ? out : out[0];
    },
    updateOne: async (f, u) => {
      const idx = db[col].findIndex((d) => matches(d, f));
      if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
      if (u.$set) Object.assign(db[col][idx], deepClone(u.$set));
      if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) db[col][idx][k] = Number(db[col][idx][k] || 0) + Number(v);
      if (u.$push) {
        for (const [k, v] of Object.entries(u.$push)) {
          if (!Array.isArray(db[col][idx][k])) db[col][idx][k] = [];
          if (v && Array.isArray(v.$each)) db[col][idx][k].push(...deepClone(v.$each));
          else db[col][idx][k].push(deepClone(v));
        }
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    ...extra,
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'oldfees-secret';
    seq = 900;
    oid = 1000;
    db = {
      schoolsettings: [{ _id: 'set1', session: '2025-2026' }],
      users: [
        { _id: '000000000000000000000001', name: 'Admin', role: 'admin', status: 'active' },
        { _id: '000000000000000000000002', name: 'Clerk', role: 'clerk', status: 'active' },
        { _id: '000000000000000000000003', name: 'Teacher', role: 'teacher', status: 'active' },
      ],
      students: [
        { _id: '100000000000000000000001', studentId: 'SCH-01', name: 'Riya', surname: 'Shah', generalRegisterNumber: 'GR-1', academic: { class: 'Class 5', section: 'A', rollNumber: 3 }, status: 'active', isRTE: false },
      ],
      classfees: [
        { _id: 'cf1', academicYear: '2025-2026', classPattern: 'Class 5-A', totalAmount: 12000 },
      ],
      fees: [],
      payments: [],
      studentenrollments: [],
    };
    const feeModel = mk('fees', {
      collection: {
        indexes: async () => [
          { name: 'unique_fee_student_year_category', key: { studentId: 1, academicYear: 1, feeCategory: 1 }, unique: true },
        ],
      },
    });
    const paymentModel = mk('payments', {
      allocateReceiptNo: async () => ++seq,
      resetReceiptCounterSync: () => {},
    });
    class FakeSchema { pre() { return this; } post() { return this; } index() { return this; } set() { return this; } virtual() { return { get: () => this }; } }
    FakeSchema.Types = { ObjectId: String, Mixed: Object };
    const fakeMongoose = {
      Schema: FakeSchema,
      models: {},
      model: (n) => mk(n.toLowerCase() + 's'),
      Types: { ObjectId: { isValid: (v) => /^[a-fA-F0-9]{24}$/.test(String(v || '')) } },
      startSession: async () => ({
        withTransaction: async (fn) => {
          const snap = deepClone(db);
          try { await fn(); } catch (e) { db = snap; throw e; }
        },
        endSession: async () => {},
      }),
    };
    const models = {
      User: { User: mk('users'), USER_ROLES: ['admin', 'clerk', 'teacher'], USER_STATUSES: ['active', 'inactive'] },
      Student: { Student: mk('students'), GENDERS: ['female'], STATUSES: ['active', 'inactive'] },
      Fee: feeModel,
      Payment: paymentModel,
      ClassFee: mk('classfees'),
      SchoolClass: mk('schoolclasses'),
      SchoolSetting: mk('schoolsettings'),
      Assignment: mk('assignments'),
      Subject: mk('subjects'),
      Exam: { Exam: mk('exams') },
      Mark: mk('marks'),
      Attendance: mk('attendances'),
      Homework: { Homework: mk('homeworks') },
      Notice: { Notice: mk('notices') },
      Timetable: { Timetable: mk('timetables') },
      Expense: { Expense: mk('expenses'), EXPENSE_CATEGORIES: ['other'] },
      DocumentRecord: { DocumentRecord: mk('documentrecords'), DOCUMENT_TYPES: ['Other'], DOCUMENT_STATUSES: ['Uploaded'] },
      TCDuplicateRequest: { TCDuplicateRequest: mk('tcduplicaterequests') },
      TCPrintLog: mk('tcprintlogs'),
      ReceiptCounter: mk('receiptcounters'),
    };
    Module._load = function (req, parent) {
      if (req === 'mongoose') return fakeMongoose;
      if (parent && req.includes('/models/')) {
        const b = path.basename(req, '.js');
        if (models[b]) return models[b];
      }
      return originalLoad.apply(this, arguments);
    };
    for (const k of Object.keys(require.cache)) {
      if (k.startsWith(path.join(ROOT, 'backend', 'src'))) delete require.cache[k];
    }
    app = require('../src/app');
    tokens = {
      admin: jwt.sign({ sub: '000000000000000000000001', role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: '000000000000000000000002', role: 'clerk' }, process.env.JWT_SECRET),
      teacher: jwt.sign({ sub: '000000000000000000000003', role: 'teacher' }, process.env.JWT_SECRET),
    };
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  it('enforces RBAC, assigns previous-year dues, rejects current-year/duplicates, adjusts with audit trail, collects idempotently, and isolates reports', async () => {
    // Teacher blocked (403); Clerk cannot assign (403)
    assert.equal((await invokeApp(app, { url: '/api/old-fees', headers: { Authorization: `Bearer ${tokens.teacher}` } })).status, 403);
    assert.equal((await invokeApp(app, { method: 'POST', url: '/api/old-fees/assign', headers: { Authorization: `Bearer ${tokens.clerk}` }, body: { studentId: '100000000000000000000001', obligationAcademicYear: '2024-2025', amount: 5000 } })).status, 403);

    // Reject active or future year as old dues (400)
    assert.equal((await invokeApp(app, { method: 'POST', url: '/api/old-fees/assign', headers: { Authorization: `Bearer ${tokens.admin}` }, body: { studentId: '100000000000000000000001', obligationAcademicYear: '2025-2026', amount: 5000 } })).status, 400);

    // Admin assigns 2024-2025 old dues (5000)
    const assign = await invokeApp(app, {
      method: 'POST', url: '/api/old-fees/assign',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { studentId: '100000000000000000000001', obligationAcademicYear: '2024-2025', amount: 5000, remarks: 'Pending balance' },
    });
    assert.equal(assign.status, 201);
    const oldFeeId = assign.json.data._id;

    // Duplicate assignment rejected (409)
    assert.equal((await invokeApp(app, { method: 'POST', url: '/api/old-fees/assign', headers: { Authorization: `Bearer ${tokens.admin}` }, body: { studentId: '100000000000000000000001', obligationAcademicYear: '2024-2025', amount: 2000 } })).status, 409);

    // Clerk collects partial 2000 with Idempotency-Key (and replay returns 200 with same receiptNo)
    const pay1 = await invokeApp(app, {
      method: 'POST', url: `/api/old-fees/${oldFeeId}/collect`,
      headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': 'old-pay-idem-1' },
      body: { amount: 2000, mode: 'cash' },
    });
    assert.equal(pay1.status, 201);
    assert.equal(pay1.json.data.payment.obligationAcademicYear, '2024-2025');
    assert.equal(pay1.json.data.payment.collectionAcademicYear, '2025-2026');
    assert.equal(pay1.json.data.payment.feeCategory, 'old_dues');

    const replay = await invokeApp(app, {
      method: 'POST', url: `/api/old-fees/${oldFeeId}/collect`,
      headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': 'old-pay-idem-1' },
      body: { amount: 2000, mode: 'cash' },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.data.payment.receiptNo, pay1.json.data.payment.receiptNo);

    // Clerk cannot adjust (403); Admin adjusts 5000 -> 4500 with audit entry
    assert.equal((await invokeApp(app, { method: 'PATCH', url: `/api/old-fees/${oldFeeId}`, headers: { Authorization: `Bearer ${tokens.clerk}` }, body: { amount: 4500, reason: 'Try' } })).status, 403);
    const adj = await invokeApp(app, {
      method: 'PATCH', url: `/api/old-fees/${oldFeeId}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { amount: 4500, reason: 'Fee waiver correction', expectedVersion: 1 },
    });
    assert.equal(adj.status, 200);
    assert.equal(adj.json.data.dueAmount, 2500);
    assert.equal(adj.json.data.adjustments.length, 2);

    // Current-year payment of 3000 (keeps old vs current strictly separated!)
    const curPay = await invokeApp(app, {
      method: 'POST', url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: '100000000000000000000001', amount: 3000, mode: 'upi' },
    });
    assert.equal(curPay.status, 201);

    // Report summary verifies conservation: overall = current (3000) + old (2000) = 5000
    const rep = await invokeApp(app, { url: '/api/old-fees/reports/summary', headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(rep.status, 200);
    assert.equal(rep.json.data.oldFeesSummary.totalAssigned, 4500);
    assert.equal(rep.json.data.oldFeesSummary.totalCollected, 2000);
    assert.equal(rep.json.data.oldFeesSummary.totalRemaining, 2500);
    assert.equal(rep.json.data.collectionReport.currentYearCollected, 3000);
    assert.equal(rep.json.data.collectionReport.oldFeesCollected, 2000);
    assert.equal(rep.json.data.collectionReport.overallCollected, 5000);

    // Separate Old Fees Receipt HTML reprint
    const html = await invokeApp(app, {
      url: `/api/documents/receipt/100000000000000000000001/html?paymentId=${pay1.json.data.payment._id}`,
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(html.status, 200);
    assert.match(html.text, /Old Fees Receipt/);
    assert.match(html.text, /2024-2025 \(Old Dues; Coll\. 2025-2026\)/);
  });

  it('allows Admin-only historical old-dues settlement for inactive/TC-issued students without reactivating or permitting current-year payments', async () => {
    db.students.push({
      _id: '100000000000000000000002',
      studentId: 'SCH-02',
      name: 'Kabir',
      surname: 'Desai',
      generalRegisterNumber: 'GR-2',
      academic: { class: 'Class 8', section: 'A', rollNumber: 4 },
      status: 'inactive',
      tcCertificate: { downloadCount: 1 },
      isRTE: false,
    });

    const assign = await invokeApp(app, {
      method: 'POST', url: '/api/old-fees/assign',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { studentId: '100000000000000000000002', obligationAcademicYear: '2024-2025', amount: 4000, remarks: 'Pre-TC pending balance' },
    });
    assert.equal(assign.status, 201);
    const oldFeeId = assign.json.data._id;

    // 1. Current-year payment via POST /api/payments MUST remain blocked (400) even with spoofed flag
    const receiptBefore = seq;
    const curTry = await invokeApp(app, {
      method: 'POST', url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { studentId: '100000000000000000000002', amount: 1000, mode: 'cash', allowInactiveOldDuesSettlement: true },
    });
    assert.equal(curTry.status, 400);
    assert.equal(seq, receiptBefore);

    // 2. Old-dues payment via ordinary POST /api/payments MUST remain blocked (400)
    const ordOldTry = await invokeApp(app, {
      method: 'POST', url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { studentId: '100000000000000000000002', feeId: oldFeeId, feeCategory: 'old_dues', academicYear: '2024-2025', amount: 1000, mode: 'cash', allowInactiveOldDuesSettlement: true },
    });
    assert.equal(ordOldTry.status, 400);
    assert.equal(seq, receiptBefore);

    // 3. Clerk MUST be blocked (403) from settling inactive/TC student old dues
    const clerkTry = await invokeApp(app, {
      method: 'POST', url: `/api/old-fees/${oldFeeId}/collect`,
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { amount: 1000, mode: 'cash' },
    });
    assert.equal(clerkTry.status, 403);
    assert.equal(seq, receiptBefore);

    // 4. Non-historical old_dues ledger (same as active session) MUST be blocked (400)
    db.fees.push({
      _id: '400000000000000000000099',
      studentId: '100000000000000000000002',
      academicYear: '2025-2026',
      obligationAcademicYear: '2025-2026',
      feeCategory: 'old_dues',
      baseFee: 2000, totalAmount: 2000, paidAmount: 0, dueAmount: 2000, status: 'unpaid', version: 0,
    });
    const curYearOld = await invokeApp(app, {
      method: 'POST', url: '/api/old-fees/400000000000000000000099/collect',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { amount: 500, mode: 'cash' },
    });
    assert.equal(curYearOld.status, 400);

    // 5. Admin historical old-dues settlement SUCCEEDS (201) + audit + receipt + status untouched
    const settle = await invokeApp(app, {
      method: 'POST', url: `/api/old-fees/${oldFeeId}/collect`,
      headers: { Authorization: `Bearer ${tokens.admin}`, 'Idempotency-Key': 'inact-settle-1' },
      body: { amount: 1500, mode: 'bank', settlementReason: 'TC final clearance', isInactiveSettlement: false, settlementAudit: { authorizedRole: 'spoof' } },
    });
    assert.equal(settle.status, 201);
    const p = settle.json.data.payment;
    assert.equal(p.isInactiveSettlement, true);
    assert.equal(p.settlementAudit.studentStatusAtPayment, 'inactive');
    assert.equal(p.settlementAudit.tcDownloadCountAtPayment, 1);
    assert.equal(p.settlementAudit.authorizedVia, 'old_fees_historical_exception');
    assert.equal(p.settlementAudit.authorizedRole, 'admin');
    assert.equal(p.settlementAudit.reason, 'TC final clearance');
    assert.equal(p.snapshot.studentStatus, 'inactive');
    assert.equal(p.snapshot.isInactiveSettlement, true);

    // Idempotent replay returns identical payment & receiptNo
    const replay = await invokeApp(app, {
      method: 'POST', url: `/api/old-fees/${oldFeeId}/collect`,
      headers: { Authorization: `Bearer ${tokens.admin}`, 'Idempotency-Key': 'inact-settle-1' },
      body: { amount: 1500, mode: 'bank', settlementReason: 'TC final clearance' },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.data.payment.receiptNo, p.receiptNo);

    // Student MUST remain inactive
    const stuAfter = db.students.find((s) => s._id === '100000000000000000000002');
    assert.equal(stuAfter.status, 'inactive');

    // Accounting isolation: appears in oldFeesCollected & overallCollected, NOT currentYearCollected
    const rep = await invokeApp(app, { url: '/api/old-fees/reports/summary', headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(rep.json.data.collectionReport.oldFeesCollected, 1500);
    assert.equal(rep.json.data.collectionReport.currentYearCollected, 0);
    assert.equal(rep.json.data.collectionReport.overallCollected, 1500);

    // Receipt HTML labels Historical Settlement
    const rcpt = await invokeApp(app, {
      url: `/api/documents/receipt/100000000000000000000002/html?paymentId=${p._id}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(rcpt.status, 200);
    assert.match(rcpt.text, /Old Fees Receipt \[Historical Settlement\]/);
  });
});

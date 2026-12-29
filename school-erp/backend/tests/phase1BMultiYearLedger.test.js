const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const Module = require('node:module');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const {
  isValidAcademicYear,
  normalizeLegacyAcademicYear,
  inferAcademicYearFromDate,
  assertCanonicalAcademicYear,
} = require('../src/utils/academicYear');
const { generateFeeReceiptHtml } = require('../src/services/documentService');
const { runMigration, rollbackFromLog } = require('../scripts/migratePhase1BMultiYear');

const ROOT = path.resolve(__dirname, '../..');

const invokeApp = (app, { method = 'GET', url = '/', headers = {}, body = undefined } = {}) =>
  new Promise((resolve, reject) => {
    const http = require('node:http');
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

describe('Phase 1B — Multi-Year Ledger, Snapshots, Adjustments, Reversals & Migration', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  const deepClone = (v) => JSON.parse(JSON.stringify(v));

  let db;
  let app;
  let tokens;
  let nextSeq;
  let nextOid;

  const allocId = () => {
    nextOid += 1;
    return nextOid.toString(16).padStart(24, '0');
  };

  const getField = (doc, field) => field.split('.').reduce((o, p) => (o ? o[p] : undefined), doc);

  const matches = (doc, filter = {}) => {
    if (!filter || Object.keys(filter).length === 0) return true;
    for (const [k, v] of Object.entries(filter)) {
      if (k === '$or') {
        if (!v.some((s) => matches(doc, s))) return false;
        continue;
      }
      if (k === '$and') {
        if (!v.every((s) => matches(doc, s))) return false;
        continue;
      }
      const val = getField(doc, k);
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('$exists' in v && (val !== undefined) !== v.$exists) return false;
        if ('$in' in v && !v.$in.map(String).includes(String(val))) return false;
        if ('$nin' in v && v.$nin.map(String).includes(String(val))) return false;
        if ('$ne' in v && String(val) === String(v.$ne)) return false;
        if ('$gte' in v && !(Number(val) >= Number(v.$gte) || new Date(val) >= new Date(v.$gte))) return false;
        if ('$lte' in v && !(Number(val) <= Number(v.$lte) || new Date(val) <= new Date(v.$lte))) return false;
      } else if (v === null) {
        if (val !== null && val !== undefined) return false;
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

  const makeChain = (getData) => {
    const specs = [];
    const chain = {
      select() { return chain; },
      sort() { return chain; },
      skip() { return chain; },
      limit() { return chain; },
      session() { return chain; },
      lean() { return chain; },
      populate(p, s) { specs.push({ path: p, select: s }); return chain; },
      then(resolve, reject) {
        Promise.resolve().then(() => {
          const data = getData();
          if (Array.isArray(data)) return data.map((d) => applyPopulate(d, specs));
          return applyPopulate(data, specs);
        }).then(resolve, reject);
      },
    };
    return chain;
  };

  const makeModel = (col, extra = {}) => {
    const model = {
      find(filter = {}) {
        return makeChain(() => db[col].filter((d) => matches(d, filter)));
      },
      findOne(filter = {}) {
        return makeChain(() => db[col].find((d) => matches(d, filter)) || null);
      },
      findById(id) {
        return makeChain(() => db[col].find((d) => String(d._id) === String(id)) || null);
      },
      async exists(filter = {}) {
        const hit = db[col].find((d) => matches(d, filter));
        return hit ? { _id: hit._id } : null;
      },
      async create(input) {
        const isArr = Array.isArray(input);
        const docs = isArr ? input : [input];
        const out = [];
        for (const raw of docs) {
          const doc = {
            _id: raw._id || allocId(),
            ...deepClone(raw),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          db[col].push(deepClone(doc));
          out.push(doc);
        }
        return isArr ? out : out[0];
      },
      async updateOne(filter, update) {
        const idx = db[col].findIndex((d) => matches(d, filter));
        if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
        if (update.$set) Object.assign(db[col][idx], deepClone(update.$set));
        if (update.$inc) {
          for (const [k, v] of Object.entries(update.$inc)) {
            db[col][idx][k] = Number(db[col][idx][k] || 0) + Number(v);
          }
        }
        if (update.$push) {
          for (const [k, v] of Object.entries(update.$push)) {
            if (!Array.isArray(db[col][idx][k])) db[col][idx][k] = [];
            if (v && Array.isArray(v.$each)) db[col][idx][k].push(...deepClone(v.$each));
            else db[col][idx][k].push(deepClone(v));
          }
        }
        return { matchedCount: 1, modifiedCount: 1 };
      },
      findOneAndUpdate(filter, update, opts = {}) {
        return makeChain(() => {
          let idx = db[col].findIndex((d) => matches(d, filter));
          if (idx === -1) {
            if (!opts.upsert) return null;
            const created = { _id: allocId(), ...deepClone(filter), ...(update.$set ? deepClone(update.$set) : {}) };
            db[col].push(created);
            return created;
          }
          if (update.$set) Object.assign(db[col][idx], deepClone(update.$set));
          return deepClone(db[col][idx]);
        });
      },
      async findByIdAndDelete(id) {
        const idx = db[col].findIndex((d) => String(d._id) === String(id));
        if (idx === -1) return null;
        const [removed] = db[col].splice(idx, 1);
        return removed;
      },
      ...extra,
    };
    return model;
  };

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'phase1b-test-secret';
    nextSeq = 700;
    nextOid = 100;

    const now = new Date().toISOString();
    db = {
      schoolsettings: [{ _id: 'set-1', session: '2025-2026', schoolName: 'Phase 1B School' }],
      studentenrollments: [],
      users: [
        { _id: '000000000000000000000001', name: 'Admin', email: 'a@s.in', role: 'admin', status: 'active' },
        { _id: '000000000000000000000002', name: 'Clerk', email: 'c@s.in', role: 'clerk', status: 'active' },
      ],
      schoolclasses: [{ _id: 'c1', name: 'Class 5', sections: ['A'] }],
      classfees: [
        { _id: '300000000000000000002425', academicYear: '2024-2025', classPattern: 'Class 5-A', totalAmount: 10000, breakdown: { tuition: 10000 } },
        { _id: '300000000000000000002526', academicYear: '2025-2026', classPattern: 'Class 5-A', totalAmount: 12000, breakdown: { tuition: 12000 } },
      ],
      students: [
        {
          _id: '100000000000000000000001',
          studentId: 'SCH-P1B-01',
          name: 'Aarav',
          surname: 'Patil',
          generalRegisterNumber: 'GR-101',
          parent: { fatherName: 'Ramesh Patil' },
          academic: { class: 'Class 5', section: 'A', rollNumber: 7 },
          status: 'active',
          isRTE: false,
          customFee: null,
          createdAt: now,
        },
      ],
      fees: [
        {
          _id: '200000000000000000000001',
          studentId: '100000000000000000000001',
          academicYear: '2024-2025',
          obligationAcademicYear: '2024-2025',
          feeCategory: 'old_dues',
          baseFee: 5000,
          discountTotal: 0,
          lateFeeTotal: 0,
          overpaidCredit: 0,
          adjustments: [],
          totalAmount: 5000,
          paidAmount: 0,
          dueAmount: 5000,
          status: 'unpaid',
          version: 0,
          createdAt: now,
          updatedAt: now,
        },
      ],
      payments: [],
      documentrecords: [],
      tcduplicaterequests: [],
      tcprintlogs: [],
      marks: [],
      attendances: [],
      homeworks: [],
      notices: [],
      exams: [],
      assignments: [],
      subjects: [],
      timetables: [],
      expenses: [],
    };

    const feeModel = makeModel('fees', {
      collection: {
        async indexes() {
          return [
            { name: 'studentId_1', key: { studentId: 1 }, unique: false },
            {
              name: 'unique_fee_student_year_category',
              key: { studentId: 1, academicYear: 1, feeCategory: 1 },
              unique: true,
            },
          ];
        },
      },
    });
    const classFeeModel = makeModel('classfees', {
      collection: {
        async indexes() {
          return [
            { name: 'unique_classfee_year_pattern', key: { academicYear: 1, classPattern: 1 }, unique: true },
          ];
        },
      },
    });
    const paymentModel = makeModel('payments', {
      allocateReceiptNo: async () => ++nextSeq,
      resetReceiptCounterSync: () => {},
    });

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
      async startSession() {
        return {
          async withTransaction(fn) { await fn(); },
          async endSession() {},
        };
      },
    };

    const modelsByName = {
      User: { User: makeModel('users'), USER_ROLES: ['admin', 'clerk', 'teacher'], USER_STATUSES: ['active', 'inactive'] },
      Student: { Student: makeModel('students'), GENDERS: ['male', 'female', 'other'], STATUSES: ['active', 'inactive'] },
      SchoolClass: makeModel('schoolclasses'),
      ClassFee: classFeeModel,
      Fee: feeModel,
      Payment: paymentModel,
      SchoolSetting: makeModel('schoolsettings'),
      Assignment: makeModel('assignments'),
      Subject: makeModel('subjects'),
      DocumentRecord: { DocumentRecord: makeModel('documentrecords'), DOCUMENT_TYPES: ['Other'], DOCUMENT_STATUSES: ['Uploaded'] },
      TCDuplicateRequest: { TCDuplicateRequest: makeModel('tcduplicaterequests') },
      TCPrintLog: makeModel('tcprintlogs'),
      Mark: makeModel('marks'),
      Attendance: makeModel('attendances'),
      Homework: { Homework: makeModel('homeworks') },
      Notice: { Notice: makeModel('notices') },
      Exam: { Exam: makeModel('exams') },
      Timetable: { Timetable: makeModel('timetables') },
      Expense: { Expense: makeModel('expenses'), EXPENSE_CATEGORIES: ['other'] },
      ReceiptCounter: makeModel('receiptcounters'),
      FinancialAccount: { FinancialAccount: makeModel('financialaccounts') },
      LedgerEntry: { LedgerEntry: makeModel('ledgerentries') },
    };

    Module._load = function (request, parent, isMain) {
      if (request === 'mongoose') return fakeMongoose;
      if (parent && request.includes('/models/')) {
        const base = path.basename(request, '.js');
        if (modelsByName[base]) return modelsByName[base];
      }
      return originalLoad.apply(this, arguments);
    };

    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(path.join(ROOT, 'backend', 'src'))) delete require.cache[key];
    }

    app = require('../src/app');
    tokens = {
      admin: jwt.sign({ sub: '000000000000000000000001', role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: '000000000000000000000002', role: 'clerk' }, process.env.JWT_SECRET),
    };
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  it('validates canonical YYYY-YYYY academic years, normalizes legacy short forms, and rejects ambiguous session inference', () => {
    assert.equal(isValidAcademicYear('2025-2026'), true);
    assert.equal(isValidAcademicYear('2025-2027'), false);
    assert.equal(isValidAcademicYear('2025-26'), false);
    assert.equal(normalizeLegacyAcademicYear('2025-26'), '2025-2026');
    assert.equal(normalizeLegacyAcademicYear('2025-28'), null);
    assert.throws(() => assertCanonicalAcademicYear('2025-26'));
    assert.equal(inferAcademicYearFromDate('2025-05-10T00:00:00Z', 6), '2024-2025');
    assert.equal(inferAcademicYearFromDate('2025-06-01T00:00:00Z', 6), '2025-2026');
    assert.throws(() => inferAcademicYearFromDate('2025-06-01T00:00:00Z', null));
  });

  it('keeps old_dues collected in 2025-2026 isolated from 2025-2026 current-year pending and satisfies Overall = Current + Old', async () => {
    // Pay 2000 against 2024-2025 old_dues while active session is 2025-2026
    const oldPayRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: {
        studentId: '100000000000000000000001',
        feeId: '200000000000000000000001',
        feeCategory: 'old_dues',
        academicYear: '2024-2025',
        amount: 2000,
        mode: 'cash',
      },
    });
    assert.equal(oldPayRes.status, 201);
    assert.equal(oldPayRes.json.data.payment.obligationAcademicYear, '2024-2025');
    assert.equal(oldPayRes.json.data.payment.collectionAcademicYear, '2025-2026');
    assert.equal(oldPayRes.json.data.payment.feeCategory, 'old_dues');
    assert.equal(oldPayRes.json.data.fee.dueAmount, 3000);
    assert.equal(oldPayRes.json.data.payment.snapshot.className, 'Class 5');
    assert.equal(oldPayRes.json.data.payment.snapshot.obligationAcademicYear, '2024-2025');

    // Current-year pending must STILL be 12000 (Class 5-A 2025-2026 ClassFee), completely untouched!
    const overviewRes = await invokeApp(app, {
      url: '/api/fees/pending-overview',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(overviewRes.status, 200);
    assert.equal(overviewRes.json.data.schoolTotals.totalFees, 12000);
    assert.equal(overviewRes.json.data.schoolTotals.collectedFees, 0);
    assert.equal(overviewRes.json.data.schoolTotals.pendingFees, 12000);

    // Record 4000 current-year payment for 2025-2026 (coexists with 2024-2025 old_dues!)
    const curPayRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: {
        studentId: '100000000000000000000001',
        amount: 4000,
        mode: 'upi',
      },
    });
    assert.equal(curPayRes.status, 201);
    assert.equal(db.fees.length, 2, 'Student holds two independent Fee ledgers');

    const analyticsRes = await invokeApp(app, {
      url: '/api/fees/analytics?academicYear=2025-2026&yearAxis=collection',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(analyticsRes.status, 200);
    const s = analyticsRes.json.data.summary;
    assert.equal(s.currentYearCollected, 4000);
    assert.equal(s.oldFeesCollected, 2000);
    assert.equal(s.overallCollected, 6000);
    assert.equal(s.overallCollected, s.currentYearCollected + s.oldFeesCollected);

    // Receipt HTML for old_dues resolves exact old_dues Fee and preserves snapshot after promotion!
    db.students[0].academic = { class: 'Class 6', section: 'B', rollNumber: 99 };
    const receiptRes = await invokeApp(app, {
      url: `/api/documents/receipt/100000000000000000000001/html?paymentId=${oldPayRes.json.data.payment._id}`,
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(receiptRes.status, 200);
    assert.match(receiptRes.text, /Old Fees Receipt/);
    assert.match(receiptRes.text, /2024-2025 \(Old Dues; Coll\. 2025-2026\)/);
    assert.match(receiptRes.text, />Class 5</);
    assert.doesNotMatch(receiptRes.text, />Class 6</);
  });

  it('applies Admin discount and late fee as auditable Fee.adjustments[] without double-counting, and reverses cleanly', async () => {
    // Admin records 11500 net cash = 12000 base + 500 late fee - 1000 discount
    const payRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: {
        studentId: '100000000000000000000001',
        amount: 11500,
        mode: 'bank',
        breakdown: { tuition: 12000, late: 500, discount: 1000, discountReason: 'Sibling', lateReason: 'Late 1m' },
      },
    });
    assert.equal(payRes.status, 201);
    const fee = payRes.json.data.fee;
    assert.equal(fee.baseFee, 12000);
    assert.equal(fee.lateFeeTotal, 500);
    assert.equal(fee.discountTotal, 1000);
    assert.equal(fee.totalAmount, 11500);
    assert.equal(fee.paidAmount, 11500);
    assert.equal(fee.dueAmount, 0);
    assert.equal(fee.adjustments.length, 2);

    // Clerk CANNOT reverse payment
    const clerkRev = await invokeApp(app, {
      method: 'POST',
      url: `/api/payments/${payRes.json.data.payment._id}/reverse`,
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { reason: 'Unauthorized attempt' },
    });
    assert.equal(clerkRev.status, 403);

    // Admin reverses payment — preserves original payment & ReceiptCounter, appends offsetting adjustments!
    const revRes = await invokeApp(app, {
      method: 'POST',
      url: `/api/payments/${payRes.json.data.payment._id}/reverse`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { reason: 'Bank bounce' },
    });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.json.data.payment.status, 'reversed');
    assert.equal(revRes.json.data.payment.amount, 11500);
    assert.equal(revRes.json.data.fee.discountTotal, 0);
    assert.equal(revRes.json.data.fee.lateFeeTotal, 0);
    assert.equal(revRes.json.data.fee.totalAmount, 12000);
    assert.equal(revRes.json.data.fee.paidAmount, 0);
    assert.equal(revRes.json.data.fee.dueAmount, 12000);
    assert.equal(revRes.json.data.fee.adjustments.length, 4);

    // Double reversal rejected with 409
    const dupRev = await invokeApp(app, {
      method: 'POST',
      url: `/api/payments/${payRes.json.data.payment._id}/reverse`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { reason: 'Retry' },
    });
    assert.equal(dupRev.status, 409);

    // Reprinted reversed receipt is explicitly watermarked REVERSED
    const html = generateFeeReceiptHtml(db.students[0], revRes.json.data.payment, revRes.json.data.fee);
    assert.match(html, /\[REVERSED\]/);
    assert.match(html, /BANK \(REVERSED\)/);
  });

  it('scopes ClassFee strictly by academicYear and protects referenced sessions from deletion', async () => {
    const res24 = await invokeApp(app, {
      url: '/api/class-fees/Class%205-A?academicYear=2024-2025',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(res24.status, 200);
    assert.equal(res24.json.data.totalAmount, 10000);

    const res25 = await invokeApp(app, {
      url: '/api/class-fees/Class%205-A?academicYear=2025-2026',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(res25.status, 200);
    assert.equal(res25.json.data.totalAmount, 12000);

    // Deleting ClassFee referenced by 2024-2025 current_year Fee ledger is blocked with 409
    db.fees.push({
      _id: '200000000000000000002425',
      studentId: '100000000000000000000002',
      academicYear: '2024-2025',
      feeCategory: 'current_year',
      totalAmount: 10000,
      paidAmount: 10000,
      dueAmount: 0,
      status: 'paid',
    });
    const delRes = await invokeApp(app, {
      method: 'DELETE',
      url: '/api/class-fees/300000000000000000002425',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(delRes.status, 409);
  });

  it('quarantines ambiguous legacy records, supports interrupted restart idempotency, and rolls back cleanly', async () => {
    // Minimal in-memory raw MongoDB db mock
    const cols = {
      students: [
        { _id: 's1', studentId: 'S1', name: 'Ok', status: 'active', isRTE: false },
        { _id: 's2', studentId: 'S2', name: 'Rte', status: 'active', isRTE: true },
        { _id: 's3', studentId: 'S3', name: 'Bad', status: 'unknown' },
      ],
      classfees: [
        { _id: 'cf1', classPattern: 'Class 1-A', totalAmount: 10000 },
      ],
      fees: [
        { _id: 'f1', studentId: 's1', totalAmount: 10000, paidAmount: 5000, dueAmount: 5000, createdAt: new Date('2025-07-01') },
        { _id: 'f2', studentId: 's2', totalAmount: 10000, paidAmount: 2000, dueAmount: 8000, createdAt: new Date('2025-07-01') },
      ],
      payments: [
        { _id: 'p1', studentId: 's1', receiptNo: 1, amount: 4000, date: new Date('2025-07-10'), mode: 'cash', breakdown: { discount: 500 } }, // drift + discount review!
        { _id: 'p2', studentId: 's3', receiptNo: 2, amount: 1000, date: new Date('2025-07-11'), mode: 'cash' }, // orphan!
      ],
      exams: [
        { _id: 'e1', name: 'UT1', academicYear: '2025-26' },
      ],
      receiptcounters: [{ _id: 'receiptNo', seq: 2 }],
    };

    const rawMatches = (doc, filter = {}) => {
      if (!filter || Object.keys(filter).length === 0) return true;
      for (const [k, v] of Object.entries(filter)) {
        if (k === '$and') {
          if (!v.every((s) => rawMatches(doc, s))) return false;
          continue;
        }
        if (k === '$or') {
          if (!v.some((s) => rawMatches(doc, s))) return false;
          continue;
        }
        const val = k.split('.').reduce((o, p) => (o ? o[p] : undefined), doc);
        if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
          if ('$exists' in v && (val !== undefined) !== v.$exists) return false;
          if ('$size' in v && (!Array.isArray(val) || val.length !== v.$size)) return false;
        } else if (v === null) {
          if (val !== null && val !== undefined) return false;
        } else if (v instanceof Date) {
          if (!val || new Date(val).getTime() !== v.getTime()) return false;
        } else if (String(val) !== String(v)) {
          return false;
        }
      }
      return true;
    };

    const fakeRawDb = {
      databaseName: 'school_erp_staging_mock',
      collection: (name) => {
        if (!cols[name]) cols[name] = [];
        return {
          countDocuments: async () => cols[name].length,
          find: () => ({ toArray: async () => deepClone(cols[name]) }),
          findOne: async (q) => deepClone(cols[name].find((d) => rawMatches(d, q)) || null),
          insertOne: async (doc) => {
            if (name === 'migration_locks' && cols[name].some((d) => d._id === doc._id)) {
              const e = new Error('dup key');
              e.code = 11000;
              throw e;
            }
            cols[name].push(deepClone(doc));
            return { insertedId: doc._id };
          },
          findOneAndUpdate: async (q, u) => {
            const idx = cols[name].findIndex((d) => rawMatches(d, q));
            if (idx === -1) return null;
            if (u.$set) Object.assign(cols[name][idx], deepClone(u.$set));
            return deepClone(cols[name][idx]);
          },
          updateOne: async (q, u) => {
            const idx = cols[name].findIndex((d) => rawMatches(d, q));
            if (idx === -1) return { matchedCount: 0 };
            if (u.$set) Object.assign(cols[name][idx], deepClone(u.$set));
            if (u.$unset) {
              for (const k of Object.keys(u.$unset)) delete cols[name][idx][k];
            }
            return { matchedCount: 1 };
          },
          deleteOne: async (q) => {
            const idx = cols[name].findIndex((d) => rawMatches(d, q));
            if (idx === -1) return { deletedCount: 0 };
            cols[name].splice(idx, 1);
            return { deletedCount: 1 };
          },
        };
      },
    };

    const os = require('node:os');
    const fs = require('node:fs');
    const tmpBackup = path.join(os.tmpdir(), `p1b_backup_${Date.now()}.jsonl`);

    // 1. Without explicit flags -> quarantines ClassFee year and session dates (never guesses!)
    const dryReport = await runMigration(fakeRawDb, { execute: false });
    assert.ok(dryReport.quarantinedSummary.AMBIGUOUS_CLASSFEE_YEAR >= 1);
    assert.ok(dryReport.quarantinedSummary.AMBIGUOUS_SESSION_DATE >= 1);
    assert.ok(dryReport.quarantinedSummary.MISSING_FEE_OBLIGATION_YEAR >= 1);
    assert.ok(dryReport.quarantinedSummary.HISTORICAL_DISCOUNT_REVIEW >= 1);
    assert.ok(dryReport.quarantinedSummary.INVALID_STUDENT_STATUS >= 1);

    // 2. Interrupted run (--limit 2) followed by full restart -> idempotent, zero deltas!
    const part1 = await runMigration(fakeRawDb, {
      execute: true,
      sessionStartMonth: 6,
      classFeeYear: '2025-2026',
      limit: 2,
      backupLogPath: tmpBackup,
    });
    assert.equal(part1.stats.limitReached, true);

    const part2 = await runMigration(fakeRawDb, {
      execute: true,
      sessionStartMonth: 6,
      classFeeYear: '2025-2026',
      backupLogPath: tmpBackup,
    });
    assert.equal(part2.deltas.allPaymentsAmount, 0);
    assert.equal(part2.deltas.feePaidAmount, 0);
    assert.equal(part2.deltas.payments, 0);
    assert.equal(part2.deltas.fees, 0);
    assert.ok(part2.quarantinedSummary.PAID_SYNC_DRIFT >= 1);
    assert.ok(part2.quarantinedSummary.RTE_WITH_PAYMENT >= 1);
    assert.ok(part2.quarantinedSummary.AMBIGUOUS_OBLIGATION_YEAR >= 1);
    assert.equal(cols.exams[0].academicYear, '2025-2026');

    // 3. Third run -> 0 modified docs (100% idempotent!)
    const rerun = await runMigration(fakeRawDb, {
      execute: true,
      sessionStartMonth: 6,
      classFeeYear: '2025-2026',
    });
    assert.equal(
      rerun.stats.modified.classfees + rerun.stats.modified.fees + rerun.stats.modified.payments + rerun.stats.modified.exams,
      0
    );

    // 4. Rollback from backup log restores exact pre-migration state
    const rb = await rollbackFromLog(fakeRawDb, tmpBackup);
    assert.ok(rb.restored > 0);
    assert.equal(cols.classfees[0].academicYear, undefined);
    assert.equal(cols.exams[0].academicYear, '2025-26');
    assert.equal(cols.fees[0].academicYear, undefined);
    if (fs.existsSync(tmpBackup)) fs.unlinkSync(tmpBackup);
  });
});

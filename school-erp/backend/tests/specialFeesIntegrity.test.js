const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const Module = require('node:module');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const ROOT = path.resolve(__dirname, '../..');
const deepClone = (v) => JSON.parse(JSON.stringify(v));
const getField = (doc, f) => f.split('.').reduce((o, p) => (o ? o[p] : undefined), doc);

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
      if ('$gte' in v && !(Number(val) >= Number(v.$gte))) return false;
      if ('$in' in v && !v.$in.map(String).includes(String(val))) return false;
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
      if (c) chunks.push(Buffer.from(c));
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch {}
      resolve({ status: res.statusCode, json, text });
      return origEnd(null, enc, cb);
    };
    app.handle(req, res, (e) => { if (e) reject(e); });
    process.nextTick(() => { if (raw) req.push(raw); req.push(null); });
  });

describe('Special Fees & Discounts — Financial Integrity, Security, Audit & Ledger Sync', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  let db;
  let app;
  let tokens;
  let oid;
  let seq;

  const allocId = () => (++oid).toString(16).padStart(24, '0');

  const wrapStudentDoc = (raw) => {
    if (!raw) return null;
    const doc = deepClone(raw);
    doc.toObject = function () { return deepClone({ ...this, save: undefined, toObject: undefined }); };
    doc.save = async function () {
      const idx = db.students.findIndex((s) => String(s._id) === String(this._id));
      const plain = deepClone({ ...this, save: undefined, toObject: undefined, updatedAt: new Date().toISOString() });
      if (idx !== -1) db.students[idx] = plain;
      this.updatedAt = plain.updatedAt;
      return this;
    };
    return doc;
  };

  const makeChain = (getData, { col = '', wrapDoc = false } = {}) => {
    let popStudent = false;
    const chain = {
      select() { return chain; },
      sort() { return chain; },
      limit() { return chain; },
      skip() { return chain; },
      session() { return chain; },
      lean() { wrapDoc = false; return chain; },
      populate(p) { if (p === 'studentId') popStudent = true; return chain; },
      then(res, rej) {
        Promise.resolve().then(() => {
          const d = getData();
          if (Array.isArray(d)) {
            return d.map((item) => {
              const copy = deepClone(item);
              if (popStudent && copy.studentId) {
                copy.studentId = deepClone(db.students.find((s) => String(s._id) === String(copy.studentId)) || null);
              }
              return copy;
            });
          }
          if (!d) return null;
          if (wrapDoc && col === 'students') return wrapStudentDoc(d);
          const copy = deepClone(d);
          if (popStudent && copy.studentId) {
            copy.studentId = deepClone(db.students.find((s) => String(s._id) === String(copy.studentId)) || null);
          }
          return copy;
        }).then(res, rej);
      },
    };
    return chain;
  };

  const mk = (col, extra = {}) => ({
    find: (f = {}) => makeChain(() => db[col].filter((d) => matches(d, f)), { col }),
    findOne: (f = {}) => makeChain(() => db[col].find((d) => matches(d, f)) || null, { col, wrapDoc: col === 'students' }),
    findById: (id) => makeChain(() => db[col].find((d) => String(d._id) === String(id)) || null, { col, wrapDoc: col === 'students' }),
    countDocuments: async (f = {}) => db[col].filter((d) => matches(d, f)).length,
    aggregate: async () => [],
    create: async (input) => {
      const isArr = Array.isArray(input);
      const out = (isArr ? input : [input]).map((raw) => {
        const doc = { _id: raw._id || allocId(), ...deepClone(raw), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        db[col].push(deepClone(doc));
        return doc;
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
    findByIdAndUpdate: (id, u) => makeChain(() => {
      const idx = db[col].findIndex((d) => String(d._id) === String(id));
      if (idx === -1) return null;
      Object.assign(db[col][idx], deepClone(u), { updatedAt: new Date().toISOString() });
      return db[col][idx];
    }, { col, wrapDoc: col === 'students' }),
    ...extra,
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'sf-secret';
    oid = 7000;
    seq = 100;
    const now = new Date('2025-07-01T10:00:00Z').toISOString();
    db = {
      schoolsettings: [{ _id: 'set1', session: '2025-2026' }],
      users: [
        { _id: '000000000000000000000001', name: 'Admin SF', email: 'a@t.local', role: 'admin', status: 'active' },
        { _id: '000000000000000000000002', name: 'Clerk SF', email: 'c@t.local', role: 'clerk', status: 'active' },
        { _id: '000000000000000000000003', name: 'Teacher SF', email: 't@t.local', role: 'teacher', status: 'active' },
      ],
      classfees: [
        { _id: 'cf1', academicYear: '2025-2026', classPattern: 'Class 5-A', totalAmount: 30000 },
      ],
      students: [
        {
          _id: '100000000000000000000001', studentId: 'SCH-SF1', name: 'Aarav', surname: 'Patel',
          status: 'active', isRTE: false, customFee: null, customFeeReason: '',
          parent: { fatherName: 'Raj', motherName: 'Meera', parentContact: '9999999999' },
          academic: { class: 'Class 5', section: 'A', rollNumber: 1, admissionDate: now },
          createdAt: now, updatedAt: now,
        },
        {
          _id: '100000000000000000000002', studentId: 'SCH-SF2', name: 'Diya', surname: 'RTE',
          status: 'active', isRTE: true, customFee: null, customFeeReason: '',
          parent: { fatherName: 'Dev', motherName: 'Anu', parentContact: '9999999998' },
          academic: { class: 'Class 5', section: 'A', rollNumber: 2, admissionDate: now },
          createdAt: now, updatedAt: now,
        },
      ],
      fees: [],
      payments: [],
      assignments: [],
      schoolclasses: [],
      attendances: [],
      expenses: [],
      notices: [],
      exams: [],
      homeworks: [],
      marks: [],
      documentrecords: [],
      tcprintlogs: [],
      tcduplicaterequests: [],
      receiptcounters: [],
      subjects: [],
      timetables: [],
    };

    const mongoose = require('mongoose');
    for (const k of Object.keys(mongoose.models)) delete mongoose.models[k];
    if (mongoose.modelSchemas) {
      for (const k of Object.keys(mongoose.modelSchemas)) delete mongoose.modelSchemas[k];
    }
    mongoose.startSession = async () => ({
      withTransaction: async (fn) => {
        const snap = deepClone(db);
        try { await fn(); } catch (e) { db = snap; throw e; }
      },
      endSession: async () => {},
    });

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

    const map = {
      [path.join(ROOT, 'backend/src/models/User.js')]: { User: mk('users') },
      [path.join(ROOT, 'backend/src/models/Student.js')]: { Student: mk('students'), GENDERS: ['male', 'female', 'other'], STATUSES: ['active', 'inactive'] },
      [path.join(ROOT, 'backend/src/models/Fee.js')]: feeModel,
      [path.join(ROOT, 'backend/src/models/Payment.js')]: paymentModel,
      [path.join(ROOT, 'backend/src/models/ClassFee.js')]: mk('classfees'),
      [path.join(ROOT, 'backend/src/models/SchoolSetting.js')]: mk('schoolsettings'),
      [path.join(ROOT, 'backend/src/models/Assignment.js')]: mk('assignments'),
      [path.join(ROOT, 'backend/src/models/SchoolClass.js')]: mk('schoolclasses'),
      [path.join(ROOT, 'backend/src/models/Attendance.js')]: mk('attendances'),
      [path.join(ROOT, 'backend/src/models/Expense.js')]: { Expense: mk('expenses'), EXPENSE_CATEGORIES: ['other'] },
      [path.join(ROOT, 'backend/src/models/Notice.js')]: { Notice: mk('notices') },
      [path.join(ROOT, 'backend/src/models/Exam.js')]: { Exam: mk('exams') },
      [path.join(ROOT, 'backend/src/models/Homework.js')]: { Homework: mk('homeworks') },
      [path.join(ROOT, 'backend/src/models/Mark.js')]: mk('marks'),
      [path.join(ROOT, 'backend/src/models/DocumentRecord.js')]: { DocumentRecord: mk('documentrecords'), DOCUMENT_TYPES: ['Other'], DOCUMENT_STATUSES: ['Uploaded'] },
      [path.join(ROOT, 'backend/src/models/TCPrintLog.js')]: mk('tcprintlogs'),
      [path.join(ROOT, 'backend/src/models/TCDuplicateRequest.js')]: { TCDuplicateRequest: mk('tcduplicaterequests') },
      [path.join(ROOT, 'backend/src/models/Subject.js')]: mk('subjects'),
      [path.join(ROOT, 'backend/src/models/Timetable.js')]: { Timetable: mk('timetables') },
    };

    Module._load = function (reqPath, parent, isMain) {
      if (parent?.filename && reqPath.startsWith('.')) {
        const res = path.resolve(path.dirname(parent.filename), reqPath);
        const key = map[res] ? res : map[`${res}.js`] ? `${res}.js` : null;
        if (key) return map[key];
      }
      return originalLoad.call(this, reqPath, parent, isMain);
    };

    for (const k of Object.keys(require.cache)) {
      if (k.includes('/backend/src/')) delete require.cache[k];
    }
    app = require('../src/app');
    tokens = {
      admin: jwt.sign({ sub: '000000000000000000000001', role: 'admin' }, 'sf-secret'),
      clerk: jwt.sign({ sub: '000000000000000000000002', role: 'clerk' }, 'sf-secret'),
      teacher: jwt.sign({ sub: '000000000000000000000003', role: 'teacher' }, 'sf-secret'),
    };
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  it('enforces RBAC (SF-03) and strict validation + mandatory reason + concurrency control (SF-02)', async () => {
    const sid = '100000000000000000000001';

    // Clerk & Teacher blocked on /special-fee
    assert.equal((await invokeApp(app, { method: 'PUT', url: `/api/students/${sid}/special-fee`, headers: { Authorization: `Bearer ${tokens.clerk}` }, body: { customFee: 10000, customFeeReason: 'Bypass' } })).status, 403);
    assert.equal((await invokeApp(app, { method: 'PUT', url: `/api/students/${sid}/special-fee`, headers: { Authorization: `Bearer ${tokens.teacher}` }, body: { customFee: 10000, customFeeReason: 'Bypass' } })).status, 403);

    // SF-03: Clerk cannot toggle isRTE on existing student via PUT /api/students/:id
    assert.equal((await invokeApp(app, { method: 'PUT', url: `/api/students/${sid}`, headers: { Authorization: `Bearer ${tokens.clerk}` }, body: { isRTE: true } })).status, 403);
    assert.equal(db.students[0].isRTE, false);

    // Clerk passing customFee via PUT /api/students/:id is silently ignored
    await invokeApp(app, { method: 'PUT', url: `/api/students/${sid}`, headers: { Authorization: `Bearer ${tokens.clerk}` }, body: { customFee: 1, contact: '9888888888' } });
    assert.equal(db.students[0].customFee, null);

    // Reject fractional, negative, whitespace, boolean, array, missing reason
    for (const badBody of [
      { customFee: 25000.5, customFeeReason: 'Decimal' },
      { customFee: -100, customFeeReason: 'Negative' },
      { customFee: '   ', customFeeReason: 'Whitespace' },
      { customFee: true, customFeeReason: 'Boolean' },
      { customFee: [], customFeeReason: 'Array' },
      { customFee: 25000, customFeeReason: '' },
      { customFee: 25000, customFeeReason: '   ' },
    ]) {
      const r = await invokeApp(app, {
        method: 'PUT', url: `/api/students/${sid}/special-fee`,
        headers: { Authorization: `Bearer ${tokens.admin}` },
        body: badBody,
      });
      assert.equal(r.status, 400, `Expected 400 for ${JSON.stringify(badBody)}, got ${r.status}`);
    }

    // Optimistic concurrency: stale expectedCustomFee rejected (409)
    assert.equal((await invokeApp(app, {
      method: 'PUT', url: `/api/students/${sid}/special-fee`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { customFee: 25000, customFeeReason: 'Staff', expectedCustomFee: 20000 },
    })).status, 409);
  });

  it('keeps Scenarios A, B, C, F, G, J and NET legacy discounts consistent across reads, writes, receipts, and dashboard', async () => {
    const sid = '100000000000000000000001';
    const rteId = '100000000000000000000002';

    // Scenario J: Add an old_dues ledger — must stay untouched across all customFee changes
    db.fees.push({
      _id: '500000000000000000000099', studentId: sid, academicYear: '2024-2025',
      obligationAcademicYear: '2024-2025', feeCategory: 'old_dues',
      baseFee: 4000, totalAmount: 4000, paidAmount: 0, dueAmount: 4000, status: 'unpaid', version: 0,
    });

    // Scenario B (Exact user example): Pay 10,000 against standard 30,000 first
    const p1 = await invokeApp(app, {
      method: 'POST', url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: sid, amount: 10000, mode: 'cash', breakdown: { tuition: 10000 } },
    });
    assert.equal(p1.status, 201);
    const curFee = db.fees.find((f) => f.feeCategory === 'current_year');
    assert.equal(curFee.totalAmount, 30000);
    assert.equal(curFee.dueAmount, 20000);

    // Admin assigns customFee = 25,000 with reason -> syncs current-year Fee atomically (25k / 10k / 15k)
    const sf1 = await invokeApp(app, {
      method: 'PUT', url: `/api/students/${sid}/special-fee`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { customFee: 25000, customFeeReason: 'Staff child discount' },
    });
    assert.equal(sf1.status, 200);
    assert.equal(sf1.json.data.syncedFee.newFeeTotal, 25000);
    assert.equal(sf1.json.data.syncedFee.dueAmount, 15000);
    assert.equal(sf1.json.data.customFeeAuditHistory.length, 1);
    assert.equal(sf1.json.data.customFeeAuditHistory[0].action, 'assigned');

    // Old dues untouched!
    assert.equal(db.fees.find((f) => f.feeCategory === 'old_dues').totalAmount, 4000);

    // ALL read endpoints agree: expected=25000, paid=10000, pending=15000
    const single = await invokeApp(app, { url: `/api/fees/${sid}`, headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(single.json.data.fee.totalAmount, 25000);
    assert.equal(single.json.data.fee.paidAmount, 10000);
    assert.equal(single.json.data.fee.dueAmount, 15000);

    const overview = await invokeApp(app, { url: '/api/fees/pending-overview', headers: { Authorization: `Bearer ${tokens.admin}` } });
    const row = overview.json.data.studentWiseDetails.find((r) => String(r.id) === sid);
    assert.equal(row.totalFee, 25000);
    assert.equal(row.collectedFee, 10000);
    assert.equal(row.pendingFee, 15000);

    const def = await invokeApp(app, { url: '/api/fees/defaulters', headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(def.json.data[0].dueAmount, 15000);

    const stats = await invokeApp(app, { url: '/api/dashboard/stats', headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(stats.json.data.pendingFees, 15000);

    // Overpayment beyond ₹15,000 blocked (400)
    assert.equal((await invokeApp(app, {
      method: 'POST', url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: sid, amount: 16000, mode: 'cash' },
    })).status, 400);

    // SF-01: Even if legacy Fee doc was STALE (30k/10k/20k), write MUST reject ₹16,000!
    curFee.baseFee = 30000; curFee.totalAmount = 30000; curFee.dueAmount = 20000;
    assert.equal((await invokeApp(app, {
      method: 'POST', url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: sid, amount: 16000, mode: 'cash' },
    })).status, 400);

    // Pay exact ₹15,000 -> succeeds and settles to ₹0 due!
    const p2 = await invokeApp(app, {
      method: 'POST', url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: sid, amount: 15000, mode: 'upi' },
    });
    assert.equal(p2.status, 201);
    const liveCurFee = db.fees.find((f) => f.feeCategory === 'current_year');
    assert.equal(liveCurFee.totalAmount, 25000);
    assert.equal(liveCurFee.paidAmount, 25000);
    assert.equal(liveCurFee.dueAmount, 0);
    assert.equal(liveCurFee.status, 'paid');

    // Scenario C/E: Lower customFee to 20,000 after 25,000 paid -> overpaidCredit = 5,000!
    const sf2 = await invokeApp(app, {
      method: 'PUT', url: `/api/students/${sid}/special-fee`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { customFee: 20000, customFeeReason: 'Retro scholarship' },
    });
    assert.equal(sf2.status, 200);
    assert.equal(sf2.json.data.syncedFee.overpaidCredit, 5000);
    assert.equal(sf2.json.data.syncedFee.dueAmount, 0);
    // Payment history & original receipt amounts untouched!
    assert.equal(db.payments.reduce((s, p) => s + p.amount, 0), 25000);

    // Scenario F: Remove customFee (restore standard 30,000) -> remaining = 5,000; stale 25k Fee allows final 5,000!
    const sf3 = await invokeApp(app, {
      method: 'PUT', url: `/api/students/${sid}/special-fee`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { customFee: null, customFeeReason: 'Scholarship ended' },
    });
    assert.equal(sf3.status, 200);
    assert.equal(sf3.json.data.syncedFee.newFeeTotal, 30000);
    assert.equal(sf3.json.data.syncedFee.dueAmount, 5000);
    assert.equal(sf3.json.data.customFeeAuditHistory.length, 3);
    assert.equal(sf3.json.data.customFeeAuditHistory[2].action, 'removed');

    // Scenario G: RTE + customFee returns warning, effective fee stays ₹0 exempt
    const sfRte = await invokeApp(app, {
      method: 'PUT', url: `/api/students/${rteId}/special-fee`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { customFee: 5000, customFeeReason: 'Latent fee check' },
    });
    assert.equal(sfRte.status, 200);
    assert.ok(sfRte.json.data.warning);
    const rteFee = await invokeApp(app, { url: `/api/fees/${rteId}`, headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(rteFee.json.data.fee.totalAmount, 0);
    assert.equal(rteFee.json.data.fee.status, 'exempt');

    // SF-07: Admin toggling isRTE on student syncs existing current-year Fee ledger to 0!
    const rteFlip = await invokeApp(app, {
      method: 'PUT', url: `/api/students/${sid}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { isRTE: true },
    });
    assert.equal(rteFlip.status, 200);
    const flippedFee = db.fees.find((f) => f.feeCategory === 'current_year');
    assert.equal(flippedFee.totalAmount, 0);
    assert.equal(flippedFee.overpaidCredit, 25000);
  });

  it('SF-01 stale lower Fee doc allows valid payment when customFee was removed & never double-deducts historical NET discounts', async () => {
    const sid = '100000000000000000000001';
    // Student is on standard 30,000, legacy Payment had NET breakdown.discount=2000 (not deducted twice!)
    db.fees.push({
      _id: '500000000000000000000001', studentId: sid, academicYear: '2025-2026',
      obligationAcademicYear: '2025-2026', feeCategory: 'current_year',
      baseFee: 25000, totalAmount: 25000, paidAmount: 10000, dueAmount: 15000,
      discountTotal: 0, lateFeeTotal: 0, status: 'partial', version: 0,
    });
    db.payments.push({
      _id: '600000000000000000000001', studentId: sid, feeId: '500000000000000000000001',
      amount: 10000, mode: 'cash', status: 'successful', academicYear: '2025-2026',
      obligationAcademicYear: '2025-2026', collectionAcademicYear: '2025-2026', feeCategory: 'current_year',
      breakdown: { tuition: 12000, discount: 2000 },
    });

    const single = await invokeApp(app, { url: `/api/fees/${sid}`, headers: { Authorization: `Bearer ${tokens.admin}` } });
    // Standard 30,000 (discountTotal=0), NOT 28,000 — paymentReportedDiscount is informational only!
    assert.equal(single.json.data.fee.totalAmount, 30000);
    assert.equal(single.json.data.fee.dueAmount, 20000);

    // Paying final ₹20,000 succeeds even though stale Fee.dueAmount was 15,000!
    const pFinal = await invokeApp(app, {
      method: 'POST', url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: sid, amount: 20000, mode: 'bank' },
    });
    assert.equal(pFinal.status, 201);
    assert.equal(db.fees[0].totalAmount, 30000);
    assert.equal(db.fees[0].paidAmount, 30000);
    assert.equal(db.fees[0].dueAmount, 0);
  });
});

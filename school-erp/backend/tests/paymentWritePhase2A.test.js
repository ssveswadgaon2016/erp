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

describe('Feature 1 Phase 2A — Secure, Authoritative, Transactional Payment Writes (mocked tx simulator)', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  const deepClone = (v) => JSON.parse(JSON.stringify(v));

  let db;
  let seqCounter;
  let allocateCalls;
  let sessionStarts;
  let txBehavior;
  let idCounter;
  let app;
  let tokens;
  let txLock;

  const nextId = (prefix) => {
    idCounter += 1;
    const hex = idCounter.toString(16).padStart(24, '0');
    return prefix ? `${prefix.slice(0, 4)}${hex.slice(4)}` : hex;
  };

  const getField = (doc, field) => field.split('.').reduce((o, p) => (o ? o[p] : undefined), doc);

  const matches = (doc, filter = {}) => {
    if (!filter || Object.keys(filter).length === 0) return true;
    for (const [k, v] of Object.entries(filter)) {
      if (k === '$or') {
        if (!v.some((sub) => matches(doc, sub))) return false;
        continue;
      }
      const val = getField(doc, k);
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('$exists' in v) {
          const exists = val !== undefined;
          if (exists !== v.$exists) return false;
        }
        if ('$in' in v && !v.$in.map(String).includes(String(val))) return false;
        if ('$gte' in v && !(Number(val) >= Number(v.$gte))) return false;
        if ('$lte' in v && !(Number(val) <= Number(v.$lte))) return false;
        if ('$ne' in v && String(val) === String(v.$ne)) return false;
      } else if (String(val) !== String(v)) {
        return false;
      }
    }
    return true;
  };

  const makeDupKeyError = (field) => {
    const err = new Error(`E11000 duplicate key error index: ${field}_1`);
    err.code = 11000;
    err.keyPattern = { [field]: 1 };
    return err;
  };

  const withStore = (session) => (session && session.__staged ? session.__staged : db);

  const applyPopulate = (doc, specs = [], store = db) => {
    if (!doc) return null;
    const copy = deepClone(doc);
    for (const spec of specs) {
      if (spec.path === 'studentId') {
        const s = store.students.find((x) => String(x._id) === String(copy.studentId));
        copy.studentId = s ? deepClone(s) : null;
      }
    }
    return copy;
  };

  const makeChain = (col, getData) => {
    const specs = [];
    let activeSession = null;
    const chain = {
      select() { return chain; },
      sort() { return chain; },
      skip() { return chain; },
      limit() { return chain; },
      session(s) { activeSession = s; return chain; },
      lean() { return chain; },
      populate(p, s) { specs.push({ path: p, select: s }); return chain; },
      then(resolve, reject) {
        Promise.resolve()
          .then(() => {
            const store = withStore(activeSession);
            const res = getData(store);
            if (Array.isArray(res)) return res.map((d) => applyPopulate(d, specs, store));
            return applyPopulate(res, specs, store);
          })
          .then(resolve, reject);
      },
    };
    return chain;
  };

  const wrapDoc = (col, raw) => {
    if (!raw) return null;
    return deepClone(raw);
  };

  const makeModel = (col) => ({
    find(filter = {}) {
      return makeChain(col, (store) => store[col].filter((d) => matches(d, filter)));
    },
    findOne(filter = {}) {
      return makeChain(col, (store) => store[col].find((d) => matches(d, filter)) || null);
    },
    findById(id) {
      return makeChain(col, (store) => store[col].find((d) => String(d._id) === String(id)) || null);
    },
    async create(input, options = {}) {
      const isArray = Array.isArray(input);
      const docs = isArray ? input : [input];
      const store = withStore(options.session);
      const created = [];

      for (const raw of docs) {
        const doc = {
          _id: raw._id || nextId(col === 'fees' ? 'fe00' : 'pa00'),
          ...deepClone(raw),
          createdAt: raw.createdAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        if (col === 'fees') {
          if (store.fees.some((f) => String(f.studentId) === String(doc.studentId))) {
            throw makeDupKeyError('studentId');
          }
          if (txBehavior.failFeeCreate) {
            throw new Error('Simulated Fee.create failure');
          }
        }

        if (col === 'payments') {
          if (doc.idempotencyKey && store.payments.some((p) => p.idempotencyKey === doc.idempotencyKey)) {
            throw makeDupKeyError('idempotencyKey');
          }
          if (doc.receiptNo !== undefined && store.payments.some((p) => p.receiptNo === doc.receiptNo)) {
            throw makeDupKeyError('receiptNo');
          }
        }

        store[col].push(doc);
        created.push(wrapDoc(col, doc));
      }

      return isArray ? created : created[0];
    },
    async updateOne(filter, update, options = {}) {
      if (col === 'fees' && txBehavior.failFeeUpdateOnce) {
        txBehavior.failFeeUpdateOnce = false;
        throw new Error('Simulated Fee.updateOne failure');
      }
      if (col === 'fees' && txBehavior.writeConflictOnce) {
        txBehavior.writeConflictOnce = false;
        const wc = new Error('WriteConflict');
        wc.code = 112;
        wc.errorLabels = ['TransientTransactionError'];
        throw wc;
      }

      const store = withStore(options.session);
      const idx = store[col].findIndex((d) => matches(d, filter));
      if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };

      const target = store[col][idx];
      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) target[k] = v;
      }
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) target[k] = Number(target[k] || 0) + Number(v);
      }
      target.updatedAt = new Date().toISOString();
      return { matchedCount: 1, modifiedCount: 1 };
    },
  });

  // Serializes commit validation like MongoDB snapshot isolation so concurrent tests
  // genuinely exercise overlapping reads + duplicate-key / conflict retries.
  const runCommitWithConflictCheck = async (staged, baseSnapshot) => {
    // Check new Fee.studentId uniqueness against live db
    for (const f of staged.fees) {
      const existedInBase = baseSnapshot.fees.some((b) => String(b._id) === String(f._id));
      if (!existedInBase && db.fees.some((live) => String(live.studentId) === String(f.studentId))) {
        throw makeDupKeyError('studentId');
      }
    }
    // Check new Payment uniqueness (receiptNo, idempotencyKey) against live db
    for (const p of staged.payments) {
      const existedInBase = baseSnapshot.payments.some((b) => String(b._id) === String(p._id));
      if (!existedInBase) {
        if (p.idempotencyKey && db.payments.some((live) => live.idempotencyKey === p.idempotencyKey)) {
          throw makeDupKeyError('idempotencyKey');
        }
        if (p.receiptNo !== undefined && db.payments.some((live) => live.receiptNo === p.receiptNo)) {
          throw makeDupKeyError('receiptNo');
        }
      }
    }
    // Check version conflict on modified existing Fees
    for (const f of staged.fees) {
      const baseFee = baseSnapshot.fees.find((b) => String(b._id) === String(f._id));
      if (baseFee) {
        const liveFee = db.fees.find((l) => String(l._id) === String(f._id));
        if (liveFee && Number(liveFee.version ?? 0) !== Number(baseFee.version ?? 0)) {
          const wc = new Error('WriteConflict');
          wc.code = 112;
          wc.errorLabels = ['TransientTransactionError'];
          throw wc;
        }
      }
    }

    db = staged;
  };

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'feature1-phase2a-secret';
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    seqCounter = 500;
    allocateCalls = 0;
    sessionStarts = 0;
    idCounter = 1;
    txBehavior = {
      unsupported: false,
      failFeeCreate: false,
      failFeeUpdateOnce: false,
      writeConflictOnce: false,
      delayBeforeCommitMs: 0,
    };
    txLock = Promise.resolve();

    const now = new Date().toISOString();
    db = {
      schoolsettings: [{ _id: 'set-1', session: '2025-2026' }],
      studentenrollments: [],
      users: [
        { _id: '000000000000000000000001', name: 'Admin User', email: 'admin@school.in', role: 'admin', status: 'active' },
        { _id: '000000000000000000000002', name: 'Clerk User', email: 'clerk@school.in', role: 'clerk', status: 'active' },
      ],
      schoolclasses: [
        { _id: 'c1', name: 'Class 1', sections: ['A', 'B'] },
        { _id: 'c2', name: 'Class 2', sections: ['A'] },
        { _id: 'c9', name: 'Class 9', sections: ['A'] },
      ],
      classfees: [
        { _id: 'cf-1', classPattern: 'Class 1', totalAmount: 12000 },
        { _id: 'cf-1a', classPattern: 'Class 1-A', totalAmount: 15000 },
        { _id: 'cf-2', classPattern: 'Class 2', totalAmount: 20000 },
      ],
      students: [
        // Standard section fee 15000, NO Fee doc
        { _id: '111111111111111111111101', studentId: 'SCH-101', name: 'Aarav', surname: 'K', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 1 }, parent: { fatherName: 'Raj' }, createdAt: now },
        // Class-level fallback 12000 (Class 1-B has no section fee)
        { _id: '111111111111111111111102', studentId: 'SCH-102', name: 'Diya', surname: 'M', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'B', rollNumber: 2 }, parent: { fatherName: 'Dev' }, createdAt: now },
        // Custom fee 8000, NO Fee doc
        { _id: '111111111111111111111103', studentId: 'SCH-103', name: 'Kabir', surname: 'S', status: 'active', isRTE: false, customFee: 8000, academic: { class: 'Class 1', section: 'A', rollNumber: 3 }, parent: { fatherName: 'Avi' }, createdAt: now },
        // Custom fee 0, NO Fee doc
        { _id: '111111111111111111111104', studentId: 'SCH-104', name: 'Mira', surname: 'P', status: 'active', isRTE: false, customFee: 0, academic: { class: 'Class 1', section: 'A', rollNumber: 4 }, parent: { fatherName: 'Om' }, createdAt: now },
        // RTE student (with customFee that must be ignored), NO Fee doc
        { _id: '111111111111111111111105', studentId: 'SCH-105', name: 'Riya', surname: 'T', status: 'active', isRTE: true, customFee: 7000, academic: { class: 'Class 1', section: 'A', rollNumber: 5 }, parent: { fatherName: 'Jay' }, createdAt: now },
        // Unconfigured class (Class 9-A has no ClassFee)
        { _id: '111111111111111111111106', studentId: 'SCH-106', name: 'Neel', surname: 'V', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 9', section: 'A', rollNumber: 6 }, parent: { fatherName: 'Sam' }, createdAt: now },
        // Existing legacy Fee (no version field!) total=20000, paid=10000, due=10000
        { _id: '111111111111111111111107', studentId: 'SCH-107', name: 'Ishaan', surname: 'B', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 2', section: 'A', rollNumber: 7 }, parent: { fatherName: 'Kiran' }, createdAt: now },
      ],
      fees: [
        { _id: 'fe0000000000000000000107', studentId: '111111111111111111111107', totalAmount: 20000, paidAmount: 10000, dueAmount: 10000, status: 'partial', updatedAt: now },
      ],
      payments: [
        { _id: 'pa0000000000000000000107', studentId: '111111111111111111111107', receiptNo: 500, amount: 10000, date: now, mode: 'cash', status: 'successful' },
      ],
      attendances: [],
      homeworks: [],
      notices: [],
      exams: [],
      documentrecords: [],
      tcduplicaterequests: [],
      tcprintlogs: [],
    };

    const paymentModel = makeModel('payments');
    paymentModel.allocateReceiptNo = async () => {
      allocateCalls += 1;
      seqCounter += 1;
      return seqCounter;
    };
    paymentModel.resetReceiptCounterSync = () => {};
    paymentModel.ensureReceiptCounterSynced = async () => {};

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
        sessionStarts += 1;
        return {
          __staged: null,
          async withTransaction(fn) {
            if (txBehavior.unsupported) {
              throw new Error('Transaction numbers are only allowed on a replica set member or mongos');
            }
            const baseSnapshot = deepClone(db);
            this.__staged = deepClone(db);
            await fn();
            if (txBehavior.delayBeforeCommitMs > 0) {
              await new Promise((r) => setTimeout(r, txBehavior.delayBeforeCommitMs));
            }
            const staged = this.__staged;
            this.__staged = null;
            const prevLock = txLock;
            let release;
            txLock = new Promise((r) => { release = r; });
            await prevLock;
            try {
              await runCommitWithConflictCheck(staged, baseSnapshot);
            } finally {
              release();
            }
          },
          async endSession() {
            this.__staged = null;
          },
        };
      },
    };

    const modelsByName = {
      User: { User: makeModel('users'), USER_ROLES: ['admin', 'clerk', 'teacher'], USER_STATUSES: ['active', 'inactive'] },
      Student: { Student: makeModel('students'), GENDERS: ['male', 'female', 'other'], STATUSES: ['active', 'inactive'] },
      SchoolClass: makeModel('schoolclasses'),
      ClassFee: makeModel('classfees'),
      Fee: makeModel('fees'),
      Payment: paymentModel,
      SchoolSetting: makeModel('schoolsettings'),
      Attendance: makeModel('attendances'),
      Homework: { Homework: makeModel('homeworks') },
      Notice: { Notice: makeModel('notices') },
      Exam: { Exam: makeModel('exams') },
      DocumentRecord: { DocumentRecord: makeModel('documentrecords'), DOCUMENT_TYPES: [], DOCUMENT_STATUSES: [] },
      TCDuplicateRequest: { TCDuplicateRequest: makeModel('tcduplicaterequests') },
      TCPrintLog: makeModel('tcprintlogs'),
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

  it('derives authoritative first-payment Fee obligations and ignores forged client totalAmount', async () => {
    // Section fee 15000 (client sends forged totalAmount=5000)
    const res1 = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: '111111111111111111111101', amount: 5000, mode: 'cash', totalAmount: 5000 },
    });
    assert.equal(res1.status, 201);
    assert.equal(res1.json.data.fee.totalAmount, 15000);
    assert.equal(res1.json.data.fee.baseFee, 15000);
    assert.equal(res1.json.data.fee.paidAmount, 5000);
    assert.equal(res1.json.data.fee.dueAmount, 10000);
    assert.equal(res1.json.data.fee.status, 'partial');
    assert.equal(res1.json.data.fee.academicYear, '2025-2026');
    assert.equal(res1.json.data.payment.receiptNo, 501);
    assert.equal(res1.json.data.payment.recordedBy, '000000000000000000000002');
    assert.equal(res1.json.data.payment.feeCategory, 'current_year');
    assert.equal(res1.json.data.payment.collectionAcademicYear, '2025-2026');
    assert.equal(res1.json.data.payment.status, 'successful');
    assert.equal(String(res1.json.data.payment.feeId), String(res1.json.data.fee._id));

    // Class fallback 12000 (client omits totalAmount completely)
    const res2 = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { studentId: '111111111111111111111102', amount: 12000, mode: 'upi' },
    });
    assert.equal(res2.status, 201);
    assert.equal(res2.json.data.fee.totalAmount, 12000);
    assert.equal(res2.json.data.fee.status, 'paid');
    assert.equal(res2.json.data.fee.dueAmount, 0);

    // Custom fee 8000 (client sends forged totalAmount=50000)
    const res3 = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: '111111111111111111111103', amount: 3000, mode: 'bank', totalAmount: 50000 },
    });
    assert.equal(res3.status, 201);
    assert.equal(res3.json.data.fee.totalAmount, 8000);
    assert.equal(res3.json.data.fee.dueAmount, 5000);

    // Receipt HTML works after authoritative first payment
    const receiptRes = await invokeApp(app, {
      url: '/api/documents/receipt/111111111111111111111101/html',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(receiptRes.status, 200);
    assert.match(receiptRes.text, /501/);
    assert.match(receiptRes.text, /Aarav/);
  });

  it('rejects positive payments for RTE, unconfigured, and zero-fee customFee=0 students with zero writes', async () => {
    const beforeFees = deepClone(db.fees);
    const beforePayments = deepClone(db.payments);

    for (const [studentId, pattern] of [
      ['111111111111111111111105', /RTE/i],
      ['111111111111111111111106', /not configured/i],
      ['111111111111111111111104', /zero fee obligation/i],
    ]) {
      const res = await invokeApp(app, {
        method: 'POST',
        url: '/api/payments',
        headers: { Authorization: `Bearer ${tokens.admin}` },
        body: { studentId, amount: 5000, mode: 'cash', totalAmount: 5000 },
      });
      assert.equal(res.status, 400);
      assert.match(res.json.message, pattern);
    }

    assert.equal(allocateCalls, 0, 'Must not allocate receipt numbers for rejected payments');
    assert.deepEqual(db.fees, beforeFees);
    assert.deepEqual(db.payments, beforePayments);
  });

  it('fails closed with 503 on unsupported MongoDB transaction topology and never permanently disables transactions', async () => {
    const beforeFees = deepClone(db.fees);
    const beforePayments = deepClone(db.payments);

    txBehavior.unsupported = true;
    const res503 = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: '111111111111111111111101', amount: 5000, mode: 'cash' },
    });
    assert.equal(res503.status, 503);
    assert.equal(allocateCalls, 0);
    assert.deepEqual(db.fees, beforeFees);
    assert.deepEqual(db.payments, beforePayments);

    // Subsequent call when transactions are available succeeds cleanly inside a tx
    txBehavior.unsupported = false;
    const okRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: '111111111111111111111101', amount: 5000, mode: 'cash' },
    });
    assert.equal(okRes.status, 201);
    assert.equal(db.fees.length, beforeFees.length + 1);
  });

  it('rolls back both Fee.create and Payment.create cleanly when Fee.updateOne fails mid-transaction', async () => {
    const beforeFees = deepClone(db.fees);
    const beforePayments = deepClone(db.payments);
    txBehavior.failFeeUpdateOnce = true;

    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: '111111111111111111111101', amount: 5000, mode: 'cash' },
    });
    assert.equal(res.status, 500);
    assert.deepEqual(db.fees, beforeFees);
    assert.deepEqual(db.payments, beforePayments);
  });

  it('enforces idempotency replay (200) and payload mismatch rejection (409) without duplicating payments or receipts', async () => {
    const key = 'idem-key-test-001';
    const first = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': key },
      body: { studentId: '111111111111111111111101', amount: 5000, mode: 'upi', breakdown: { tuition: 4000, bdf: 1000 } },
    });
    assert.equal(first.status, 201);
    assert.equal(allocateCalls, 1);

    // Exact replay with different key ordering in breakdown
    const replay = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': key },
      body: { studentId: '111111111111111111111101', amount: 5000, mode: 'upi', breakdown: { bdf: 1000, tuition: 4000 } },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.data.idempotentReplay, true);
    assert.equal(replay.json.data.payment._id, first.json.data.payment._id);
    assert.equal(replay.json.data.payment.receiptNo, first.json.data.payment.receiptNo);
    assert.equal(allocateCalls, 1, 'Replay must not allocate a second receipt number');
    assert.equal(db.payments.filter((p) => p.studentId === '111111111111111111111101').length, 1);

    // Reusing same key with modified amount -> 409
    const mismatch = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': key },
      body: { studentId: '111111111111111111111101', amount: 6000, mode: 'upi', breakdown: { tuition: 6000 } },
    });
    assert.equal(mismatch.status, 409);
    assert.match(mismatch.json.message, /different payment details/i);
    assert.equal(allocateCalls, 1);
  });

  it('reuses the same allocated receiptNo across transient WriteConflict retries', async () => {
    txBehavior.writeConflictOnce = true;

    const res = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': 'idem-wc-retry-1' },
      body: { studentId: '111111111111111111111101', amount: 5000, mode: 'cash' },
    });
    assert.equal(res.status, 201);
    assert.equal(allocateCalls, 1, 'Retry must reuse the single allocated receiptNo');
    assert.equal(res.json.data.payment.receiptNo, 501);
    assert.equal(res.json.data.fee.paidAmount, 5000);
  });

  it('handles simultaneous first payments safely without 500, duplicate Fee, or over-collection', async () => {
    txBehavior.delayBeforeCommitMs = 15;

    // 1. Two concurrent partial first payments within balance (6000 + 4000 <= 15000)
    const [a, b] = await Promise.all([
      invokeApp(app, {
        method: 'POST',
        url: '/api/payments',
        headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': 'conc-1a' },
        body: { studentId: '111111111111111111111101', amount: 6000, mode: 'cash' },
      }),
      invokeApp(app, {
        method: 'POST',
        url: '/api/payments',
        headers: { Authorization: `Bearer ${tokens.admin}`, 'Idempotency-Key': 'conc-1b' },
        body: { studentId: '111111111111111111111101', amount: 4000, mode: 'upi' },
      }),
    ]);

    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(db.fees.filter((f) => f.studentId === '111111111111111111111101').length, 1);
    const fee1 = db.fees.find((f) => f.studentId === '111111111111111111111101');
    assert.equal(fee1.paidAmount, 10000);
    assert.equal(fee1.dueAmount, 5000);
    const rNos = new Set([a.json.data.payment.receiptNo, b.json.data.payment.receiptNo]);
    assert.equal(rNos.size, 2, 'Concurrent payments must get distinct receipt numbers');

    // 2. Two concurrent first payments exceeding total balance (10000 + 10000 > 12000)
    const [c, d] = await Promise.all([
      invokeApp(app, {
        method: 'POST',
        url: '/api/payments',
        headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': 'conc-2a' },
        body: { studentId: '111111111111111111111102', amount: 10000, mode: 'cash' },
      }),
      invokeApp(app, {
        method: 'POST',
        url: '/api/payments',
        headers: { Authorization: `Bearer ${tokens.admin}`, 'Idempotency-Key': 'conc-2b' },
        body: { studentId: '111111111111111111111102', amount: 10000, mode: 'bank' },
      }),
    ]);

    const statuses = [c.status, d.status].sort();
    assert.deepEqual(statuses, [201, 400]);
    const fee2 = db.fees.find((f) => f.studentId === '111111111111111111111102');
    assert.equal(fee2.paidAmount, 10000);
    assert.equal(fee2.dueAmount, 2000);
  });

  it('prevents over-collection on concurrent payments against an existing legacy Fee lacking version', async () => {
    txBehavior.delayBeforeCommitMs = 15;

    // Legacy Fee: total=20000, paid=10000, due=10000, no version field
    const [p1, p2] = await Promise.all([
      invokeApp(app, {
        method: 'POST',
        url: '/api/payments',
        headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': 'conc-ex-1' },
        body: { studentId: '111111111111111111111107', amount: 7000, mode: 'cash' },
      }),
      invokeApp(app, {
        method: 'POST',
        url: '/api/payments',
        headers: { Authorization: `Bearer ${tokens.admin}`, 'Idempotency-Key': 'conc-ex-2' },
        body: { studentId: '111111111111111111111107', amount: 7000, mode: 'upi' },
      }),
    ]);

    const statuses = [p1.status, p2.status].sort();
    assert.deepEqual(statuses, [201, 400]);
    const fee = db.fees.find((f) => f.studentId === '111111111111111111111107');
    assert.equal(fee.paidAmount, 17000);
    assert.equal(fee.dueAmount, 3000);
    assert.equal(fee.version, 1);
  });

  it('rejects malformed payment inputs cleanly with 400', async () => {
    const cases = [
      { studentId: 'bad-id', amount: 1000, mode: 'cash' },
      { studentId: '111111111111111111111101', amount: 0, mode: 'cash' },
      { studentId: '111111111111111111111101', amount: -50, mode: 'cash' },
      { studentId: '111111111111111111111101', amount: 'abc', mode: 'cash' },
      { studentId: '111111111111111111111101', amount: true, mode: 'cash' },
      { studentId: '111111111111111111111101', amount: 500, mode: 'crypto' },
      { studentId: '111111111111111111111101', amount: 500, mode: 'cash', date: 'not-a-date' },
      { studentId: '111111111111111111111101', amount: 500, mode: 'cash', breakdown: [1, 2] },
      { studentId: '111111111111111111111101', amount: 500, mode: 'cash', idempotencyKey: 'x'.repeat(200) },
    ];

    for (const payload of cases) {
      const res = await invokeApp(app, {
        method: 'POST',
        url: '/api/payments',
        headers: { Authorization: `Bearer ${tokens.clerk}` },
        body: payload,
      });
      assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(payload)}, got ${res.status}`);
    }
    assert.equal(allocateCalls, 0);
  });

  it('REV-01: rejects fractional and sub-rupee amounts before opening a transaction or allocating receiptNo', async () => {
    const beforeFees = deepClone(db.fees);
    const beforePayments = deepClone(db.payments);

    for (const badAmount of [0.5, 0.99, 100.5, 100.01, 100.123, '12.50', Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await invokeApp(app, {
        method: 'POST',
        url: '/api/payments',
        headers: { Authorization: `Bearer ${tokens.clerk}` },
        body: { studentId: '111111111111111111111101', amount: badAmount, mode: 'cash' },
      });
      assert.equal(res.status, 400, `Expected 400 for amount=${badAmount}, got ${res.status}`);
      assert.match(res.json.message, /whole rupee integer/i);
    }

    assert.equal(sessionStarts, 0);
    assert.equal(allocateCalls, 0);
    assert.deepEqual(db.fees, beforeFees);
    assert.deepEqual(db.payments, beforePayments);
  });

  it('REV-02: fails immediately with non-retryable 409 when prior-year or old_dues Fee occupies Fee.studentId', async () => {
    const idPrior = '111111111111111111111111';
    const idOldDues = '111111111111111111111112';
    const now = new Date().toISOString();

    db.students.push(
      { _id: idPrior, studentId: 'SCH-PRIOR', name: 'Prior Year', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 31 }, createdAt: now },
      { _id: idOldDues, studentId: 'SCH-OLD', name: 'Old Dues', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 32 }, createdAt: now }
    );
    db.fees.push(
      { _id: 'fe-prior', studentId: idPrior, academicYear: '2024-2025', feeCategory: 'current_year', totalAmount: 9000, paidAmount: 0, dueAmount: 9000, status: 'unpaid', updatedAt: now },
      { _id: 'fe-old', studentId: idOldDues, academicYear: '2024-2025', feeCategory: 'old_dues', totalAmount: 4500, paidAmount: 1000, dueAmount: 3500, status: 'partial', updatedAt: now }
    );

    const beforeFees = deepClone(db.fees);
    const beforePayments = deepClone(db.payments);

    // Prior-year ledger collision -> single attempt, 409, zero receipt allocation
    sessionStarts = 0;
    const priorRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: idPrior, amount: 5000, mode: 'cash' },
    });
    assert.equal(priorRes.status, 409);
    assert.match(priorRes.json.message, /Phase 3 migration/i);
    assert.equal(sessionStarts, 1, 'Deterministic unique-slot collision must not retry 3 times');
    assert.equal(allocateCalls, 0);

    // Old-dues ledger collision -> single attempt, 409, zero receipt allocation
    sessionStarts = 0;
    const oldRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { studentId: idOldDues, amount: 2000, mode: 'upi' },
    });
    assert.equal(oldRes.status, 409);
    assert.match(oldRes.json.message, /old_dues/i);
    assert.match(oldRes.json.message, /Phase 3 migration/i);
    assert.equal(sessionStarts, 1, 'Deterministic unique-slot collision must not retry 3 times');
    assert.equal(allocateCalls, 0);

    assert.deepEqual(db.fees, beforeFees);
    assert.deepEqual(db.payments, beforePayments);
  });

  it('REV-03: rejects conflicting header/body idempotency keys and normalizes numeric breakdown fields while preserving omitted/null/empty/zero', async () => {
    // Conflicting header vs body -> 400
    const conflictRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': 'key-header-1' },
      body: { studentId: '111111111111111111111101', amount: 5000, mode: 'cash', idempotencyKey: 'key-body-2' },
    });
    assert.equal(conflictRes.status, 400);
    assert.match(conflictRes.json.message, /Conflicting idempotency key/i);
    assert.equal(allocateCalls, 0);

    // Numeric vs numeric-string known breakdown field -> same fingerprint (200 replay)
    const first = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': 'key-norm-1' },
      body: { studentId: '111111111111111111111101', amount: 5000, mode: 'cash', breakdown: { tuition: 5000, bdf: 0 } },
    });
    assert.equal(first.status, 201);
    assert.equal(allocateCalls, 1);

    const replay = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': 'key-norm-1' },
      body: { studentId: '111111111111111111111101', amount: 5000, mode: 'cash', idempotencyKey: 'key-norm-1', breakdown: { bdf: '0', tuition: ' 5000 ' } },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.data.idempotentReplay, true);
    assert.equal(replay.json.data.payment.receiptNo, first.json.data.payment.receiptNo);
    assert.equal(allocateCalls, 1);

    // Distinct semantics: null vs empty string vs omitted vs 0 -> 409 mismatch
    for (const breakdown of [
      { tuition: 5000, bdf: null },
      { tuition: 5000, bdf: '' },
      { tuition: 5000 },
    ]) {
      const mismatchRes = await invokeApp(app, {
        method: 'POST',
        url: '/api/payments',
        headers: { Authorization: `Bearer ${tokens.clerk}`, 'Idempotency-Key': 'key-norm-1' },
        body: { studentId: '111111111111111111111101', amount: 5000, mode: 'cash', breakdown },
      });
      assert.equal(mismatchRes.status, 409, `Expected 409 for breakdown=${JSON.stringify(breakdown)}, got ${mismatchRes.status}`);
    }
    assert.equal(allocateCalls, 1);
  });

  it('Option B / IR-01 & IR-02: bases eligibility solely on normalized Student.status (allows active with/without TC; rejects inactive, missing, null, unknown with zero receipts)', async () => {
    const idActiveTc = '111111111111111111111121';
    const idActiveUpper = '111111111111111111111122';
    const idInactiveNoTc = '111111111111111111111123';
    const idInactiveTc = '111111111111111111111124';
    const idMissingStatus = '111111111111111111111125';
    const idNullStatus = '111111111111111111111126';
    const idUnknownStatus = '111111111111111111111127';
    const now = new Date().toISOString();

    db.students.push(
      { _id: idActiveTc, studentId: 'SCH-ACT-TC', name: 'Active TC', status: 'active', isRTE: false, customFee: null, tcCertificate: { downloadCount: 1 }, academic: { class: 'Class 1', section: 'A', rollNumber: 41 }, createdAt: now },
      { _id: idActiveUpper, studentId: 'SCH-ACT-UP', name: 'Active Upper', status: ' Active ', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 42 }, createdAt: now },
      { _id: idInactiveNoTc, studentId: 'SCH-INACT-0', name: 'Inactive No TC', status: 'inactive', isRTE: false, customFee: null, tcCertificate: { downloadCount: 0 }, academic: { class: 'Class 1', section: 'A', rollNumber: 43 }, createdAt: now },
      { _id: idInactiveTc, studentId: 'SCH-INACT-TC', name: 'Inactive TC', status: 'Inactive', isRTE: false, customFee: null, tcCertificate: { downloadCount: 1 }, academic: { class: 'Class 1', section: 'A', rollNumber: 44 }, createdAt: now },
      { _id: idMissingStatus, studentId: 'SCH-MISS', name: 'Missing Status', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 45 }, createdAt: now },
      { _id: idNullStatus, studentId: 'SCH-NULL', name: 'Null Status', status: null, isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 46 }, createdAt: now },
      { _id: idUnknownStatus, studentId: 'SCH-UNK', name: 'Unknown Status', status: 'archived', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 47 }, createdAt: now }
    );
    db.payments.push(
      { _id: 'hist-inact-0', studentId: idInactiveNoTc, receiptNo: 401, amount: 3000, date: now, mode: 'cash', status: 'successful' },
      { _id: 'hist-inact-tc', studentId: idInactiveTc, receiptNo: 402, amount: 4000, date: now, mode: 'bank', status: 'successful' }
    );

    const beforePayments = deepClone(db.payments);

    // 1. Rejected cases must allocate ZERO receipt numbers
    allocateCalls = 0;
    for (const [sid, expectedMsg] of [
      [idInactiveNoTc, /inactive student/i],
      [idInactiveTc, /inactive student/i],
      [idMissingStatus, /missing or unrecognized/i],
      [idNullStatus, /missing or unrecognized/i],
      [idUnknownStatus, /missing or unrecognized/i],
    ]) {
      const res = await invokeApp(app, {
        method: 'POST',
        url: '/api/payments',
        headers: { Authorization: `Bearer ${tokens.clerk}` },
        body: { studentId: sid, amount: 2000, mode: 'cash' },
      });
      assert.equal(res.status, 400, `Expected 400 for ${sid}, got ${res.status}`);
      assert.match(res.json.message, expectedMsg);
    }
    assert.equal(allocateCalls, 0, 'Rejected eligibility checks must not allocate receipt numbers');

    // 2. Active without TC -> allowed
    const activeNoTcRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: '111111111111111111111101', amount: 3000, mode: 'cash' },
    });
    assert.equal(activeNoTcRes.status, 201);

    // 3. Active WITH downloadCount > 0 (Option B) -> allowed
    const activeTcRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { studentId: idActiveTc, amount: 4000, mode: 'upi' },
    });
    assert.equal(activeTcRes.status, 201);

    // 4. Legacy capitalized/padded ' Active ' -> allowed
    const activeUpperRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: idActiveUpper, amount: 2000, mode: 'bank' },
    });
    assert.equal(activeUpperRes.status, 201);

    // Historical inactive/TC records untouched
    assert.deepEqual(
      db.payments.filter((p) => p.studentId === idInactiveNoTc || p.studentId === idInactiveTc),
      beforePayments.filter((p) => p.studentId === idInactiveNoTc || p.studentId === idInactiveTc)
    );
  });

  it('IR-03: verifies frontend modal dismissal guard, disabled Cancel while saving, and retry key preservation across AdminFees and ClerkFees', async () => {
    const fs = require('fs');
    for (const relPath of ['src/pages/admin/AdminFees.jsx', 'src/pages/clerk/ClerkFees.jsx']) {
      const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
      assert.match(src, /const closePaymentModal = \(\) => \{\s*if \(savingRef\.current\) return;/, `${relPath} must guard closePaymentModal while saving`);
      assert.match(src, /<Button variant="secondary" onClick=\{closePaymentModal\} disabled=\{saving\}>Cancel<\/Button>/, `${relPath} must disable Cancel while saving`);
      assert.match(src, /catch \(err\) \{[\s\S]*?Preserve paymentAttemptKeyRef\.current/, `${relPath} must preserve key on failed request`);
      assert.match(src, /rotatePaymentAttemptKey\(\);\s*setModalOpen\(false\);/, `${relPath} must rotate key after success`);
      assert.match(src, /step="1"\s+min="0"/, `${relPath} must guide whole-rupee breakdown inputs`);
    }
  });
});

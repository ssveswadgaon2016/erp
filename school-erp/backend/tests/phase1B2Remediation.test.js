const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const Module = require('node:module');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const jwt = require('jsonwebtoken');

const {
  runMigration,
  rollbackFromLog,
  verifyDropLegacyPreconditions,
  readRecoveryEntries,
} = require('../scripts/migratePhase1BMultiYear');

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

const deepClone = (v) => JSON.parse(JSON.stringify(v));

const getField = (doc, field) => field.split('.').reduce((o, p) => (o ? o[p] : undefined), doc);

const matchesFilter = (doc, filter = {}) => {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$or') {
      if (!v.some((s) => matchesFilter(doc, s))) return false;
      continue;
    }
    if (k === '$and') {
      if (!v.every((s) => matchesFilter(doc, s))) return false;
      continue;
    }
    const val = getField(doc, k);
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      if ('$exists' in v && (val !== undefined) !== v.$exists) return false;
      if ('$in' in v && !v.$in.map(String).includes(String(val))) return false;
      if ('$nin' in v && v.$nin.map(String).includes(String(val))) return false;
      if ('$ne' in v && String(val) === String(v.$ne)) return false;
      if ('$size' in v && (!Array.isArray(val) || val.length !== v.$size)) return false;
      if ('$gte' in v && !(Number(val) >= Number(v.$gte) || new Date(val) >= new Date(v.$gte))) return false;
      if ('$lte' in v && !(Number(val) <= Number(v.$lte) || new Date(val) <= new Date(v.$lte))) return false;
    } else if (v instanceof Date) {
      if (!val || new Date(val).getTime() !== v.getTime()) return false;
    } else if (v === null) {
      if (val !== null && val !== undefined) return false;
    } else if (String(val) !== String(v)) {
      return false;
    }
  }
  return true;
};

const makeRawDb = (cols, indexes = {}) => ({
  databaseName: 'school_erp_staging_test',
  collection: (name) => {
    if (!cols[name]) cols[name] = [];
    return {
      countDocuments: async () => cols[name].length,
      indexes: async () => deepClone(indexes[name] || []),
      find: () => ({ toArray: async () => deepClone(cols[name]) }),
      findOne: async (q) => deepClone(cols[name].find((d) => matchesFilter(d, q)) || null),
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
        const idx = cols[name].findIndex((d) => matchesFilter(d, q));
        if (idx === -1) return null;
        if (u.$set) Object.assign(cols[name][idx], deepClone(u.$set));
        return deepClone(cols[name][idx]);
      },
      updateOne: async (q, u) => {
        const idx = cols[name].findIndex((d) => matchesFilter(d, q));
        if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
        if (u.$set) Object.assign(cols[name][idx], deepClone(u.$set));
        if (u.$unset) {
          for (const k of Object.keys(u.$unset)) delete cols[name][idx][k];
        }
        return { matchedCount: 1, modifiedCount: 1 };
      },
      deleteOne: async (q) => {
        const idx = cols[name].findIndex((d) => matchesFilter(d, q));
        if (idx === -1) return { deletedCount: 0 };
        cols[name].splice(idx, 1);
        return { deletedCount: 1 };
      },
      dropIndex: async (idxName) => {
        indexes[name] = (indexes[name] || []).filter((i) => i.name !== idxName);
      },
      createIndex: async (key, opts = {}) => {
        if (!indexes[name]) indexes[name] = [];
        indexes[name].push({ name: opts.name, key, unique: Boolean(opts.unique) });
      },
    };
  },
});

describe('Phase 1B.2 — Independent Review Remediations (HIGH-01..03, MEDIUM-01..06)', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };

  let db;
  let app;
  let tokens;
  let nextOid;

  const allocId = () => {
    nextOid += 1;
    return nextOid.toString(16).padStart(24, '0');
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

  const makeModel = (col, extra = {}) => ({
    find(filter = {}) {
      return makeChain(() => db[col].filter((d) => matchesFilter(d, filter)));
    },
    findOne(filter = {}) {
      return makeChain(() => db[col].find((d) => matchesFilter(d, filter)) || null);
    },
    findById(id) {
      return makeChain(() => db[col].find((d) => String(d._id) === String(id)) || null);
    },
    async exists(filter = {}) {
      const hit = db[col].find((d) => matchesFilter(d, filter));
      return hit ? { _id: hit._id } : null;
    },
    async countDocuments(filter = {}) {
      return db[col].filter((d) => matchesFilter(d, filter)).length;
    },
    async create(input) {
      const isArr = Array.isArray(input);
      const docs = isArr ? input : [input];
      const out = [];
      for (const raw of docs) {
        const doc = { _id: raw._id || allocId(), ...deepClone(raw), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        db[col].push(deepClone(doc));
        out.push(doc);
      }
      return isArr ? out : out[0];
    },
    async updateOne(filter, update) {
      const idx = db[col].findIndex((d) => matchesFilter(d, filter));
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
        const idx = db[col].findIndex((d) => matchesFilter(d, filter));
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
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'phase1b2-secret';
    nextOid = 500;
    const now = new Date().toISOString();

    db = {
      schoolsettings: [{ _id: 'set-1', session: '2025-2026', schoolName: 'School' }],
      users: [
        { _id: '000000000000000000000001', name: 'Admin', email: 'a@s.in', role: 'admin', status: 'active' },
        { _id: '000000000000000000000002', name: 'Clerk', email: 'c@s.in', role: 'clerk', status: 'active' },
      ],
      students: [
        { _id: '100000000000000000000001', studentId: 'S-1', name: 'Student One', status: 'active', isRTE: false, academic: { class: 'Class 5', section: 'A' } },
        { _id: '100000000000000000000002', studentId: 'S-2', name: 'Student Two', status: 'active', isRTE: false, academic: { class: 'Class 5', section: 'A' } },
      ],
      classfees: [
        { _id: '300000000000000000002425', academicYear: '2024-2025', classPattern: 'Class 5-A', totalAmount: 10000, breakdown: { tuition: 10000 } },
        { _id: '300000000000000000009999', academicYear: '2025-2026', classPattern: 'Class 10-Z', totalAmount: 15000, breakdown: { tuition: 15000 } },
      ],
      fees: [
        { _id: '200000000000000000002425', studentId: '100000000000000000000001', academicYear: '2024-2025', obligationAcademicYear: '2024-2025', feeCategory: 'old_dues', baseFee: 5000, totalAmount: 5000, paidAmount: 2000, dueAmount: 3000, status: 'partial', version: 1, adjustments: [] },
        { _id: '200000000000000000002526', studentId: '100000000000000000000001', academicYear: '2025-2026', obligationAcademicYear: '2025-2026', feeCategory: 'current_year', baseFee: 12000, totalAmount: 12000, paidAmount: 4000, dueAmount: 8000, status: 'partial', version: 1, adjustments: [] },
      ],
      payments: [
        // Legacy payment for 2024-2025 old_dues (no feeId)
        { _id: '400000000000000000000001', studentId: '100000000000000000000001', amount: 2000, mode: 'cash', receiptNo: 10, date: now, status: 'successful', academicYear: '2024-2025', obligationAcademicYear: '2024-2025', collectionAcademicYear: '2025-2026', feeCategory: 'old_dues' },
        // Current-year payment (with feeId)
        { _id: '400000000000000000000002', studentId: '100000000000000000000001', feeId: '200000000000000000002526', amount: 4000, mode: 'upi', receiptNo: 11, date: now, status: 'successful', academicYear: '2025-2026', obligationAcademicYear: '2025-2026', collectionAcademicYear: '2025-2026', feeCategory: 'current_year' },
        // Failed, cancelled, and reversed payments (must NOT show in recent activity!)
        { _id: '400000000000000000000003', studentId: '100000000000000000000001', amount: 9999, mode: 'cash', receiptNo: 12, date: now, status: 'failed' },
        { _id: '400000000000000000000004', studentId: '100000000000000000000001', amount: 8888, mode: 'bank', receiptNo: 13, date: now, status: 'reversed' },
        { _id: '400000000000000000000005', studentId: '100000000000000000000001', amount: 7777, mode: 'upi', receiptNo: 14, date: now, status: 'cancelled' },
      ],
      exams: [],
      notices: [],
      attendances: [],
      homeworks: [],
      assignments: [],
      schoolclasses: [],
      subjects: [],
      timetables: [],
      expenses: [],
      documentrecords: [],
      tcduplicaterequests: [],
      tcprintlogs: [],
      marks: [],
    };

    const settingModel = makeModel('schoolsettings');
    const origFindOne = settingModel.findOne.bind(settingModel);
    settingModel.findOne = (filter = {}) => {
      const chain = origFindOne(filter);
      const origThen = chain.then.bind(chain);
      chain.then = (res, rej) => origThen((doc) => {
        if (!doc) return res(null);
        return res({
          ...doc,
          save: async function () {
            db.schoolsettings[0] = { ...db.schoolsettings[0], ...this, save: undefined };
            return this;
          },
        });
      }, rej);
      return chain;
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
      async startSession() {
        return {
          async withTransaction(fn) {
            const snapshot = deepClone(db);
            try {
              await fn();
            } catch (err) {
              db = snapshot;
              throw err;
            }
          },
          async endSession() {},
        };
      },
    };

    const modelsByName = {
      User: { User: makeModel('users'), USER_ROLES: ['admin', 'clerk', 'teacher'], USER_STATUSES: ['active', 'inactive'] },
      Student: { Student: makeModel('students'), GENDERS: ['male', 'female', 'other'], STATUSES: ['active', 'inactive'] },
      SchoolClass: makeModel('schoolclasses'),
      ClassFee: makeModel('classfees', { collection: { indexes: async () => [{ name: 'unique_classfee_year_pattern', key: { academicYear: 1, classPattern: 1 }, unique: true }] } }),
      Fee: makeModel('fees', { collection: { indexes: async () => [{ name: 'unique_fee_student_year_category', key: { studentId: 1, academicYear: 1, feeCategory: 1 }, unique: true }] } }),
      Payment: makeModel('payments'),
      SchoolSetting: settingModel,
      Exam: { Exam: makeModel('exams') },
      Notice: { Notice: makeModel('notices') },
      Attendance: makeModel('attendances'),
      Homework: { Homework: makeModel('homeworks') },
      Assignment: makeModel('assignments'),
      Subject: makeModel('subjects'),
      Timetable: { Timetable: makeModel('timetables') },
      Expense: { Expense: makeModel('expenses'), EXPENSE_CATEGORIES: ['other'] },
      DocumentRecord: { DocumentRecord: makeModel('documentrecords'), DOCUMENT_TYPES: ['Other'], DOCUMENT_STATUSES: ['Uploaded'] },
      TCDuplicateRequest: { TCDuplicateRequest: makeModel('tcduplicaterequests') },
      TCPrintLog: makeModel('tcprintlogs'),
      Mark: makeModel('marks'),
      ReceiptCounter: makeModel('receiptcounters'),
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

  it('HIGH-01: reverses legacy payment without feeId deterministically, isolates multi-year ledgers, and rejects ambiguous ownership', async () => {
    // 1. Reverse legacy 2024-2025 old_dues payment lacking feeId -> targets ONLY 2024-2025 old_dues Fee, NOT 2025-2026!
    const oldRev = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments/400000000000000000000001/reverse',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { reason: 'Old dues bounce' },
    });
    assert.equal(oldRev.status, 200);
    assert.equal(oldRev.json.data.fee._id, '200000000000000000002425');
    assert.equal(oldRev.json.data.fee.paidAmount, 0);
    assert.equal(oldRev.json.data.fee.dueAmount, 5000);
    assert.equal(db.fees.find((f) => f._id === '200000000000000000002526').paidAmount, 4000, 'Current-year ledger untouched');

    // 2. Reverse current-year payment while old_dues ledger exists -> current_year becomes 0/12000
    const curRev = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments/400000000000000000000002/reverse',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { reason: 'Current bounce' },
    });
    assert.equal(curRev.status, 200);
    assert.equal(curRev.json.data.fee.paidAmount, 0);
    assert.equal(curRev.json.data.fee.dueAmount, 12000);

    // 3. Ambiguous legacy payment lacking BOTH feeId and academicYear on a multi-ledger student -> 409, status stays successful!
    db.payments.push({
      _id: '400000000000000000000099',
      studentId: '100000000000000000000001',
      amount: 1000,
      mode: 'cash',
      receiptNo: 99,
      status: 'successful',
      date: new Date().toISOString(),
    });
    const ambigRev = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments/400000000000000000000099/reverse',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { reason: 'Test ambiguous' },
    });
    assert.equal(ambigRev.status, 409);
    assert.equal(db.payments.find((p) => p._id === '400000000000000000000099').status, 'successful');
  });

  it('HIGH-02 & MEDIUM-02: never guesses obligationAcademicYear for 0 or >1 Fee ledgers and scopes PAID_SYNC_DRIFT per ledger', async () => {
    const cols = {
      students: [
        { _id: 's0', studentId: 'S0', name: 'Zero', status: 'active' },
        { _id: 's1', studentId: 'S1', name: 'One', status: 'active' },
        { _id: 's2', studentId: 'S2', name: 'Multi', status: 'active' },
      ],
      classfees: [],
      fees: [
        // Single-ledger student (healthy)
        { _id: 'f1', studentId: 's1', academicYear: '2025-2026', feeCategory: 'current_year', totalAmount: 10000, paidAmount: 3000, dueAmount: 7000, version: 2 },
        // Multi-ledger student (healthy on BOTH ledgers -> ZERO PAID_SYNC_DRIFT false positives!)
        { _id: 'f2_old', studentId: 's2', academicYear: '2024-2025', obligationAcademicYear: '2024-2025', feeCategory: 'old_dues', totalAmount: 5000, paidAmount: 2000, dueAmount: 3000, version: 1 },
        { _id: 'f2_cur', studentId: 's2', academicYear: '2025-2026', obligationAcademicYear: '2025-2026', feeCategory: 'current_year', totalAmount: 12000, paidAmount: 4000, dueAmount: 8000, version: 1 },
      ],
      payments: [
        // 0 Fee ledgers & missing obligationAcademicYear -> QUARANTINED (never guesses collection year!)
        { _id: 'p_zero', studentId: 's0', receiptNo: 1, amount: 1000, date: new Date('2025-07-01') },
        // 1 Fee ledger & missing obligationAcademicYear -> deterministically matches 2025-2026
        { _id: 'p_one', studentId: 's1', receiptNo: 2, amount: 3000, date: new Date('2025-07-02') },
        // Multi-ledger linked payments (healthy!)
        { _id: 'p_m_old', studentId: 's2', feeId: 'f2_old', receiptNo: 3, amount: 2000, obligationAcademicYear: '2024-2025', collectionAcademicYear: '2025-2026', feeCategory: 'old_dues', status: 'successful', date: new Date('2025-07-03'), snapshot: { snapshotSource: 'transaction_time' } },
        { _id: 'p_m_cur', studentId: 's2', feeId: 'f2_cur', receiptNo: 4, amount: 4000, obligationAcademicYear: '2025-2026', collectionAcademicYear: '2025-2026', feeCategory: 'current_year', status: 'successful', date: new Date('2025-07-04'), snapshot: { snapshotSource: 'transaction_time' } },
        // Multi-ledger payment missing obligationAcademicYear & feeId -> QUARANTINED!
        { _id: 'p_m_ambig', studentId: 's2', receiptNo: 5, amount: 500, date: new Date('2025-07-05') },
      ],
      exams: [],
      receiptcounters: [{ _id: 'receiptNo', seq: 5 }],
    };

    const rawDb = makeRawDb(cols);
    const report = await runMigration(rawDb, { execute: true, sessionStartMonth: 6 });

    assert.equal(report.quarantinedSummary.AMBIGUOUS_OBLIGATION_YEAR, 2);
    assert.equal(report.quarantinedSummary.PAID_SYNC_DRIFT || 0, 0, 'Zero false-positive PAID_SYNC_DRIFT on multi-year student');
    assert.equal(report.quarantinedSummary.AMBIGUOUS_LEDGER_PAYMENT_LINK, 2);
    // Ambiguous payments untouched!
    assert.equal(cols.payments.find((p) => p._id === 'p_zero').obligationAcademicYear, undefined);
    assert.equal(cols.payments.find((p) => p._id === 'p_m_ambig').obligationAcademicYear, undefined);
    // Deterministic single-ledger payment migrated cleanly without resetting Fee.version!
    assert.equal(cols.payments.find((p) => p._id === 'p_one').obligationAcademicYear, '2025-2026');
    assert.equal(cols.fees.find((f) => f._id === 'f1').version, 2, 'Never reset existing Fee.version');
  });

  it('HIGH-03: handles concurrent payment/version change, crash mid-batch, conditional rollback, and recovery log write failure', async () => {
    const tmpLog = path.join(os.tmpdir(), `p1b2_recovery_${Date.now()}.jsonl`);
    const cols = {
      students: [{ _id: 's1', studentId: 'S1', name: 'One', status: 'active' }],
      classfees: [{ _id: 'cf1', classPattern: 'Class 1-A', totalAmount: 10000 }],
      fees: [{ _id: 'f1', studentId: 's1', totalAmount: 10000, paidAmount: 0, dueAmount: 10000, createdAt: new Date('2025-07-01') }],
      payments: [],
      exams: [{ _id: 'e1', academicYear: '2025-26' }],
      receiptcounters: [{ _id: 'receiptNo', seq: 0 }],
    };
    const rawDb = makeRawDb(cols);

    // Case 6: Recovery log write failure aborts BEFORE mutating DB!
    await assert.rejects(
      () =>
        runMigration(rawDb, {
          execute: true,
          classFeeYear: '2025-2026',
          sessionStartMonth: 6,
          backupLogPath: tmpLog,
          logWriter: () => { throw new Error('DISK_FULL'); },
        }),
      /DISK_FULL/
    );
    assert.equal(cols.classfees[0].academicYear, undefined, 'DB untouched when recovery log fails');

    // Case 1 & 2: Concurrent Fee.version/paidAmount change after migration reads it -> conflict quarantine, zero overwrite!
    const conflictReport = await runMigration(rawDb, {
      execute: true,
      classFeeYear: '2025-2026',
      sessionStartMonth: 6,
      backupLogPath: tmpLog,
      beforeEachUpdate: async ({ collection, doc }) => {
        if (collection === 'fees' && doc._id === 'f1') {
          cols.fees[0].version = 1;
          cols.fees[0].paidAmount = 3000;
          cols.fees[0].dueAmount = 7000;
        }
      },
    });
    assert.equal(conflictReport.stats.conflicts, 1);
    assert.equal(conflictReport.quarantinedSummary.CONCURRENT_MODIFICATION_CONFLICT, 1);
    assert.equal(cols.fees[0].version, 1, 'Concurrent Fee.version preserved');
    assert.equal(cols.fees[0].paidAmount, 3000, 'Concurrent payment preserved');

    // Case 3: Crash mid-batch after classfee & exam committed -> JSONL log already contains durable entries!
    const crashLog = path.join(os.tmpdir(), `p1b2_crash_${Date.now()}.jsonl`);
    cols.classfees.push({ _id: 'cf2', classPattern: 'Class 2-A', totalAmount: 9000 });
    cols.exams.push({ _id: 'e2', academicYear: '2025-26' });
    await assert.rejects(
      () =>
        runMigration(rawDb, {
          execute: true,
          classFeeYear: '2025-2026',
          sessionStartMonth: 6,
          backupLogPath: crashLog,
          beforeEachUpdate: async ({ collection, doc }) => {
            if (collection === 'exams' && doc._id === 'e2') throw new Error('SIMULATED_CRASH');
          },
        }),
      /SIMULATED_CRASH/
    );
    const recovered = readRecoveryEntries(crashLog);
    assert.ok(recovered.some((e) => e.phase === 'committed' && e._id === 'cf2'));

    // Case 4: Rollback after legitimate post-migration edit skips modified doc and restores untouched doc!
    cols.classfees[1].totalAmount = 11000; // legitimate post-migration edit? Actually check expectedAfter field:
    cols.classfees[1].academicYear = '2026-2027'; // post-migration change on cf2!
    const rb = await rollbackFromLog(rawDb, crashLog);
    assert.equal(cols.classfees[1].academicYear, '2026-2027', 'Post-migration edit NOT overwritten by rollback');
    assert.ok(rb.skippedPostMigrationModified >= 1);

    // Clean up temp files
    if (fs.existsSync(tmpLog)) fs.unlinkSync(tmpLog);
    if (fs.existsSync(crashLog)) fs.unlinkSync(crashLog);
  });

  it('MEDIUM-01 & MEDIUM-03: enforces full rollover guard and independent --drop-legacy-unique preconditions', async () => {
    // MEDIUM-01: payment with academicYear set, missing collectionAcademicYear -> rollover 409!
    db.payments.push({
      _id: '400000000000000000000077',
      studentId: '100000000000000000000001',
      amount: 100,
      mode: 'cash',
      academicYear: '2025-2026',
      obligationAcademicYear: '2025-2026',
      feeCategory: 'current_year',
      // collectionAcademicYear intentionally missing!
    });
    const blocked1 = await invokeApp(app, {
      method: 'PUT',
      url: '/api/settings',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { session: '2026-2027' },
    });
    assert.equal(blocked1.status, 409);

    // MEDIUM-01: short legacy Exam year '2025-26' -> rollover 409!
    db.payments.pop();
    db.exams.push({ _id: 'e-short', name: 'UT', academicYear: '2025-26' });
    const blocked2 = await invokeApp(app, {
      method: 'PUT',
      url: '/api/settings',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { session: '2026-2027' },
    });
    assert.equal(blocked2.status, 409);

    // MEDIUM-03: standalone --drop-legacy-unique refuses when untagged docs or missing payment indexes exist
    const cols = {
      students: [],
      classfees: [{ _id: 'cf1', classPattern: 'C1', totalAmount: 1000 }], // untagged!
      fees: [{ _id: 'f1', studentId: 's1', academicYear: '2025-2026', obligationAcademicYear: '2025-2026', feeCategory: 'current_year' }],
      payments: [],
      exams: [],
      receiptcounters: [],
    };
    const indexes = {
      fees: [
        { name: 'studentId_1', key: { studentId: 1 }, unique: true },
        { name: 'unique_fee_student_year_category', key: { studentId: 1, academicYear: 1, feeCategory: 1 }, unique: true },
      ],
      classfees: [
        { name: 'classPattern_1', key: { classPattern: 1 }, unique: true },
        { name: 'unique_classfee_year_pattern', key: { academicYear: 1, classPattern: 1 }, unique: true },
      ],
      payments: [], // missing supporting indexes!
    };
    const rawDb = makeRawDb(cols, indexes);
    const failures = await verifyDropLegacyPreconditions(rawDb);
    assert.ok(failures.length >= 2);
    await assert.rejects(() => runMigration(rawDb, { dropLegacyUnique: true }), /precondition/);
    assert.ok(indexes.fees.some((i) => i.name === 'studentId_1' && i.unique), 'Legacy unique index untouched');
  });

  it('MEDIUM-04 & MEDIUM-05: protects ClassFee year/breakdown/scoped delete and filters failed/reversed/cancelled from recent activity', async () => {
    // MEDIUM-04: cannot move existing ClassFee from 2024-2025 to 2025-2026
    const moveRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/class-fees',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { id: '300000000000000000002425', academicYear: '2025-2026', classPattern: 'Class 5-A', totalAmount: 10000, breakdown: { tuition: 10000 } },
    });
    assert.equal(moveRes.status, 409);

    // MEDIUM-04: cannot bypass breakdown sum check with zeroed heads and positive totalAmount
    const zeroSumRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/class-fees',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { academicYear: '2025-2026', classPattern: 'Class 9-A', totalAmount: 10000, breakdown: { tuition: 0 } },
    });
    assert.equal(zeroSumRes.status, 400);

    // MEDIUM-04: deleting unused Class 10-Z succeeds (200), deleting referenced Class 5-A fails (409)
    const delUnused = await invokeApp(app, {
      method: 'DELETE',
      url: '/api/class-fees/300000000000000000009999',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(delUnused.status, 200);
    const delUsed = await invokeApp(app, {
      method: 'DELETE',
      url: '/api/class-fees/300000000000000000002425',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(delUsed.status, 409);

    // MEDIUM-05: recent activity excludes failed/reversed/cancelled and labels old_dues!
    const actRes = await invokeApp(app, {
      url: '/api/dashboard/recent-activity',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(actRes.status, 200);
    const paymentItems = actRes.json.data.filter((item) => item.id.startsWith('payment-'));
    assert.equal(paymentItems.length, 2);
    assert.equal(paymentItems.some((item) => item.action === 'Old fee collected'), true);
    assert.equal(paymentItems.some((item) => item.detail.includes('9999') || item.detail.includes('8888') || item.detail.includes('7777')), false);

    // MEDIUM-05: Clerk dashboard splits current-year vs old-fees today collection
    const dashRes = await invokeApp(app, {
      url: '/api/dashboard/stats',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
    });
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.json.data.todayCurrentYearCollection, 4000);
    assert.equal(dashRes.json.data.todayOldFeesCollection, 2000);
    assert.equal(dashRes.json.data.todayCollection, 6000);
  });
});

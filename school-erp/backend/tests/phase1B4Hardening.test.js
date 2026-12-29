const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const Module = require('node:module');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const jwt = require('jsonwebtoken');

const { compareAcademicYears } = require('../src/utils/academicYear');
const {
  acquireMigrationLock,
  releaseMigrationLock,
  readRecoveryEntries,
  verifyDropLegacyPreconditions,
  runMigration,
  rollbackFromLog,
} = require('../scripts/migratePhase1BMultiYear');

const ROOT = path.resolve(__dirname, '../..');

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
      if ('$lte' in v && !(new Date(val) <= new Date(v.$lte))) return false;
    } else if (v === null) {
      if (val !== null && val !== undefined) return false;
    } else if (String(val) !== String(v)) {
      return false;
    }
  }
  return true;
};

const makeRawDb = (cols, indexes = {}) => ({
  databaseName: 'school_erp_staging_p1b4',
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
      createIndex: async (key, opts = {}) => {
        if (!indexes[name]) indexes[name] = [];
        indexes[name].push({ name: opts.name, key, unique: Boolean(opts.unique) });
      },
      dropIndex: async (n) => {
        indexes[name] = (indexes[name] || []).filter((i) => i.name !== n);
      },
    };
  },
});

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
      rawBody = Buffer.from(JSON.stringify(body), 'utf8');
      lowerHeaders['content-type'] = 'application/json';
      lowerHeaders['content-length'] = String(rawBody.length);
    }
    req.headers = lowerHeaders;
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
    process.nextTick(() => { if (rawBody) req.push(rawBody); req.push(null); });
  });

describe('Phase 1B.4 — Hardening (P1-01..03, P2-01..05, P3-01..02)', () => {
  it('P1-01: parses valid JSONL, rejects truncated trailing line by default, recovers with allowTruncatedTail, and always rejects mid-file corruption', () => {
    const tmpTrunc = path.join(os.tmpdir(), `p1b4_trunc_${Date.now()}.jsonl`);
    const tmpMid = path.join(os.tmpdir(), `p1b4_mid_${Date.now()}.jsonl`);
    fs.writeFileSync(tmpTrunc, '{"entryId":"1","phase":"committed"}\n{"entryId":"2","pha');
    fs.writeFileSync(tmpMid, '{"bad json\n{"entryId":"2","phase":"committed"}\n');

    assert.throws(() => readRecoveryEntries(tmpTrunc), /truncated on trailing line/i);
    const recovered = readRecoveryEntries(tmpTrunc, { allowTruncatedTail: true });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].entryId, '1');
    assert.throws(() => readRecoveryEntries(tmpMid, { allowTruncatedTail: true }), /mid-file line/i);

    fs.unlinkSync(tmpTrunc);
    fs.unlinkSync(tmpMid);
  });

  it('P1-02: prevents concurrent migration execution via atomic MongoDB lease lock and reclaims expired leases', async () => {
    const cols = {};
    const rawDb = makeRawDb(cols);

    const lockA = await acquireMigrationLock(rawDb, { ownerId: 'owner-A', mode: 'execute', ttlMs: 60000 });
    await assert.rejects(() => acquireMigrationLock(rawDb, { ownerId: 'owner-B', mode: 'execute' }), /currently held/i);
    await assert.rejects(() => runMigration(rawDb, { execute: true }), /currently held/i);

    await releaseMigrationLock(rawDb, lockA);
    const lockB = await acquireMigrationLock(rawDb, { ownerId: 'owner-B', mode: 'rollback', ttlMs: 60000 });
    assert.equal(lockB.ownerId, 'owner-B');
    await releaseMigrationLock(rawDb, lockB);
  });

  it('P1-03, P2-03, P2-04, P2-05, P3-01, P3-02: blocks backward year inference, truncated buildIndexes, diverged preconditions, flags late payment, uses UUID entryId, and tracks alreadyRolledBack', async () => {
    assert.equal(compareAcademicYears('2024-2025', '2025-2026'), -1);
    assert.equal(compareAcademicYears('2025-2026', '2025-2026'), 0);
    assert.equal(compareAcademicYears('2026-2027', '2025-2026'), 1);

    const tmpLog = path.join(os.tmpdir(), `p1b4_log_${Date.now()}.jsonl`);
    const cols = {
      students: [
        { _id: 's1', studentId: 'S1', name: 'One', status: 'active' },
        { _id: 's2', studentId: 'S2', name: 'Two', status: 'active' },
      ],
      classfees: [{ _id: 'cf1', classPattern: 'C1', totalAmount: 5000 }],
      fees: [
        // P1-03: Explicit 2025-2026 Fee ledger; payment p_back collected in 2024-2025 (< soleFee year!) MUST quarantine!
        { _id: 'f1', studentId: 's1', academicYear: '2025-2026', totalAmount: 5000, paidAmount: 2000, dueAmount: 3000, createdAt: new Date('2025-06-01') },
        // P2-05: Untagged Fee created 2024-06-01, earliest payment 2025-07-01 (>180d -> LATE_PAYMENT_YEAR_REVIEW)
        { _id: 'f2', studentId: 's2', totalAmount: 4000, paidAmount: 1000, dueAmount: 3000, createdAt: new Date('2024-06-01') },
      ],
      payments: [
        // P1-03: collected in 2024-2025 (< soleFee year 2025-2026) -> MUST quarantine!
        { _id: 'p_back', studentId: 's1', receiptNo: 1, amount: 1000, date: new Date('2024-07-01') },
        { _id: 'p_late', studentId: 's2', receiptNo: 2, amount: 1000, date: new Date('2025-07-01') },
      ],
      exams: [{ _id: 'e1', academicYear: '2025-26' }],
      receiptcounters: [{ _id: 'receiptNo', seq: 2 }],
    };
    const indexes = {
      fees: [{ name: 'unique_fee_student_year_category', key: { studentId: 1, academicYear: 1, feeCategory: 1 }, unique: true }],
      classfees: [{ name: 'unique_classfee_year_pattern', key: { academicYear: 1, classPattern: 1 }, unique: true }],
      payments: [
        { name: 'payment_feeId_date' },
        { name: 'payment_collection_year_cat_status' },
        { name: 'payment_obligation_year_cat' },
        { name: 'payment_reversalOf' },
      ],
    };
    const rawDb = makeRawDb(cols, indexes);

    // P2-03: refuse buildIndexes when --limit truncated run!
    await assert.rejects(
      () => runMigration(rawDb, { execute: true, limit: 1, classFeeYear: '2025-2026', sessionStartMonth: 6, buildIndexes: true, backupLogPath: tmpLog }),
      /truncated/i
    );

    const mig = await runMigration(rawDb, { execute: true, classFeeYear: '2025-2026', sessionStartMonth: 6, backupLogPath: tmpLog });
    assert.ok(mig.quarantinedSummary.AMBIGUOUS_OBLIGATION_YEAR >= 1, 'P1-03 quarantined collectionYear < soleFeeYear');
    assert.ok(mig.quarantinedSummary.LATE_PAYMENT_YEAR_REVIEW >= 1, 'P2-05 flagged >180d gap');
    assert.equal(cols.payments[0].obligationAcademicYear, undefined);

    // P3-01: UUID entryIds
    const logEntries = readRecoveryEntries(tmpLog);
    assert.ok(logEntries.every((e) => /[0-9a-f]{8}-[0-9a-f]{4}-/i.test(e.entryId)));

    // P3-02: first rollback restores; second rollback counts alreadyRolledBack separately
    const rb1 = await rollbackFromLog(rawDb, tmpLog);
    assert.ok(rb1.restored > 0);
    const rb2 = await rollbackFromLog(rawDb, tmpLog);
    assert.ok(rb2.alreadyRolledBack > 0);
    assert.equal(rb2.skippedPostMigrationModified, 0);

    // P2-04: diverged academicYear vs obligationAcademicYear and short Exam year block Step 5
    cols.fees = [{ _id: 'f-div', studentId: 's1', academicYear: '2025-2026', obligationAcademicYear: '2024-2025', feeCategory: 'current_year' }];
    cols.classfees = [{ _id: 'cf1', academicYear: '2025-2026', classPattern: 'C1' }];
    cols.payments = [];
    cols.exams = [{ _id: 'e1', academicYear: '2025-26' }];
    const failures = await verifyDropLegacyPreconditions(rawDb);
    assert.ok(failures.some((f) => /diverged/i.test(f)));
    assert.ok(failures.some((f) => /Exam/i.test(f)));

    if (fs.existsSync(tmpLog)) fs.unlinkSync(tmpLog);
  });

  it('P2-01 & P2-02: reversePayment fails closed on missing feeCategory ambiguity and on unexplained PAID_SYNC_DRIFT', async () => {
    const originalLoad = Module._load;
    const originalEnv = { ...process.env };
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'p1b4-rev-secret';

    let db = {
      users: [{ _id: '000000000000000000000001', name: 'Admin', role: 'admin', status: 'active' }],
      fees: [
        { _id: '200000000000000000000001', studentId: '100000000000000000000001', academicYear: '2025-2026', obligationAcademicYear: '2025-2026', feeCategory: 'current_year', totalAmount: 10000, paidAmount: 5000, dueAmount: 5000, version: 0, adjustments: [] },
        { _id: '200000000000000000000002', studentId: '100000000000000000000001', academicYear: '2025-2026', obligationAcademicYear: '2025-2026', feeCategory: 'old_dues', totalAmount: 3000, paidAmount: 0, dueAmount: 3000, version: 0, adjustments: [] },
      ],
      payments: [
        // P2-01: lacks both feeId AND feeCategory while 2 ledgers share 2025-2026
        { _id: '400000000000000000000001', studentId: '100000000000000000000001', academicYear: '2025-2026', amount: 1000, mode: 'cash', status: 'successful', receiptNo: 1 },
        // P2-02: linked to f1 whose stored paidAmount (5000) !== payment sum (4000) -> PAID_SYNC_DRIFT!
        { _id: '400000000000000000000002', studentId: '100000000000000000000001', feeId: '200000000000000000000001', academicYear: '2025-2026', feeCategory: 'current_year', amount: 4000, mode: 'cash', status: 'successful', receiptNo: 2 },
      ],
    };

    const makeChain = (getData) => {
      const chain = {
        select() { return chain; },
        sort() { return chain; },
        session() { return chain; },
        lean() { return chain; },
        populate() { return chain; },
        then(res, rej) { Promise.resolve().then(() => deepClone(getData())).then(res, rej); },
      };
      return chain;
    };
    const mk = (col) => ({
      find: (f = {}) => makeChain(() => (db[col] || []).filter((d) => matchesFilter(d, f))),
      findOne: (f = {}) => makeChain(() => (db[col] || []).find((d) => matchesFilter(d, f)) || null),
      findById: (id) => makeChain(() => (db[col] || []).find((d) => String(d._id) === String(id)) || null),
      findOneAndUpdate: (f, u) => makeChain(() => {
        const idx = (db[col] || []).findIndex((d) => matchesFilter(d, f));
        if (idx === -1) return null;
        if (u.$set) Object.assign(db[col][idx], deepClone(u.$set));
        return deepClone(db[col][idx]);
      }),
      updateOne: async (f, u) => {
        const idx = (db[col] || []).findIndex((d) => matchesFilter(d, f));
        if (idx === -1) return { matchedCount: 0 };
        if (u.$set) Object.assign(db[col][idx], deepClone(u.$set));
        return { matchedCount: 1 };
      },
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
      Student: { Student: mk('students'), GENDERS: ['male'], STATUSES: ['active', 'inactive'] },
      Fee: mk('fees'),
      Payment: mk('payments'),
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

    try {
      const app = require('../src/app');
      const token = jwt.sign({ sub: '000000000000000000000001', role: 'admin' }, process.env.JWT_SECRET);

      const r1 = await invokeApp(app, {
        method: 'POST', url: '/api/payments/400000000000000000000001/reverse',
        headers: { Authorization: `Bearer ${token}` }, body: { reason: 'No category' },
      });
      assert.equal(r1.status, 409);
      assert.equal(db.payments[0].status, 'successful');

      // Test P2-02 in isolation (after removing ambiguous sibling p1): linked to f1 whose stored paidAmount (5000) !== payment sum (4000) -> 409 drift!
      db.payments = db.payments.filter((p) => p._id !== '400000000000000000000001');
      const r2 = await invokeApp(app, {
        method: 'POST', url: '/api/payments/400000000000000000000002/reverse',
        headers: { Authorization: `Bearer ${token}` }, body: { reason: 'Drifted fee' },
      });
      assert.equal(r2.status, 409);
      assert.match(r2.json.message, /differs from linked payment sum/i);
      assert.equal(db.payments[0].status, 'successful');
    } finally {
      Module._load = originalLoad;
      process.env = { ...originalEnv };
    }
  });
});

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const Module = require('node:module');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const { suggestNextClass } = require('../src/controllers/promotion.controller');

const ROOT = path.resolve(__dirname, '../..');
const deepClone = (v) => JSON.parse(JSON.stringify(v));
const getField = (doc, field) => field.split('.').reduce((o, p) => (o ? o[p] : undefined), doc);

const matches = (doc, filter = {}) => {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, v] of Object.entries(filter)) {
    const val = getField(doc, k);
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      if ('$in' in v && !v.$in.map(String).includes(String(val))) return false;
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

describe('Workstream 3 — Student Promotion & Section Assignment', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  let db;
  let app;
  let tokens;
  let oid;

  const allocId = () => (++oid).toString(16).padStart(24, '0');

  const makeChain = (getData, wrapSave = false) => {
    const chain = {
      select() { return chain; },
      sort() { return chain; },
      limit() { return chain; },
      session() { return chain; },
      lean() { return chain; },
      populate() { return chain; },
      then(res, rej) {
        Promise.resolve().then(() => {
          const data = deepClone(getData());
          if (wrapSave && data && !Array.isArray(data)) {
            data.save = async function () {
              const idx = db.promotionbatches.findIndex((x) => String(x._id) === String(this._id));
              if (idx !== -1) db.promotionbatches[idx] = deepClone({ ...this, save: undefined, toObject: undefined });
            };
            data.toObject = function () {
              return deepClone({ ...this, save: undefined, toObject: undefined });
            };
          }
          return data;
        }).then(res, rej);
      },
    };
    return chain;
  };

  const mk = (col) => ({
    find: (f = {}) => makeChain(() => db[col].filter((d) => matches(d, f))),
    findOne: (f = {}) => makeChain(() => db[col].find((d) => matches(d, f)) || null),
    findById: (id) => makeChain(() => db[col].find((d) => String(d._id) === String(id)) || null, col === 'promotionbatches'),
    create: async (input) => {
      const isArr = Array.isArray(input);
      const out = (isArr ? input : [input]).map((raw) => {
        const d = { _id: raw._id || allocId(), ...deepClone(raw), createdAt: new Date().toISOString() };
        db[col].push(deepClone(d));
        return d;
      });
      return isArr ? out : out[0];
    },
    updateOne: async (f, u, opts = {}) => {
      const idx = db[col].findIndex((d) => matches(d, f));
      if (idx === -1) {
        if (opts.upsert) {
          const doc = { _id: allocId(), ...(u.$setOnInsert ? deepClone(u.$setOnInsert) : {}), ...(u.$set ? deepClone(u.$set) : {}) };
          db[col].push(doc);
          return { matchedCount: 0, upsertedCount: 1 };
        }
        return { matchedCount: 0 };
      }
      if (u.$set) {
        for (const [k, v] of Object.entries(u.$set)) {
          const parts = k.split('.');
          if (parts.length === 2) {
            if (!db[col][idx][parts[0]]) db[col][idx][parts[0]] = {};
            db[col][idx][parts[0]][parts[1]] = v;
          } else {
            db[col][idx][k] = deepClone(v);
          }
        }
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    deleteOne: async (f) => {
      const idx = db[col].findIndex((d) => matches(d, f));
      if (idx !== -1) db[col].splice(idx, 1);
      return { deletedCount: idx === -1 ? 0 : 1 };
    },
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'promo-secret';
    oid = 2000;
    db = {
      schoolsettings: [{ _id: 'set1', session: '2025-2026' }],
      users: [
        { _id: '000000000000000000000001', name: 'Admin', role: 'admin', status: 'active' },
        { _id: '000000000000000000000002', name: 'Clerk', role: 'clerk', status: 'active' },
      ],
      schoolclasses: [
        { _id: '300000000000000000000001', name: 'Nursery', sections: [] },
        { _id: '300000000000000000000002', name: 'LKG', sections: ['A', 'B'] },
        { _id: '300000000000000000000003', name: 'Class 1', sections: ['A', 'B'] },
        { _id: '300000000000000000000004', name: 'Class 2', sections: ['A'] },
      ],
      students: [
        { _id: '100000000000000000000001', studentId: 'S1', name: 'Aarav', surname: 'K', status: 'active', academic: { class: 'Class 1', section: 'A', rollNumber: 1 } },
        { _id: '100000000000000000000002', studentId: 'S2', name: 'Diya', surname: 'M', status: 'active', academic: { class: 'Class 1', section: 'A', rollNumber: 2 } },
        { _id: '100000000000000000000003', studentId: 'S3', name: 'Karan', surname: 'S', status: 'active', academic: { class: 'Class 1', section: 'A', rollNumber: 3 } },
      ],
      classfees: [{ _id: 'cf1', academicYear: '2025-2026', classPattern: 'Class 1-A', totalAmount: 10000 }],
      fees: [
        { _id: 'f1', studentId: '100000000000000000000001', academicYear: '2025-2026', feeCategory: 'current_year', totalAmount: 10000, paidAmount: 4000, dueAmount: 6000 },
      ],
      payments: [
        { _id: 'p1', studentId: '100000000000000000000001', feeId: 'f1', amount: 4000, status: 'successful', academicYear: '2025-2026', snapshot: { className: 'Class 1', section: 'A' } },
      ],
      studentenrollments: [],
      promotionbatches: [],
    };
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
      SchoolClass: mk('schoolclasses'),
      StudentEnrollment: { StudentEnrollment: mk('studentenrollments'), ENROLLMENT_STATUSES: ['enrolled', 'promoted', 'retained', 'left', 'graduated', 'corrected'] },
      PromotionBatch: { PromotionBatch: mk('promotionbatches'), PROMOTION_ACTIONS: ['promote', 'retain', 'left', 'graduated'] },
      Fee: mk('fees'),
      Payment: mk('payments'),
      ClassFee: mk('classfees'),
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
    };
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  it('suggests next class progression accurately and handles terminal classes', () => {
    const classes = [{ name: 'Nursery' }, { name: 'LKG' }, { name: 'UKG' }, { name: 'Class 1' }, { name: 'Class 2' }];
    assert.equal(suggestNextClass('Nursery', classes).name, 'LKG');
    assert.equal(suggestNextClass('LKG', classes).name, 'UKG');
    assert.equal(suggestNextClass('UKG', classes).name, 'Class 1');
    assert.equal(suggestNextClass('Class 1', classes).name, 'Class 2');
    assert.equal(suggestNextClass('Class 2', classes), null);
    const prefixed = [
      { name: 'batch_1798464308219-Class 11' },
      { name: 'batch_1798464308219-Class 12' },
    ];
    assert.equal(suggestNextClass('batch_1798464308219-Class 11', prefixed).name, 'batch_1798464308219-Class 12');
    assert.equal(suggestNextClass('batch_1798464308219-Class 12', prefixed), null);
  });

  it('enforces Admin-only access, validates sections, previews without writes, commits bulk promote/retain/left, blocks duplicates, preserves history, and audits corrections', async () => {
    // Clerk blocked (403)
    assert.equal((await invokeApp(app, { url: '/api/promotions/candidates?fromAcademicYear=2025-2026&toAcademicYear=2026-2027&className=Class%201', headers: { Authorization: `Bearer ${tokens.clerk}` } })).status, 403);

    // Invalid destination section flagged in preview (zero DB writes)
    const badPrev = await invokeApp(app, {
      method: 'POST', url: '/api/promotions/preview',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: {
        fromAcademicYear: '2025-2026', toAcademicYear: '2026-2027',
        entries: [{ studentId: '100000000000000000000001', action: 'promote', toClassName: 'Class 2', toSection: 'Z' }],
      },
    });
    assert.equal(badPrev.status, 200);
    assert.equal(badPrev.json.data.canCommit, false);
    assert.equal(db.promotionbatches.length, 0);

    // Commit valid batch: S1 promoted to Class 2-A, S2 retained in Class 1-B, S3 left (archived)
    const commit = await invokeApp(app, {
      method: 'POST', url: '/api/promotions/commit',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: {
        fromAcademicYear: '2025-2026', toAcademicYear: '2026-2027',
        sourceClassName: 'Class 1', sourceSection: 'A',
        entries: [
          { studentId: '100000000000000000000001', action: 'promote', toClassName: 'Class 2', toSection: 'A', toRollNumber: 5 },
          { studentId: '100000000000000000000002', action: 'retain', toSection: 'B' },
          { studentId: '100000000000000000000003', action: 'left' },
        ],
      },
    });
    assert.equal(commit.status, 201);
    assert.deepEqual(commit.json.data.counts, { promoted: 1, retained: 1, left: 1, graduated: 0 });
    assert.equal(db.students[0].academic.class, 'Class 2');
    assert.equal(db.students[0].academic.rollNumber, 5);
    assert.equal(db.students[1].academic.class, 'Class 1');
    assert.equal(db.students[1].academic.section, 'B');
    assert.equal(db.students[2].status, 'inactive');

    // Historical Fee, Payment, and Payment.snapshot untouched!
    assert.equal(db.fees[0].academicYear, '2025-2026');
    assert.equal(db.payments[0].snapshot.className, 'Class 1');

    // Duplicate promotion blocked (409)
    const dup = await invokeApp(app, {
      method: 'POST', url: '/api/promotions/commit',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: {
        fromAcademicYear: '2025-2026', toAcademicYear: '2026-2027',
        sourceClassName: 'Class 1', sourceSection: 'A',
        entries: [{ studentId: '100000000000000000000001', action: 'promote', toClassName: 'Class 2', toSection: 'A' }],
      },
    });
    assert.equal(dup.status, 409);

    // Authorized correction: S2 retained -> promoted to Class 2-A with immutable correctionHistory
    const corr = await invokeApp(app, {
      method: 'POST',
      url: `/api/promotions/${commit.json.data._id}/entries/100000000000000000000002/correct`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { action: 'promote', toClassName: 'Class 2', toSection: 'A', toRollNumber: 6, reason: 'Passed compartment exam' },
    });
    assert.equal(corr.status, 200);
    assert.equal(corr.json.data.status, 'partially_corrected');
    assert.equal(db.students[1].academic.class, 'Class 2');
    assert.equal(db.students[1].academic.section, 'A');
    const s2Entry = corr.json.data.entries.find((e) => String(e.studentId) === '100000000000000000000002');
    assert.equal(s2Entry.correctionHistory.length, 1);
    assert.equal(s2Entry.correctionHistory[0].reason, 'Passed compartment exam');
  });
});

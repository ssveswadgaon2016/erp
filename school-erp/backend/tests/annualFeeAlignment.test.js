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

const applyUpdate = (target, update = {}) => {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      target[k] = deepClone(v);
    }
  }
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) {
      target[k] = Number(target[k] || 0) + Number(v);
    }
  }
  if (update.$push) {
    for (const [k, v] of Object.entries(update.$push)) {
      if (!Array.isArray(target[k])) target[k] = [];
      if (v && Array.isArray(v.$each)) target[k].push(...deepClone(v.$each));
      else target[k].push(deepClone(v));
    }
  }
  target.updatedAt = new Date().toISOString();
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
    res.write = (c) => {
      if (c) chunks.push(Buffer.from(c));
      return true;
    };
    const origEnd = res.end.bind(res);
    res.end = (c, enc, cb) => {
      if (c) chunks.push(Buffer.from(c));
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      resolve({ status: res.statusCode, json, text });
      return origEnd(null, enc, cb);
    };
    app.handle(req, res, (e) => {
      if (e) reject(e);
    });
    process.nextTick(() => {
      if (raw) req.push(raw);
      req.push(null);
    });
  });

describe('Annual Fee Configuration Alignment — Year Overrides, Historical Reads, Confirmation & Audit', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  let db;
  let app;
  let tokens;
  let oid;
  let seq;
  let tsCounter;

  const allocId = () => (++oid).toString(16).padStart(24, '0');
  const nextIso = () => new Date(Date.parse('2026-07-01T10:00:00.000Z') + (++tsCounter) * 1000).toISOString();

  const wrapStudentDoc = (raw) => {
    if (!raw) return null;
    const doc = deepClone(raw);
    doc.toObject = function () {
      return deepClone({ ...this, save: undefined, toObject: undefined });
    };
    doc.save = async function () {
      const idx = db.students.findIndex((s) => String(s._id) === String(this._id));
      const plain = deepClone({ ...this, save: undefined, toObject: undefined, updatedAt: nextIso() });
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
    exists: async (f = {}) => {
      const hit = db[col].find((d) => matches(d, f));
      return hit ? { _id: hit._id } : null;
    },
    create: async (input) => {
      const isArr = Array.isArray(input);
      const out = (isArr ? input : [input]).map((raw) => {
        const ts = nextIso();
        const doc = { _id: raw._id || allocId(), ...deepClone(raw), createdAt: ts, updatedAt: ts };
        db[col].push(deepClone(doc));
        return doc;
      });
      return isArr ? out : out[0];
    },
    updateOne: async (f, u) => {
      const idx = db[col].findIndex((d) => matches(d, f));
      if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(db[col][idx], u);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    findOneAndUpdate: (f, u, opts = {}) =>
      makeChain(() => {
        let idx = db[col].findIndex((d) => matches(d, f));
        if (idx === -1) {
          if (!opts.upsert) return null;
          const ts = nextIso();
          const created = {
            _id: allocId(),
            ...deepClone(u.$setOnInsert || {}),
            createdAt: ts,
            updatedAt: ts,
          };
          applyUpdate(created, u);
          db[col].push(created);
          return created;
        }
        applyUpdate(db[col][idx], u);
        return db[col][idx];
      }, { col, wrapDoc: col === 'students' }),
    findByIdAndUpdate: (id, u) =>
      makeChain(() => {
        const idx = db[col].findIndex((d) => String(d._id) === String(id));
        if (idx === -1) return null;
        if (u.$set || u.$inc || u.$push) {
          applyUpdate(db[col][idx], u);
        } else {
          Object.assign(db[col][idx], deepClone(u), { updatedAt: nextIso() });
        }
        return db[col][idx];
      }, { col, wrapDoc: col === 'students' }),
    findByIdAndDelete: (id) =>
      makeChain(() => {
        const idx = db[col].findIndex((d) => String(d._id) === String(id));
        if (idx === -1) return null;
        return db[col].splice(idx, 1)[0];
      }, { col }),
    ...extra,
  });

  const adminHeaders = () => ({ Authorization: `Bearer ${tokens.admin}` });
  const clerkHeaders = () => ({ Authorization: `Bearer ${tokens.clerk}` });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'af-secret';
    oid = 9000;
    seq = 500;
    tsCounter = 0;

    const adm = '2025-06-01T10:00:00.000Z';
    db = {
      schoolsettings: [{ _id: 'set1', session: '2026-2027' }],
      users: [
        { _id: '000000000000000000000001', name: 'Admin AF', email: 'a@t.local', role: 'admin', status: 'active' },
        { _id: '000000000000000000000002', name: 'Clerk AF', email: 'c@t.local', role: 'clerk', status: 'active' },
      ],
      schoolclasses: [
        { _id: '000000000000000000000205', name: 'Class 5', sections: ['A', 'B'] },
        { _id: '000000000000000000000206', name: 'Class 6', sections: ['A', 'B'] },
      ],
      classfees: [
        {
          _id: '000000000000000000000305',
          academicYear: '2026-2027',
          classPattern: 'Class 5-A',
          totalAmount: 30000,
          breakdown: { tuition: 30000 },
          version: 0,
          auditHistory: [],
          updatedAt: '2026-06-01T10:00:00.000Z',
        },
        {
          _id: '000000000000000000000306',
          academicYear: '2027-2028',
          classPattern: 'Class 6-A',
          totalAmount: 35000,
          breakdown: { tuition: 35000 },
          version: 0,
          auditHistory: [],
          updatedAt: '2026-06-01T10:00:00.000Z',
        },
      ],
      students: [
        {
          _id: '100000000000000000000001',
          studentId: 'SCH-AF1',
          name: 'Aarav',
          surname: 'Desai',
          status: 'active',
          isRTE: false,
          customFee: 25000,
          customFeeReason: 'Legacy sibling concession',
          customFeeOverrides: [],
          customFeeAuditHistory: [],
          parent: { fatherName: 'Raj', motherName: 'Meera', parentContact: '9999999999' },
          academic: { class: 'Class 5', section: 'A', rollNumber: 1, admissionDate: adm },
          createdAt: adm,
          updatedAt: '2026-06-10T10:00:00.000Z',
        },
        {
          _id: '100000000000000000000002',
          studentId: 'SCH-AF2',
          name: 'Diya',
          surname: 'RTE',
          status: 'active',
          isRTE: true,
          customFee: null,
          customFeeReason: '',
          customFeeOverrides: [],
          customFeeAuditHistory: [],
          parent: { fatherName: 'Dev', motherName: 'Anu', parentContact: '9999999998' },
          academic: { class: 'Class 5', section: 'A', rollNumber: 2, admissionDate: adm },
          createdAt: adm,
          updatedAt: '2026-06-10T10:00:00.000Z',
        },
        {
          _id: '100000000000000000000003',
          studentId: 'SCH-AF3',
          name: 'Kabir',
          surname: 'NoHist',
          status: 'active',
          isRTE: false,
          customFee: null,
          customFeeReason: '',
          customFeeOverrides: [],
          customFeeAuditHistory: [],
          parent: { fatherName: 'Om', motherName: 'Sita', parentContact: '9999999997' },
          academic: { class: 'Class 5', section: 'A', rollNumber: 3, admissionDate: adm },
          createdAt: adm,
          updatedAt: '2026-06-10T10:00:00.000Z',
        },
      ],
      studentenrollments: [],
      promotionbatches: [],
      fees: [
        {
          _id: '400000000000000000000001',
          studentId: '100000000000000000000001',
          academicYear: '2026-2027',
          obligationAcademicYear: '2026-2027',
          feeCategory: 'current_year',
          baseFee: 25000,
          discountTotal: 0,
          lateFeeTotal: 0,
          totalAmount: 25000,
          paidAmount: 10000,
          dueAmount: 15000,
          overpaidCredit: 0,
          status: 'partial',
          version: 0,
        },
        {
          _id: '400000000000000000000099',
          studentId: '100000000000000000000001',
          academicYear: '2025-2026',
          obligationAcademicYear: '2025-2026',
          feeCategory: 'old_dues',
          baseFee: 4000,
          discountTotal: 0,
          lateFeeTotal: 0,
          totalAmount: 4000,
          paidAmount: 0,
          dueAmount: 4000,
          overpaidCredit: 0,
          status: 'unpaid',
          version: 0,
        },
      ],
      payments: [
        {
          _id: '500000000000000000000001',
          studentId: '100000000000000000000001',
          feeId: '400000000000000000000001',
          receiptNo: 101,
          amount: 10000,
          mode: 'cash',
          status: 'successful',
          academicYear: '2026-2027',
          obligationAcademicYear: '2026-2027',
          collectionAcademicYear: '2026-2027',
          feeCategory: 'current_year',
          date: '2026-06-15T10:00:00.000Z',
          snapshot: { studentName: 'Aarav Desai', className: 'Class 5', section: 'A', capturedAt: '2026-06-15T10:00:00.000Z' },
        },
      ],
      assignments: [],
      attendances: [],
      expenses: [],
      financialaccounts: [],
      ledgerentries: [],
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
        try {
          await fn();
        } catch (e) {
          db = snap;
          throw e;
        }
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
    const classFeeModel = mk('classfees', {
      collection: {
        indexes: async () => [
          { name: 'unique_classfee_year_pattern', key: { academicYear: 1, classPattern: 1 }, unique: true },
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
      [path.join(ROOT, 'backend/src/models/StudentEnrollment.js')]: { StudentEnrollment: mk('studentenrollments') },
      [path.join(ROOT, 'backend/src/models/PromotionBatch.js')]: { PromotionBatch: mk('promotionbatches'), PROMOTION_ACTIONS: ['promoted', 'retained', 'left', 'graduated'] },
      [path.join(ROOT, 'backend/src/models/Fee.js')]: feeModel,
      [path.join(ROOT, 'backend/src/models/Payment.js')]: paymentModel,
      [path.join(ROOT, 'backend/src/models/ClassFee.js')]: classFeeModel,
      [path.join(ROOT, 'backend/src/models/SchoolSetting.js')]: mk('schoolsettings'),
      [path.join(ROOT, 'backend/src/models/Assignment.js')]: mk('assignments'),
      [path.join(ROOT, 'backend/src/models/SchoolClass.js')]: mk('schoolclasses'),
      [path.join(ROOT, 'backend/src/models/Attendance.js')]: mk('attendances'),
      [path.join(ROOT, 'backend/src/models/Expense.js')]: { Expense: mk('expenses'), EXPENSE_CATEGORIES: ['other'] },
      [path.join(ROOT, 'backend/src/models/FinancialAccount.js')]: { FinancialAccount: mk('financialaccounts') },
      [path.join(ROOT, 'backend/src/models/LedgerEntry.js')]: { LedgerEntry: mk('ledgerentries') },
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
      admin: jwt.sign({ sub: '000000000000000000000001', role: 'admin' }, 'af-secret'),
      clerk: jwt.sign({ sub: '000000000000000000000002', role: 'clerk' }, 'af-secret'),
    };
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  it('Change 1: supports year-scoped customFeeOverrides create/update/disable, preserves legacy customFee, enforces RBAC/validation/concurrency & audit', async () => {
    // Clerk cannot modify special fee
    const clerkDeny = await invokeApp(app, {
      method: 'PUT',
      url: '/api/students/100000000000000000000001/special-fee',
      headers: clerkHeaders(),
      body: { academicYear: '2027-2028', customFee: 32000, customFeeReason: 'Merit' },
    });
    assert.equal(clerkDeny.status, 403);

    // Reject fractional customFee & blank reason
    const fracRes = await invokeApp(app, {
      method: 'PUT',
      url: '/api/students/100000000000000000000001/special-fee',
      headers: adminHeaders(),
      body: { academicYear: '2027-2028', customFee: 32000.5, customFeeReason: 'Merit' },
    });
    assert.equal(fracRes.status, 400);

    const noReason = await invokeApp(app, {
      method: 'PUT',
      url: '/api/students/100000000000000000000001/special-fee',
      headers: adminHeaders(),
      body: { academicYear: '2027-2028', customFee: 32000, customFeeReason: '   ' },
    });
    assert.equal(noReason.status, 400);

    // Create year-scoped override for 2027-2028 (must NOT overwrite legacy global customFee=25000 or 2026-2027 Fee ledger!)
    const createRes = await invokeApp(app, {
      method: 'PUT',
      url: '/api/students/100000000000000000000001/special-fee',
      headers: adminHeaders(),
      body: { academicYear: '2027-2028', customFee: 32000, customFeeReason: 'Merit scholarship 2027-28' },
    });
    assert.equal(createRes.status, 200);
    const stu = db.students.find((s) => s._id === '100000000000000000000001');
    assert.equal(stu.customFee, 25000);
    assert.equal(stu.customFeeOverrides.length, 1);
    assert.equal(stu.customFeeOverrides[0].academicYear, '2027-2028');
    assert.equal(stu.customFeeOverrides[0].customFee, 32000);
    assert.equal(stu.customFeeAuditHistory.at(-1).scope, 'year');
    assert.equal(stu.customFeeAuditHistory.at(-1).academicYear, '2027-2028');
    assert.equal(stu.customFeeAuditHistory.at(-1).action, 'assigned');
    assert.equal(db.fees.find((f) => f._id === '400000000000000000000001').totalAmount, 25000);

    // Optimistic concurrency: stale expectedCustomFee rejected 409
    const staleRes = await invokeApp(app, {
      method: 'PUT',
      url: '/api/students/100000000000000000000001/special-fee',
      headers: adminHeaders(),
      body: {
        academicYear: '2027-2028',
        customFee: 31000,
        customFeeReason: 'Update',
        expectedCustomFee: 29000,
      },
    });
    assert.equal(staleRes.status, 409);

    // Update same year keeps exactly 1 entry (unique per student+year)
    const updRes = await invokeApp(app, {
      method: 'PUT',
      url: '/api/students/100000000000000000000001/special-fee',
      headers: adminHeaders(),
      body: {
        academicYear: '2027-2028',
        customFee: 31000,
        customFeeReason: 'Adjusted merit scholarship',
        expectedCustomFee: 32000,
        expectedUpdatedAt: stu.updatedAt,
      },
    });
    assert.equal(updRes.status, 200);
    const stuAfterUpd = db.students.find((s) => s._id === '100000000000000000000001');
    assert.equal(stuAfterUpd.customFeeOverrides.length, 1);
    assert.equal(stuAfterUpd.customFeeOverrides[0].customFee, 31000);
    assert.equal(stuAfterUpd.customFeeAuditHistory.at(-1).action, 'updated');

    // Explicit null year override for 2026-2027 disables legacy global customFee fallback -> resolves ClassFee (30000)
    const disableRes = await invokeApp(app, {
      method: 'PUT',
      url: '/api/students/100000000000000000000001/special-fee',
      headers: adminHeaders(),
      body: { academicYear: '2026-2027', customFee: null, customFeeReason: 'Use standard class fee for 2026-27' },
    });
    assert.equal(disableRes.status, 200);
    const fee26 = await invokeApp(app, {
      method: 'GET',
      url: '/api/fees/100000000000000000000001?academicYear=2026-2027',
      headers: adminHeaders(),
    });
    assert.equal(fee26.status, 200);
    assert.equal(fee26.json.data.fee.baseFee, 30000);
    assert.equal(fee26.json.data.fee.feeSource, 'class_section');
  });

  it('Change 1: RTE precedence beats both year-scoped and legacy global customFeeOverrides', async () => {
    const res = await invokeApp(app, {
      method: 'PUT',
      url: '/api/students/100000000000000000000002/special-fee',
      headers: adminHeaders(),
      body: { academicYear: '2026-2027', customFee: 18000, customFeeReason: 'Attempt on RTE' },
    });
    assert.equal(res.status, 200);
    assert.match(res.json.message, /RTE/i);

    const feeRes = await invokeApp(app, {
      method: 'GET',
      url: '/api/fees/100000000000000000000002?academicYear=2026-2027',
      headers: adminHeaders(),
    });
    assert.equal(feeRes.status, 200);
    assert.equal(feeRes.json.data.fee.totalAmount, 0);
    assert.equal(feeRes.json.data.fee.feeSource, 'rte');
    assert.equal(feeRes.json.data.fee.status, 'exempt');
  });

  it('Change 1 & 2: Promotion does NOT carry forward legacy customFee; candidates warn; historical reads use StudentEnrollment + Fee.baseFee + historical_unconfigured', async () => {
    // 1. Candidates endpoint surfaces hasPriorCustomFee warning for Aarav (legacy customFee=25000)
    const candRes = await invokeApp(app, {
      method: 'GET',
      url: '/api/promotions/candidates?fromAcademicYear=2026-2027&toAcademicYear=2027-2028&className=Class%205',
      headers: adminHeaders(),
    });
    assert.equal(candRes.status, 200);
    const aaravCand = candRes.json.data.candidates.find((c) => c.studentCode === 'SCH-AF1');
    assert.equal(aaravCand.hasPriorCustomFee, true);
    assert.match(aaravCand.priorCustomFeeNote, /will NOT carry forward/i);

    // 2. Simulate promotion to 2027-2028 Class 6-A (active session moves to 2027-2028)
    db.studentenrollments.push(
      {
        _id: 'enr-26',
        studentId: '100000000000000000000001',
        academicYear: '2026-2027',
        className: 'Class 5',
        section: 'A',
        rollNumber: 1,
        status: 'active',
      },
      {
        _id: 'enr-27',
        studentId: '100000000000000000000001',
        academicYear: '2027-2028',
        className: 'Class 6',
        section: 'A',
        rollNumber: 4,
        promotedFromYear: '2026-2027',
        status: 'active',
      }
    );
    const stu = db.students.find((s) => s._id === '100000000000000000000001');
    stu.academic.class = 'Class 6';
    stu.academic.section = 'A';
    stu.academic.rollNumber = 4;
    db.schoolsettings[0].session = '2027-2028';

    // Current year 2027-2028 must ignore legacy global customFee=25000 and use Class 6-A fee (35000)
    const fee27 = await invokeApp(app, {
      method: 'GET',
      url: '/api/fees/100000000000000000000001?academicYear=2027-2028',
      headers: adminHeaders(),
    });
    assert.equal(fee27.status, 200);
    assert.equal(fee27.json.data.fee.baseFee, 35000);
    assert.equal(fee27.json.data.fee.totalAmount, 35000);
    assert.equal(fee27.json.data.fee.feeSource, 'class_section');
    assert.equal(fee27.json.data.fee.promotedIntoTargetYear, true);

    // Historical 2026-2027 read for Aarav: uses Class 5-A from StudentEnrollment & persisted Fee.baseFee=25000 (not Class 6, not old_dues)
    const feeCountBefore = db.fees.length;
    const payCountBefore = db.payments.length;
    const hist26 = await invokeApp(app, {
      method: 'GET',
      url: '/api/fees/100000000000000000000001?academicYear=2026-2027',
      headers: adminHeaders(),
    });
    assert.equal(hist26.status, 200);
    assert.equal(hist26.json.data.fee.className, 'Class 5');
    assert.equal(hist26.json.data.fee.section, 'A');
    assert.equal(hist26.json.data.fee.baseFee, 25000);
    assert.equal(hist26.json.data.fee.paidAmount, 10000);
    assert.equal(hist26.json.data.fee.dueAmount, 15000);
    assert.equal(hist26.json.data.fee.feeSource, 'historical_ledger');
    assert.equal(db.fees.length, feeCountBefore);
    assert.equal(db.payments.length, payCountBefore);

    // Historical 2026-2027 read for Kabir (no enrollment, no ledger): returns historical_unconfigured without guessing Class 6/current year
    const histMissing = await invokeApp(app, {
      method: 'GET',
      url: '/api/fees/100000000000000000000003?academicYear=2026-2027',
      headers: adminHeaders(),
    });
    assert.equal(histMissing.status, 200);
    assert.equal(histMissing.json.data.fee.feeSource, 'historical_unconfigured');
    assert.equal(histMissing.json.data.fee.historicalMissingData, true);
    assert.equal(histMissing.json.data.fee.status, 'unconfigured');
  });

  it('Change 3 & 4: enforces 409 confirmation after payments, stale preview & version concurrency, blocks year moves, preserves auditHistory & old_dues', async () => {
    // No-payment create for Class 5-B 2026-2027 works directly (201) + logs auditHistory
    const createNoPay = await invokeApp(app, {
      method: 'POST',
      url: '/api/class-fees',
      headers: adminHeaders(),
      body: {
        academicYear: '2026-2027',
        classPattern: 'Class 5-B',
        totalAmount: 28000,
        breakdown: { tuition: 28000 },
        reason: 'Initial 2026-27 Class 5-B setup',
      },
    });
    assert.equal(createNoPay.status, 201);
    assert.equal(createNoPay.json.data.auditHistory.length, 1);
    assert.equal(createNoPay.json.data.auditHistory[0].action, 'created');
    assert.equal(createNoPay.json.data.auditHistory[0].confirmedAfterPayments, false);

    // Moving an existing ClassFee to another academicYear is rejected 409 even with confirmAfterPayments: true
    const moveYear = await invokeApp(app, {
      method: 'POST',
      url: '/api/class-fees',
      headers: adminHeaders(),
      body: {
        id: '000000000000000000000305',
        academicYear: '2027-2028',
        classPattern: 'Class 5-A',
        totalAmount: 31000,
        breakdown: { tuition: 31000 },
        confirmAfterPayments: true,
      },
    });
    assert.equal(moveYear.status, 409);

    // Modifying Class 5-A 2026-2027 AFTER payment exists without confirmation -> HTTP 409 requiresConfirmation
    const blocked = await invokeApp(app, {
      method: 'POST',
      url: '/api/class-fees',
      headers: adminHeaders(),
      body: {
        id: '000000000000000000000305',
        academicYear: '2026-2027',
        classPattern: 'Class 5-A',
        totalAmount: 31000,
        breakdown: { tuition: 31000 },
      },
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.data.requiresConfirmation, true);
    assert.equal(blocked.json.data.paymentCount, 1);
    assert.equal(blocked.json.data.paidStudentsCount, 1);
    assert.equal(blocked.json.data.currentTotalAmount, 30000);
    assert.equal(blocked.json.data.proposedTotalAmount, 31000);
    assert.equal(blocked.json.data.expectedVersion, 0);

    // Stale confirmedPaymentCount rejected 409
    const staleCount = await invokeApp(app, {
      method: 'POST',
      url: '/api/class-fees',
      headers: adminHeaders(),
      body: {
        id: '000000000000000000000305',
        academicYear: '2026-2027',
        classPattern: 'Class 5-A',
        totalAmount: 31000,
        breakdown: { tuition: 31000 },
        confirmAfterPayments: true,
        confirmedPaymentCount: 99,
      },
    });
    assert.equal(staleCount.status, 409);

    // Confirmed update succeeds, bumps version, pushes auditHistory (ignoring forged auditHistory), leaves Payment & old_dues untouched
    const oldPaymentBefore = deepClone(db.payments[0]);
    const oldDuesBefore = deepClone(db.fees.find((f) => f._id === '400000000000000000000099'));
    const confirmed = await invokeApp(app, {
      method: 'POST',
      url: '/api/class-fees',
      headers: adminHeaders(),
      body: {
        id: '000000000000000000000305',
        academicYear: '2026-2027',
        classPattern: 'Class 5-A',
        totalAmount: 31000,
        breakdown: { tuition: 31000 },
        confirmAfterPayments: true,
        confirmedPaymentCount: 1,
        expectedVersion: 0,
        reason: 'Approved mid-year lab revision',
        auditHistory: [], // must be ignored!
      },
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.data.version, 1);
    assert.equal(confirmed.json.data.auditHistory.length, 1);
    assert.equal(confirmed.json.data.auditHistory[0].confirmedAfterPayments, true);
    assert.equal(confirmed.json.data.auditHistory[0].previousTotalAmount, 30000);
    assert.equal(confirmed.json.data.auditHistory[0].newTotalAmount, 31000);
    assert.equal(confirmed.json.data.auditHistory[0].reason, 'Approved mid-year lab revision');
    assert.deepEqual(db.payments[0], oldPaymentBefore);
    assert.deepEqual(db.fees.find((f) => f._id === '400000000000000000000099'), oldDuesBefore);

    // Stale expectedVersion (0 when now 1) rejected 409
    const staleVer = await invokeApp(app, {
      method: 'POST',
      url: '/api/class-fees',
      headers: adminHeaders(),
      body: {
        id: '000000000000000000000305',
        academicYear: '2026-2027',
        classPattern: 'Class 5-A',
        totalAmount: 32000,
        breakdown: { tuition: 32000 },
        confirmAfterPayments: true,
        confirmedPaymentCount: 1,
        expectedVersion: 0,
      },
    });
    assert.equal(staleVer.status, 409);

    // Second update appends (does not replace) auditHistory
    const secondUpd = await invokeApp(app, {
      method: 'POST',
      url: '/api/class-fees',
      headers: adminHeaders(),
      body: {
        id: '000000000000000000000305',
        academicYear: '2026-2027',
        classPattern: 'Class 5-A',
        totalAmount: 32000,
        breakdown: { tuition: 32000 },
        confirmAfterPayments: true,
        confirmedPaymentCount: 1,
        expectedVersion: 1,
        reason: 'Second revision',
        auditHistory: [], // must NOT erase entry 0!
      },
    });
    assert.equal(secondUpd.status, 200);
    assert.equal(secondUpd.json.data.version, 2);
    assert.equal(secondUpd.json.data.auditHistory.length, 2);
    assert.equal(secondUpd.json.data.auditHistory[0].newTotalAmount, 31000);
    assert.equal(secondUpd.json.data.auditHistory[1].newTotalAmount, 32000);
  });
});

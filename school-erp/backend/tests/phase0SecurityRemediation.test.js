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

describe('Phase 0 — Security Remediation (SEC-01 through SEC-07 & Policy Decisions)', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  const deepClone = (v) => JSON.parse(JSON.stringify(v));

  let db;
  let app;
  let tokens;
  let idCounter;

  const nextId = () => {
    idCounter += 1;
    return idCounter.toString(16).padStart(24, '0');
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
        if ('$gte' in v && !(Number(val) >= Number(v.$gte))) return false;
        if ('$lte' in v && !(Number(val) <= Number(v.$lte))) return false;
      } else if (v === null) {
        if (val !== null && val !== undefined) return false;
      } else if (String(val) !== String(v)) {
        return false;
      }
    }
    return true;
  };

  const makeChain = (col, getData) => {
    const chain = {
      select() { return chain; },
      sort() { return chain; },
      skip() { return chain; },
      limit() { return chain; },
      session() { return chain; },
      lean() { return chain; },
      populate() { return chain; },
      then(resolve, reject) {
        Promise.resolve().then(() => deepClone(getData())).then(resolve, reject);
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
    async exists(filter = {}) {
      const hit = db[col].find((d) => matches(d, filter));
      return hit ? { _id: hit._id } : null;
    },
    async countDocuments(filter = {}) {
      return db[col].filter((d) => matches(d, filter)).length;
    },
    async aggregate() {
      return db[col].map((d) => ({
        _id: d._id,
        name: d.name,
        type: d.type,
        status: d.status,
        fileName: d.fileName,
        fileMimeType: d.fileMimeType,
        fileSize: d.fileSize,
        date: d.createdAt,
        studentId: d.studentId,
        student: 'Test',
        hasFile: Boolean(d.fileData),
      }));
    },
    async create(input) {
      const isArr = Array.isArray(input);
      const docs = isArr ? input : [input];
      const out = [];
      for (const raw of docs) {
        const doc = {
          _id: raw._id || nextId(),
          ...deepClone(raw),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          save: async function () {
            const idx = db[col].findIndex((x) => String(x._id) === String(this._id));
            if (idx !== -1) db[col][idx] = { ...db[col][idx], ...this, save: undefined };
            return this;
          },
        };
        db[col].push(deepClone({ ...doc, save: undefined }));
        out.push(doc);
      }
      return isArr ? out : out[0];
    },
    async findByIdAndDelete(id) {
      const idx = db[col].findIndex((d) => String(d._id) === String(id));
      if (idx === -1) return null;
      const [removed] = db[col].splice(idx, 1);
      return removed;
    },
    async updateOne(filter, update) {
      const idx = db[col].findIndex((d) => matches(d, filter));
      if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) Object.assign(db[col][idx], update.$set);
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          db[col][idx][k] = Number(db[col][idx][k] || 0) + Number(v);
        }
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
  });

  const makePdfDataUrl = () => `data:application/pdf;base64,${Buffer.from('%PDF-1.4 sample content').toString('base64')}`;
  const makePngDataUrl = () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    return `data:image/png;base64,${pngBytes.toString('base64')}`;
  };

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'phase0-security-secret';
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    idCounter = 10;

    const now = new Date().toISOString();
    db = {
      schoolsettings: [{ _id: 'set-1', session: '2025-2026', schoolName: 'Test School' }],
      users: [
        { _id: '000000000000000000000001', name: 'Admin', email: 'admin@school.in', role: 'admin', status: 'active' },
        { _id: '000000000000000000000002', name: 'Clerk', email: 'clerk@school.in', role: 'clerk', status: 'active' },
        // Teacher assigned ONLY to Class 2-B in Assignment collection, with STALE assignedClasses=['Class 1-A']
        { _id: '000000000000000000000003', name: 'Teacher 2B', email: 't2b@school.in', role: 'teacher', status: 'active', assignedClasses: ['Class 1-A'] },
      ],
      schoolclasses: [
        { _id: 'c00000000000000000000001', name: 'Class 1', sections: ['A', 'B'] },
        { _id: 'c00000000000000000000002', name: 'Class 2', sections: ['A', 'B'] },
      ],
      assignments: [
        { _id: 'a1', teacherId: '000000000000000000000003', classId: 'c00000000000000000000002', subjectId: 'sub1', sections: ['B'] },
      ],
      classfees: [
        { _id: 'cf1', classPattern: 'Class 1-A', totalAmount: 15000, academicYear: '2025-2026' },
      ],
      students: [
        { _id: '100000000000000000000001', studentId: 'SCH-1A', name: 'Alice 1A', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 1 }, createdAt: now },
        { _id: '100000000000000000000002', studentId: 'SCH-2B', name: 'Bob 2B', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 2', section: 'B', rollNumber: 2 }, createdAt: now },
        { _id: '100000000000000000000003', studentId: 'SCH-EMPTY', name: 'Empty Typo', status: 'active', isRTE: false, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 3 }, createdAt: now },
        { _id: '100000000000000000000004', studentId: 'SCH-RTE', name: 'RTE Kid', status: 'active', isRTE: true, customFee: null, academic: { class: 'Class 1', section: 'A', rollNumber: 4 }, createdAt: now },
      ],
      fees: [],
      studentenrollments: [],
      payments: [
        { _id: 'p1', studentId: '100000000000000000000001', receiptNo: 101, amount: 5000, date: now, mode: 'cash', status: 'successful', academicYear: '2025-2026', obligationAcademicYear: '2025-2026', collectionAcademicYear: '2025-2026', feeCategory: 'current_year' },
      ],
      documentrecords: [
        { _id: '200000000000000000000001', studentId: '100000000000000000000001', name: 'ID Proof', type: 'ID Proof', status: 'Uploaded', fileData: makePdfDataUrl(), fileMimeType: 'application/pdf', uploadedBy: '000000000000000000000002', createdAt: now },
      ],
      marks: [],
      tcprintlogs: [],
      tcduplicaterequests: [],
      attendances: [],
      homeworks: [],
      notices: [],
      exams: [],
    };

    const paymentModel = makeModel('payments');
    paymentModel.allocateReceiptNo = async () => 501;
    paymentModel.resetReceiptCounterSync = () => {};

    // Wrap SchoolSetting.findOne to return saveable doc for updateSchoolSettings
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
          async withTransaction(fn) { await fn(); },
          async endSession() {},
        };
      },
    };

    const modelsByName = {
      User: { User: makeModel('users'), USER_ROLES: ['admin', 'clerk', 'teacher'], USER_STATUSES: ['active', 'inactive'] },
      Student: { Student: makeModel('students'), GENDERS: ['male', 'female', 'other'], STATUSES: ['active', 'inactive'] },
      SchoolClass: makeModel('schoolclasses'),
      Assignment: makeModel('assignments'),
      ClassFee: makeModel('classfees'),
      Fee: makeModel('fees'),
      Payment: paymentModel,
      SchoolSetting: settingModel,
      DocumentRecord: { DocumentRecord: makeModel('documentrecords'), DOCUMENT_TYPES: ['Transfer Certificate', 'Marksheet', 'ID Proof', 'Bonafide', 'Fee Receipt', 'Other'], DOCUMENT_STATUSES: ['Uploaded', 'Pending'] },
      Mark: makeModel('marks'),
      TCPrintLog: makeModel('tcprintlogs'),
      TCDuplicateRequest: { TCDuplicateRequest: makeModel('tcduplicaterequests') },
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
      teacher: jwt.sign({ sub: '000000000000000000000003', role: 'teacher' }, process.env.JWT_SECRET),
    };
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  it('SEC-01: scopes teacher student list and GET /api/students/:id strictly by authoritative Assignment records', async () => {
    // Teacher assigned to 2-B (stale assignedClasses has 1-A!) -> list returns ONLY Bob 2B
    const listRes = await invokeApp(app, {
      url: '/api/students',
      headers: { Authorization: `Bearer ${tokens.teacher}` },
    });
    assert.equal(listRes.status, 200);
    assert.deepEqual(listRes.json.data.students.map((s) => s.studentId), ['SCH-2B']);

    // Unassigned student -> 403
    const deniedRes = await invokeApp(app, {
      url: '/api/students/100000000000000000000001',
      headers: { Authorization: `Bearer ${tokens.teacher}` },
    });
    assert.equal(deniedRes.status, 403);

    // Assigned active student -> 200
    const allowedRes = await invokeApp(app, {
      url: '/api/students/100000000000000000000002',
      headers: { Authorization: `Bearer ${tokens.teacher}` },
    });
    assert.equal(allowedRes.status, 200);
    assert.equal(allowedRes.json.data.studentId, 'SCH-2B');

    // Admin and Clerk still access any student
    const adminRes = await invokeApp(app, {
      url: '/api/students/100000000000000000000001',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(adminRes.status, 200);
  });

  it('SEC-02: blocks teacher access to document list and blobs; blocks clerk from hard-deleting documents', async () => {
    const tList = await invokeApp(app, { url: '/api/documents', headers: { Authorization: `Bearer ${tokens.teacher}` } });
    const tFile = await invokeApp(app, { url: '/api/documents/200000000000000000000001/file', headers: { Authorization: `Bearer ${tokens.teacher}` } });
    const cDel = await invokeApp(app, { method: 'DELETE', url: '/api/documents/200000000000000000000001', headers: { Authorization: `Bearer ${tokens.clerk}` } });
    const cList = await invokeApp(app, { url: '/api/documents', headers: { Authorization: `Bearer ${tokens.clerk}` } });
    const cFile = await invokeApp(app, { url: '/api/documents/200000000000000000000001/file', headers: { Authorization: `Bearer ${tokens.clerk}` } });

    assert.equal(tList.status, 403);
    assert.equal(tFile.status, 403);
    assert.equal(cDel.status, 403);
    assert.equal(cList.status, 200);
    assert.equal(cFile.status, 200);
  });

  it('SEC-03 & Discount Policy: restricts POST /api/fees to Admin using server-calculated total; blocks Clerk discounts', async () => {
    const clerkFeeRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/fees',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: '100000000000000000000001', totalAmount: 999 },
    });
    assert.equal(clerkFeeRes.status, 403);

    // Admin creates fee ignoring forged client totalAmount=1
    const adminFeeRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/fees',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { studentId: '100000000000000000000001', totalAmount: 1 },
    });
    assert.equal(adminFeeRes.status, 201);
    assert.equal(adminFeeRes.json.data.totalAmount, 15000);
    assert.equal(adminFeeRes.json.data.paidAmount, 5000);
    assert.equal(adminFeeRes.json.data.dueAmount, 10000);

    // RTE student rejected
    const rteFeeRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/fees',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { studentId: '100000000000000000000004', totalAmount: 5000 },
    });
    assert.equal(rteFeeRes.status, 400);

    // Clerk discount rejected (403)
    const clerkDiscountRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/payments',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: { studentId: '100000000000000000000001', amount: 1000, mode: 'cash', breakdown: { tuition: 1500, discount: 500 } },
    });
    assert.equal(clerkDiscountRes.status, 403);
    assert.match(clerkDiscountRes.json.message, /administrators may apply fee discounts/i);
  });

  it('SEC-04: refuses DELETE /api/students/:id when linked historical records exist; allows deleting clean typo admission', async () => {
    const blockedRes = await invokeApp(app, {
      method: 'DELETE',
      url: '/api/students/100000000000000000000001',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(blockedRes.status, 409);
    assert.match(blockedRes.json.message, /payments/i);
    assert.match(blockedRes.json.message, /documents/i);
    assert.equal(db.students.some((s) => s._id === '100000000000000000000001'), true);

    const cleanRes = await invokeApp(app, {
      method: 'DELETE',
      url: '/api/students/100000000000000000000003',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(cleanRes.status, 200);
    assert.equal(db.students.some((s) => s._id === '100000000000000000000003'), false);
  });

  it('SEC-05: runs express-mongo-sanitize safely on Express 5 req.body and req.query without throwing', async () => {
    // Query with Mongo operator must not throw Express 5 getter error
    const queryRes = await invokeApp(app, {
      url: '/api/students?status[$ne]=inactive',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(queryRes.status, 200);

    // Login payload with $ne operator sanitized (no bypass)
    const bodyRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/auth/login',
      body: { email: { $ne: '' }, password: { $gt: '' } },
    });
    assert.ok([400, 401].includes(bodyRes.status), `Expected 400/401, got ${bodyRes.status}`);
  });

  it('SEC-06: enforces MIME allowlist, magic bytes, and size limits on document uploads', async () => {
    // Block SVG XSS
    const svgRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/documents',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: {
        studentId: '100000000000000000000001',
        name: 'Evil SVG',
        type: 'Other',
        fileData: `data:image/svg+xml;base64,${Buffer.from('<svg onload=alert(1)/>').toString('base64')}`,
      },
    });
    assert.equal(svgRes.status, 400);

    // Block spoofed PDF magic bytes
    const spoofRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/documents',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: {
        studentId: '100000000000000000000001',
        name: 'Fake PDF',
        type: 'ID Proof',
        fileMimeType: 'application/pdf',
        fileData: `data:application/pdf;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`,
      },
    });
    assert.equal(spoofRes.status, 400);
    assert.match(spoofRes.json.message, /content does not match/i);

    // Block oversized >3MB file (413)
    const bigBuf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3 * 1024 * 1024 + 100, 0x41)]);
    const bigRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/documents',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: {
        studentId: '100000000000000000000001',
        name: 'Too Big',
        type: 'Marksheet',
        fileMimeType: 'application/pdf',
        fileData: `data:application/pdf;base64,${bigBuf.toString('base64')}`,
      },
    });
    assert.equal(bigRes.status, 413);

    // Valid PNG succeeds (201)
    const okRes = await invokeApp(app, {
      method: 'POST',
      url: '/api/documents',
      headers: { Authorization: `Bearer ${tokens.clerk}` },
      body: {
        studentId: '100000000000000000000001',
        name: 'Valid PNG',
        type: 'ID Proof',
        fileMimeType: 'image/png',
        fileData: makePngDataUrl(),
      },
    });
    assert.equal(okRes.status, 201);
  });

  it('SEC-07: enforces canonical YYYY-YYYY session format and blocks rollover while untagged legacy financial rows exist', async () => {
    // Non-canonical format rejected (400)
    const badFormat = await invokeApp(app, {
      method: 'PUT',
      url: '/api/settings',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { session: '2025-26' },
    });
    assert.equal(badFormat.status, 400);
    assert.match(badFormat.json.message, /YYYY-YYYY/);

    // Rollover blocked (409) when untagged legacy payment exists
    db.payments.push({ _id: 'p-legacy', studentId: '100000000000000000000001', receiptNo: 99, amount: 1000, mode: 'cash' });
    const blockedRollover = await invokeApp(app, {
      method: 'PUT',
      url: '/api/settings',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { session: '2026-2027' },
    });
    assert.equal(blockedRollover.status, 409);
    assert.match(blockedRollover.json.message, /backfill/i);

    // Rollover allowed once zero untagged legacy rows remain
    db.payments = db.payments.filter((p) => p._id !== 'p-legacy');
    const okRollover = await invokeApp(app, {
      method: 'PUT',
      url: '/api/settings',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { session: '2026-2027' },
    });
    assert.equal(okRollover.status, 200);
    assert.equal(okRollover.json.data.session, '2026-2027');
  });
});

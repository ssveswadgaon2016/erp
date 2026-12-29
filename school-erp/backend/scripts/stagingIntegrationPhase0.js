/**
 * Phase 0 Live MongoDB Atlas / Replica-Set Integration Test Harness.
 *
 * SAFETY GUARD: Refuses to execute unless the connected database name matches /dev|staging/i.
 * Creates ONLY tagged synthetic records and removes them in finally{} — never touches
 * existing demo users or unrelated records.
 *
 * Run:
 *   cd backend && node scripts/stagingIntegrationPhase0.js
 */
require('dotenv').config();
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const connectDatabase = require('../config/db');
const app = require('../src/app');
const { User } = require('../src/models/User');
const { Student } = require('../src/models/Student');
const SchoolClass = require('../src/models/SchoolClass');
const ClassFee = require('../src/models/ClassFee');
const Fee = require('../src/models/Fee');
const Payment = require('../src/models/Payment');
const ReceiptCounter = require('../src/models/ReceiptCounter');
const SchoolSetting = require('../src/models/SchoolSetting');
const Assignment = require('../src/models/Assignment');
const Subject = require('../src/models/Subject');
const { DocumentRecord } = require('../src/models/DocumentRecord');

const RUN_TAG = `p0_itest_${Date.now()}`;

const request = (baseUrl, { method = 'GET', path, token, headers = {}, body }) =>
  new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const reqHeaders = { ...headers };
    if (token) reqHeaders.Authorization = `Bearer ${token}`;
    let payload = null;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

const main = async () => {
  if (!process.env.MONGO_URI || !process.env.JWT_SECRET) {
    throw new Error('MONGO_URI and JWT_SECRET must be set in backend/.env for staging integration tests.');
  }

  await connectDatabase();
  const dbName = mongoose.connection.name;
  if (!/dev|staging/i.test(dbName)) {
    throw new Error(`SAFETY ABORT: refusing to run integration tests against non-staging DB "${dbName}"`);
  }

  // Confirm live replica-set topology
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  console.log(`Connected DB: ${dbName} | ReplicaSet: ${hello.setName || 'STANDALONE'} | WritablePrimary: ${hello.isWritablePrimary}`);
  assert.ok(hello.setName, 'Target MongoDB must be a replica set for Phase 0 transaction tests');

  // Ensure indexes (including partial unique idempotencyKey index) are built on staging DB
  await Promise.all([Fee.syncIndexes(), Payment.syncIndexes(), Assignment.syncIndexes()]);
  const paymentIndexes = await Payment.collection.indexes();
  const idemIndex = paymentIndexes.find((i) => i.name === 'unique_payment_idempotency_key');
  assert.ok(idemIndex && idemIndex.unique, 'unique_payment_idempotency_key must exist on staging DB');

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const created = {
    users: [],
    classes: [],
    subjects: [],
    assignments: [],
    classFees: [],
    students: [],
    settingsCreated: false,
    originalSettingSession: null,
  };

  try {
    // Capture/ensure canonical SchoolSetting.session for test
    let setting = await SchoolSetting.findOne();
    if (!setting) {
      setting = await SchoolSetting.create({ schoolName: 'Staging Test School', session: '2025-2026' });
      created.settingsCreated = true;
    } else {
      created.originalSettingSession = setting.session;
      if (setting.session !== '2025-2026') {
        setting.session = '2025-2026';
        await setting.save();
      }
    }

    // Synthetic users
    const [admin, clerk, teacher] = await Promise.all([
      User.create({ name: 'ITest Admin', email: `${RUN_TAG}_admin@test.local`, password: 'StrongPassword123!', role: 'admin', status: 'active' }),
      User.create({ name: 'ITest Clerk', email: `${RUN_TAG}_clerk@test.local`, password: 'StrongPassword123!', role: 'clerk', status: 'active' }),
      User.create({ name: 'ITest Teacher', email: `${RUN_TAG}_teacher@test.local`, password: 'StrongPassword123!', role: 'teacher', status: 'active', assignedClasses: [`${RUN_TAG}-1-A`] }),
    ]);
    created.users.push(admin._id, clerk._id, teacher._id);

    const tokens = {
      admin: jwt.sign({ sub: String(admin._id), role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: String(clerk._id), role: 'clerk' }, process.env.JWT_SECRET),
      teacher: jwt.sign({ sub: String(teacher._id), role: 'teacher' }, process.env.JWT_SECRET),
    };

    // Synthetic classes, subject, assignment, class fees
    const [cls1, cls2] = await Promise.all([
      SchoolClass.create({ name: `${RUN_TAG}-1`, sections: ['A', 'B'] }),
      SchoolClass.create({ name: `${RUN_TAG}-2`, sections: ['A'] }),
    ]);
    created.classes.push(cls1._id, cls2._id);

    const subj = await Subject.create({ name: `${RUN_TAG}-Math`, classId: cls1._id });
    created.subjects.push(subj._id);

    const assign = await Assignment.create({ teacherId: teacher._id, classId: cls2._id, subjectId: subj._id, sections: ['A'] });
    created.assignments.push(assign._id);

    const cf1a = await ClassFee.create({ classPattern: `${RUN_TAG}-1-A`, totalAmount: 15000, academicYear: '2025-2026' });
    const cf2a = await ClassFee.create({ classPattern: `${RUN_TAG}-2-A`, totalAmount: 12000, academicYear: '2025-2026' });
    created.classFees.push(cf1a._id, cf2a._id);

    // Synthetic students
    const [stu1a, stu2a, stuClean, stuRte] = await Promise.all([
      Student.create({
        studentId: `${RUN_TAG}-S1`, name: 'Test One', dob: '2015-01-01', gender: 'male',
        contact: '9000000001', address: 'Test Addr', parent: { fatherName: 'F1', motherName: 'M1', parentContact: '9000000001' },
        academic: { class: `${RUN_TAG}-1`, section: 'A', admissionDate: '2025-06-01' }, status: 'active',
      }),
      Student.create({
        studentId: `${RUN_TAG}-S2`, name: 'Test Two', dob: '2015-01-02', gender: 'female',
        contact: '9000000002', address: 'Test Addr', parent: { fatherName: 'F2', motherName: 'M2', parentContact: '9000000002' },
        academic: { class: `${RUN_TAG}-2`, section: 'A', admissionDate: '2025-06-01' }, status: 'active',
      }),
      Student.create({
        studentId: `${RUN_TAG}-S3`, name: 'Test Three', dob: '2015-01-03', gender: 'male',
        contact: '9000000003', address: 'Test Addr', parent: { fatherName: 'F3', motherName: 'M3', parentContact: '9000000003' },
        academic: { class: `${RUN_TAG}-1`, section: 'A', admissionDate: '2025-06-01' }, status: 'active',
      }),
      Student.create({
        studentId: `${RUN_TAG}-S4`, name: 'Test RTE', dob: '2015-01-04', gender: 'female',
        contact: '9000000004', address: 'Test Addr', parent: { fatherName: 'F4', motherName: 'M4', parentContact: '9000000004' },
        academic: { class: `${RUN_TAG}-1`, section: 'A', admissionDate: '2025-06-01' }, status: 'active', isRTE: true,
      }),
    ]);
    created.students.push(stu1a._id, stu2a._id, stuClean._id, stuRte._id);

    // 1. Live Atlas SEC-01 test
    const tDenied = await request(baseUrl, { path: `/api/students/${stu1a._id}`, token: tokens.teacher });
    assert.equal(tDenied.status, 403, 'Teacher must be denied unassigned student');
    const tAllowed = await request(baseUrl, { path: `/api/students/${stu2a._id}`, token: tokens.teacher });
    assert.equal(tAllowed.status, 200, 'Teacher must access assigned student');
    console.log('PASS [Live Atlas] SEC-01 Teacher assignment-scoped student access');

    // 2. Live Atlas SEC-05 Express 5 mongo-sanitize test
    const sanRes = await request(baseUrl, { path: '/api/students?status[$ne]=inactive', token: tokens.admin });
    assert.equal(sanRes.status, 200, 'Express 5 mongo-sanitize must not throw on req.query');
    console.log('PASS [Live Atlas] SEC-05 Express 5 mongo-sanitize');

    // 3. Live Atlas SEC-06 MIME & magic bytes upload test
    const badSvg = await request(baseUrl, {
      method: 'POST', path: '/api/documents', token: tokens.clerk,
      body: { studentId: String(stu1a._id), name: 'Bad SVG', type: 'Other', fileData: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}` },
    });
    assert.equal(badSvg.status, 400);
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const okPng = await request(baseUrl, {
      method: 'POST', path: '/api/documents', token: tokens.clerk,
      body: { studentId: String(stu1a._id), name: 'Good PNG', type: 'ID Proof', fileMimeType: 'image/png', fileData: `data:image/png;base64,${pngBuf.toString('base64')}` },
    });
    assert.equal(okPng.status, 201);
    const docId = okPng.json.data._id;
    const tDocDenied = await request(baseUrl, { path: `/api/documents/${docId}/file`, token: tokens.teacher });
    assert.equal(tDocDenied.status, 403);
    console.log('PASS [Live Atlas] SEC-02 & SEC-06 Document auth and MIME/magic-byte validation');

    // 4. Live Atlas authoritative first payment + idempotency replay + mismatch + fractional reject
    const frac = await request(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      body: { studentId: String(stu1a._id), amount: 0.5, mode: 'cash' },
    });
    assert.equal(frac.status, 400);

    const rtePay = await request(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.admin,
      body: { studentId: String(stuRte._id), amount: 1000, mode: 'cash', totalAmount: 5000 },
    });
    assert.equal(rtePay.status, 400);

    const clerkDiscount = await request(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      body: { studentId: String(stu1a._id), amount: 1000, mode: 'cash', breakdown: { tuition: 1500, discount: 500 } },
    });
    assert.equal(clerkDiscount.status, 403);

    const idemKey = `${RUN_TAG}-idem-1`;
    const pay1 = await request(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      headers: { 'Idempotency-Key': idemKey },
      body: { studentId: String(stu1a._id), amount: 5000, mode: 'upi', totalAmount: 999, breakdown: { tuition: 5000 } },
    });
    assert.equal(pay1.status, 201, `Expected 201, got ${pay1.status}: ${pay1.text}`);
    assert.equal(pay1.json.data.fee.totalAmount, 15000);
    assert.equal(pay1.json.data.fee.paidAmount, 5000);
    assert.equal(pay1.json.data.fee.dueAmount, 10000);

    const replay1 = await request(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      headers: { 'Idempotency-Key': idemKey },
      body: { studentId: String(stu1a._id), amount: 5000, mode: 'upi', breakdown: { tuition: '5000' } },
    });
    assert.equal(replay1.status, 200);
    assert.equal(replay1.json.data.idempotentReplay, true);
    assert.equal(replay1.json.data.payment.receiptNo, pay1.json.data.payment.receiptNo);

    const mismatch1 = await request(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      headers: { 'Idempotency-Key': idemKey },
      body: { studentId: String(stu1a._id), amount: 6000, mode: 'upi', breakdown: { tuition: 6000 } },
    });
    assert.equal(mismatch1.status, 409);
    console.log('PASS [Live Atlas] Authoritative tx payment, RTE block, clerk discount block, fractional reject, idempotency replay & 409 mismatch');

    // 5. Live Atlas concurrent first payments exceeding balance (10000 + 10000 > 12000 on stu2a)
    const [concA, concB] = await Promise.all([
      request(baseUrl, {
        method: 'POST', path: '/api/payments', token: tokens.clerk,
        headers: { 'Idempotency-Key': `${RUN_TAG}-conc-a` },
        body: { studentId: String(stu2a._id), amount: 10000, mode: 'cash' },
      }),
      request(baseUrl, {
        method: 'POST', path: '/api/payments', token: tokens.admin,
        headers: { 'Idempotency-Key': `${RUN_TAG}-conc-b` },
        body: { studentId: String(stu2a._id), amount: 10000, mode: 'bank' },
      }),
    ]);
    const sorted = [concA.status, concB.status].sort();
    assert.deepEqual(sorted, [201, 400], `Expected [201,400] for concurrent over-collection, got ${sorted}`);
    const stu2aFee = await Fee.findOne({ studentId: stu2a._id }).lean();
    assert.equal(stu2aFee.paidAmount, 10000);
    assert.equal(stu2aFee.dueAmount, 2000);
    console.log('PASS [Live Atlas] Concurrent first-payment race (no duplicate Fee, no over-collection)');

    // 6. Live Atlas simultaneous identical idempotencyKey race
    const raceKey = `${RUN_TAG}-idem-race`;
    const [raceA, raceB] = await Promise.all([
      request(baseUrl, {
        method: 'POST', path: '/api/payments', token: tokens.clerk,
        headers: { 'Idempotency-Key': raceKey },
        body: { studentId: String(stu1a._id), amount: 2000, mode: 'cash' },
      }),
      request(baseUrl, {
        method: 'POST', path: '/api/payments', token: tokens.clerk,
        headers: { 'Idempotency-Key': raceKey },
        body: { studentId: String(stu1a._id), amount: 2000, mode: 'cash' },
      }),
    ]);
    assert.deepEqual([raceA.status, raceB.status].sort(), [200, 201]);
    assert.equal(raceA.json.data.payment.receiptNo, raceB.json.data.payment.receiptNo);
    const racePayments = await Payment.countDocuments({ idempotencyKey: raceKey });
    assert.equal(racePayments, 1);
    console.log('PASS [Live Atlas] Concurrent identical idempotencyKey unique-index recovery');

    // 7. Live Atlas SEC-04 student delete protection
    const delBlocked = await request(baseUrl, { method: 'DELETE', path: `/api/students/${stu1a._id}`, token: tokens.admin });
    assert.equal(delBlocked.status, 409);
    const delClean = await request(baseUrl, { method: 'DELETE', path: `/api/students/${stuClean._id}`, token: tokens.admin });
    assert.equal(delClean.status, 200);
    console.log('PASS [Live Atlas] SEC-04 Student hard-delete protection');

    // 8. Live Atlas SEC-03 POST /api/fees admin-only + server-calculated
    const clerkInit = await request(baseUrl, { method: 'POST', path: '/api/fees', token: tokens.clerk, body: { studentId: String(stu1a._id), totalAmount: 1 } });
    assert.equal(clerkInit.status, 403);
    console.log('PASS [Live Atlas] SEC-03 POST /api/fees clerk blocked');

    console.log('\nALL LIVE ATLAS STAGING INTEGRATION CHECKS PASSED.');
  } finally {
    server.close();
    // Clean up ONLY synthetic documents created by this run
    await Promise.all([
      Payment.deleteMany({ studentId: { $in: created.students } }),
      Fee.deleteMany({ studentId: { $in: created.students } }),
      DocumentRecord.deleteMany({ studentId: { $in: created.students } }),
      Assignment.deleteMany({ _id: { $in: created.assignments } }),
      Subject.deleteMany({ _id: { $in: created.subjects } }),
      ClassFee.deleteMany({ _id: { $in: created.classFees } }),
      SchoolClass.deleteMany({ _id: { $in: created.classes } }),
      Student.deleteMany({ _id: { $in: created.students } }),
      User.deleteMany({ _id: { $in: created.users } }),
    ]);
    if (created.settingsCreated) {
      await SchoolSetting.deleteMany({ schoolName: 'Staging Test School' });
    } else if (created.originalSettingSession !== null) {
      await SchoolSetting.updateOne({}, { $set: { session: created.originalSettingSession } });
    }
    // Keep ReceiptCounter safe (never reset or lower existing seq)
    const maxPay = await Payment.findOne({ receiptNo: { $ne: null } }).sort({ receiptNo: -1 }).select('receiptNo').lean();
    console.log(`Cleanup complete. Highest remaining receiptNo: ${maxPay?.receiptNo ?? 0} (ReceiptCounter preserved monotonically).`);
    await mongoose.disconnect();
  }
};

main().catch((err) => {
  console.error('STAGING INTEGRATION FAILED:', err);
  mongoose.disconnect().finally(() => process.exit(1));
});

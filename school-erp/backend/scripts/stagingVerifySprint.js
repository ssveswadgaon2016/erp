/**
 * SOLVORA SCHOOL ERP — Live Isolated Atlas Staging Verification (Workstreams 1, 2 & 3)
 *
 * SAFETY: Refuses to run unless DB name matches /dev|staging/i.
 * Cleans up ALL synthetic records in finally{}. Never prints credentials.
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
const { StudentEnrollment } = require('../src/models/StudentEnrollment');
const { PromotionBatch } = require('../src/models/PromotionBatch');
const SchoolSetting = require('../src/models/SchoolSetting');
const {
  acquireMigrationLock,
  releaseMigrationLock,
  captureBaselineMetrics,
} = require('./migratePhase1BMultiYear');

const RUN_TAG = `sprint_${Date.now()}`;

const request = (baseUrl, { method = 'GET', path: reqPath, token, headers = {}, body }) =>
  new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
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
  await connectDatabase();
  const db = mongoose.connection.db;
  const dbName = mongoose.connection.name;
  if (!/dev|staging/i.test(dbName)) {
    throw new Error(`SAFETY ABORT: refusing to run against "${dbName}"`);
  }
  const hello = await db.admin().command({ hello: 1 });
  assert.ok(hello.setName, 'Replica set required');
  console.log(`Connected DB: ${dbName} | RS: ${hello.setName} | Primary: ${hello.isWritablePrimary}`);

  await Promise.all([
    StudentEnrollment.syncIndexes(),
    PromotionBatch.syncIndexes(),
  ]);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const created = {
    users: [],
    classes: [],
    classFees: [],
    students: [],
    fees: [],
    payments: [],
    enrollments: [],
    batches: [],
    originalSession: null,
    createdSetting: false,
  };

  try {
    let setting = await SchoolSetting.findOne();
    if (!setting) {
      setting = await SchoolSetting.create({ schoolName: 'Staging', session: '2025-2026' });
      created.createdSetting = true;
    } else {
      created.originalSession = setting.session;
      setting.session = '2025-2026';
      await setting.save();
    }

    const [admin, clerk, teacher] = await Promise.all([
      User.create({ name: 'Sp Admin', email: `${RUN_TAG}_a@t.local`, password: 'StrongPassword123!', role: 'admin', status: 'active' }),
      User.create({ name: 'Sp Clerk', email: `${RUN_TAG}_c@t.local`, password: 'StrongPassword123!', role: 'clerk', status: 'active' }),
      User.create({ name: 'Sp Teacher', email: `${RUN_TAG}_t@t.local`, password: 'StrongPassword123!', role: 'teacher', status: 'active' }),
    ]);
    created.users.push(admin._id, clerk._id, teacher._id);

    const tokens = {
      admin: jwt.sign({ sub: String(admin._id), role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: String(clerk._id), role: 'clerk' }, process.env.JWT_SECRET),
      teacher: jwt.sign({ sub: String(teacher._id), role: 'teacher' }, process.env.JWT_SECRET),
    };

    // ─── WS1: Phase 1B.4 Live Lock & Drift Guard ───
    const lock1 = await acquireMigrationLock(db, { ownerId: `${RUN_TAG}-A`, mode: 'execute', ttlMs: 60000 });
    await assert.rejects(
      () => acquireMigrationLock(db, { ownerId: `${RUN_TAG}-B`, mode: 'execute' }),
      /currently held/i
    );
    await releaseMigrationLock(db, lock1);
    console.log('[PASS] WS1-LOCK: Live Atlas distributed migration lock blocks concurrent execution & releases cleanly');

    const [cls1, cls2] = await SchoolClass.insertMany([
      { name: `${RUN_TAG}-Class 11`, sections: ['A', 'B'] },
      { name: `${RUN_TAG}-Class 12`, sections: ['A'] },
    ]);
    created.classes.push(cls1._id, cls2._id);

    const cf1 = await ClassFee.create({
      academicYear: '2025-2026',
      classPattern: `${RUN_TAG}-Class 11-A`,
      totalAmount: 10000,
      breakdown: { tuition: 10000 },
    });
    created.classFees.push(cf1._id);

    const baseStu = {
      gender: 'male',
      dob: new Date('2016-05-01T00:00:00Z'),
      contact: '9000000001',
      address: 'Staging',
      parent: { fatherName: 'Father', motherName: 'Mother', parentContact: '9000000002' },
    };
    const [s1, s2, s3] = await Student.insertMany([
      { ...baseStu, studentId: `${RUN_TAG}-S1`, name: 'Aarav', surname: 'One', academic: { class: cls1.name, section: 'A', rollNumber: 1, admissionDate: new Date('2024-06-01') }, status: 'active' },
      { ...baseStu, studentId: `${RUN_TAG}-S2`, name: 'Diya', surname: 'Two', academic: { class: cls1.name, section: 'A', rollNumber: 2, admissionDate: new Date('2024-06-01') }, status: 'active' },
      { ...baseStu, studentId: `${RUN_TAG}-S3`, name: 'Karan', surname: 'Three', academic: { class: cls1.name, section: 'A', rollNumber: 3, admissionDate: new Date('2024-06-01') }, status: 'active' },
    ]);
    created.students.push(s1._id, s2._id, s3._id);

    // ─── WS2: Old Fees Collection Live End-to-End ───
    assert.equal((await request(baseUrl, { path: '/api/old-fees', token: tokens.teacher })).status, 403);
    assert.equal((await request(baseUrl, { method: 'POST', path: '/api/old-fees/assign', token: tokens.clerk, body: { studentId: String(s1._id), obligationAcademicYear: '2024-2025', amount: 5000 } })).status, 403);
    assert.equal((await request(baseUrl, { method: 'POST', path: '/api/old-fees/assign', token: tokens.admin, body: { studentId: String(s1._id), obligationAcademicYear: '2025-2026', amount: 5000 } })).status, 400);

    const assign = await request(baseUrl, {
      method: 'POST', path: '/api/old-fees/assign', token: tokens.admin,
      body: { studentId: String(s1._id), obligationAcademicYear: '2024-2025', amount: 5000, remarks: 'Previous due' },
    });
    assert.equal(assign.status, 201);
    const oldFeeId = assign.json.data._id;
    created.fees.push(new mongoose.Types.ObjectId(oldFeeId));

    const dupOld = await request(baseUrl, {
      method: 'POST', path: '/api/old-fees/assign', token: tokens.admin,
      body: { studentId: String(s1._id), obligationAcademicYear: '2024-2025', amount: 2000 },
    });
    assert.equal(dupOld.status, 409);

    const idemKey = `${RUN_TAG}-old-idem`;
    const payOld = await request(baseUrl, {
      method: 'POST', path: `/api/old-fees/${oldFeeId}/collect`, token: tokens.clerk,
      headers: { 'Idempotency-Key': idemKey },
      body: { amount: 2000, mode: 'cash' },
    });
    assert.equal(payOld.status, 201);
    const payOldReplay = await request(baseUrl, {
      method: 'POST', path: `/api/old-fees/${oldFeeId}/collect`, token: tokens.clerk,
      headers: { 'Idempotency-Key': idemKey },
      body: { amount: 2000, mode: 'cash' },
    });
    assert.equal(payOldReplay.status, 200);
    assert.equal(payOldReplay.json.data.payment.receiptNo, payOld.json.data.payment.receiptNo);
    created.payments.push(new mongoose.Types.ObjectId(payOld.json.data.payment._id));

    const adjOld = await request(baseUrl, {
      method: 'PATCH', path: `/api/old-fees/${oldFeeId}`, token: tokens.admin,
      body: { amount: 4500, reason: 'Live adjustment check', expectedVersion: 1 },
    });
    assert.equal(adjOld.status, 200);
    assert.equal(adjOld.json.data.dueAmount, 2500);

    const payCur = await request(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      body: { studentId: String(s1._id), amount: 3000, mode: 'upi' },
    });
    assert.equal(payCur.status, 201);
    created.fees.push(new mongoose.Types.ObjectId(payCur.json.data.fee._id));
    created.payments.push(new mongoose.Types.ObjectId(payCur.json.data.payment._id));

    const rep = await request(baseUrl, { path: '/api/old-fees/reports/summary', token: tokens.admin });
    assert.equal(rep.status, 200);
    assert.equal(rep.json.data.oldFeesSummary.totalAssigned, 4500);
    assert.equal(rep.json.data.oldFeesSummary.totalCollected, 2000);
    assert.equal(rep.json.data.oldFeesSummary.totalRemaining, 2500);
    assert.equal(rep.json.data.collectionReport.currentYearCollected, 3000);
    assert.equal(rep.json.data.collectionReport.oldFeesCollected, 2000);
    assert.equal(rep.json.data.collectionReport.overallCollected, 5000);

    // WS1 P2-02 live check: inject PAID_SYNC_DRIFT on curFee and verify reversePayment returns 409!
    await db.collection('fees').updateOne({ _id: new mongoose.Types.ObjectId(payCur.json.data.fee._id) }, { $set: { paidAmount: 3999 } });
    const driftRev = await request(baseUrl, {
      method: 'POST', path: `/api/payments/${payCur.json.data.payment._id}/reverse`, token: tokens.admin,
      body: { reason: 'Should block on drift' },
    });
    assert.equal(driftRev.status, 409);
    await db.collection('fees').updateOne({ _id: new mongoose.Types.ObjectId(payCur.json.data.fee._id) }, { $set: { paidAmount: 3000 } });
    console.log('[PASS] WS1-DRIFT & WS2-OLDFEES: Assign/dup/collect+idempotency/adjust/report(5000=3000+2000)/drift-block verified live');

    // ─── WS3: Student Promotion & Section Assignment Live End-to-End ───
    assert.equal((await request(baseUrl, { path: `/api/promotions/candidates?fromAcademicYear=2025-2026&toAcademicYear=2026-2027&className=${encodeURIComponent(cls1.name)}`, token: tokens.clerk })).status, 403);

    const cand = await request(baseUrl, {
      path: `/api/promotions/candidates?fromAcademicYear=2025-2026&toAcademicYear=2026-2027&className=${encodeURIComponent(cls1.name)}`,
      token: tokens.admin,
    });
    assert.equal(cand.status, 200);
    assert.equal(cand.json.data.suggestedNextClass.name, cls2.name);

    const badPrev = await request(baseUrl, {
      method: 'POST', path: '/api/promotions/preview', token: tokens.admin,
      body: {
        fromAcademicYear: '2025-2026', toAcademicYear: '2026-2027',
        entries: [{ studentId: String(s1._id), action: 'promote', toClassName: cls2.name, toSection: 'Z' }],
      },
    });
    assert.equal(badPrev.status, 200);
    assert.equal(badPrev.json.data.canCommit, false);

    const commit = await request(baseUrl, {
      method: 'POST', path: '/api/promotions/commit', token: tokens.admin,
      body: {
        fromAcademicYear: '2025-2026', toAcademicYear: '2026-2027',
        sourceClassName: cls1.name, sourceSection: 'A',
        entries: [
          { studentId: String(s1._id), action: 'promote', toClassName: cls2.name, toSection: 'A', toRollNumber: 1 },
          { studentId: String(s2._id), action: 'retain', toSection: 'B' },
          { studentId: String(s3._id), action: 'left' },
        ],
      },
    });
    assert.equal(commit.status, 201);
    created.batches.push(new mongoose.Types.ObjectId(commit.json.data._id));

    // Duplicate promotion blocked (409)
    const dupPromo = await request(baseUrl, {
      method: 'POST', path: '/api/promotions/commit', token: tokens.admin,
      body: {
        fromAcademicYear: '2025-2026', toAcademicYear: '2026-2027',
        sourceClassName: cls1.name, sourceSection: 'A',
        entries: [{ studentId: String(s1._id), action: 'promote', toClassName: cls2.name, toSection: 'A' }],
      },
    });
    assert.equal(dupPromo.status, 409);

    // Authorized correction: S2 retained -> promoted to Class 2-A
    const corr = await request(baseUrl, {
      method: 'POST', path: `/api/promotions/${commit.json.data._id}/entries/${s2._id}/correct`, token: tokens.admin,
      body: { action: 'promote', toClassName: cls2.name, toSection: 'A', toRollNumber: 2, reason: 'Passed re-exam' },
    });
    assert.equal(corr.status, 200);

    // Verify historical Old Fees Receipt STILL prints Class 1-A & 2024-2025 after promotion!
    const oldReceipt = await request(baseUrl, {
      path: `/api/documents/receipt/${s1._id}/html?paymentId=${payOld.json.data.payment._id}`,
      token: tokens.clerk,
    });
    assert.equal(oldReceipt.status, 200);
    assert.match(oldReceipt.text, /Old Fees Receipt/);
    assert.match(oldReceipt.text, new RegExp(cls1.name));
    assert.doesNotMatch(oldReceipt.text, new RegExp(cls2.name));
    console.log('[PASS] WS3-PROMO: Candidates/preview/commit/dup-block(409)/correction-audit/snapshot-preserved verified live');
  } finally {
    await Promise.all([
      StudentEnrollment.deleteMany({ studentId: { $in: created.students } }),
      PromotionBatch.deleteMany({ _id: { $in: created.batches } }),
      Payment.deleteMany({ _id: { $in: created.payments } }),
      Payment.deleteMany({ studentId: { $in: created.students } }),
      Fee.deleteMany({ _id: { $in: created.fees } }),
      Fee.deleteMany({ studentId: { $in: created.students } }),
      ClassFee.deleteMany({ _id: { $in: created.classFees } }),
      SchoolClass.deleteMany({ _id: { $in: created.classes } }),
      Student.deleteMany({ _id: { $in: created.students } }),
      User.deleteMany({ _id: { $in: created.users } }),
    ]);
    if (created.createdSetting) await SchoolSetting.deleteMany({});
    else if (created.originalSession) await SchoolSetting.updateOne({}, { $set: { session: created.originalSession } });
    await new Promise((resolve) => server.close(resolve));
    const after = await captureBaselineMetrics(db);
    console.log('FINAL NON-SYNTHETIC COUNTS:', JSON.stringify(after.counts));
    await mongoose.disconnect();
  }
};

main().catch((err) => {
  console.error('[stagingVerifySprint] FAILED:', err);
  process.exit(1);
});

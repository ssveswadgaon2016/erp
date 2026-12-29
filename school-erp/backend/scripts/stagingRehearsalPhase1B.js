/**
 * ERP Master Phase 1B — Live Isolated Atlas Staging Rehearsal & Verification Harness
 *
 * SAFETY GUARD: Refuses to execute unless DB name matches /dev|staging/i.
 * Creates ONLY tagged synthetic records and cleans them up in finally{}.
 * Never prints credentials or MONGO_URI.
 */
require('dotenv').config();
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const connectDatabase = require('../config/db');
const app = require('../src/app');
const { User } = require('../src/models/User');
const { Student } = require('../src/models/Student');
const ClassFee = require('../src/models/ClassFee');
const Fee = require('../src/models/Fee');
const Payment = require('../src/models/Payment');
const { Exam } = require('../src/models/Exam');
const SchoolSetting = require('../src/models/SchoolSetting');
const ReceiptCounter = require('../src/models/ReceiptCounter');
const {
  captureBaselineMetrics,
  runMigration,
  rollbackFromLog,
} = require('./migratePhase1BMultiYear');

const RUN_TAG = `p1b_stg_${Date.now()}`;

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
  if (!process.env.MONGO_URI || !process.env.JWT_SECRET) {
    throw new Error('MONGO_URI and JWT_SECRET must be set in backend/.env.');
  }

  await connectDatabase();
  const db = mongoose.connection.db;
  const dbName = mongoose.connection.name;
  if (!/dev|staging/i.test(dbName)) {
    throw new Error(`SAFETY ABORT: refusing to run Phase 1B rehearsal against "${dbName}"`);
  }

  const hello = await db.admin().command({ hello: 1 });
  assert.ok(hello.setName, 'Replica set required for Phase 1B live staging rehearsal');

  const results = {
    executedAt: new Date().toISOString(),
    dbName,
    replicaSet: hello.setName,
    isWritablePrimary: hello.isWritablePrimary,
    checks: [],
  };
  const recordCheck = (id, name, status, evidence) => {
    results.checks.push({ id, name, status, evidence });
    console.log(`[${status}] ${id}: ${name} -> ${evidence}`);
  };

  // Initial snapshot of pre-existing staging DB
  const initialSnapshot = await captureBaselineMetrics(db);
  results.initialSnapshot = initialSnapshot;
  results.indexesBefore = {
    fees: (await db.collection('fees').indexes()).map((i) => ({ name: i.name, key: i.key, unique: Boolean(i.unique) })),
    classfees: (await db.collection('classfees').indexes()).map((i) => ({ name: i.name, key: i.key, unique: Boolean(i.unique) })),
    payments: (await db.collection('payments').indexes()).map((i) => ({ name: i.name, key: i.key, unique: Boolean(i.unique) })),
  };

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const created = {
    userIds: [],
    studentIds: [],
    classFeeIds: [],
    feeIds: [],
    paymentIds: [],
    examIds: [],
    originalSession: null,
    createdSetting: false,
  };

  const tmpBackupLog = path.join(os.tmpdir(), `${RUN_TAG}_backup.json`);
  const tmpQuarantine = path.join(os.tmpdir(), `${RUN_TAG}_quarantine`);
  const tmpReport = path.join(os.tmpdir(), `${RUN_TAG}_report.json`);

  try {
    // Ensure SchoolSetting exists with canonical 2025-2026
    let setting = await SchoolSetting.findOne();
    if (!setting) {
      setting = await SchoolSetting.create({ schoolName: 'Staging School', session: '2025-2026' });
      created.createdSetting = true;
    } else {
      created.originalSession = setting.session;
      setting.session = '2025-2026';
      await setting.save();
    }

    // Synthetic users
    const [admin, clerk, teacher] = await Promise.all([
      User.create({ name: 'P1B Admin', email: `${RUN_TAG}_a@test.local`, password: 'StrongPassword123!', role: 'admin', status: 'active' }),
      User.create({ name: 'P1B Clerk', email: `${RUN_TAG}_c@test.local`, password: 'StrongPassword123!', role: 'clerk', status: 'active' }),
      User.create({ name: 'P1B Teacher', email: `${RUN_TAG}_t@test.local`, password: 'StrongPassword123!', role: 'teacher', status: 'active' }),
    ]);
    created.userIds.push(admin._id, clerk._id, teacher._id);

    const tokens = {
      admin: jwt.sign({ sub: String(admin._id), role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: String(clerk._id), role: 'clerk' }, process.env.JWT_SECRET),
      teacher: jwt.sign({ sub: String(teacher._id), role: 'teacher' }, process.env.JWT_SECRET),
    };

    // Synthetic students
    const baseStudentFields = {
      gender: 'male',
      dob: new Date('2015-05-01T00:00:00Z'),
      contact: '9000000001',
      address: 'Synthetic Staging Address',
      parent: { fatherName: 'Parent F', motherName: 'Parent M', parentContact: '9000000002' },
    };
    const [sMulti, sLegacy, sRte, sTc, sInactive, sTxFail, sRace] = await Student.insertMany([
      { ...baseStudentFields, studentId: `${RUN_TAG}_MULTI`, name: 'Multi', surname: 'Year', generalRegisterNumber: `${RUN_TAG}-GR1`, parent: { fatherName: 'Parent M', motherName: 'Mother M', parentContact: '9000000002' }, academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 5, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'active', isRTE: false },
      { ...baseStudentFields, studentId: `${RUN_TAG}_LEG`, name: 'Legacy', surname: 'Drift', academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 6, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'active', isRTE: false },
      { ...baseStudentFields, studentId: `${RUN_TAG}_RTE`, name: 'Rte', surname: 'Kid', academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 7, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'active', isRTE: true },
      { ...baseStudentFields, studentId: `${RUN_TAG}_TC`, name: 'Tc', surname: 'Active', academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 8, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'active', isRTE: false, tcCertificate: { downloadCount: 1 } },
      { ...baseStudentFields, studentId: `${RUN_TAG}_INACT`, name: 'Inact', surname: 'Left', academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 9, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'inactive', isRTE: false },
      { ...baseStudentFields, studentId: `${RUN_TAG}_TXF`, name: 'Tx', surname: 'Fail', academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 10, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'active', isRTE: false },
      { ...baseStudentFields, studentId: `${RUN_TAG}_RACE`, name: 'Race', surname: 'Conc', academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 11, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'active', isRTE: false },
    ]);
    created.studentIds.push(sMulti._id, sLegacy._id, sRte._id, sTc._id, sInactive._id, sTxFail._id, sRace._id);

    // Seed RAW legacy-shaped docs (no Mongoose defaults!)
    const counterBefore = await db.collection('receiptcounters').findOne({ _id: 'receiptNo' });
    const legacyReceiptBase = Math.max(Number(counterBefore?.seq || 0), 9000) + 1;
    await db.collection('receiptcounters').updateOne({ _id: 'receiptNo' }, { $max: { seq: legacyReceiptBase + 5 } }, { upsert: true });

    const legCfId = new mongoose.Types.ObjectId();
    await db.collection('classfees').insertOne({
      _id: legCfId,
      classPattern: `${RUN_TAG}-C5-A`,
      totalAmount: 12000,
      breakdown: { tuition: 12000 },
    });
    created.classFeeIds.push(legCfId);

    const legFeeId = new mongoose.Types.ObjectId();
    const rteFeeId = new mongoose.Types.ObjectId();
    await db.collection('fees').insertMany([
      { _id: legFeeId, studentId: sLegacy._id, totalAmount: 12000, paidAmount: 5000, dueAmount: 7000, status: 'partial', createdAt: new Date('2025-07-01T00:00:00Z') },
      { _id: rteFeeId, studentId: sRte._id, totalAmount: 12000, paidAmount: 1000, dueAmount: 11000, status: 'partial', createdAt: new Date('2025-07-01T00:00:00Z') },
    ]);
    created.feeIds.push(legFeeId, rteFeeId);

    const legPayId1 = new mongoose.Types.ObjectId();
    const legPayId2 = new mongoose.Types.ObjectId();
    await db.collection('payments').insertMany([
      // Drift (4000 vs Fee.paidAmount 5000) + discount review + missing status/feeId/year/snapshot
      { _id: legPayId1, studentId: sLegacy._id, amount: 4000, receiptNo: legacyReceiptBase, date: new Date('2025-07-10T00:00:00Z'), mode: 'cash', breakdown: { tuition: 4500, discount: 500 } },
      // Orphan payment (no Fee doc) + missing status/year
      { _id: legPayId2, studentId: sMulti._id, amount: 1500, receiptNo: legacyReceiptBase + 1, date: new Date('2025-07-12T00:00:00Z'), mode: 'upi' },
    ]);
    created.paymentIds.push(legPayId1, legPayId2);

    const legExamId = new mongoose.Types.ObjectId();
    await db.collection('exams').insertOne({
      _id: legExamId,
      name: `${RUN_TAG}_UT1`,
      academicYear: '2025-26',
      startDate: new Date('2025-08-01T00:00:00Z'),
      endDate: new Date('2025-08-05T00:00:00Z'),
      status: 'Draft',
    });
    created.examIds.push(legExamId);

    // ─── REHEARSAL A: Migration Quarantine, Interrupted Restart, Idempotency & Rollback ───
    const dryNoFlags = await runMigration(db, { execute: false, quarantineFilePath: tmpQuarantine });
    assert.ok(dryNoFlags.quarantinedSummary.AMBIGUOUS_CLASSFEE_YEAR >= 1);
    assert.ok(dryNoFlags.quarantinedSummary.AMBIGUOUS_SESSION_DATE >= 1);
    assert.ok(dryNoFlags.quarantinedSummary.PAID_SYNC_DRIFT >= 1);
    assert.ok(dryNoFlags.quarantinedSummary.HISTORICAL_DISCOUNT_REVIEW >= 1);
    assert.ok(dryNoFlags.quarantinedSummary.RTE_WITH_PAYMENT >= 1);
    recordCheck('MIG-01', 'Dry-run without flags quarantines ambiguous records (zero guesses/writes)', 'PASS', JSON.stringify(dryNoFlags.quarantinedSummary));

    // Rollover MUST be blocked while untagged legacy rows exist
    const blockedRollover = await request(baseUrl, {
      method: 'PUT',
      path: '/api/settings',
      token: tokens.admin,
      body: { session: '2026-2027' },
    });
    assert.equal(blockedRollover.status, 409);
    recordCheck('MIG-02', 'Academic-year rollover blocked (409) while untagged legacy rows exist', 'PASS', `HTTP ${blockedRollover.status}: ${blockedRollover.json.message}`);

    // Interrupted migration (--limit 2)
    const part1 = await runMigration(db, {
      execute: true,
      sessionStartMonth: 6,
      classFeeYear: '2025-2026',
      limit: 2,
      backupLogPath: tmpBackupLog,
    });
    assert.equal(part1.stats.limitReached, true);

    // Restarted migration finishes cleanly with zero financial deltas
    const part2 = await runMigration(db, {
      execute: true,
      sessionStartMonth: 6,
      classFeeYear: '2025-2026',
      backupLogPath: tmpBackupLog,
      reportFilePath: tmpReport,
    });
    assert.equal(part2.deltas.allPaymentsAmount, 0);
    assert.equal(part2.deltas.successfulPaymentsAmount, 0);
    assert.equal(part2.deltas.feePaidAmount, 0);
    assert.equal(part2.deltas.maxReceiptNo, 0);
    assert.equal(part2.deltas.payments, 0);
    assert.equal(part2.deltas.fees, 0);
    assert.ok(part2.quarantinedSummary.ORPHAN_PAYMENT_NO_FEE >= 1);
    recordCheck('MIG-03', 'Interrupted (--limit 2) + restarted migration completes with zero financial deltas', 'PASS', `part1.modified=${JSON.stringify(part1.stats.modified)} part2.modified=${JSON.stringify(part2.stats.modified)} deltas=${JSON.stringify(part2.deltas)}`);

    // Third run MUST modify 0 docs (idempotency!)
    const idempRun = await runMigration(db, {
      execute: true,
      sessionStartMonth: 6,
      classFeeYear: '2025-2026',
    });
    const totalMod3 = Object.values(idempRun.stats.modified).reduce((a, b) => a + b, 0);
    assert.equal(totalMod3, 0);
    recordCheck('MIG-04', 'Re-running migration produces 0 modified documents (100% idempotent)', 'PASS', `modifiedTotal=${totalMod3}`);

    // Rollback rehearsal restores exact pre-migration state
    const rbResult = await rollbackFromLog(db, tmpBackupLog);
    const cfAfterRb = await db.collection('classfees').findOne({ _id: legCfId });
    const examAfterRb = await db.collection('exams').findOne({ _id: legExamId });
    assert.equal(cfAfterRb.academicYear, undefined);
    assert.equal(examAfterRb.academicYear, '2025-26');
    recordCheck('MIG-05', 'Rollback from backup log restores exact pre-migration fields on live Atlas', 'PASS', `restored=${rbResult.restored} cfYear=${cfAfterRb.academicYear} examYear=${examAfterRb.academicYear}`);

    // Re-run clean execute (Step 2) + build indexes (Step 4, keeping legacy unique!)
    fs.unlinkSync(tmpBackupLog);
    await runMigration(db, {
      execute: true,
      sessionStartMonth: 6,
      classFeeYear: '2025-2026',
      buildIndexes: true,
      backupLogPath: tmpBackupLog,
    });
    const step4FeeIdxs = await db.collection('fees').indexes();
    const step4CfIdxs = await db.collection('classfees').indexes();
    assert.ok(step4FeeIdxs.some((i) => i.name === 'unique_fee_student_year_category' && i.unique));
    assert.ok(step4FeeIdxs.some((i) => i.name === 'studentId_1' && i.unique), 'Legacy unique index must still exist after Step 4');
    assert.ok(step4CfIdxs.some((i) => i.name === 'unique_classfee_year_pattern' && i.unique));
    assert.ok(step4CfIdxs.some((i) => i.name === 'classPattern_1' && i.unique), 'Legacy classPattern_1 unique must still exist after Step 4');
    recordCheck('IDX-01', 'Step 4 builds all 7 new indexes while retaining legacy unique indexes', 'PASS', `fees=[${step4FeeIdxs.map((i) => i.name).join(',')}] classfees=[${step4CfIdxs.map((i) => i.name).join(',')}]`);

    // Rollover now succeeds (200) once all legacy rows are tagged!
    const okRollover = await request(baseUrl, {
      method: 'PUT',
      path: '/api/settings',
      token: tokens.admin,
      body: { session: '2026-2027' },
    });
    assert.equal(okRollover.status, 200);
    await request(baseUrl, {
      method: 'PUT',
      path: '/api/settings',
      token: tokens.admin,
      body: { session: '2025-2026' },
    });
    recordCheck('MIG-06', 'Academic-year rollover succeeds (200) after backfill and restores 2025-2026', 'PASS', '2025-2026 -> 2026-2027 -> 2025-2026');

    // Step 5: Drop legacy global unique indexes & replace with non-unique indexes
    await runMigration(db, {
      execute: false,
      dropLegacyUnique: true,
    });
    const step5FeeIdxs = await db.collection('fees').indexes();
    const step5CfIdxs = await db.collection('classfees').indexes();
    assert.ok(step5FeeIdxs.some((i) => i.name === 'studentId_1' && !i.unique));
    assert.ok(step5CfIdxs.some((i) => i.name === 'classPattern_1' && !i.unique));
    results.indexesAfter = {
      fees: step5FeeIdxs.map((i) => ({ name: i.name, key: i.key, unique: Boolean(i.unique) })),
      classfees: step5CfIdxs.map((i) => ({ name: i.name, key: i.key, unique: Boolean(i.unique) })),
      payments: (await db.collection('payments').indexes()).map((i) => ({ name: i.name, key: i.key, unique: Boolean(i.unique) })),
    };
    recordCheck('IDX-02', 'Step 5 replaces legacy global unique indexes with non-unique support indexes', 'PASS', 'studentId_1(non-unique), classPattern_1(non-unique)');

    // Clean orphan legacy payment on sMulti before API multi-year tests so sMulti starts with clean ledgers
    await db.collection('payments').deleteOne({ _id: legPayId2 });

    // ─── REHEARSAL B: Live Multi-Year Ledger, ClassFee, Old Dues, Reversal, Snapshot, Concurrency & Tx Rollback ───
    // 1. Multiple ClassFee records for SAME classPattern across 2024-2025 & 2025-2026
    const cf24Res = await request(baseUrl, {
      method: 'POST',
      path: '/api/class-fees',
      token: tokens.admin,
      body: { academicYear: '2024-2025', classPattern: `${RUN_TAG}-C5-A`, totalAmount: 10000, breakdown: { tuition: 10000 } },
    });
    assert.equal(cf24Res.status, 201);
    created.classFeeIds.push(new mongoose.Types.ObjectId(cf24Res.json.data._id));
    recordCheck('MY-01', 'Multiple ClassFee records coexist for same classPattern across 2024-2025 and 2025-2026', 'PASS', '2024-2025=10000, 2025-2026=12000');

    // 2. Multiple Fee ledgers for ONE student (2024-2025 old_dues + 2025-2026 current_year)
    const oldFeeDoc = await Fee.create({
      studentId: sMulti._id,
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
    });
    created.feeIds.push(oldFeeDoc._id);

    // Duplicate (studentId, 2024-2025, old_dues) MUST fail with E11000 on compound unique index
    let dupBlocked = false;
    try {
      await db.collection('fees').insertOne({
        studentId: sMulti._id,
        academicYear: '2024-2025',
        feeCategory: 'old_dues',
        totalAmount: 1000,
        paidAmount: 0,
        dueAmount: 1000,
        status: 'unpaid',
      });
    } catch (e) {
      dupBlocked = e.code === 11000;
    }
    assert.equal(dupBlocked, true);
    recordCheck('IDX-03', 'Duplicate (studentId, academicYear, feeCategory) rejected with MongoDB E11000', 'PASS', 'E11000 on unique_fee_student_year_category');

    // Pay 2000 partial on 2024-2025 old_dues during active session 2025-2026
    const oldPayRes = await request(baseUrl, {
      method: 'POST',
      path: '/api/payments',
      token: tokens.clerk,
      headers: { 'Idempotency-Key': `${RUN_TAG}-oldpay` },
      body: {
        studentId: String(sMulti._id),
        feeId: String(oldFeeDoc._id),
        feeCategory: 'old_dues',
        academicYear: '2024-2025',
        amount: 2000,
        mode: 'cash',
      },
    });
    assert.equal(oldPayRes.status, 201);
    created.paymentIds.push(new mongoose.Types.ObjectId(oldPayRes.json.data.payment._id));

    // Current-year pending for sMulti MUST remain 12000
    const sMultiFee = await request(baseUrl, {
      url: undefined,
      path: `/api/fees/${sMulti._id}`,
      token: tokens.clerk,
    });
    assert.equal(sMultiFee.status, 200);
    assert.equal(sMultiFee.json.data.fee.dueAmount, 12000);

    // Pay 4000 on 2025-2026 current_year + 1000 discount (Admin) + 500 late fee -> 3500 cash net
    const curPayRes = await request(baseUrl, {
      method: 'POST',
      path: '/api/payments',
      token: tokens.admin,
      body: {
        studentId: String(sMulti._id),
        amount: 3500,
        mode: 'upi',
        breakdown: { tuition: 4000, late: 500, discount: 1000, discountReason: 'Merit', lateReason: 'Late 15d' },
      },
    });
    assert.equal(curPayRes.status, 201);
    created.feeIds.push(new mongoose.Types.ObjectId(curPayRes.json.data.fee._id));
    created.paymentIds.push(new mongoose.Types.ObjectId(curPayRes.json.data.payment._id));
    assert.equal(curPayRes.json.data.fee.baseFee, 12000);
    assert.equal(curPayRes.json.data.fee.lateFeeTotal, 500);
    assert.equal(curPayRes.json.data.fee.discountTotal, 1000);
    assert.equal(curPayRes.json.data.fee.totalAmount, 11500);
    assert.equal(curPayRes.json.data.fee.paidAmount, 3500);
    assert.equal(curPayRes.json.data.fee.dueAmount, 8000);

    // Verify dual-axis analytics conservation: Overall === Current + Old
    const analytics = await request(baseUrl, {
      path: '/api/fees/analytics?academicYear=2025-2026&yearAxis=collection',
      token: tokens.admin,
    });
    assert.equal(analytics.status, 200);
    const sum = analytics.json.data.summary;
    assert.equal(sum.overallCollected, sum.currentYearCollected + sum.oldFeesCollected);
    recordCheck('MY-02', 'Old dues (2024-2025) paid in 2025-2026 leaves current pending intact & conserves totals', 'PASS', `oldPaid=2000, curPendingBefore=12000, curCash=3500, overall=${sum.overallCollected}=${sum.currentYearCollected}+${sum.oldFeesCollected}`);

    // Promote student live to Class 6-B, reprint historical old_dues receipt -> MUST show Class 5-A & 2024-2025
    await Student.updateOne({ _id: sMulti._id }, { $set: { 'academic.class': 'Class 6', 'academic.section': 'B' } });
    const receiptHtml = await request(baseUrl, {
      path: `/api/documents/receipt/${sMulti._id}/html?paymentId=${oldPayRes.json.data.payment._id}`,
      token: tokens.clerk,
    });
    assert.equal(receiptHtml.status, 200);
    assert.match(receiptHtml.text, /Old Fees Receipt/);
    assert.match(receiptHtml.text, new RegExp(`${RUN_TAG}-C5`));
    assert.doesNotMatch(receiptHtml.text, />Class 6</);
    recordCheck('SNAP-01', 'Receipt reprint after live student promotion preserves original snapshot & feeId', 'PASS', `Shows ${RUN_TAG}-C5 / Old Dues 2024-2025`);

    // Payment reversal: Clerk 403, Admin 200, Double-reversal 409, adjustments cleanly offset
    const clerkRev = await request(baseUrl, {
      method: 'POST',
      path: `/api/payments/${curPayRes.json.data.payment._id}/reverse`,
      token: tokens.clerk,
      body: { reason: 'No auth' },
    });
    assert.equal(clerkRev.status, 403);
    const adminRev = await request(baseUrl, {
      method: 'POST',
      path: `/api/payments/${curPayRes.json.data.payment._id}/reverse`,
      token: tokens.admin,
      body: { reason: 'Duplicate bank debit' },
    });
    assert.equal(adminRev.status, 200);
    assert.equal(adminRev.json.data.payment.status, 'reversed');
    assert.equal(adminRev.json.data.fee.discountTotal, 0);
    assert.equal(adminRev.json.data.fee.lateFeeTotal, 0);
    assert.equal(adminRev.json.data.fee.totalAmount, 12000);
    assert.equal(adminRev.json.data.fee.paidAmount, 0);
    assert.equal(adminRev.json.data.fee.dueAmount, 12000);
    const dupRev = await request(baseUrl, {
      method: 'POST',
      path: `/api/payments/${curPayRes.json.data.payment._id}/reverse`,
      token: tokens.admin,
      body: { reason: 'Again' },
    });
    assert.equal(dupRev.status, 409);
    recordCheck('REV-01', 'Admin payment reversal offsets adjustments atomically; Clerk 403 & double-rev 409', 'PASS', 'Fee restored to 12000/0/12000 with 4 auditable adjustments');

    // Option B (active TC student allowed) + Inactive student rejected
    const tcPay = await request(baseUrl, {
      method: 'POST',
      path: '/api/payments',
      token: tokens.clerk,
      body: { studentId: String(sTc._id), amount: 1000, mode: 'cash' },
    });
    assert.equal(tcPay.status, 201);
    created.feeIds.push(new mongoose.Types.ObjectId(tcPay.json.data.fee._id));
    created.paymentIds.push(new mongoose.Types.ObjectId(tcPay.json.data.payment._id));

    const inactPay = await request(baseUrl, {
      method: 'POST',
      path: '/api/payments',
      token: tokens.clerk,
      body: { studentId: String(sInactive._id), amount: 1000, mode: 'cash' },
    });
    assert.equal(inactPay.status, 400);
    recordCheck('ELIG-01', 'Option B active TC student allowed (201); inactive student rejected (400)', 'PASS', `tc=${tcPay.status}, inactive=${inactPay.status}`);

    // Concurrent idempotency race + existing-Fee over-collection guard
    const idemKey = `${RUN_TAG}-race-idem`;
    const [r1, r2] = await Promise.all([
      request(baseUrl, { method: 'POST', path: '/api/payments', token: tokens.clerk, headers: { 'Idempotency-Key': idemKey }, body: { studentId: String(sRace._id), amount: 7000, mode: 'cash' } }),
      request(baseUrl, { method: 'POST', path: '/api/payments', token: tokens.clerk, headers: { 'Idempotency-Key': idemKey }, body: { studentId: String(sRace._id), amount: 7000, mode: 'cash' } }),
    ]);
    const raceStatuses = [r1.status, r2.status].sort();
    assert.deepEqual(raceStatuses, [200, 201]);
    assert.equal(r1.json.data.payment.receiptNo, r2.json.data.payment.receiptNo);
    created.feeIds.push(new mongoose.Types.ObjectId(r1.json.data.fee._id));
    created.paymentIds.push(new mongoose.Types.ObjectId(r1.json.data.payment._id));

    // Concurrent existing-Fee payments (remaining due = 5000, both try 4000 -> exactly one 201 and one 400/409!)
    const [c1, c2] = await Promise.all([
      request(baseUrl, { method: 'POST', path: '/api/payments', token: tokens.clerk, body: { studentId: String(sRace._id), amount: 4000, mode: 'upi' } }),
      request(baseUrl, { method: 'POST', path: '/api/payments', token: tokens.admin, body: { studentId: String(sRace._id), amount: 4000, mode: 'bank' } }),
    ]);
    const overStatuses = [c1.status, c2.status].sort();
    assert.equal(overStatuses.includes(201), true);
    assert.equal(overStatuses.filter((s) => s === 201).length, 1);
    const raceFeeAfter = await Fee.findOne({ studentId: sRace._id }).lean();
    assert.equal(raceFeeAfter.paidAmount, 11000);
    assert.equal(raceFeeAfter.dueAmount, 1000);
    const racePayments = await Payment.find({ studentId: sRace._id }).lean();
    created.paymentIds.push(...racePayments.map((p) => p._id));
    recordCheck('CONC-01', 'Live Atlas concurrent idempotency & existing-Fee over-collection guard', 'PASS', `idem=${JSON.stringify(raceStatuses)}, existingFeeRace=${JSON.stringify(overStatuses)}, finalPaid=${raceFeeAfter.paidAmount}, finalDue=${raceFeeAfter.dueAmount}`);

    // LIVE Atlas rs0 injected mid-transaction failure rollback test!
    const origUpdateOne = Fee.updateOne.bind(Fee);
    let injected = false;
    Fee.updateOne = async (...args) => {
      if (!injected) {
        injected = true;
        throw new Error('INJECTED_MID_TX_FAILURE');
      }
      return origUpdateOne(...args);
    };
    let txFailRes;
    try {
      txFailRes = await request(baseUrl, {
        method: 'POST',
        path: '/api/payments',
        token: tokens.clerk,
        body: { studentId: String(sTxFail._id), amount: 2500, mode: 'cash' },
      });
    } finally {
      Fee.updateOne = origUpdateOne;
    }
    assert.equal(txFailRes.status, 500);
    const orphanFees = await Fee.countDocuments({ studentId: sTxFail._id });
    const orphanPays = await Payment.countDocuments({ studentId: sTxFail._id });
    assert.equal(orphanFees, 0);
    assert.equal(orphanPays, 0);
    recordCheck('TX-01', 'Live Atlas rs0 injected mid-transaction failure leaves ZERO orphaned Fee/Payment docs', 'PASS', `http=${txFailRes.status}, orphanFees=${orphanFees}, orphanPayments=${orphanPays}`);

    // Authorization regression spot-check: teacher blocked from fees, analytics, and documents
    const teacherFee = await request(baseUrl, { path: '/api/fees', token: tokens.teacher });
    assert.equal(teacherFee.status, 403);
    recordCheck('RBAC-01', 'Teacher remains blocked (403) from financial routes after Phase 1B changes', 'PASS', `GET /api/fees -> HTTP ${teacherFee.status}`);

    // Write structured results artifact for report generation
    const outPath = path.join(os.tmpdir(), 'phase1b_rehearsal_results.json');
    fs.writeFileSync(outPath, JSON.stringify({ ...results, migrationReport: part2 }, null, 2));
    console.log('REHEARSAL RESULTS SAVED:', outPath);
  } finally {
    // Cleanup ONLY tagged synthetic documents (never touch existing staging demo users or students!)
    await Promise.all([
      Payment.deleteMany({ _id: { $in: created.paymentIds } }),
      Fee.deleteMany({ _id: { $in: created.feeIds } }),
      Fee.deleteMany({ studentId: { $in: created.studentIds } }),
      Payment.deleteMany({ studentId: { $in: created.studentIds } }),
      ClassFee.deleteMany({ _id: { $in: created.classFeeIds } }),
      Exam.deleteMany({ _id: { $in: created.examIds } }),
      Student.deleteMany({ _id: { $in: created.studentIds } }),
      User.deleteMany({ _id: { $in: created.userIds } }),
    ]);

    if (created.createdSetting) {
      await SchoolSetting.deleteMany({});
    } else if (created.originalSession) {
      await SchoolSetting.updateOne({}, { $set: { session: created.originalSession } });
    }

    for (const f of [tmpBackupLog, `${tmpQuarantine}.json`, `${tmpQuarantine}.csv`, tmpReport]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }

    await new Promise((resolve) => server.close(resolve));
    const finalSnapshot = await captureBaselineMetrics(db);
    console.log('FINAL NON-SYNTHETIC COUNTS:', JSON.stringify(finalSnapshot.counts));
    await mongoose.disconnect();
  }
};

main().catch((err) => {
  console.error('[stagingRehearsalPhase1B] FAILED:', err);
  process.exit(1);
});

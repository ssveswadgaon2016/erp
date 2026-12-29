/**
 * ERP Master Phase 1B.2 — Strengthened Live Atlas Staging Rehearsal
 *
 * SAFETY: Strictly aborts unless DB name matches /dev|staging/i.
 * Cleans up ALL synthetic documents in finally{}. Never prints credentials.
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
const {
  captureBaselineMetrics,
  verifyDropLegacyPreconditions,
  readRecoveryEntries,
  runMigration,
  rollbackFromLog,
} = require('./migratePhase1BMultiYear');

const RUN_TAG = `p1b2_stg_${Date.now()}`;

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
    throw new Error(`SAFETY ABORT: refusing to run against non-staging DB "${dbName}"`);
  }
  const hello = await db.admin().command({ hello: 1 });
  assert.ok(hello.setName, 'Replica set required');

  const results = {
    executedAt: new Date().toISOString(),
    dbName,
    replicaSet: hello.setName,
    isWritablePrimary: hello.isWritablePrimary,
    checks: [],
  };
  const record = (id, name, evidence) => {
    results.checks.push({ id, name, status: 'PASS', evidence });
    console.log(`[PASS] ${id}: ${name} -> ${evidence}`);
  };

  const baseline = await captureBaselineMetrics(db);
  results.baselineBefore = baseline;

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
  const tmpLog = path.join(os.tmpdir(), `${RUN_TAG}_recovery.jsonl`);
  const tmpCrashLog = path.join(os.tmpdir(), `${RUN_TAG}_crash.jsonl`);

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

    const [admin, clerk] = await Promise.all([
      User.create({ name: 'P1B2 Admin', email: `${RUN_TAG}_a@test.local`, password: 'StrongPassword123!', role: 'admin', status: 'active' }),
      User.create({ name: 'P1B2 Clerk', email: `${RUN_TAG}_c@test.local`, password: 'StrongPassword123!', role: 'clerk', status: 'active' }),
    ]);
    created.userIds.push(admin._id, clerk._id);

    const tokens = {
      admin: jwt.sign({ sub: String(admin._id), role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: String(clerk._id), role: 'clerk' }, process.env.JWT_SECRET),
    };

    const baseStu = {
      gender: 'male',
      dob: new Date('2015-05-01T00:00:00Z'),
      contact: '9000000001',
      address: 'Staging',
      parent: { fatherName: 'Ramesh Father', motherName: 'Mother M', parentContact: '9000000002' },
    };
    const [sMulti, sLeg, sZero, sConc, sTx] = await Student.insertMany([
      { ...baseStu, studentId: `${RUN_TAG}_M`, name: 'Multi', surname: 'One', generalRegisterNumber: `${RUN_TAG}-GR-77`, academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 7, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'active' },
      { ...baseStu, studentId: `${RUN_TAG}_L`, name: 'Legacy', surname: 'Two', academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 8, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'active' },
      { ...baseStu, studentId: `${RUN_TAG}_Z`, name: 'Zero', surname: 'Fee', academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 9, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'active' },
      { ...baseStu, studentId: `${RUN_TAG}_C`, name: 'Conc', surname: 'Race', academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 10, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'active' },
      { ...baseStu, studentId: `${RUN_TAG}_T`, name: 'Tx', surname: 'Abort', academic: { class: `${RUN_TAG}-C5`, section: 'A', rollNumber: 11, admissionDate: new Date('2024-06-01T00:00:00Z') }, status: 'active' },
    ]);
    created.studentIds.push(sMulti._id, sLeg._id, sZero._id, sConc._id, sTx._id);

    // ─── 1. ClassFee Compound Uniqueness (live E11000) & MEDIUM-04 Guards ───
    const cf25Res = await request(baseUrl, {
      method: 'POST', path: '/api/class-fees', token: tokens.admin,
      body: { academicYear: '2025-2026', classPattern: `${RUN_TAG}-C5-A`, totalAmount: 12000, breakdown: { tuition: 12000 } },
    });
    assert.equal(cf25Res.status, 201);
    const cfUnusedRes = await request(baseUrl, {
      method: 'POST', path: '/api/class-fees', token: tokens.admin,
      body: { academicYear: '2025-2026', classPattern: `${RUN_TAG}-UNUSED`, totalAmount: 9000, breakdown: { tuition: 9000 } },
    });
    assert.equal(cfUnusedRes.status, 201);
    created.classFeeIds.push(new mongoose.Types.ObjectId(cf25Res.json.data._id), new mongoose.Types.ObjectId(cfUnusedRes.json.data._id));

    let cfDupBlocked = false;
    try {
      await db.collection('classfees').insertOne({
        academicYear: '2025-2026',
        classPattern: `${RUN_TAG}-C5-A`,
        totalAmount: 11000,
        breakdown: { tuition: 11000 },
      });
    } catch (e) {
      cfDupBlocked = e.code === 11000;
    }
    assert.equal(cfDupBlocked, true);
    const badZeroSum = await request(baseUrl, {
      method: 'POST', path: '/api/class-fees', token: tokens.admin,
      body: { academicYear: '2025-2026', classPattern: `${RUN_TAG}-BAD`, totalAmount: 10000, breakdown: { tuition: 0 } },
    });
    assert.equal(badZeroSum.status, 400);
    const moveYear = await request(baseUrl, {
      method: 'POST', path: '/api/class-fees', token: tokens.admin,
      body: { id: cf25Res.json.data._id, academicYear: '2024-2025', classPattern: `${RUN_TAG}-C5-A`, totalAmount: 12000, breakdown: { tuition: 12000 } },
    });
    assert.equal(moveYear.status, 409);
    const delUnused = await request(baseUrl, { method: 'DELETE', path: `/api/class-fees/${cfUnusedRes.json.data._id}`, token: tokens.admin });
    assert.equal(delUnused.status, 200);
    record('CF-01', 'Live ClassFee compound E11000, zero-sum block (400), year-move block (409), unused delete (200)', 'All 4 verified on Atlas rs0');

    // ─── 2. Exact Legacy Migration, Concurrent Modification, Crash Log, Conditional Rollback & Preconditions ───
    const counterDoc = await db.collection('receiptcounters').findOne({ _id: 'receiptNo' });
    const rBase = Math.max(Number(counterDoc?.seq || 0), 9100) + 1;
    await db.collection('receiptcounters').updateOne({ _id: 'receiptNo' }, { $max: { seq: rBase + 10 } }, { upsert: true });

    const legFeeId = new mongoose.Types.ObjectId();
    const legPayId = new mongoose.Types.ObjectId();
    const zeroPayId = new mongoose.Types.ObjectId();
    const legExamId = new mongoose.Types.ObjectId();
    await db.collection('fees').insertOne({
      _id: legFeeId, studentId: sLeg._id, totalAmount: 12000, paidAmount: 3000, dueAmount: 9000, status: 'partial', createdAt: new Date('2025-07-01T00:00:00Z'),
    });
    await db.collection('payments').insertMany([
      { _id: legPayId, studentId: sLeg._id, amount: 3000, receiptNo: rBase, date: new Date('2025-07-05T00:00:00Z'), mode: 'cash' },
      // Zero Fee ledgers -> HIGH-02 MUST quarantine AMBIGUOUS_OBLIGATION_YEAR!
      { _id: zeroPayId, studentId: sZero._id, amount: 1500, receiptNo: rBase + 1, date: new Date('2025-07-06T00:00:00Z'), mode: 'upi' },
    ]);
    await db.collection('exams').insertOne({
      _id: legExamId, name: `${RUN_TAG}_UT`, academicYear: '2025-26', startDate: new Date('2025-08-01'), endDate: new Date('2025-08-05'), status: 'Draft',
    });
    created.feeIds.push(legFeeId);
    created.paymentIds.push(legPayId, zeroPayId);
    created.examIds.push(legExamId);

    // MEDIUM-01: Rollover guard MUST block while untagged/short-year docs exist
    const blockedRollover = await request(baseUrl, { method: 'PUT', path: '/api/settings', token: tokens.admin, body: { session: '2026-2027' } });
    assert.equal(blockedRollover.status, 409);

    // MEDIUM-03: --drop-legacy-unique preconditions MUST fail while untagged rows exist!
    const precondFailures = await verifyDropLegacyPreconditions(db);
    assert.ok(precondFailures.length >= 2);
    await assert.rejects(() => runMigration(db, { dropLegacyUnique: true }), /precondition/);
    record('PRE-01', 'Rollover guard (409) & --drop-legacy-unique precondition refusal verified live', `preconditionFailures=${precondFailures.length}`);

    // HIGH-03: Recovery log write failure aborts with zero DB mutation
    await assert.rejects(
      () => runMigration(db, { execute: true, sessionStartMonth: 6, backupLogPath: tmpLog, logWriter: () => { throw new Error('LOG_IO_ERR'); } }),
      /LOG_IO_ERR/
    );
    const feeUnchanged = await db.collection('fees').findOne({ _id: legFeeId });
    assert.equal(feeUnchanged.academicYear, undefined);

    // Execute clean migration with durable JSONL recovery log (HIGH-02 quarantines zeroPayId!)
    const migReport = await runMigration(db, { execute: true, sessionStartMonth: 6, backupLogPath: tmpLog });
    assert.equal(migReport.quarantinedSummary.AMBIGUOUS_OBLIGATION_YEAR, 1);
    const zeroAfter = await db.collection('payments').findOne({ _id: zeroPayId });
    assert.equal(zeroAfter.obligationAcademicYear, undefined, 'HIGH-02: zero-ledger payment untouched');
    const feeAfterMig = await db.collection('fees').findOne({ _id: legFeeId });
    const payAfterMig = await db.collection('payments').findOne({ _id: legPayId });
    assert.equal(feeAfterMig.academicYear, '2025-2026');
    assert.equal(feeAfterMig.obligationAcademicYear, '2025-2026');
    assert.equal(String(payAfterMig.feeId), String(legFeeId));
    assert.equal(payAfterMig.status, 'successful');
    assert.equal(payAfterMig.snapshot.snapshotSource, 'legacy_reconstructed');

    // Exact conditional rollback restores EVERY Fee/Payment/Exam field!
    const rbExact = await rollbackFromLog(db, tmpLog);
    const feeRb = await db.collection('fees').findOne({ _id: legFeeId });
    const payRb = await db.collection('payments').findOne({ _id: legPayId });
    const examRb = await db.collection('exams').findOne({ _id: legExamId });
    assert.equal(feeRb.academicYear, undefined);
    assert.equal(feeRb.obligationAcademicYear, undefined);
    assert.equal(feeRb.version, undefined);
    assert.equal(payRb.feeId, undefined);
    assert.equal(payRb.status, undefined);
    assert.equal(payRb.snapshot, undefined);
    assert.equal(payRb.obligationAcademicYear, undefined);
    assert.equal(payRb.collectionAcademicYear, undefined);
    assert.equal(examRb.academicYear, '2025-26');
    record('RB-01', 'Exact conditional rollback verified on Fee, Payment, and Exam fields on live Atlas', `restored=${rbExact.restored}, skipped=${rbExact.skippedPostMigrationModified}`);

    // Re-migrate + simulate post-migration write -> conditional rollback MUST skip modified doc!
    fs.unlinkSync(tmpLog);
    await runMigration(db, { execute: true, sessionStartMonth: 6, backupLogPath: tmpLog });
    await db.collection('fees').updateOne({ _id: legFeeId }, { $set: { version: 1, paidAmount: 5000, dueAmount: 7000 } });
    const rbPartial = await rollbackFromLog(db, tmpLog);
    const feeProtected = await db.collection('fees').findOne({ _id: legFeeId });
    assert.equal(feeProtected.version, 1, 'Post-migration Fee update preserved');
    assert.equal(feeProtected.paidAmount, 5000, 'Post-migration payment preserved');
    assert.ok(rbPartial.skippedPostMigrationModified >= 1);
    record('CONC-MIG-01', 'Recovery log IO abort, HIGH-02 quarantine, and conditional rollback skipping post-migration update', `skipped=${rbPartial.skippedPostMigrationModified}`);

    // Live concurrent write during migration (simulated via beforeEachUpdate on real Atlas!)
    const legFee2 = new mongoose.Types.ObjectId();
    await db.collection('fees').insertOne({ _id: legFee2, studentId: sTx._id, totalAmount: 12000, paidAmount: 0, dueAmount: 12000, status: 'unpaid', createdAt: new Date('2025-07-01T00:00:00Z') });
    created.feeIds.push(legFee2);
    const concMigReport = await runMigration(db, {
      execute: true,
      sessionStartMonth: 6,
      backupLogPath: tmpCrashLog,
      beforeEachUpdate: async ({ collection, doc }) => {
        if (collection === 'fees' && String(doc._id) === String(legFee2)) {
          await db.collection('fees').updateOne({ _id: legFee2 }, { $set: { version: 1, paidAmount: 1000, dueAmount: 11000 } });
        }
      },
    });
    assert.equal(concMigReport.stats.conflicts, 1);
    const legFee2After = await db.collection('fees').findOne({ _id: legFee2 });
    assert.equal(legFee2After.version, 1);
    assert.equal(legFee2After.paidAmount, 1000);
    const logEntries = readRecoveryEntries(tmpCrashLog);
    assert.ok(logEntries.some((e) => e.phase === 'conflict' && String(e._id) === String(legFee2)));
    await db.collection('fees').deleteOne({ _id: legFee2 });
    record('CONC-MIG-02', 'Live Atlas conditional update prevents overwriting concurrent Fee.version/paidAmount', 'conflicts=1, version=1, paid=1000 preserved');

    // Clean leg/zero synthetic records before exact-sum multi-year API assertions
    await db.collection('payments').deleteMany({ _id: { $in: [legPayId, zeroPayId] } });
    await db.collection('fees').deleteOne({ _id: legFeeId });
    await db.collection('exams').deleteOne({ _id: legExamId });

    // ─── 3. Exact Non-Tautological Multi-Year Accounting, Snapshot, Reversal & Activity Assertions ───
    const oldFee = await Fee.create({
      studentId: sMulti._id, academicYear: '2024-2025', obligationAcademicYear: '2024-2025',
      feeCategory: 'old_dues', baseFee: 5000, totalAmount: 5000, paidAmount: 0, dueAmount: 5000, status: 'unpaid', version: 0,
    });
    created.feeIds.push(oldFee._id);

    // Pay 2000 on 2024-2025 old_dues during active session 2025-2026
    const oldPay = await request(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      body: { studentId: String(sMulti._id), feeId: String(oldFee._id), feeCategory: 'old_dues', academicYear: '2024-2025', amount: 2000, mode: 'cash' },
    });
    assert.equal(oldPay.status, 201);
    created.paymentIds.push(new mongoose.Types.ObjectId(oldPay.json.data.payment._id));

    // Pay 3500 on 2025-2026 current_year (base 12000 + late 500 - discount 1000 = 11500)
    const curPay = await request(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.admin,
      body: { studentId: String(sMulti._id), amount: 3500, mode: 'upi', breakdown: { tuition: 4000, late: 500, discount: 1000 } },
    });
    assert.equal(curPay.status, 201);
    created.feeIds.push(new mongoose.Types.ObjectId(curPay.json.data.fee._id));
    created.paymentIds.push(new mongoose.Types.ObjectId(curPay.json.data.payment._id));

    // Insert failed & cancelled synthetic payments (must NOT show in analytics or recent activity!)
    const failedPay = await db.collection('payments').insertOne({
      studentId: sMulti._id, amount: 9999, mode: 'cash', receiptNo: rBase + 20, status: 'failed', date: new Date(),
    });
    created.paymentIds.push(failedPay.insertedId);

    // EXACT independent totals check (NOT tautological!)
    const analytics = await request(baseUrl, { path: '/api/fees/analytics?academicYear=2025-2026&yearAxis=collection', token: tokens.admin });
    assert.equal(analytics.status, 200);
    assert.equal(analytics.json.data.summary.currentYearCollected, 3500);
    assert.equal(analytics.json.data.summary.oldFeesCollected, 2000);
    assert.equal(analytics.json.data.summary.overallCollected, 5500);
    record('ACCT-01', 'Exact independent expected totals verified (NO tautology)', 'current=3500, old=2000, overall=5500 (9999 failed excluded)');

    // MEDIUM-05: recent-activity excludes failed/cancelled/reversed & labels old_dues
    const act = await request(baseUrl, { path: '/api/dashboard/recent-activity', token: tokens.admin });
    assert.equal(act.status, 200);
    assert.equal(act.json.data.some((x) => x.detail.includes('9999')), false);
    assert.equal(act.json.data.some((x) => x.action === 'Old fee collected'), true);

    // Full snapshot check after live promotion to Class 6-B (both DB snapshot & rendered HTML template!)
    const persistedOldPay = await Payment.findById(oldPay.json.data.payment._id).lean();
    assert.equal(persistedOldPay.snapshot.fatherName, 'Ramesh Father');
    assert.equal(persistedOldPay.snapshot.rollNumber, 7);
    assert.equal(persistedOldPay.snapshot.grNo, `${RUN_TAG}-GR-77`);
    assert.equal(persistedOldPay.snapshot.className, `${RUN_TAG}-C5`);
    assert.equal(persistedOldPay.snapshot.section, 'A');
    assert.equal(persistedOldPay.snapshot.obligationAcademicYear, '2024-2025');
    assert.equal(persistedOldPay.snapshot.collectionAcademicYear, '2025-2026');
    await Student.updateOne({ _id: sMulti._id }, { $set: { 'academic.class': 'Class 6', 'academic.section': 'B', 'academic.rollNumber': 99 } });
    const receipt = await request(baseUrl, { path: `/api/documents/receipt/${sMulti._id}/html?paymentId=${oldPay.json.data.payment._id}`, token: tokens.clerk });
    assert.equal(receipt.status, 200);
    assert.match(receipt.text, new RegExp(`${RUN_TAG}-GR-77`));
    assert.match(receipt.text, /2024-2025 \(Old Dues; Coll\. 2025-2026\)/);
    assert.match(receipt.text, new RegExp(`${RUN_TAG}-C5`));
    assert.doesNotMatch(receipt.text, />Class 6</);
    record('SNAP-02', 'Full snapshot fields preserved verbatim after live promotion (DB + HTML)', 'DB: fatherName/rollNo=7/GR/C5-A; HTML: GR/C5/Old Dues 2024-2025->2025-2026');

    // HIGH-01 LIVE: Test reversing legacy payment WITHOUT feeId (old_dues) + current_year + ambiguous 409!
    // Unset feeId on oldPay to simulate legacy payment on a multi-ledger student with known obligationAcademicYear/feeCategory
    await db.collection('payments').updateOne({ _id: new mongoose.Types.ObjectId(oldPay.json.data.payment._id) }, { $unset: { feeId: '' } });
    const oldRev = await request(baseUrl, { method: 'POST', path: `/api/payments/${oldPay.json.data.payment._id}/reverse`, token: tokens.admin, body: { reason: 'Legacy old_dues bounce' } });
    assert.equal(oldRev.status, 200);
    assert.equal(String(oldRev.json.data.fee._id), String(oldFee._id));
    assert.equal(oldRev.json.data.fee.paidAmount, 0);
    assert.equal(oldRev.json.data.fee.dueAmount, 5000);
    const curFeeStillIntact = await Fee.findById(curPay.json.data.fee._id).lean();
    assert.equal(curFeeStillIntact.paidAmount, 3500);

    // Reverse current_year while old_dues exists
    const curRev = await request(baseUrl, { method: 'POST', path: `/api/payments/${curPay.json.data.payment._id}/reverse`, token: tokens.admin, body: { reason: 'Current bounce' } });
    assert.equal(curRev.status, 200);
    assert.equal(curRev.json.data.fee.paidAmount, 0);
    assert.equal(curRev.json.data.fee.dueAmount, 12000);

    // Ambiguous payment lacking BOTH feeId and academicYear on multi-ledger student -> 409
    const ambigId = new mongoose.Types.ObjectId();
    await db.collection('payments').insertOne({
      _id: ambigId, studentId: sMulti._id, amount: 500, mode: 'cash', receiptNo: rBase + 21, status: 'successful', date: new Date(),
    });
    created.paymentIds.push(ambigId);
    const ambigRev = await request(baseUrl, { method: 'POST', path: `/api/payments/${ambigId}/reverse`, token: tokens.admin, body: { reason: 'Try ambiguous' } });
    assert.equal(ambigRev.status, 409);
    const ambigAfter = await db.collection('payments').findOne({ _id: ambigId });
    assert.equal(ambigAfter.status, 'successful');
    record('REV-LIVE-01', 'Live legacy no-feeId old_dues reversal, current reversal, and ambiguous 409 verified', 'All 3 isolated atomically');

    // Concurrent distinct payments verify unique receiptNos & exact rejected count = 0 extra docs
    const [pA, pB] = await Promise.all([
      request(baseUrl, { method: 'POST', path: '/api/payments', token: tokens.clerk, body: { studentId: String(sConc._id), amount: 7000, mode: 'cash' } }),
      request(baseUrl, { method: 'POST', path: '/api/payments', token: tokens.admin, body: { studentId: String(sConc._id), amount: 7000, mode: 'bank' } }),
    ]);
    assert.deepEqual([pA.status, pB.status].sort(), [201, 400]);
    const concPays = await Payment.find({ studentId: sConc._id }).lean();
    assert.equal(concPays.length, 1, 'Rejected concurrent payment created zero docs');
    const concFee = await Fee.findOne({ studentId: sConc._id }).lean();
    assert.equal(concFee.paidAmount, 7000);
    assert.equal(concFee.dueAmount, 5000);
    created.feeIds.push(concFee._id);
    created.paymentIds.push(concPays[0]._id);
    record('CONC-02', 'Concurrent over-collection race on Atlas rs0 creates exactly 1 Payment doc', 'statuses=[201,400], count=1, paid=7000, due=5000');

    // Live injected mid-transaction rollback
    const origUpdateOne = Fee.updateOne.bind(Fee);
    let tripped = false;
    Fee.updateOne = async (...args) => {
      if (!tripped) {
        tripped = true;
        throw new Error('INJECTED_TX_ERR');
      }
      return origUpdateOne(...args);
    };
    let txErrRes;
    try {
      txErrRes = await request(baseUrl, { method: 'POST', path: '/api/payments', token: tokens.clerk, body: { studentId: String(sTx._id), amount: 2500, mode: 'cash' } });
    } finally {
      Fee.updateOne = origUpdateOne;
    }
    assert.equal(txErrRes.status, 500);
    assert.equal(await Fee.countDocuments({ studentId: sTx._id }), 0);
    assert.equal(await Payment.countDocuments({ studentId: sTx._id }), 0);
    record('TX-02', 'Live Atlas rs0 injected mid-tx failure leaves zero orphans', 'http=500, orphanFees=0, orphanPayments=0');

    // Delete-guard check: cannot delete Class 5-A while referenced by sConc's 2025-2026 Fee!
    const delRefCf = await request(baseUrl, { method: 'DELETE', path: `/api/class-fees/${cf25Res.json.data._id}`, token: tokens.admin });
    assert.equal(delRefCf.status, 409);
    record('CF-DEL-01', 'Scoped ClassFee delete blocked (409) when referenced by matching student Fee', 'HTTP 409');

    const outPath = path.join(os.tmpdir(), 'phase1b2_rehearsal_results.json');
    fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
    console.log('PHASE 1B.2 REHEARSAL SAVED:', outPath);
  } finally {
    await Promise.all([
      Payment.deleteMany({ _id: { $in: created.paymentIds } }),
      Payment.deleteMany({ studentId: { $in: created.studentIds } }),
      Fee.deleteMany({ _id: { $in: created.feeIds } }),
      Fee.deleteMany({ studentId: { $in: created.studentIds } }),
      ClassFee.deleteMany({ _id: { $in: created.classFeeIds } }),
      Exam.deleteMany({ _id: { $in: created.examIds } }),
      Student.deleteMany({ _id: { $in: created.studentIds } }),
      User.deleteMany({ _id: { $in: created.userIds } }),
    ]);
    if (created.createdSetting) await SchoolSetting.deleteMany({});
    else if (created.originalSession) await SchoolSetting.updateOne({}, { $set: { session: created.originalSession } });
    for (const f of [tmpLog, tmpCrashLog]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    await new Promise((resolve) => server.close(resolve));
    const afterClean = await captureBaselineMetrics(db);
    console.log('FINAL NON-SYNTHETIC COUNTS:', JSON.stringify(afterClean.counts));
    await mongoose.disconnect();
  }
};

main().catch((err) => {
  console.error('[stagingRehearsalPhase1B2] FAILED:', err);
  process.exit(1);
});

/**
 * Live Isolated Atlas rs0 Verification — Annual Fee Configuration Alignment
 *
 * Verifies Changes 1–4 end-to-end against real MongoDB transactions and indexes:
 *   1. Year-scoped Student.customFeeOverrides[] (create/update/disable, RBAC, concurrency, RTE, no promotion carry-forward)
 *   2. Historical reads via StudentEnrollment + persisted Fee.baseFee + historical_unconfigured
 *   3. ClassFee 409 confirmation after payments, stale preview 409, version concurrency 409, year move block 409
 *   4. Immutable ClassFee.auditHistory[] append + preservation of Payment, receipt snapshot, and old_dues
 *
 * SAFETY: Refuses to run unless DB name matches /dev|staging/i. Cleans up ALL synthetic rows and restores SchoolSetting.session in finally{}.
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
const { captureBaselineMetrics } = require('./migratePhase1BMultiYear');

const TAG = `afalign_${Date.now()}`;
const CLS5 = `${TAG}-Class 5`;
const CLS6 = `${TAG}-Class 6`;

const reqHttp = (baseUrl, { method = 'GET', path: reqPath, token, headers = {}, body }) =>
  new Promise((resolve, reject) => {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    let payload = null;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(new URL(reqPath, baseUrl), { method, headers: h }, (res) => {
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
  if (!/dev|staging/i.test(mongoose.connection.name)) {
    throw new Error(`SAFETY ABORT: refusing to run against "${mongoose.connection.name}"`);
  }
  const hello = await db.admin().command({ hello: 1 });
  assert.ok(hello.setName, 'Replica set required');
  console.log(`Connected DB: ${mongoose.connection.name} | RS: ${hello.setName} | Primary: ${hello.isWritablePrimary}`);

  const baseline = await captureBaselineMetrics(db);
  console.log('BASELINE COUNTS:', JSON.stringify(baseline.counts));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const created = {
    users: [],
    classes: [],
    classFees: [],
    students: [],
    fees: [],
    payments: [],
    enrollments: [],
    batches: [],
    origSession: null,
    createdSetting: false,
  };

  try {
    let setting = await SchoolSetting.findOne();
    if (!setting) {
      setting = await SchoolSetting.create({ schoolName: 'Staging AF', session: '2026-2027' });
      created.createdSetting = true;
    } else {
      created.origSession = setting.session;
      setting.session = '2026-2027';
      await setting.save();
    }

    const [admin, clerk] = await Promise.all([
      User.create({ name: 'AF Admin', email: `${TAG}_a@t.local`, password: 'StrongPassword123!', role: 'admin', status: 'active' }),
      User.create({ name: 'AF Clerk', email: `${TAG}_c@t.local`, password: 'StrongPassword123!', role: 'clerk', status: 'active' }),
    ]);
    created.users.push(admin._id, clerk._id);
    const tokens = {
      admin: jwt.sign({ sub: String(admin._id), role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: String(clerk._id), role: 'clerk' }, process.env.JWT_SECRET),
    };

    const [c5, c6] = await Promise.all([
      SchoolClass.create({ name: CLS5, sections: ['A', 'B'] }),
      SchoolClass.create({ name: CLS6, sections: ['A', 'B'] }),
    ]);
    created.classes.push(c5._id, c6._id);

    const [cf5_26, cf6_27] = await Promise.all([
      ClassFee.create({ academicYear: '2026-2027', classPattern: `${CLS5}-A`, totalAmount: 30000, breakdown: { tuition: 30000 }, version: 0 }),
      ClassFee.create({ academicYear: '2027-2028', classPattern: `${CLS6}-A`, totalAmount: 35000, breakdown: { tuition: 35000 }, version: 0 }),
    ]);
    created.classFees.push(cf5_26._id, cf6_27._id);

    const [stu, stuNoHist, stuRte] = await Promise.all([
      Student.create({
        studentId: `${TAG}-S1`, name: 'Aarav', surname: 'Annual', gender: 'male',
        dob: new Date('2015-04-10T00:00:00Z'), contact: '9000000001', address: 'Staging',
        parent: { fatherName: 'Raj', motherName: 'Meera', parentContact: '9000000001' },
        academic: { class: CLS5, section: 'A', rollNumber: 1, admissionDate: new Date('2025-06-01T00:00:00Z') },
        status: 'active', isRTE: false, customFee: 25000, customFeeReason: 'Legacy 2026-27 override',
      }),
      Student.create({
        studentId: `${TAG}-S2`, name: 'Kabir', surname: 'NoHist', gender: 'male',
        dob: new Date('2015-08-12T00:00:00Z'), contact: '9000000002', address: 'Staging',
        parent: { fatherName: 'Om', motherName: 'Sita', parentContact: '9000000002' },
        academic: { class: CLS5, section: 'A', rollNumber: 2, admissionDate: new Date('2026-06-01T00:00:00Z') },
        status: 'active', isRTE: false,
      }),
      Student.create({
        studentId: `${TAG}-S3`, name: 'Diya', surname: 'RTE', gender: 'female',
        dob: new Date('2015-02-14T00:00:00Z'), contact: '9000000003', address: 'Staging',
        parent: { fatherName: 'Dev', motherName: 'Anu', parentContact: '9000000003' },
        academic: { class: CLS5, section: 'A', rollNumber: 3, admissionDate: new Date('2025-06-01T00:00:00Z') },
        status: 'active', isRTE: true,
      }),
    ]);
    created.students.push(stu._id, stuNoHist._id, stuRte._id);

    // Assign 2025-2026 old_dues Rs.4,000 for Aarav
    const assignOld = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/old-fees/assign', token: tokens.admin,
      body: { studentId: String(stu._id), obligationAcademicYear: '2025-2026', amount: 4000, remarks: 'Old arrears' },
    });
    assert.equal(assignOld.status, 201, `old-fees assign failed: ${assignOld.text}`);
    const oldFeeId = assignOld.json.data._id;
    created.fees.push(new mongoose.Types.ObjectId(oldFeeId));
    const oldDuesBefore = await Fee.findById(oldFeeId).lean();

    // Collect first current_year payment Rs.10,000 in 2026-2027 (legacy customFee=25000 applies -> due 15000)
    const pay1 = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      headers: { 'Idempotency-Key': `${TAG}-pay1` },
      body: { studentId: String(stu._id), amount: 10000, mode: 'cash', breakdown: { tuition: 10000 } },
    });
    assert.equal(pay1.status, 201, `payment failed: ${pay1.text}`);
    const paymentId = pay1.json.data.payment._id;
    const fee26Id = pay1.json.data.fee._id;
    created.payments.push(new mongoose.Types.ObjectId(paymentId));
    created.fees.push(new mongoose.Types.ObjectId(fee26Id));
    assert.equal(pay1.json.data.fee.baseFee, 25000);
    assert.equal(pay1.json.data.fee.dueAmount, 15000);
    const paymentBefore = await Payment.findById(paymentId).lean();
    const receiptBefore = await reqHttp(baseUrl, {
      path: `/api/documents/receipt/${stu._id}/html?paymentId=${paymentId}`,
      token: tokens.admin,
    });
    assert.equal(receiptBefore.status, 200);
    console.log('✓ Step 1: Seeded 2026-2027 legacy ₹25k + ₹10k payment + 2025-2026 old_dues ₹4k + receipt captured');

    // Change 3 & 4: ClassFee edit after payments requires explicit confirmation (409), stale preview 409, year move 409
    const cfBlocked = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/class-fees', token: tokens.admin,
      body: { id: String(cf5_26._id), academicYear: '2026-2027', classPattern: `${CLS5}-A`, totalAmount: 31000, breakdown: { tuition: 31000 } },
    });
    assert.equal(cfBlocked.status, 409);
    assert.equal(cfBlocked.json.data.requiresConfirmation, true);
    assert.equal(cfBlocked.json.data.paymentCount, 1);
    assert.equal(cfBlocked.json.data.paidStudentsCount, 1);

    const cfYearMove = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/class-fees', token: tokens.admin,
      body: { id: String(cf5_26._id), academicYear: '2027-2028', classPattern: `${CLS5}-A`, totalAmount: 31000, breakdown: { tuition: 31000 }, confirmAfterPayments: true },
    });
    assert.equal(cfYearMove.status, 409);

    const cfStaleCount = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/class-fees', token: tokens.admin,
      body: { id: String(cf5_26._id), academicYear: '2026-2027', classPattern: `${CLS5}-A`, totalAmount: 31000, breakdown: { tuition: 31000 }, confirmAfterPayments: true, confirmedPaymentCount: 99 },
    });
    assert.equal(cfStaleCount.status, 409);

    const cfConfirmed = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/class-fees', token: tokens.admin,
      body: {
        id: String(cf5_26._id),
        academicYear: '2026-2027',
        classPattern: `${CLS5}-A`,
        totalAmount: 31000,
        breakdown: { tuition: 31000 },
        confirmAfterPayments: true,
        confirmedPaymentCount: 1,
        expectedVersion: 0,
        reason: 'Staging mid-year lab revision',
        auditHistory: [], // forged wipe must be ignored
      },
    });
    assert.equal(cfConfirmed.status, 200, `confirmed ClassFee update failed: ${cfConfirmed.text}`);
    assert.equal(cfConfirmed.json.data.version, 1);
    assert.equal(cfConfirmed.json.data.auditHistory.length, 1);
    assert.equal(cfConfirmed.json.data.auditHistory[0].confirmedAfterPayments, true);

    const cfStaleVer = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/class-fees', token: tokens.admin,
      body: {
        id: String(cf5_26._id), academicYear: '2026-2027', classPattern: `${CLS5}-A`,
        totalAmount: 32000, breakdown: { tuition: 32000 },
        confirmAfterPayments: true, confirmedPaymentCount: 1, expectedVersion: 0,
      },
    });
    assert.equal(cfStaleVer.status, 409);

    const cfSecond = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/class-fees', token: tokens.admin,
      body: {
        id: String(cf5_26._id), academicYear: '2026-2027', classPattern: `${CLS5}-A`,
        totalAmount: 32000, breakdown: { tuition: 32000 },
        confirmAfterPayments: true, confirmedPaymentCount: 1, expectedVersion: 1,
        reason: 'Second revision', auditHistory: [],
      },
    });
    assert.equal(cfSecond.status, 200);
    assert.equal(cfSecond.json.data.version, 2);
    assert.equal(cfSecond.json.data.auditHistory.length, 2);

    const paymentAfter = await Payment.findById(paymentId).lean();
    const oldDuesAfter = await Fee.findById(oldFeeId).lean();
    assert.equal(paymentAfter.amount, paymentBefore.amount);
    assert.equal(paymentAfter.receiptNo, paymentBefore.receiptNo);
    assert.equal(paymentAfter.snapshot.className, paymentBefore.snapshot.className);
    assert.equal(oldDuesAfter.totalAmount, oldDuesBefore.totalAmount);
    assert.equal(oldDuesAfter.dueAmount, oldDuesBefore.dueAmount);
    console.log('✓ Step 2: ClassFee 409 confirmation, stale preview/version 409, year move 409, immutable auditHistory[2], Payment & old_dues untouched');

    // Change 1: Year-scoped special fee override RBAC, RTE precedence & promotion warning
    const clerkDeny = await reqHttp(baseUrl, {
      method: 'PUT', path: `/api/students/${stu._id}/special-fee`, token: tokens.clerk,
      body: { academicYear: '2027-2028', customFee: 32000, customFeeReason: 'Try clerk' },
    });
    assert.equal(clerkDeny.status, 403);

    const rteOverride = await reqHttp(baseUrl, {
      method: 'PUT', path: `/api/students/${stuRte._id}/special-fee`, token: tokens.admin,
      body: { academicYear: '2026-2027', customFee: 19000, customFeeReason: 'Attempt on RTE' },
    });
    assert.equal(rteOverride.status, 200);
    const rteFee = await reqHttp(baseUrl, { path: `/api/fees/${stuRte._id}?academicYear=2026-2027`, token: tokens.admin });
    assert.equal(rteFee.json.data.fee.totalAmount, 0);
    assert.equal(rteFee.json.data.fee.feeSource, 'rte');

    // Promotion candidates warn that Aarav's legacy customFee will NOT carry forward
    const cands = await reqHttp(baseUrl, {
      path: `/api/promotions/candidates?fromAcademicYear=2026-2027&toAcademicYear=2027-2028&className=${encodeURIComponent(CLS5)}`,
      token: tokens.admin,
    });
    assert.equal(cands.status, 200);
    const aaravCand = cands.json.data.candidates.find((c) => c.studentCode === `${TAG}-S1`);
    assert.ok(aaravCand && aaravCand.hasPriorCustomFee === true);

    // Commit promotion 2026-2027 -> 2027-2028 (Class 5-A -> Class 6-A) using real transaction
    const commitRes = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/promotions/commit', token: tokens.admin,
      headers: { 'Idempotency-Key': `${TAG}-promo1` },
      body: {
        fromAcademicYear: '2026-2027',
        toAcademicYear: '2027-2028',
        sourceClassName: CLS5,
        sourceSection: 'A',
        entries: [{ studentId: String(stu._id), action: 'promote', toClassName: CLS6, toSection: 'A', toRollNumber: 5 }],
      },
    });
    assert.equal(commitRes.status, 201, `promotion commit failed: ${commitRes.text}`);
    const committedBatchId = commitRes.json.data?.batch?._id || commitRes.json.data?._id;
    if (committedBatchId) created.batches.push(new mongoose.Types.ObjectId(committedBatchId));
    const stuEnrollments = await StudentEnrollment.find({ studentId: stu._id }).lean();
    for (const e of stuEnrollments) created.enrollments.push(e._id);
    assert.equal(stuEnrollments.length, 2);

    // Switch active session to 2027-2028 temporarily (restored in finally)
    setting.session = '2027-2028';
    await setting.save();

    // Aarav's 2027-2028 fee must be Class 6-A ₹35,000 (NOT carried-forward legacy ₹25,000!)
    const fee27 = await reqHttp(baseUrl, { path: `/api/fees/${stu._id}?academicYear=2027-2028`, token: tokens.admin });
    assert.equal(fee27.status, 200);
    assert.equal(fee27.json.data.fee.baseFee, 35000);
    assert.equal(fee27.json.data.fee.totalAmount, 35000);
    assert.equal(fee27.json.data.fee.promotedIntoTargetYear, true);

    // Now set year-scoped 2027-2028 override ₹32,000 — must affect ONLY 2027-2028
    const yrSet = await reqHttp(baseUrl, {
      method: 'PUT', path: `/api/students/${stu._id}/special-fee`, token: tokens.admin,
      body: { academicYear: '2027-2028', customFee: 32000, customFeeReason: 'Merit 2027-28' },
    });
    assert.equal(yrSet.status, 200);
    const fee27Ovr = await reqHttp(baseUrl, { path: `/api/fees/${stu._id}?academicYear=2027-2028`, token: tokens.admin });
    assert.equal(fee27Ovr.json.data.fee.baseFee, 32000);
    assert.equal(fee27Ovr.json.data.fee.feeSource, 'custom_year');

    // Change 2: Historical 2026-2027 read preserves Class 5-A & persisted ₹25,000 ledger + immutable receipt reprint
    const hist26 = await reqHttp(baseUrl, { path: `/api/fees/${stu._id}?academicYear=2026-2027`, token: tokens.admin });
    assert.equal(hist26.status, 200);
    assert.equal(hist26.json.data.fee.className, CLS5);
    assert.equal(hist26.json.data.fee.section, 'A');
    assert.equal(hist26.json.data.fee.baseFee, 25000);
    assert.equal(hist26.json.data.fee.paidAmount, 10000);
    assert.equal(hist26.json.data.fee.dueAmount, 15000);
    assert.equal(hist26.json.data.fee.feeSource, 'historical_ledger');

    const receiptAfter = await reqHttp(baseUrl, {
      path: `/api/documents/receipt/${stu._id}/html?paymentId=${paymentId}`,
      token: tokens.admin,
    });
    assert.equal(receiptAfter.status, 200);
    assert.equal(receiptAfter.text, receiptBefore.text, 'Receipt HTML must remain byte-for-byte immutable');
    assert.ok(receiptAfter.text.includes(CLS5), 'Receipt must preserve original Class 5');
    assert.ok(receiptAfter.text.includes('10000') || receiptAfter.text.includes('10,000'), 'Receipt must preserve original ₹10,000');

    // Missing historical enrollment + ledger -> historical_unconfigured (no guessing!)
    const histMissing = await reqHttp(baseUrl, { path: `/api/fees/${stuNoHist._id}?academicYear=2026-2027`, token: tokens.admin });
    assert.equal(histMissing.status, 200);
    assert.equal(histMissing.json.data.fee.feeSource, 'historical_unconfigured');
    assert.equal(histMissing.json.data.fee.historicalMissingData, true);
    assert.equal(histMissing.json.data.fee.status, 'unconfigured');

    // Confirm no stray Fee ledger was auto-created for 2027-2028 or stuNoHist
    const stuFees = await Fee.find({ studentId: { $in: [stu._id, stuNoHist._id] } }).lean();
    assert.equal(stuFees.length, 2, `Expected strictly 2 Fee docs (2025-26 old_dues + 2026-27 current_year), got ${stuFees.length}`);
    console.log('✓ Step 3: Promotion without carry-forward, year-scoped 2027-28 override, RTE precedence, historical Class 5/₹25k read, receipt immutability & historical_unconfigured ALL PASSED');
  } finally {
    server.close();
    if (created.payments.length) await Payment.deleteMany({ _id: { $in: created.payments } });
    if (created.fees.length) await Fee.deleteMany({ _id: { $in: created.fees } });
    if (created.enrollments.length) await StudentEnrollment.deleteMany({ _id: { $in: created.enrollments } });
    if (created.batches.length) await PromotionBatch.deleteMany({ _id: { $in: created.batches } });
    if (created.students.length) await Student.deleteMany({ _id: { $in: created.students } });
    if (created.classFees.length) await ClassFee.deleteMany({ _id: { $in: created.classFees } });
    if (created.classes.length) await SchoolClass.deleteMany({ _id: { $in: created.classes } });
    if (created.users.length) await User.deleteMany({ _id: { $in: created.users } });
    if (created.createdSetting) {
      await SchoolSetting.deleteMany({ schoolName: 'Staging AF' });
    } else if (created.origSession !== null) {
      await SchoolSetting.updateOne({}, { $set: { session: created.origSession } });
    }
    const final = await captureBaselineMetrics(db);
    console.log('FINAL NON-SYNTHETIC COUNTS:', JSON.stringify(final.counts));
    assert.deepEqual(final.counts, baseline.counts, 'Staging DB counts must return cleanly to baseline!');
    await mongoose.disconnect();
  }
};

main().catch(async (err) => {
  console.error('STAGING VERIFY FAILED:', err);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});

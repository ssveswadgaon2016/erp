/**
 * Live Isolated Atlas rs0 Verification — Special Fees & Discounts Remediation (SF-01..SF-07)
 *
 * SAFETY: Refuses to run unless DB name matches /dev|staging/i. Cleans up in finally{}.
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
const ClassFee = require('../src/models/ClassFee');
const Fee = require('../src/models/Fee');
const Payment = require('../src/models/Payment');
const SchoolSetting = require('../src/models/SchoolSetting');
const { captureBaselineMetrics } = require('./migratePhase1BMultiYear');

const TAG = `sfverify_${Date.now()}`;

const reqJson = (baseUrl, { method = 'GET', path: reqPath, token, body }) =>
  new Promise((resolve, reject) => {
    const h = {};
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

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const created = { users: [], classFees: [], students: [], fees: [], payments: [], origSession: null, createdSetting: false };
  try {
    let setting = await SchoolSetting.findOne();
    if (!setting) {
      setting = await SchoolSetting.create({ schoolName: 'Staging', session: '2025-2026' });
      created.createdSetting = true;
    } else {
      created.origSession = setting.session;
      setting.session = '2025-2026';
      await setting.save();
    }

    const [admin, clerk] = await Promise.all([
      User.create({ name: 'SF Admin', email: `${TAG}_a@t.local`, password: 'StrongPassword123!', role: 'admin', status: 'active' }),
      User.create({ name: 'SF Clerk', email: `${TAG}_c@t.local`, password: 'StrongPassword123!', role: 'clerk', status: 'active' }),
    ]);
    created.users.push(admin._id, clerk._id);
    const tokens = {
      admin: jwt.sign({ sub: String(admin._id), role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: String(clerk._id), role: 'clerk' }, process.env.JWT_SECRET),
    };

    const cf = await ClassFee.create({ academicYear: '2025-2026', classPattern: `${TAG}-Class 5-A`, totalAmount: 30000 });
    created.classFees.push(cf._id);

    const stu = await Student.create({
      studentId: `${TAG}-S1`, name: 'Aarav', surname: 'SF', gender: 'male',
      dob: new Date('2015-05-05T00:00:00Z'), contact: '9000000001', address: 'Staging',
      parent: { fatherName: 'Father', motherName: 'Mother', parentContact: '9000000002' },
      academic: { class: `${TAG}-Class 5`, section: 'A', rollNumber: 1, admissionDate: new Date('2025-06-01') },
      status: 'active', isRTE: false,
    });
    created.students.push(stu._id);

    // RBAC checks
    assert.equal((await reqJson(baseUrl, { method: 'PUT', path: `/api/students/${stu._id}/special-fee`, token: tokens.clerk, body: { customFee: 1000, customFeeReason: 'no' } })).status, 403);
    assert.equal((await reqJson(baseUrl, { method: 'PUT', path: `/api/students/${stu._id}`, token: tokens.clerk, body: { isRTE: true } })).status, 403);

    // Validation checks
    assert.equal((await reqJson(baseUrl, { method: 'PUT', path: `/api/students/${stu._id}/special-fee`, token: tokens.admin, body: { customFee: 25000.5, customFeeReason: 'dec' } })).status, 400);
    assert.equal((await reqJson(baseUrl, { method: 'PUT', path: `/api/students/${stu._id}/special-fee`, token: tokens.admin, body: { customFee: 25000, customFeeReason: '' } })).status, 400);

    // Old dues ledger must remain untouched
    const oldFee = await reqJson(baseUrl, {
      method: 'POST', path: '/api/old-fees/assign', token: tokens.admin,
      body: { studentId: String(stu._id), obligationAcademicYear: '2024-2025', amount: 4000, remarks: 'Prior due' },
    });
    assert.equal(oldFee.status, 201);
    created.fees.push(oldFee.json.data._id);

    // Scenario B: Pay ₹10,000 against standard ₹30,000
    const p1 = await reqJson(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      body: { studentId: String(stu._id), amount: 10000, mode: 'cash' },
    });
    assert.equal(p1.status, 201);
    created.fees.push(p1.json.data.fee._id);
    created.payments.push(p1.json.data.payment._id);

    // Admin assigns customFee = ₹25,000 -> live tx syncs Fee (25k / 10k / 15k) + audit entry
    const sf1 = await reqJson(baseUrl, {
      method: 'PUT', path: `/api/students/${stu._id}/special-fee`, token: tokens.admin,
      body: { customFee: 25000, customFeeReason: 'Live staff discount' },
    });
    assert.equal(sf1.status, 200);
    assert.equal(sf1.json.data.syncedFee.newFeeTotal, 25000);
    assert.equal(sf1.json.data.syncedFee.dueAmount, 15000);
    assert.equal(sf1.json.data.customFeeAuditHistory.length, 1);

    // Concurrent stale expectedCustomFee blocked (409)
    assert.equal((await reqJson(baseUrl, {
      method: 'PUT', path: `/api/students/${stu._id}/special-fee`, token: tokens.admin,
      body: { customFee: 20000, customFeeReason: 'Stale', expectedCustomFee: null },
    })).status, 409);

    // Read parity check across GET /api/fees/:id & /pending-overview
    const feeRead = await reqJson(baseUrl, { path: `/api/fees/${stu._id}`, token: tokens.admin });
    assert.equal(feeRead.json.data.fee.totalAmount, 25000);
    assert.equal(feeRead.json.data.fee.dueAmount, 15000);

    // Inject stale Fee drift in DB -> write still blocks ₹16,000 (SF-01)
    await db.collection('fees').updateOne({ _id: new mongoose.Types.ObjectId(p1.json.data.fee._id) }, { $set: { baseFee: 30000, totalAmount: 30000, dueAmount: 20000 } });
    assert.equal((await reqJson(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      body: { studentId: String(stu._id), amount: 16000, mode: 'cash' },
    })).status, 400);

    // Pay exact ₹15,000 -> succeeds and settles to paid
    const p2 = await reqJson(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      body: { studentId: String(stu._id), amount: 15000, mode: 'upi' },
    });
    assert.equal(p2.status, 201);
    created.payments.push(p2.json.data.payment._id);
    assert.equal(p2.json.data.fee.totalAmount, 25000);
    assert.equal(p2.json.data.fee.paidAmount, 25000);
    assert.equal(p2.json.data.fee.dueAmount, 0);

    // Lower customFee to 20,000 after ₹25,000 paid -> overpaidCredit = 5,000
    const sf2 = await reqJson(baseUrl, {
      method: 'PUT', path: `/api/students/${stu._id}/special-fee`, token: tokens.admin,
      body: { customFee: 20000, customFeeReason: 'Retro concession' },
    });
    assert.equal(sf2.status, 200);
    assert.equal(sf2.json.data.syncedFee.overpaidCredit, 5000);

    // Remove customFee -> restores standard ₹30,000, due = ₹5,000; old_dues untouched at ₹4,000
    const sf3 = await reqJson(baseUrl, {
      method: 'PUT', path: `/api/students/${stu._id}/special-fee`, token: tokens.admin,
      body: { customFee: null, customFeeReason: 'End concession' },
    });
    assert.equal(sf3.status, 200);
    assert.equal(sf3.json.data.syncedFee.newFeeTotal, 30000);
    assert.equal(sf3.json.data.syncedFee.dueAmount, 5000);
    assert.equal((await Fee.findById(oldFee.json.data._id).lean()).totalAmount, 4000);

    // Receipt snapshot remains untouched at ₹10,000
    const rcpt = await reqJson(baseUrl, { path: `/api/documents/receipt/${stu._id}/html?paymentId=${p1.json.data.payment._id}`, token: tokens.clerk });
    assert.equal(rcpt.status, 200);
    assert.match(rcpt.text, /10000/);

    console.log('[PASS] SF-LIVE: RBAC, validation, tx ledger sync, stale-drift write guard, credit, restore, old_dues isolation, audit & receipt verified live');
  } finally {
    await Promise.all([
      Payment.deleteMany({ _id: { $in: created.payments } }),
      Payment.deleteMany({ studentId: { $in: created.students } }),
      Fee.deleteMany({ _id: { $in: created.fees } }),
      Fee.deleteMany({ studentId: { $in: created.students } }),
      ClassFee.deleteMany({ _id: { $in: created.classFees } }),
      Student.deleteMany({ _id: { $in: created.students } }),
      User.deleteMany({ _id: { $in: created.users } }),
    ]);
    if (created.createdSetting) await SchoolSetting.deleteMany({});
    else if (created.origSession) await SchoolSetting.updateOne({}, { $set: { session: created.origSession } });
    await new Promise((resolve) => server.close(resolve));
    const after = await captureBaselineMetrics(db);
    console.log('FINAL NON-SYNTHETIC COUNTS:', JSON.stringify(after.counts));
    await mongoose.disconnect();
  }
};

main().catch((err) => {
  console.error('[stagingVerifySpecialFees] FAILED:', err);
  process.exit(1);
});

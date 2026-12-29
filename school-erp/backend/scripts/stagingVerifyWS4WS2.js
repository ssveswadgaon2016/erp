/**
 * Live Isolated Atlas rs0 Verification — WS4 Expense Tracker + WS2 Inactive Old-Dues Exception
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
const { Expense } = require('../src/models/Expense');
const { ExpenseCategory } = require('../src/models/ExpenseCategory');
const { ExpenseCounter } = require('../src/models/ExpenseCounter');
const { FinancialAccount } = require('../src/models/FinancialAccount');
const { LedgerEntry } = require('../src/models/LedgerEntry');
const Fee = require('../src/models/Fee');
const Payment = require('../src/models/Payment');
const SchoolSetting = require('../src/models/SchoolSetting');
const { captureBaselineMetrics } = require('./migratePhase1BMultiYear');

const TAG = `ws4ws2_${Date.now()}`;
const VALID_PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]).toString('base64');

const reqJson = (baseUrl, { method = 'GET', path: reqPath, token, headers = {}, body }) =>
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
  const dbName = mongoose.connection.name;
  if (!/dev|staging/i.test(dbName)) {
    throw new Error(`SAFETY ABORT: refusing to run against "${dbName}"`);
  }
  const hello = await db.admin().command({ hello: 1 });
  assert.ok(hello.setName, 'Replica set required');
  console.log(`Connected DB: ${dbName} | RS: ${hello.setName} | Primary: ${hello.isWritablePrimary}`);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const created = {
    users: [], students: [], fees: [], payments: [],
    expenses: [], categories: [], accounts: [],
    origSession: null, createdSetting: false,
  };
  let origCounterDoc = null;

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
    origCounterDoc = await ExpenseCounter.findById('expense_voucher_2025-2026').lean();

    const [admin, clerkA, clerkB] = await Promise.all([
      User.create({ name: 'W4 Admin', email: `${TAG}_a@t.local`, password: 'StrongPassword123!', role: 'admin', status: 'active' }),
      User.create({ name: 'W4 Clerk A', email: `${TAG}_ca@t.local`, password: 'StrongPassword123!', role: 'clerk', status: 'active' }),
      User.create({ name: 'W4 Clerk B', email: `${TAG}_cb@t.local`, password: 'StrongPassword123!', role: 'clerk', status: 'active' }),
    ]);
    created.users.push(admin._id, clerkA._id, clerkB._id);

    const tokens = {
      admin: jwt.sign({ sub: String(admin._id), role: 'admin' }, process.env.JWT_SECRET),
      clerkA: jwt.sign({ sub: String(clerkA._id), role: 'clerk' }, process.env.JWT_SECRET),
      clerkB: jwt.sign({ sub: String(clerkB._id), role: 'clerk' }, process.env.JWT_SECRET),
    };

    // ─── WS4: Live MongoDB Transaction Expense Tracker ───
    const catRes = await reqJson(baseUrl, {
      method: 'POST', path: '/api/expenses/categories', token: tokens.admin,
      body: { label: `${TAG} Lab` },
    });
    assert.equal(catRes.status, 201);
    created.categories.push(catRes.json.data._id);

    const accRes = await reqJson(baseUrl, {
      method: 'POST', path: '/api/expenses/accounts', token: tokens.admin,
      body: { name: `${TAG}-Cash`, type: 'cash', openingBalance: 10000 },
    });
    assert.equal(accRes.status, 201);
    created.accounts.push(accRes.json.data._id);

    const expA = await reqJson(baseUrl, {
      method: 'POST', path: '/api/expenses', token: tokens.clerkA,
      headers: { 'Idempotency-Key': `${TAG}-idem` },
      body: {
        title: `${TAG} Clerk A Expense`, category: catRes.json.data.key, amount: 1500,
        date: '2025-07-10', paymentMode: 'cash', accountId: accRes.json.data._id,
        vendor: { name: 'Demo Vendor', invoiceNo: 'V-1' },
        attachment: { fileName: 'bill.png', fileMimeType: 'image/png', fileData: VALID_PNG },
      },
    });
    assert.equal(expA.status, 201);
    created.expenses.push(expA.json.data._id);

    const expReplay = await reqJson(baseUrl, {
      method: 'POST', path: '/api/expenses', token: tokens.clerkA,
      headers: { 'Idempotency-Key': `${TAG}-idem` },
      body: {
        title: `${TAG} Clerk A Expense`, category: catRes.json.data.key, amount: 1500,
        date: '2025-07-10', paymentMode: 'cash', accountId: accRes.json.data._id,
        vendor: { name: 'Demo Vendor', invoiceNo: 'V-1' },
        attachment: { fileName: 'bill.png', fileMimeType: 'image/png', fileData: VALID_PNG },
      },
    });
    assert.equal(expReplay.status, 200);
    assert.equal(expReplay.json.data.voucherNo, expA.json.data.voucherNo);

    // Clerk B cannot view Clerk A's expense or attachment
    const listB = await reqJson(baseUrl, { path: '/api/expenses', token: tokens.clerkB });
    assert.equal(listB.json.data.expenses.some((e) => String(e._id) === String(expA.json.data._id)), false);
    assert.equal((await reqJson(baseUrl, { path: `/api/expenses/${expA.json.data._id}`, token: tokens.clerkB })).status, 403);
    assert.equal((await reqJson(baseUrl, { method: 'DELETE', path: `/api/expenses/${expA.json.data._id}`, token: tokens.admin })).status, 405);

    // Admin correction 1500 -> 1200 + balance reconciliation (10000 - 1200 = 8800)
    const corr = await reqJson(baseUrl, {
      method: 'PUT', path: `/api/expenses/${expA.json.data._id}`, token: tokens.admin,
      body: { amount: 1200, reason: 'Live correction', expectedVersion: 0 },
    });
    assert.equal(corr.status, 200);
    let ledger = await reqJson(baseUrl, { path: `/api/expenses/accounts/${accRes.json.data._id}/ledger`, token: tokens.admin });
    assert.equal(ledger.json.data.account.currentBalance, 8800);
    assert.equal(ledger.json.data.entries.length, 3);

    // Admin reversal -> balance restored to 10000
    const rev = await reqJson(baseUrl, {
      method: 'POST', path: `/api/expenses/${expA.json.data._id}/reverse`, token: tokens.admin,
      body: { reason: 'Live reversal' },
    });
    assert.equal(rev.status, 200);
    ledger = await reqJson(baseUrl, { path: `/api/expenses/accounts/${accRes.json.data._id}/ledger`, token: tokens.admin });
    assert.equal(ledger.json.data.account.currentBalance, 10000);
    assert.equal(ledger.json.data.entries.length, 4);
    console.log('[PASS] WS4-EXPENSES: Tx post/idempotency/Clerk isolation/405 delete/correction/reversal/reconciled ledger verified live');

    // ─── WS2: Inactive/TC-issued Historical Old-Dues Exception ───
    const inactiveStu = await Student.create({
      studentId: `${TAG}-INACT`,
      name: 'Former',
      surname: 'Student',
      gender: 'female',
      dob: new Date('2013-02-02T00:00:00Z'),
      contact: '9000000003',
      address: 'Staging',
      parent: { fatherName: 'Father', motherName: 'Mother', parentContact: '9000000004' },
      academic: { class: 'Class 8', section: 'A', rollNumber: 9, admissionDate: new Date('2022-06-01') },
      status: 'inactive',
      tcCertificate: { downloadCount: 1 },
    });
    created.students.push(inactiveStu._id);

    const oldAssign = await reqJson(baseUrl, {
      method: 'POST', path: '/api/old-fees/assign', token: tokens.admin,
      body: { studentId: String(inactiveStu._id), obligationAcademicYear: '2024-2025', amount: 4000, remarks: 'Pre-TC pending' },
    });
    assert.equal(oldAssign.status, 201);
    const oldFeeId = oldAssign.json.data._id;
    created.fees.push(oldFeeId);

    // Blocked via ordinary POST /api/payments (even with spoofed flag!)
    assert.equal((await reqJson(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.admin,
      body: { studentId: String(inactiveStu._id), feeId: oldFeeId, feeCategory: 'old_dues', academicYear: '2024-2025', amount: 1000, mode: 'cash', allowInactiveOldDuesSettlement: true },
    })).status, 400);
    // Blocked for Clerk via /api/old-fees/:id/collect
    assert.equal((await reqJson(baseUrl, {
      method: 'POST', path: `/api/old-fees/${oldFeeId}/collect`, token: tokens.clerkA,
      body: { amount: 1000, mode: 'cash' },
    })).status, 403);

    // Allowed for Admin via /api/old-fees/:id/collect
    const settle = await reqJson(baseUrl, {
      method: 'POST', path: `/api/old-fees/${oldFeeId}/collect`, token: tokens.admin,
      headers: { 'Idempotency-Key': `${TAG}-settle` },
      body: { amount: 1500, mode: 'bank', settlementReason: 'Final TC settlement' },
    });
    assert.equal(settle.status, 201);
    created.payments.push(settle.json.data.payment._id);
    assert.equal(settle.json.data.payment.isInactiveSettlement, true);
    assert.equal(settle.json.data.payment.settlementAudit.studentStatusAtPayment, 'inactive');
    assert.equal(settle.json.data.payment.settlementAudit.tcDownloadCountAtPayment, 1);

    // Student MUST remain inactive
    const afterStu = await Student.findById(inactiveStu._id).lean();
    assert.equal(afterStu.status, 'inactive');

    // Receipt HTML shows Historical Settlement label
    const rcpt = await reqJson(baseUrl, {
      path: `/api/documents/receipt/${inactiveStu._id}/html?paymentId=${settle.json.data.payment._id}`,
      token: tokens.admin,
    });
    assert.equal(rcpt.status, 200);
    assert.match(rcpt.text, /Historical Settlement/);
    console.log('[PASS] WS2-INACTIVE-OLD-DUES: Ordinary/Clerk blocked, Admin historical exception + audit + receipt + status preserved verified live');
  } finally {
    await Promise.all([
      LedgerEntry.deleteMany({ accountId: { $in: created.accounts } }),
      FinancialAccount.deleteMany({ _id: { $in: created.accounts } }),
      Expense.deleteMany({ _id: { $in: created.expenses } }),
      ExpenseCategory.deleteMany({ _id: { $in: created.categories } }),
      Payment.deleteMany({ _id: { $in: created.payments } }),
      Payment.deleteMany({ studentId: { $in: created.students } }),
      Fee.deleteMany({ _id: { $in: created.fees } }),
      Fee.deleteMany({ studentId: { $in: created.students } }),
      Student.deleteMany({ _id: { $in: created.students } }),
      User.deleteMany({ _id: { $in: created.users } }),
    ]);
    if (origCounterDoc) {
      await ExpenseCounter.updateOne({ _id: origCounterDoc._id }, { $set: { seq: origCounterDoc.seq } });
    } else {
      await ExpenseCounter.deleteOne({ _id: 'expense_voucher_2025-2026' });
    }
    if (created.createdSetting) await SchoolSetting.deleteMany({});
    else if (created.origSession) await SchoolSetting.updateOne({}, { $set: { session: created.origSession } });
    await new Promise((resolve) => server.close(resolve));
    const after = await captureBaselineMetrics(db);
    console.log('FINAL NON-SYNTHETIC COUNTS:', JSON.stringify(after.counts));
    await mongoose.disconnect();
  }
};

main().catch((err) => {
  console.error('[stagingVerifyWS4WS2] FAILED:', err);
  process.exit(1);
});

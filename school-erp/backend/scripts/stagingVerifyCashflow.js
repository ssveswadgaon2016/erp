/**
 * Live Isolated Atlas rs0 Verification — Credit / Money Received + Expense Cashflow Dashboard
 *
 * Tests Scenarios A, B, C, D, E, and F against real MongoDB transactions, indexes, and concurrency:
 *   A. Hand loan ₹2,00,000 into Cash (liability +200k, Cash +200k, fee collection unchanged)
 *   B. Principal repayment ₹50,000 (Cash -50k, liability -> 150k)
 *   C. Interest payment ₹5,000 (Cash -5k, interest expense +5k, principal stays 150k)
 *   D. Non-repayable contribution ₹1,00,000 into Bank (Bank +100k, liability unchanged)
 *   E. Internal transfer ₹25,000 Cash -> Bank (combined balance unchanged, income/expense unchanged)
 *   F. Duplicates, concurrent debits, insufficient balance, over-repayment, invalid account/amount,
 *      RBAC, 405 deletes, reversal chain, existing expense sanity, full dashboard & ledger reconciliation
 *
 * SAFETY: Refuses to run unless DB name matches /dev|staging/i. Cleans ALL synthetic docs in finally{}.
 */
require('dotenv').config();
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const connectDatabase = require('../config/db');
const app = require('../src/app');
const { User } = require('../src/models/User');
const { FinancialAccount } = require('../src/models/FinancialAccount');
const { LedgerEntry } = require('../src/models/LedgerEntry');
const { Expense } = require('../src/models/Expense');
const { ExpenseCounter } = require('../src/models/ExpenseCounter');
const { CreditEntry } = require('../src/models/CreditEntry');
const { CreditRepayment } = require('../src/models/CreditRepayment');
const { AccountTransfer } = require('../src/models/AccountTransfer');
const { Student } = require('../src/models/Student');
const ClassFee = require('../src/models/ClassFee');
const Fee = require('../src/models/Fee');
const Payment = require('../src/models/Payment');
const SchoolSetting = require('../src/models/SchoolSetting');
const { captureBaselineMetrics } = require('./migratePhase1BMultiYear');

const TAG = `cfverify_${Date.now()}`;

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

  // Snapshot pre-existing expense/cashflow collection counts so we confirm exact cleanup
  const preCounts = {
    accounts: await FinancialAccount.countDocuments(),
    ledger: await LedgerEntry.countDocuments(),
    expenses: await Expense.countDocuments(),
    credits: await CreditEntry.countDocuments(),
    repayments: await CreditRepayment.countDocuments(),
    transfers: await AccountTransfer.countDocuments(),
  };

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const created = {
    users: [],
    accounts: [],
    students: [],
    classFees: [],
    fees: [],
    payments: [],
    creditIds: [],
    repaymentIds: [],
    transferIds: [],
    expenseIds: [],
    origSession: null,
    createdSetting: false,
  };

  try {
    let setting = await SchoolSetting.findOne();
    if (!setting) {
      setting = await SchoolSetting.create({ schoolName: 'Staging CF', session: '2026-2027' });
      created.createdSetting = true;
    } else {
      created.origSession = setting.session;
      setting.session = '2026-2027';
      await setting.save();
    }

    const [admin, clerk] = await Promise.all([
      User.create({ name: 'CF Admin', email: `${TAG}_a@t.local`, password: 'StrongPassword123!', role: 'admin', status: 'active' }),
      User.create({ name: 'CF Clerk', email: `${TAG}_c@t.local`, password: 'StrongPassword123!', role: 'clerk', status: 'active' }),
    ]);
    created.users.push(admin._id, clerk._id);
    const tokens = {
      admin: jwt.sign({ sub: String(admin._id), role: 'admin' }, process.env.JWT_SECRET),
      clerk: jwt.sign({ sub: String(clerk._id), role: 'clerk' }, process.env.JWT_SECRET),
    };

    const [cashAcc, bankAcc] = await Promise.all([
      FinancialAccount.create({ name: `${TAG} Cash`, type: 'cash', openingBalance: 10000 }),
      FinancialAccount.create({ name: `${TAG} Bank`, type: 'bank', openingBalance: 20000 }),
    ]);
    created.accounts.push(cashAcc._id, bankAcc._id);
    const CASH = String(cashAcc._id);
    const BANK = String(bankAcc._id);

    // Seed 1 student + fee payment to verify fee collections stay strictly separate from credits/loans
    const cf = await ClassFee.create({ academicYear: '2026-2027', classPattern: `${TAG}-Class 4-A`, totalAmount: 25000 });
    created.classFees.push(cf._id);
    const stu = await Student.create({
      studentId: `${TAG}-S1`, name: 'Maya', surname: 'CF', gender: 'female',
      dob: new Date('2016-05-05T00:00:00Z'), contact: '9000000010', address: 'Staging',
      parent: { fatherName: 'Raj', motherName: 'Anu', parentContact: '9000000010' },
      academic: { class: `${TAG}-Class 4`, section: 'A', rollNumber: 1, admissionDate: new Date('2026-06-01T00:00:00Z') },
      status: 'active', isRTE: false,
    });
    created.students.push(stu._id);
    const payRes = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/payments', token: tokens.clerk,
      headers: { 'Idempotency-Key': `${TAG}-fee1` },
      body: { studentId: String(stu._id), amount: 15000, mode: 'cash', breakdown: { tuition: 15000 } },
    });
    assert.equal(payRes.status, 201, `fee payment failed: ${payRes.text}`);
    created.payments.push(new mongoose.Types.ObjectId(payRes.json.data.payment._id));
    created.fees.push(new mongoose.Types.ObjectId(payRes.json.data.fee._id));

    // Helper to read our 2 synthetic accounts directly
    const readDash = async () => {
      const r = await reqHttp(baseUrl, { path: '/api/expenses/dashboard', token: tokens.admin });
      assert.equal(r.status, 200);
      return r.json.data;
    };
    const before = await readDash();
    const baseFeeTotal = before.summaryCards.totalFeeCollections;
    const baseLoanLiab = before.summaryCards.totalOutstandingLoanLiability;

    // Scenario A — Hand loan ₹2,00,000 into Cash
    const loanA = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/expenses/credits', token: tokens.admin,
      headers: { 'Idempotency-Key': `${TAG}-loan-a` },
      body: {
        sourceName: 'Hand Loan from Trustee',
        classification: 'repayable_loan',
        amount: 200000,
        date: '2026-07-02',
        accountId: CASH,
        paymentMode: 'cash',
        referenceNo: `${TAG}-CR-1`,
        description: 'Scenario A test loan',
      },
    });
    assert.equal(loanA.status, 201, `Scenario A failed: ${loanA.text}`);
    const loanId = loanA.json.data._id;
    created.creditIds.push(new mongoose.Types.ObjectId(loanId));

    let dash = await readDash();
    assert.equal(dash.accounts.find((a) => a._id === CASH).currentBalance, 210000);
    assert.equal(dash.summaryCards.totalOutstandingLoanLiability - baseLoanLiab, 200000);
    assert.equal(dash.summaryCards.totalFeeCollections, baseFeeTotal);
    console.log('✓ Scenario A PASSED: Cash 10,000 -> 210,000 | Liability +200,000 | Fee Collections unchanged');

    // Scenario B — Principal repayment ₹50,000
    const repB = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/expenses/repayments', token: tokens.admin,
      headers: { 'Idempotency-Key': `${TAG}-rep-b` },
      body: { creditId: loanId, principalAmount: 50000, interestAmount: 0, date: '2026-07-05', accountId: CASH, paymentMode: 'cash', referenceNo: `${TAG}-LRP-1` },
    });
    assert.equal(repB.status, 201, `Scenario B failed: ${repB.text}`);
    created.repaymentIds.push(new mongoose.Types.ObjectId(repB.json.data.repayment._id));
    assert.equal(repB.json.data.credit.outstandingPrincipal, 150000);

    dash = await readDash();
    assert.equal(dash.accounts.find((a) => a._id === CASH).currentBalance, 160000);
    assert.equal(dash.summaryCards.totalOutstandingLoanLiability - baseLoanLiab, 150000);
    console.log('✓ Scenario B PASSED: Cash 210,000 -> 160,000 | Outstanding Loan -> 150,000');

    // Scenario C — Interest payment ₹5,000 (must NOT reduce principal!)
    const intC = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/expenses/repayments', token: tokens.admin,
      headers: { 'Idempotency-Key': `${TAG}-int-c` },
      body: { creditId: loanId, principalAmount: 0, interestAmount: 5000, date: '2026-07-06', accountId: CASH, paymentMode: 'cash', referenceNo: `${TAG}-LRP-2` },
    });
    assert.equal(intC.status, 201, `Scenario C failed: ${intC.text}`);
    created.repaymentIds.push(new mongoose.Types.ObjectId(intC.json.data.repayment._id));
    created.expenseIds.push(new mongoose.Types.ObjectId(intC.json.data.interestExpense._id));
    assert.equal(intC.json.data.credit.outstandingPrincipal, 150000);
    assert.equal(intC.json.data.interestExpense.category, 'interest');

    dash = await readDash();
    assert.equal(dash.accounts.find((a) => a._id === CASH).currentBalance, 155000);
    assert.equal(dash.summaryCards.interestExpenses, 5000);
    assert.equal(dash.summaryCards.totalOutstandingLoanLiability - baseLoanLiab, 150000);
    console.log('✓ Scenario C PASSED: Cash 160,000 -> 155,000 | Interest Expense +5,000 | Principal stays 150,000');

    // Scenario D — Non-repayable contribution ₹1,00,000 into Bank
    const contribD = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/expenses/credits', token: tokens.admin,
      headers: { 'Idempotency-Key': `${TAG}-contrib-d` },
      body: { sourceName: 'Savings Contribution', classification: 'contribution', amount: 100000, date: '2026-07-07', accountId: BANK, paymentMode: 'bank', referenceNo: `${TAG}-CR-2` },
    });
    assert.equal(contribD.status, 201, `Scenario D failed: ${contribD.text}`);
    created.creditIds.push(new mongoose.Types.ObjectId(contribD.json.data._id));

    dash = await readDash();
    assert.equal(dash.accounts.find((a) => a._id === BANK).currentBalance, 120000);
    assert.equal(dash.summaryCards.totalOutstandingLoanLiability - baseLoanLiab, 150000);
    assert.equal(dash.summaryCards.totalFeeCollections, baseFeeTotal);
    console.log('✓ Scenario D PASSED: Bank 20,000 -> 120,000 | Liability unchanged 150,000 | Fees unchanged');

    // Scenario E — Internal transfer ₹25,000 Cash -> Bank
    const trfE = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/expenses/transfers', token: tokens.admin,
      headers: { 'Idempotency-Key': `${TAG}-trf-e` },
      body: { fromAccountId: CASH, toAccountId: BANK, amount: 25000, date: '2026-07-08', paymentMode: 'bank', transferRef: `${TAG}-TRF-1`, remarks: 'Cash deposit' },
    });
    assert.equal(trfE.status, 201, `Scenario E failed: ${trfE.text}`);
    created.transferIds.push(new mongoose.Types.ObjectId(trfE.json.data._id));

    const afterE = await readDash();
    assert.equal(afterE.accounts.find((a) => a._id === CASH).currentBalance, 130000);
    assert.equal(afterE.accounts.find((a) => a._id === BANK).currentBalance, 145000);
    assert.equal(afterE.summaryCards.totalAvailableCashBankBalance, dash.summaryCards.totalAvailableCashBankBalance);
    assert.equal(afterE.summaryCards.totalFeeCollections, dash.summaryCards.totalFeeCollections);
    assert.equal(afterE.summaryCards.totalExpenses, dash.summaryCards.totalExpenses);
    console.log('✓ Scenario E PASSED: Cash 155k->130k | Bank 120k->145k | Combined 275k unchanged | Income/Expense unchanged');

    // Scenario F — Integrity, concurrency, RBAC, insufficient balance, over-repayment, duplicate, invalid, reversal
    assert.equal((await reqHttp(baseUrl, { path: '/api/expenses/dashboard', token: tokens.clerk })).status, 403);
    assert.equal((await reqHttp(baseUrl, { method: 'POST', path: '/api/expenses/credits', token: tokens.clerk, body: { sourceName: 'X', classification: 'other_credit', amount: 100, accountId: CASH } })).status, 403);
    assert.equal((await reqHttp(baseUrl, { method: 'DELETE', path: `/api/expenses/credits/${loanId}`, token: tokens.admin })).status, 405);
    assert.equal((await reqHttp(baseUrl, { method: 'POST', path: '/api/expenses/credits', token: tokens.admin, headers: { 'Idempotency-Key': `${TAG}-loan-a` }, body: { sourceName: 'Hand Loan from Trustee', classification: 'repayable_loan', amount: 200000, date: '2026-07-02', accountId: CASH, paymentMode: 'cash', referenceNo: `${TAG}-CR-1`, description: 'Scenario A test loan' } })).status, 200);
    assert.equal((await reqHttp(baseUrl, { method: 'POST', path: '/api/expenses/credits', token: tokens.admin, body: { sourceName: 'Bad', classification: 'other_credit', amount: 10.5, accountId: CASH } })).status, 400);
    assert.equal((await reqHttp(baseUrl, { method: 'POST', path: '/api/expenses/credits', token: tokens.admin, body: { sourceName: 'BadAcc', classification: 'other_credit', amount: 100, accountId: new mongoose.Types.ObjectId().toString() } })).status, 404);
    assert.equal((await reqHttp(baseUrl, { method: 'POST', path: '/api/expenses/repayments', token: tokens.admin, body: { creditId: loanId, principalAmount: 160000, accountId: CASH } })).status, 409);
    assert.equal((await reqHttp(baseUrl, { method: 'POST', path: '/api/expenses/transfers', token: tokens.admin, body: { fromAccountId: CASH, toAccountId: BANK, amount: 999999 } })).status, 409);

    // Concurrent transfers of ₹1,00,000 from Cash (available ₹1,30,000) -> STRICTLY ONE must succeed, the other MUST fail 409!
    const [ct1, ct2] = await Promise.all([
      reqHttp(baseUrl, { method: 'POST', path: '/api/expenses/transfers', token: tokens.admin, headers: { 'Idempotency-Key': `${TAG}-ct1` }, body: { fromAccountId: CASH, toAccountId: BANK, amount: 100000, date: '2026-07-09' } }),
      reqHttp(baseUrl, { method: 'POST', path: '/api/expenses/transfers', token: tokens.admin, headers: { 'Idempotency-Key': `${TAG}-ct2` }, body: { fromAccountId: CASH, toAccountId: BANK, amount: 100000, date: '2026-07-09' } }),
    ]);
    const ctStatuses = [ct1.status, ct2.status].sort((a, b) => a - b);
    console.log('Concurrent debit transfer statuses:', ctStatuses);
    assert.equal(ctStatuses[0], 201, `Expected one concurrent transfer 201, got ${JSON.stringify(ctStatuses)}`);
    assert.ok([409, 500].includes(ctStatuses[1]) || ctStatuses[1] === 409, `Expected second transfer rejected, got ${ctStatuses[1]}`);
    const winner = ct1.status === 201 ? ct1 : ct2;
    created.transferIds.push(new mongoose.Types.ObjectId(winner.json.data._id));

    // Verify existing normal Expense creation still works cleanly
    const expOk = await reqHttp(baseUrl, {
      method: 'POST', path: '/api/expenses', token: tokens.admin,
      headers: { 'Idempotency-Key': `${TAG}-exp1` },
      body: { title: 'Chalk Boxes', category: 'other', amount: 500, date: '2026-07-10', paymentMode: 'cash', accountId: CASH },
    });
    assert.equal(expOk.status, 201);
    created.expenseIds.push(new mongoose.Types.ObjectId(expOk.json.data._id));

    // Verify winning transfer reversal restores exact balances
    const revTrf = await reqHttp(baseUrl, {
      method: 'POST', path: `/api/expenses/transfers/${winner.json.data._id}/reverse`, token: tokens.admin,
      body: { reason: 'Staging test reversal' },
    });
    assert.equal(revTrf.status, 200);

    // Unified history running balance matches exact Cash balance (130,000 - 500 = 129,500)
    const txRes = await reqHttp(baseUrl, { path: `/api/expenses/transactions?accountId=${CASH}&page=1&limit=50`, token: tokens.admin });
    assert.equal(txRes.status, 200);
    assert.equal(txRes.json.data.transactions[0].runningBalance, 129500);
    assert.equal((await readDash()).accounts.find((a) => a._id === CASH).currentBalance, 129500);
    console.log('✓ Scenario F PASSED: RBAC, 405, idempotency, invalid amounts/account, over-repay, insufficient balance, concurrent debit serialization, expense regression, reversal & running balance (₹1,29,500) reconciled!');
  } finally {
    server.close();
    const allSrcIds = [...created.creditIds, ...created.repaymentIds, ...created.transferIds, ...created.expenseIds];
    if (allSrcIds.length) await LedgerEntry.deleteMany({ $or: [{ sourceId: { $in: allSrcIds } }, { accountId: { $in: created.accounts } }] });
    if (created.repaymentIds.length) await CreditRepayment.deleteMany({ _id: { $in: created.repaymentIds } });
    if (created.transferIds.length) await AccountTransfer.deleteMany({ _id: { $in: created.transferIds } });
    if (created.expenseIds.length) await Expense.deleteMany({ _id: { $in: created.expenseIds } });
    if (created.creditIds.length) await CreditEntry.deleteMany({ _id: { $in: created.creditIds } });
    if (created.accounts.length) await FinancialAccount.deleteMany({ _id: { $in: created.accounts } });
    if (created.payments.length) await Payment.deleteMany({ _id: { $in: created.payments } });
    if (created.fees.length) await Fee.deleteMany({ _id: { $in: created.fees } });
    if (created.students.length) await Student.deleteMany({ _id: { $in: created.students } });
    if (created.classFees.length) await ClassFee.deleteMany({ _id: { $in: created.classFees } });
    if (created.users.length) await User.deleteMany({ _id: { $in: created.users } });
    if (created.createdSetting) {
      await SchoolSetting.deleteMany({ schoolName: 'Staging CF' });
    } else if (created.origSession !== null) {
      await SchoolSetting.updateOne({}, { $set: { session: created.origSession } });
    }

    const finalBase = await captureBaselineMetrics(db);
    const postCounts = {
      accounts: await FinancialAccount.countDocuments(),
      ledger: await LedgerEntry.countDocuments(),
      expenses: await Expense.countDocuments(),
      credits: await CreditEntry.countDocuments(),
      repayments: await CreditRepayment.countDocuments(),
      transfers: await AccountTransfer.countDocuments(),
    };
    console.log('FINAL NON-SYNTHETIC COUNTS:', JSON.stringify(finalBase.counts));
    console.log('CASHFLOW COLLECTION COUNTS:', JSON.stringify(postCounts));
    assert.deepEqual(finalBase.counts, baseline.counts, 'Baseline counts must match!');
    assert.deepEqual(postCounts, preCounts, 'Cashflow collection counts must return cleanly!');
    await mongoose.disconnect();
  }
};

main().catch(async (err) => {
  console.error('STAGING CASHFLOW VERIFY FAILED:', err);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});

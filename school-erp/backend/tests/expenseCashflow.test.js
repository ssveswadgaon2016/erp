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
    if (k === '$and') {
      if (!v.every((s) => matches(doc, s))) return false;
      continue;
    }
    const val = getField(doc, k);
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof RegExp)) {
      if ('$exists' in v && (val !== undefined) !== v.$exists) return false;
      if ('$ne' in v && String(val) === String(v.$ne)) return false;
      if ('$gte' in v && !(new Date(val) >= new Date(v.$gte))) return false;
      if ('$lte' in v && !(new Date(val) <= new Date(v.$lte))) return false;
      if ('$in' in v && !v.$in.map(String).includes(String(val))) return false;
    } else if (v instanceof RegExp) {
      if (!v.test(String(val ?? ''))) return false;
    } else if (v === null) {
      if (val !== null && val !== undefined) return false;
    } else if (String(val) !== String(v)) {
      return false;
    }
  }
  return true;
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
    res.write = (c) => { if (c) chunks.push(Buffer.from(c)); return true; };
    const origEnd = res.end.bind(res);
    res.end = (c, enc, cb) => {
      if (c) chunks.push(Buffer.from(c));
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch {}
      resolve({ status: res.statusCode, json, text });
      return origEnd(null, enc, cb);
    };
    app.handle(req, res, (e) => { if (e) reject(e); });
    process.nextTick(() => { if (raw) req.push(raw); req.push(null); });
  });

const VALID_PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]).toString('base64');

describe('Expense Cashflow — Credits, Loans, Repayments, Interest, Transfers, Dashboard & History', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  let db;
  let app;
  let tokens;
  let oid;
  let failNextLedgerCreate = false;

  const allocId = () => (++oid).toString(16).padStart(24, '0');

  const makeChain = (getData) => {
    let sortSpec = null;
    let pops = [];
    const chain = {
      select() { return chain; },
      sort(s) { sortSpec = s; return chain; },
      limit(n) { this._lim = n; return chain; },
      session() { return chain; },
      lean() { return chain; },
      populate(field) { pops.push(field); return chain; },
      then(res, rej) {
        Promise.resolve().then(() => {
          let data = deepClone(getData());
          if (Array.isArray(data) && sortSpec) {
            const entries = Object.entries(sortSpec);
            data.sort((a, b) => {
              for (const [k, dir] of entries) {
                const av = a[k] ?? '';
                const bv = b[k] ?? '';
                if (av < bv) return dir < 0 ? 1 : -1;
                if (av > bv) return dir < 0 ? -1 : 1;
              }
              return 0;
            });
          }
          if (Array.isArray(data) && this._lim) data = data.slice(0, this._lim);
          const popOne = (item) => {
            if (!item) return item;
            for (const f of pops) {
              if (f === 'createdBy' || f === 'reversedBy' || f === 'updatedBy') {
                const u = db.users.find((x) => String(x._id) === String(item[f]));
                if (u) item[f] = { _id: u._id, name: u.name, email: u.email, role: u.role };
              }
              if (f === 'creditId') {
                const c = db.creditentries.find((x) => String(x._id) === String(item[f]));
                if (c) item[f] = deepClone(c);
              }
            }
            return item;
          };
          return Array.isArray(data) ? data.map(popOne) : popOne(data);
        }).then(res, rej);
      },
    };
    return chain;
  };

  const mk = (col) => ({
    find: (f = {}) => makeChain(() => db[col].filter((d) => matches(d, f))),
    findOne: (f = {}) => makeChain(() => db[col].find((d) => matches(d, f)) || null),
    findById: (id) => makeChain(() => db[col].find((d) => String(d._id) === String(id)) || null),
    create: async (input) => {
      if (col === 'ledgerentries' && failNextLedgerCreate) {
        failNextLedgerCreate = false;
        throw new Error('Simulated ledger write failure');
      }
      const isArr = Array.isArray(input);
      const list = isArr ? input : [input];
      const out = list.map((raw) => {
        if (raw.idempotencyKey && db[col].some((x) => x.idempotencyKey === raw.idempotencyKey)) {
          const e = new Error('dup idempotencyKey'); e.code = 11000; throw e;
        }
        if (col !== 'ledgerentries' && raw.referenceNo && db[col].some((x) => x.referenceNo === raw.referenceNo)) {
          const e = new Error('dup referenceNo'); e.code = 11000; throw e;
        }
        if (raw.transferRef && db[col].some((x) => x.transferRef === raw.transferRef)) {
          const e = new Error('dup transferRef'); e.code = 11000; throw e;
        }
        const doc = { _id: raw._id || allocId(), ...deepClone(raw), createdAt: new Date().toISOString() };
        if (Array.isArray(doc.attachments)) {
          doc.attachments = doc.attachments.map((a) => ({ _id: a._id || allocId(), ...a }));
        }
        db[col].push(deepClone(doc));
        return { ...doc, toObject: () => deepClone(doc) };
      });
      return isArr ? out : out[0];
    },
    updateOne: async (f, u) => {
      const idx = db[col].findIndex((d) => matches(d, f));
      if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
      if (u.$set) Object.assign(db[col][idx], deepClone(u.$set));
      if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) db[col][idx][k] = Number(db[col][idx][k] || 0) + Number(v);
      if (u.$push) for (const [k, v] of Object.entries(u.$push)) {
        if (!Array.isArray(db[col][idx][k])) db[col][idx][k] = [];
        db[col][idx][k].push({ _id: allocId(), ...deepClone(v) });
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    findByIdAndUpdate: (id, u) => makeChain(() => {
      const idx = db[col].findIndex((d) => String(d._id) === String(id));
      if (idx === -1) return null;
      if (u.$set) Object.assign(db[col][idx], deepClone(u.$set));
      return db[col][idx];
    }),
    findOneAndUpdate: async (f, u, opts = {}) => {
      let doc = db[col].find((d) => matches(d, f));
      if (!doc && opts.upsert) {
        doc = { _id: f._id || allocId(), seq: 0 };
        db[col].push(doc);
      }
      if (!doc) return null;
      if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) doc[k] = Number(doc[k] || 0) + Number(v);
      return deepClone(doc);
    },
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'cf-secret';
    oid = 8000;
    failNextLedgerCreate = false;
    db = {
      schoolsettings: [{ _id: 'set1', session: '2026-2027' }],
      users: [
        { _id: '000000000000000000000001', name: 'Admin CF', email: 'a@t.local', role: 'admin', status: 'active' },
        { _id: '000000000000000000000002', name: 'Clerk CF', email: 'c@t.local', role: 'clerk', status: 'active' },
        { _id: '000000000000000000000003', name: 'Teacher CF', email: 't@t.local', role: 'teacher', status: 'active' },
      ],
      financialaccounts: [
        { _id: '200000000000000000000001', name: 'Main Cash', type: 'cash', openingBalance: 10000, balanceVersion: 0, isActive: true },
        { _id: '200000000000000000000002', name: 'HDFC Bank', type: 'bank', openingBalance: 20000, balanceVersion: 0, isActive: true },
      ],
      payments: [
        { _id: 'p1', amount: 40000, status: 'successful', feeCategory: 'current_year', date: '2026-07-01T10:00:00Z', mode: 'cash' },
        { _id: 'p2', amount: 5000, status: 'successful', feeCategory: 'old_dues', date: '2026-07-01T10:00:00Z', mode: 'upi' },
        { _id: 'p3', amount: 9999, status: 'reversed', feeCategory: 'current_year', date: '2026-07-01T10:00:00Z', mode: 'cash' },
      ],
      expenses: [],
      expensecategories: [],
      expensecounters: [],
      ledgerentries: [],
      creditentries: [],
      creditrepayments: [],
      accounttransfers: [],
    };

    const mongoose = require('mongoose');
    for (const k of Object.keys(mongoose.models)) delete mongoose.models[k];
    if (mongoose.modelSchemas) {
      for (const k of Object.keys(mongoose.modelSchemas)) delete mongoose.modelSchemas[k];
    }
    mongoose.startSession = async () => ({
      withTransaction: async (fn) => {
        const snap = deepClone(db);
        try { await fn(); } catch (e) { db = snap; throw e; }
      },
      endSession: async () => {},
    });

    const map = {
      [path.join(ROOT, 'backend/src/models/User.js')]: { User: mk('users') },
      [path.join(ROOT, 'backend/src/models/Payment.js')]: mk('payments'),
      [path.join(ROOT, 'backend/src/models/Expense.js')]: {
        Expense: mk('expenses'),
        EXPENSE_CATEGORIES: ['salary', 'electricity', 'maintenance', 'transport', 'event', 'interest', 'other'],
        EXPENSE_PAYMENT_MODES: ['cash', 'upi', 'bank', 'cheque', 'other'],
        EXPENSE_STATUSES: ['posted', 'reversed'],
      },
      [path.join(ROOT, 'backend/src/models/ExpenseCategory.js')]: { ExpenseCategory: mk('expensecategories') },
      [path.join(ROOT, 'backend/src/models/ExpenseCounter.js')]: { ExpenseCounter: mk('expensecounters') },
      [path.join(ROOT, 'backend/src/models/FinancialAccount.js')]: {
        FinancialAccount: mk('financialaccounts'),
        FINANCIAL_ACCOUNT_TYPES: ['cash', 'bank', 'upi', 'other'],
      },
      [path.join(ROOT, 'backend/src/models/LedgerEntry.js')]: { LedgerEntry: mk('ledgerentries') },
      [path.join(ROOT, 'backend/src/models/CreditEntry.js')]: {
        CreditEntry: mk('creditentries'),
        CREDIT_CLASSIFICATIONS: ['repayable_loan', 'contribution', 'other_credit'],
        CREDIT_PAYMENT_MODES: ['cash', 'upi', 'bank', 'cheque', 'other'],
        CREDIT_STATUSES: ['posted', 'reversed'],
      },
      [path.join(ROOT, 'backend/src/models/CreditRepayment.js')]: {
        CreditRepayment: mk('creditrepayments'),
        REPAYMENT_PAYMENT_MODES: ['cash', 'upi', 'bank', 'cheque', 'other'],
        REPAYMENT_STATUSES: ['posted', 'reversed'],
      },
      [path.join(ROOT, 'backend/src/models/AccountTransfer.js')]: {
        AccountTransfer: mk('accounttransfers'),
        TRANSFER_PAYMENT_MODES: ['cash', 'upi', 'bank', 'cheque', 'other'],
        TRANSFER_STATUSES: ['posted', 'reversed'],
      },
      [path.join(ROOT, 'backend/src/models/SchoolSetting.js')]: mk('schoolsettings'),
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
      admin: jwt.sign({ sub: '000000000000000000000001', role: 'admin' }, 'cf-secret'),
      clerk: jwt.sign({ sub: '000000000000000000000002', role: 'clerk' }, 'cf-secret'),
      teacher: jwt.sign({ sub: '000000000000000000000003', role: 'teacher' }, 'cf-secret'),
    };
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  const adminH = (extra = {}) => ({ Authorization: `Bearer ${tokens.admin}`, ...extra });
  const CASH = '200000000000000000000001';
  const BANK = '200000000000000000000002';

  it('Scenarios A–E: full accounting reconciliation for hand loan, principal repayment, interest expense, contribution, internal transfer & dashboard', async () => {
    // Scenario A — Hand loan ₹2,00,000 into Cash (opening 10k -> 210k; liability 200k; fee collection unchanged 45k)
    const loanRes = await invokeApp(app, {
      method: 'POST', url: '/api/expenses/credits',
      headers: adminH({ 'Idempotency-Key': 'loan-a' }),
      body: {
        sourceName: 'Hand Loan from Trustee',
        classification: 'repayable_loan',
        amount: 200000,
        date: '2026-07-02',
        accountId: CASH,
        paymentMode: 'cash',
        attachment: { fileName: 'note.png', fileMimeType: 'image/png', fileData: VALID_PNG },
      },
    });
    assert.equal(loanRes.status, 201);
    const loanId = loanRes.json.data._id;

    // Scenario B — Principal repayment ₹50,000 (Cash 210k -> 160k; liability 200k -> 150k)
    const repRes = await invokeApp(app, {
      method: 'POST', url: '/api/expenses/repayments',
      headers: adminH({ 'Idempotency-Key': 'rep-b' }),
      body: {
        creditId: loanId,
        principalAmount: 50000,
        interestAmount: 0,
        date: '2026-07-05',
        accountId: CASH,
        paymentMode: 'cash',
      },
    });
    assert.equal(repRes.status, 201);
    assert.equal(repRes.json.data.credit.outstandingPrincipal, 150000);

    // Scenario C — Interest payment ₹5,000 (Cash 160k -> 155k; interest expense +5k; principal remains 150k!)
    const intRes = await invokeApp(app, {
      method: 'POST', url: '/api/expenses/repayments',
      headers: adminH({ 'Idempotency-Key': 'int-c' }),
      body: {
        creditId: loanId,
        principalAmount: 0,
        interestAmount: 5000,
        date: '2026-07-06',
        accountId: CASH,
        paymentMode: 'cash',
      },
    });
    assert.equal(intRes.status, 201);
    assert.equal(intRes.json.data.credit.outstandingPrincipal, 150000);
    assert.equal(intRes.json.data.interestExpense.category, 'interest');

    // Scenario D — Non-repayable contribution ₹1,00,000 into Bank (Bank 20k -> 120k; liability STILL 150k!)
    const contribRes = await invokeApp(app, {
      method: 'POST', url: '/api/expenses/credits',
      headers: adminH({ 'Idempotency-Key': 'contrib-d' }),
      body: {
        sourceName: 'Savings Contribution',
        classification: 'contribution',
        amount: 100000,
        date: '2026-07-07',
        accountId: BANK,
        paymentMode: 'bank',
      },
    });
    assert.equal(contribRes.status, 201);

    // Scenario E — Internal transfer ₹25,000 Cash -> Bank (Cash 155k -> 130k, Bank 120k -> 145k, combined 275k unchanged!)
    const trfRes = await invokeApp(app, {
      method: 'POST', url: '/api/expenses/transfers',
      headers: adminH({ 'Idempotency-Key': 'trf-e' }),
      body: { fromAccountId: CASH, toAccountId: BANK, amount: 25000, date: '2026-07-08', paymentMode: 'bank', remarks: 'Deposit cash' },
    });
    assert.equal(trfRes.status, 201);

    // Dashboard Reconciliation
    const dash = await invokeApp(app, { url: '/api/expenses/dashboard', headers: adminH() });
    assert.equal(dash.status, 200);
    const c = dash.json.data.summaryCards;
    assert.equal(c.totalFeeCollections, 45000); // 40k current + 5k old_dues; reversed 9999 excluded
    assert.equal(c.currentYearFeeCollections, 40000);
    assert.equal(c.oldDuesFeeCollections, 5000);
    assert.equal(c.totalOtherCreditsReceived, 300000); // 200k loan + 100k contrib (NOT fee collection!)
    assert.equal(c.totalExpenses, 5000);
    assert.equal(c.operatingExpenses, 0);
    assert.equal(c.interestExpenses, 5000);
    assert.equal(c.totalCashBankInflows, 345000); // 45k fees + 300k credits (excl. transfer!)
    assert.equal(c.totalCashBankOutflows, 55000); // 5k interest + 50k principal (excl. transfer!)
    assert.equal(c.netCashflow, 290000);
    assert.equal(c.totalOutstandingLoanLiability, 150000);
    assert.equal(c.totalAvailableCashBankBalance, 275000); // Cash 130k + Bank 145k
    assert.equal(dash.json.data.cashflowBridge.internalTransfersVolume, 25000);

    const cashAcc = dash.json.data.accounts.find((a) => a._id === CASH);
    const bankAcc = dash.json.data.accounts.find((a) => a._id === BANK);
    assert.equal(cashAcc.currentBalance, 130000);
    assert.equal(bankAcc.currentBalance, 145000);

    // Transaction history paginated + running balance
    const hist = await invokeApp(app, { url: `/api/expenses/transactions?accountId=${CASH}&page=1&limit=20`, headers: adminH() });
    assert.equal(hist.status, 200);
    assert.equal(hist.json.data.transactions[0].runningBalance, 130000);
  });

  it('Scenario F: enforces RBAC, idempotency, over-repayment, insufficient balance, invalid amounts, rollback, reversals & 405 deletes', async () => {
    // RBAC: Clerk & Teacher blocked from credits, repayments, transfers, dashboard, history
    for (const url of ['/api/expenses/dashboard', '/api/expenses/transactions', '/api/expenses/credits', '/api/expenses/repayments', '/api/expenses/transfers']) {
      assert.equal((await invokeApp(app, { url, headers: { Authorization: `Bearer ${tokens.clerk}` } })).status, 403);
      assert.equal((await invokeApp(app, { url, headers: { Authorization: `Bearer ${tokens.teacher}` } })).status, 403);
    }

    // Invalid amounts (decimal, zero, negative) rejected 400
    for (const bad of [0, -100, 100.5]) {
      const r = await invokeApp(app, {
        method: 'POST', url: '/api/expenses/credits', headers: adminH(),
        body: { sourceName: 'Bad', classification: 'other_credit', amount: bad, accountId: CASH },
      });
      assert.equal(r.status, 400);
    }

    // Same account transfer rejected 400
    assert.equal((await invokeApp(app, {
      method: 'POST', url: '/api/expenses/transfers', headers: adminH(),
      body: { fromAccountId: CASH, toAccountId: CASH, amount: 1000 },
    })).status, 400);

    // Insufficient balance transfer rejected 409 (Cash opening is 10,000)
    assert.equal((await invokeApp(app, {
      method: 'POST', url: '/api/expenses/transfers', headers: adminH(),
      body: { fromAccountId: CASH, toAccountId: BANK, amount: 50000 },
    })).status, 409);

    // Idempotency replay (200) & payload conflict (409)
    const crBody = { sourceName: 'Trustee Loan', classification: 'repayable_loan', amount: 10000, accountId: CASH, date: '2026-07-02' };
    const c1 = await invokeApp(app, { method: 'POST', url: '/api/expenses/credits', headers: adminH({ 'Idempotency-Key': 'dup-c' }), body: crBody });
    assert.equal(c1.status, 201);
    const cDup = await invokeApp(app, { method: 'POST', url: '/api/expenses/credits', headers: adminH({ 'Idempotency-Key': 'dup-c' }), body: crBody });
    assert.equal(cDup.status, 200);
    assert.equal((await invokeApp(app, { method: 'POST', url: '/api/expenses/credits', headers: adminH({ 'Idempotency-Key': 'dup-c' }), body: { ...crBody, amount: 9999 } })).status, 409);

    const loanId = c1.json.data._id;

    // Over-repayment rejected 409
    assert.equal((await invokeApp(app, {
      method: 'POST', url: '/api/expenses/repayments', headers: adminH(),
      body: { creditId: loanId, principalAmount: 15000, accountId: CASH },
    })).status, 409);

    // Rollback on ledger write failure leaves zero orphan rows
    failNextLedgerCreate = true;
    const rb = await invokeApp(app, {
      method: 'POST', url: '/api/expenses/credits', headers: adminH(),
      body: { sourceName: 'Rollback Test', classification: 'contribution', amount: 5000, accountId: BANK },
    });
    assert.equal(rb.status, 500);
    assert.equal(db.creditentries.length, 1);

    // Hard DELETE blocked (405)
    assert.equal((await invokeApp(app, { method: 'DELETE', url: `/api/expenses/credits/${loanId}`, headers: adminH() })).status, 405);

    // Repay 4k + reverse loan blocked while repayment exists (409) -> reverse repayment -> reverse loan works!
    const rep = await invokeApp(app, {
      method: 'POST', url: '/api/expenses/repayments', headers: adminH(),
      body: { creditId: loanId, principalAmount: 4000, interestAmount: 500, accountId: CASH },
    });
    assert.equal(rep.status, 201);
    assert.equal((await invokeApp(app, {
      method: 'POST', url: `/api/expenses/credits/${loanId}/reverse`, headers: adminH(), body: { reason: 'Try early' },
    })).status, 409);
    const revRep = await invokeApp(app, {
      method: 'POST', url: `/api/expenses/repayments/${rep.json.data.repayment._id}/reverse`, headers: adminH(), body: { reason: 'Wrong date' },
    });
    assert.equal(revRep.status, 200);
    const revLoan = await invokeApp(app, {
      method: 'POST', url: `/api/expenses/credits/${loanId}/reverse`, headers: adminH(), body: { reason: 'Cancelled' },
    });
    assert.equal(revLoan.status, 200);

    // Final dashboard: liability = 0, cash = 10,000 opening, expenses = 0
    const dash = await invokeApp(app, { url: '/api/expenses/dashboard', headers: adminH() });
    assert.equal(dash.json.data.summaryCards.totalOutstandingLoanLiability, 0);
    assert.equal(dash.json.data.summaryCards.totalExpenses, 0);
    assert.equal(dash.json.data.accounts.find((a) => a._id === CASH).currentBalance, 10000);
  });
});

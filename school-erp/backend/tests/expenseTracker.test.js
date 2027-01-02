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
      if (!v.some((sub) => matches(doc, sub))) return false;
      continue;
    }
    if (k === '$and') {
      if (!v.every((sub) => matches(doc, sub))) return false;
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

const VALID_PNG_DATA_URL = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]).toString('base64');

describe('WS4 — Expense Tracker (RBAC, Ledger Reconciliation, Audit, Idempotency)', () => {
  const originalLoad = Module._load;
  const originalEnv = { ...process.env };
  let db;
  let app;
  let tokens;
  let oid;

  const allocId = () => (++oid).toString(16).padStart(24, '0');

  const applyProjection = (doc, sel) => {
    if (!doc || !sel) return doc;
    if (sel.includes('-attachments.fileData') && Array.isArray(doc.attachments)) {
      doc.attachments = doc.attachments.map(({ fileData, ...rest }) => rest);
    }
    return doc;
  };

  const makeChain = (getData, { wrapDoc = false, colName = '' } = {}) => {
    let sel = '';
    const chain = {
      select(s) { sel = String(s || ''); return chain; },
      sort() { return chain; },
      limit() { return chain; },
      session() { return chain; },
      lean() { return chain; },
      populate(field) {
        this._pop = (this._pop || []).concat(field);
        return chain;
      },
      then(res, rej) {
        Promise.resolve().then(() => {
          let data = deepClone(getData());
          const populateOne = (item) => {
            if (!item || !chain._pop) return item;
            for (const f of chain._pop) {
              if (item[f]) {
                const u = db.users.find((x) => String(x._id) === String(item[f]));
                if (u) item[f] = { _id: u._id, name: u.name, email: u.email, role: u.role };
              }
            }
            return item;
          };
          if (Array.isArray(data)) {
            data = data.map((d) => applyProjection(populateOne(d), sel));
          } else if (data) {
            data = applyProjection(populateOne(data), sel);
            if (wrapDoc && colName === 'expenses') {
              data.save = async function () {
                const idx = db.expenses.findIndex((x) => String(x._id) === String(this._id));
                const plain = deepClone({ ...this, save: undefined, toObject: undefined });
                if (Array.isArray(plain.attachments)) {
                  plain.attachments = plain.attachments.map((a) => ({ _id: a._id || allocId(), ...a }));
                }
                if (idx !== -1) db.expenses[idx] = plain;
              };
              data.toObject = function () {
                return deepClone({ ...this, save: undefined, toObject: undefined });
              };
            }
          }
          return data;
        }).then(res, rej);
      },
    };
    return chain;
  };

  const mk = (col) => ({
    find: (f = {}) => makeChain(() => db[col].filter((d) => matches(d, f))),
    findOne: (f = {}) => makeChain(() => db[col].find((d) => matches(d, f)) || null),
    findById: (id) => makeChain(() => db[col].find((d) => String(d._id) === String(id)) || null, { wrapDoc: true, colName: col }),
    create: async (input) => {
      const isArr = Array.isArray(input);
      const list = isArr ? input : [input];
      const out = list.map((raw) => {
        if (col === 'expenses' && raw.voucherNo && db.expenses.some((e) => e.voucherNo === raw.voucherNo)) {
          const e = new Error('dup voucherNo'); e.code = 11000; throw e;
        }
        if (col === 'expenses' && raw.idempotencyKey && db.expenses.some((e) => e.idempotencyKey === raw.idempotencyKey)) {
          const e = new Error('dup idempotencyKey'); e.code = 11000; throw e;
        }
        if (col === 'expensecategories' && db.expensecategories.some((c) => c.key === raw.key)) {
          const e = new Error('dup key'); e.code = 11000; throw e;
        }
        if (col === 'financialaccounts' && db.financialaccounts.some((a) => a.name === raw.name)) {
          const e = new Error('dup name'); e.code = 11000; throw e;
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
      if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) db[col][idx][k] = Number(db[col][idx][k] || 0) + v;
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
      if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) doc[k] = Number(doc[k] || 0) + v;
      return deepClone(doc);
    },
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'exp-secret';
    oid = 5000;
    db = {
      schoolsettings: [{ _id: 'set1', session: '2025-2026' }],
      users: [
        { _id: '000000000000000000000001', name: 'Admin', email: 'a@t.local', role: 'admin', status: 'active' },
        { _id: '000000000000000000000002', name: 'Clerk A', email: 'ca@t.local', role: 'clerk', status: 'active' },
        { _id: '000000000000000000000003', name: 'Clerk B', email: 'cb@t.local', role: 'clerk', status: 'active' },
        { _id: '000000000000000000000004', name: 'Teacher', email: 't@t.local', role: 'teacher', status: 'active' },
      ],
      expenses: [],
      expensecategories: [],
      expensecounters: [],
      financialaccounts: [],
      ledgerentries: [],
    };

    const mongoose = require('mongoose');
    for (const k of Object.keys(mongoose.models)) delete mongoose.models[k];
    if (mongoose.modelSchemas) {
      for (const k of Object.keys(mongoose.modelSchemas)) delete mongoose.modelSchemas[k];
    }
    mongoose.startSession = async () => ({
      withTransaction: async (fn) => fn(),
      endSession: async () => {},
    });

    const map = {
      [path.join(ROOT, 'backend/src/models/User.js')]: { User: mk('users') },
      [path.join(ROOT, 'backend/src/models/Expense.js')]: {
        Expense: mk('expenses'),
        EXPENSE_CATEGORIES: ['salary', 'electricity', 'maintenance', 'transport', 'event', 'other'],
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
      admin: jwt.sign({ sub: '000000000000000000000001', role: 'admin' }, 'exp-secret'),
      clerkA: jwt.sign({ sub: '000000000000000000000002', role: 'clerk' }, 'exp-secret'),
      clerkB: jwt.sign({ sub: '000000000000000000000003', role: 'clerk' }, 'exp-secret'),
      teacher: jwt.sign({ sub: '000000000000000000000004', role: 'teacher' }, 'exp-secret'),
    };
  });

  afterEach(() => {
    Module._load = originalLoad;
    process.env = { ...originalEnv };
  });

  it('enforces Clerk own-expense isolation, Admin-only edits/reversals/analytics, and blocks hard deletes', async () => {
    // Teacher blocked
    assert.equal((await invokeApp(app, { url: '/api/expenses', headers: { Authorization: `Bearer ${tokens.teacher}` } })).status, 403);

    // Clerk A creates expense
    const c1 = await invokeApp(app, {
      method: 'POST', url: '/api/expenses',
      headers: { Authorization: `Bearer ${tokens.clerkA}` },
      body: { title: 'Stationery A', category: 'other', amount: 250, date: '2025-07-01', paymentMode: 'cash' },
    });
    assert.equal(c1.status, 201);
    assert.match(c1.json.data.voucherNo, /^EXP-2025-2026-0001$/);

    // Clerk B creates expense
    const c2 = await invokeApp(app, {
      method: 'POST', url: '/api/expenses',
      headers: { Authorization: `Bearer ${tokens.clerkB}` },
      body: { title: 'Fuel B', category: 'transport', amount: 500, date: '2025-07-02', paymentMode: 'upi' },
    });
    assert.equal(c2.status, 201);

    // Clerk A sees ONLY own expense; cannot read Clerk B's expense by ID or hit analytics/PUT/reverse/DELETE
    const listA = await invokeApp(app, { url: '/api/expenses', headers: { Authorization: `Bearer ${tokens.clerkA}` } });
    assert.equal(listA.json.data.expenses.length, 1);
    assert.equal(listA.json.data.expenses[0].title, 'Stationery A');
    assert.equal(listA.json.data.summary.totalExpense, 250);

    assert.equal((await invokeApp(app, { url: `/api/expenses/${c2.json.data._id}`, headers: { Authorization: `Bearer ${tokens.clerkA}` } })).status, 403);
    assert.equal((await invokeApp(app, { url: '/api/expenses/analytics', headers: { Authorization: `Bearer ${tokens.clerkA}` } })).status, 403);
    assert.equal((await invokeApp(app, { method: 'PUT', url: `/api/expenses/${c1.json.data._id}`, headers: { Authorization: `Bearer ${tokens.clerkA}` }, body: { title: 'Hack', reason: 'no' } })).status, 403);
    assert.equal((await invokeApp(app, { method: 'POST', url: `/api/expenses/${c1.json.data._id}/reverse`, headers: { Authorization: `Bearer ${tokens.clerkA}` }, body: { reason: 'no' } })).status, 403);
    assert.equal((await invokeApp(app, { method: 'DELETE', url: `/api/expenses/${c1.json.data._id}`, headers: { Authorization: `Bearer ${tokens.admin}` } })).status, 405);

    // Admin sees both
    const listAdmin = await invokeApp(app, { url: '/api/expenses', headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(listAdmin.json.data.expenses.length, 2);
    assert.equal(listAdmin.json.data.summary.totalExpense, 750);
  });

  it('supports custom categories, financial account ledger reconciliation, idempotency, attachments, corrections & reversals', async () => {
    // Admin creates custom category & financial account
    const cat = await invokeApp(app, {
      method: 'POST', url: '/api/expenses/categories',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { label: 'Lab Equipment' },
    });
    assert.equal(cat.status, 201);
    assert.equal(cat.json.data.key, 'lab_equipment');

    const acc = await invokeApp(app, {
      method: 'POST', url: '/api/expenses/accounts',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { name: 'Main Cash', type: 'cash', openingBalance: 10000 },
    });
    assert.equal(acc.status, 201);
    const accId = acc.json.data._id;

    // Invalid attachment magic bytes rejected (400)
    const badAtt = await invokeApp(app, {
      method: 'POST', url: '/api/expenses',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: {
        title: 'Bad Bill', category: 'lab_equipment', amount: 1000, date: '2025-07-05',
        attachment: { fileName: 'fake.png', fileMimeType: 'image/png', fileData: 'data:image/png;base64,' + Buffer.from('not-a-png').toString('base64') },
      },
    });
    assert.equal(badAtt.status, 400);

    // Idempotent post with valid PNG attachment & linked account
    const payload = {
      title: 'Beakers Set', category: 'lab_equipment', amount: 1500, date: '2025-07-05',
      paymentMode: 'cash', accountId: accId, vendor: { name: 'SciTech Vendors', invoiceNo: 'INV-9' },
      attachment: { fileName: 'bill.png', fileMimeType: 'image/png', fileData: VALID_PNG_DATA_URL },
    };
    const e1 = await invokeApp(app, {
      method: 'POST', url: '/api/expenses',
      headers: { Authorization: `Bearer ${tokens.admin}`, 'Idempotency-Key': 'exp-k1' },
      body: payload,
    });
    assert.equal(e1.status, 201);
    const expId = e1.json.data._id;
    assert.equal(e1.json.data.attachments[0].fileData, undefined); // excluded from response!

    // Replay returns 200 & same voucher
    const replay = await invokeApp(app, {
      method: 'POST', url: '/api/expenses',
      headers: { Authorization: `Bearer ${tokens.admin}`, 'Idempotency-Key': 'exp-k1' },
      body: payload,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.data.voucherNo, e1.json.data.voucherNo);

    // Changed payload with same key -> 409
    assert.equal((await invokeApp(app, {
      method: 'POST', url: '/api/expenses',
      headers: { Authorization: `Bearer ${tokens.admin}`, 'Idempotency-Key': 'exp-k1' },
      body: { ...payload, amount: 999 },
    })).status, 409);

    // Balance: 10000 - 1500 = 8500
    let accs = await invokeApp(app, { url: '/api/expenses/accounts', headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(accs.json.data[0].currentBalance, 8500);

    // Auditable correction: 1500 -> 1200 (preserves originalSnapshot & posts compensating LedgerEntry entries)
    const corr = await invokeApp(app, {
      method: 'PUT', url: `/api/expenses/${expId}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { amount: 1200, reason: 'Vendor discount adjusted', expectedVersion: 0 },
    });
    assert.equal(corr.status, 200);
    assert.equal(corr.json.data.originalSnapshot.amount, 1500);
    assert.equal(corr.json.data.amount, 1200);
    assert.equal(db.ledgerentries.length, 3); // original debit 1500 + reversal credit 1500 + new debit 1200

    // Balance: 10000 - 1500 + 1500 - 1200 = 8800
    accs = await invokeApp(app, { url: '/api/expenses/accounts', headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(accs.json.data[0].currentBalance, 8800);

    // Reversal: restores balance to 10000, excludes from net totalExpense, blocks double reversal (409)
    const rev = await invokeApp(app, {
      method: 'POST', url: `/api/expenses/${expId}/reverse`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { reason: 'Duplicate order returned' },
    });
    assert.equal(rev.status, 200);
    assert.equal(rev.json.data.status, 'reversed');
    assert.equal((await invokeApp(app, {
      method: 'POST', url: `/api/expenses/${expId}/reverse`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { reason: 'Retry' },
    })).status, 409);

    accs = await invokeApp(app, { url: '/api/expenses/accounts', headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(accs.json.data[0].currentBalance, 10000);

    const analytics = await invokeApp(app, { url: '/api/expenses/analytics', headers: { Authorization: `Bearer ${tokens.admin}` } });
    assert.equal(analytics.status, 200);
    assert.equal(analytics.json.data.summary.totalExpense, 0);
    assert.equal(analytics.json.data.summary.reversedTotal, 1200);

    // Attachment fetch still works after reversal
    const attId = e1.json.data.attachments[0]._id;
    const att = await invokeApp(app, {
      url: `/api/expenses/${expId}/attachments/${attId}`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(att.status, 200);
    assert.equal(att.json.data.fileData, VALID_PNG_DATA_URL);
  });

  it('generates printable Expense Ledger Bill HTML with RBAC, XSS escaping, paise words, and reversal ledger rows', async () => {
    // Create financial account
    const acc = await invokeApp(app, {
      method: 'POST',
      url: '/api/expenses/accounts',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { name: 'Main Cash', type: 'cash', openingBalance: 10000 },
    });
    assert.equal(acc.status, 201);

    // Clerk A creates linked expense with fractional paise + XSS attempt + placeholder literal
    const clerkExp = await invokeApp(app, {
      method: 'POST',
      url: '/api/expenses',
      headers: { Authorization: `Bearer ${tokens.clerkA}` },
      body: {
        title: 'Lab Supplies <script>alert(1)</script> {{voucher_no}}',
        category: 'other',
        amount: 1250.5,
        date: '2026-12-28',
        paymentMode: 'cash',
        accountId: acc.json.data._id,
        vendor: { name: 'Sharma Traders', contact: '9876543210', invoiceNo: 'INV-77' },
        notes: 'Urgent purchase',
      },
    });
    assert.equal(clerkExp.status, 201);
    const expId = clerkExp.json.data._id;
    const voucherNo = clerkExp.json.data.voucherNo;

    // Clerk A can print own bill
    const ownBill = await invokeApp(app, {
      url: `/api/expenses/${expId}/bill`,
      headers: { Authorization: `Bearer ${tokens.clerkA}` },
    });
    assert.equal(ownBill.status, 200);
    assert.ok(ownBill.text.includes(voucherNo));
    assert.ok(ownBill.text.includes('1,250.50'));
    assert.ok(ownBill.text.includes('Rupees One Thousand Two Hundred Fifty and Fifty Paise Only'));
    assert.ok(ownBill.text.includes('Sharma Traders'));
    assert.ok(ownBill.text.includes('INV-77'));
    assert.ok(ownBill.text.includes('Expense Debit'));
    assert.ok(ownBill.text.includes('Main Cash (CASH)'));
    assert.equal(ownBill.text.includes('<script>alert(1)</script>'), false);
    assert.ok(ownBill.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    // Unresolved template markers (excluding literal escaped user text) must not appear
    assert.equal(ownBill.text.includes('<!--LEDGER_ROWS-->'), false);
    assert.equal(ownBill.text.includes('<!--REVERSAL_BANNER-->'), false);
    assert.equal(ownBill.text.includes('<!--REVERSED_WATERMARK-->'), false);

    // Clerk B cannot print Clerk A's bill (403)
    const crossClerk = await invokeApp(app, {
      url: `/api/expenses/${expId}/bill`,
      headers: { Authorization: `Bearer ${tokens.clerkB}` },
    });
    assert.equal(crossClerk.status, 403);

    // Teacher cannot print expense bill (403)
    const teacherBill = await invokeApp(app, {
      url: `/api/expenses/${expId}/bill`,
      headers: { Authorization: `Bearer ${tokens.teacher}` },
    });
    assert.equal(teacherBill.status, 403);

    // Invalid and missing IDs
    const badId = await invokeApp(app, {
      url: '/api/expenses/not-an-id/bill',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(badId.status, 400);
    const missing = await invokeApp(app, {
      url: '/api/expenses/000000000000000000009999/bill',
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(missing.status, 404);

    // Reverse by Admin and confirm bill shows REVERSED banner + compensating credit row
    const rev = await invokeApp(app, {
      method: 'POST',
      url: `/api/expenses/${expId}/reverse`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { reason: 'Duplicate entry' },
    });
    assert.equal(rev.status, 200);

    const revBill = await invokeApp(app, {
      url: `/api/expenses/${expId}/bill`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(revBill.status, 200);
    assert.ok(revBill.text.includes('REVERSED VOUCHER:'));
    assert.ok(revBill.text.includes('Duplicate entry'));
    assert.ok(revBill.text.includes('Expense Reversal'));

    // Unlinked expense prints cleanly without error
    const unlinked = await invokeApp(app, {
      method: 'POST',
      url: '/api/expenses',
      headers: { Authorization: `Bearer ${tokens.admin}` },
      body: { title: 'Petty Cash Tea', category: 'other', amount: 150, date: '2026-12-28', paymentMode: 'cash' },
    });
    assert.equal(unlinked.status, 201);
    const unlinkedBill = await invokeApp(app, {
      url: `/api/expenses/${unlinked.json.data._id}/bill`,
      headers: { Authorization: `Bearer ${tokens.admin}` },
    });
    assert.equal(unlinkedBill.status, 200);
    assert.ok(unlinkedBill.text.includes('No financial account ledger entry linked'));
    assert.ok(unlinkedBill.text.includes('Rupees One Hundred Fifty Only'));
  });
});

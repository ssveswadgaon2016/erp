const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');

const createRes = () => {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
};

describe('atomic receipt counter and document controller safeguards', () => {
  const originalLoad = Module._load;

  afterEach(() => {
    Module._load = originalLoad;
  });

  it('generates unique sequential receipt numbers under 50 concurrent payment validations without resetting existing receipts', async () => {
    let counterSeq = null; // Simulate missing counter doc initially while existing receipts go up to 450
    const existingMaxReceiptNo = 450;
    let schemaPreValidateFn = null;

    const fakeMongoose = {
      Schema: class {
        constructor(def) { this.def = def; this.methods = {}; }
        pre(hook, fn) { if (hook === 'validate') schemaPreValidateFn = fn; }
        index() {}
      },
      model: (name) => {
        const Model = function () {};
        Model.modelName = name;
        return Model;
      },
      Types: { ObjectId: { isValid: (v) => /^[0-9a-fA-F]{24}$/.test(String(v)) } },
    };
    fakeMongoose.Schema.Types = { ObjectId: String, Mixed: Object };

    const fakeReceiptCounter = {
      async findOneAndUpdate(_filter, update) {
        await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 5)));
        if (update.$max) {
          counterSeq = Math.max(counterSeq ?? 0, update.$max.seq);
          return { _id: 'receiptNo', seq: counterSeq };
        }
        if (update.$inc) {
          counterSeq = (counterSeq ?? 0) + update.$inc.seq;
          return { _id: 'receiptNo', seq: counterSeq };
        }
        return { _id: 'receiptNo', seq: counterSeq };
      },
    };

    Module._load = function (request, parent, isMain) {
      if (request === 'mongoose') return fakeMongoose;
      if (request === './ReceiptCounter') return fakeReceiptCounter;
      return originalLoad.call(this, request, parent, isMain);
    };

    const paymentModulePath = path.resolve(__dirname, '../src/models/Payment.js');
    delete require.cache[paymentModulePath];
    const Payment = require(paymentModulePath);
    Payment.findOne = () => ({
      sort: () => ({
        select: () => ({
          lean: async () => ({ receiptNo: existingMaxReceiptNo }),
        }),
      }),
    });
    Payment.resetReceiptCounterSync();

    // Fire 50 concurrent pre('validate') hooks
    const receipts = await Promise.all(
      Array.from({ length: 50 }, async () => {
        const doc = { isNew: true, receiptNo: undefined, constructor: Payment };
        await schemaPreValidateFn.call(doc);
        return doc.receiptNo;
      })
    );

    const unique = new Set(receipts);
    assert.equal(unique.size, 50, 'All 50 concurrent receipts must be unique');
    assert.equal(Math.min(...receipts), 451, 'Must continue from existing max receiptNo 450');
    assert.equal(Math.max(...receipts), 500, 'Must reach 500 sequentially');
  });

  it('enforces downloadCount restriction on getTCHtml and aggregates bulk TC statuses', async () => {
    const studentId1 = '507f1f77bcf86cd799439011';
    const studentId2 = '507f1f77bcf86cd799439012';
    const studentDocs = new Map([
      [studentId1, {
        _id: studentId1,
        studentId: 'SCH2026-001',
        name: 'Aarav',
        surname: 'Sharma',
        dob: '2014-05-12T00:00:00.000Z',
        parent: { fatherName: 'Rajesh', motherName: 'Sunita' },
        academic: { class: '5', section: 'A', admissionDate: '2024-06-01T00:00:00.000Z' },
        tcCertificate: { downloadCount: 0 },
      }],
      [studentId2, {
        _id: studentId2,
        studentId: 'SCH2026-002',
        name: 'Diya',
        surname: 'Patel',
        tcCertificate: { downloadCount: 1, firstDownloadedAt: '2026-07-01T00:00:00.000Z' },
      }],
    ]);

    const fakeMongoose = {
      Types: {
        ObjectId: Object.assign(
          function (v) { return v; },
          { isValid: (v) => /^[0-9a-fA-F]{24}$/.test(String(v)) }
        ),
      },
    };

    const fakeStudentModel = {
      findById: (id) => ({
        select: () => ({
          lean: async () => studentDocs.get(id) || null,
        }),
      }),
      find: () => ({
        select: () => ({
          lean: async () => Array.from(studentDocs.values()),
        }),
      }),
      findOneAndUpdate: async (query, update) => {
        const doc = studentDocs.get(query._id);
        if (!doc) return null;
        if ((doc.tcCertificate?.downloadCount || 0) !== 0) return null;
        doc.tcCertificate.downloadCount += update.$inc['tcCertificate.downloadCount'];
        doc.tcCertificate.tcNumber = update.$set['tcCertificate.tcNumber'];
        return doc;
      },
    };

    const fakeDupReq = {
      aggregate: async () => [
        { _id: studentId2, totalDuplicates: 2, pendingDuplicates: 1 },
      ],
    };

    let printLogsCreated = 0;
    const fakePrintLog = {
      create: async () => { printLogsCreated += 1; },
    };

    Module._load = function (request, parent, isMain) {
      if (request === 'mongoose') return fakeMongoose;
      if (request === '../models/Student') return { Student: fakeStudentModel };
      if (request === '../models/Fee') return {};
      if (request === '../models/Payment') return {};
      if (request === '../models/DocumentRecord') return { DocumentRecord: {}, DOCUMENT_TYPES: [], DOCUMENT_STATUSES: [] };
      if (request === '../models/TCDuplicateRequest') return { TCDuplicateRequest: fakeDupReq };
      if (request === '../models/TCPrintLog') return fakePrintLog;
      return originalLoad.call(this, request, parent, isMain);
    };

    const controllerPath = path.resolve(__dirname, '../src/controllers/document.controller.js');
    delete require.cache[controllerPath];
    const controller = require(controllerPath);

    // 1. Bulk TC status endpoint returns all statuses in one response
    const bulkRes = createRes();
    await controller.getBulkTCStatuses({ query: {} }, bulkRes);
    assert.equal(bulkRes.statusCode, 200);
    assert.equal(bulkRes.body.data['SCH2026-001'].canPrintOriginal, true);
    assert.equal(bulkRes.body.data['SCH2026-002'].canPrintOriginal, false);
    assert.equal(bulkRes.body.data['SCH2026-002'].totalDuplicates, 2);
    assert.equal(bulkRes.body.data['SCH2026-002'].pendingDuplicates, 1);

    // 2. First original TC print succeeds, second print is blocked with 409
    const req1 = {
      params: { studentId: studentId1 },
      query: { tc_number: 'TC-2026-001' },
      user: { _id: '507f1f77bcf86cd799439099' },
      headers: {},
      socket: {},
    };
    const tcRes1 = createRes();
    await controller.getTCHtml(req1, tcRes1);
    assert.equal(tcRes1.statusCode, 200);
    assert.equal(printLogsCreated, 1);
    assert.ok(String(tcRes1.body).includes('TC-2026-001'));

    const tcRes2 = createRes();
    await controller.getTCHtml(req1, tcRes2);
    assert.equal(tcRes2.statusCode, 409);
    assert.match(tcRes2.body.message, /already been printed/i);
    assert.equal(printLogsCreated, 1);
  });
});

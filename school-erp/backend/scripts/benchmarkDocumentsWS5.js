/**
 * WS5 — Document Performance Staging Benchmark (Isolated Atlas school_erp_dev)
 *
 * Separately measures: DB query time, template render time, HTTP wire/controller time,
 * payload bytes (raw & gzip), concurrency sweep (1/5/10/20), RSS/heap/CPU, and
 * real Puppeteer/Chromium PDF generation (cold + warm + concurrency 2).
 *
 * SAFETY: Refuses to run unless DB name matches /dev|staging/i. Cleans up in finally{}.
 */
require('dotenv').config();
const http = require('node:http');
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const connectDatabase = require('../config/db');
const app = require('../src/app');
const { User } = require('../src/models/User');
const { Student } = require('../src/models/Student');
const ClassFee = require('../src/models/ClassFee');
const Fee = require('../src/models/Fee');
const Payment = require('../src/models/Payment');
const { TCDuplicateRequest } = require('../src/models/TCDuplicateRequest');
const TCPrintLog = require('../src/models/TCPrintLog');
const SchoolSetting = require('../src/models/SchoolSetting');
const documentService = require('../src/services/documentService');
const { captureBaselineMetrics } = require('./migratePhase1BMultiYear');

const TAG = `ws5bench_${Date.now()}`;

const percentile = (values, p) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
};

const httpGet = (baseUrl, reqPath, token, { gzip = false } = {}) =>
  new Promise((resolve) => {
    const start = performance.now();
    const headers = { Authorization: `Bearer ${token}` };
    if (gzip) headers['Accept-Encoding'] = 'gzip';
    const url = new URL(reqPath, baseUrl);
    const req = http.request(url, { method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          ms: performance.now() - start,
          bytes: buf.length,
          encoding: res.headers['content-encoding'] || 'identity',
        });
      });
    });
    req.on('error', (err) => resolve({ status: 0, ms: performance.now() - start, bytes: 0, error: err.message }));
    req.end();
  });

const runConcurrency = async (label, level, fn) => {
  const memBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();
  const wallStart = performance.now();
  const results = await Promise.all(Array.from({ length: level }, () => fn()));
  const wallMs = performance.now() - wallStart;
  const cpuDelta = process.cpuUsage(cpuBefore);
  const memAfter = process.memoryUsage();
  const times = results.map((r) => r.ms);
  const errors = results.filter((r) => r.status !== 200).length;
  return {
    workflow: label,
    concurrency: level,
    totalWallMs: Number(wallMs.toFixed(2)),
    p50Ms: percentile(times, 50),
    p95Ms: percentile(times, 95),
    p99Ms: percentile(times, 99),
    errors,
    bytes: results[0]?.bytes || 0,
    rssDeltaMb: Number(((memAfter.rss - memBefore.rss) / (1024 * 1024)).toFixed(2)),
    heapUsedMb: Number((memAfter.heapUsed / (1024 * 1024)).toFixed(2)),
    cpuUserMs: Number((cpuDelta.user / 1000).toFixed(2)),
    cpuSysMs: Number((cpuDelta.system / 1000).toFixed(2)),
  };
};

const main = async () => {
  await connectDatabase();
  const db = mongoose.connection.db;
  const dbName = mongoose.connection.name;
  if (!/dev|staging/i.test(dbName)) {
    throw new Error(`SAFETY ABORT: refusing to benchmark against "${dbName}"`);
  }
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const created = { users: [], students: [], classFees: [], fees: [], payments: [], dupReqs: [] };
  try {
    const admin = await User.create({
      name: 'WS5 Bench Admin',
      email: `${TAG}@t.local`,
      password: 'StrongPassword123!',
      role: 'admin',
      status: 'active',
    });
    created.users.push(admin._id);
    const token = jwt.sign({ sub: String(admin._id), role: 'admin' }, process.env.JWT_SECRET);

    const stu = await Student.create({
      studentId: `${TAG}-S1`,
      generalRegisterNumber: 'GR-WS5-01',
      name: 'Aarav',
      surname: 'Benchmark',
      gender: 'male',
      dob: new Date('2015-05-12T00:00:00Z'),
      contact: '9000000001',
      address: 'Staging Address',
      parent: { fatherName: 'Rajesh', motherName: 'Sunita', parentContact: '9000000002' },
      academic: { class: 'Class 5', section: 'A', rollNumber: 1, admissionDate: new Date('2024-06-01') },
      status: 'active',
    });
    created.students.push(stu._id);

    const fee = await Fee.create({
      studentId: stu._id,
      academicYear: '2025-2026',
      obligationAcademicYear: '2025-2026',
      feeCategory: 'current_year',
      baseFee: 10000,
      totalAmount: 10000,
      paidAmount: 5000,
      dueAmount: 5000,
      status: 'partial',
      version: 0,
    });
    created.fees.push(fee._id);

    const pay = await Payment.create({
      studentId: stu._id,
      feeId: fee._id,
      amount: 5000,
      date: new Date('2025-07-01'),
      mode: 'upi',
      academicYear: '2025-2026',
      obligationAcademicYear: '2025-2026',
      collectionAcademicYear: '2025-2026',
      feeCategory: 'current_year',
      status: 'successful',
      breakdown: { tuition: 5000 },
      snapshot: {
        studentMongoId: stu._id,
        studentCode: stu.studentId,
        studentName: 'Aarav Benchmark',
        grNo: 'GR-WS5-01',
        fatherName: 'Rajesh',
        className: 'Class 5',
        section: 'A',
        rollNumber: 1,
        obligationAcademicYear: '2025-2026',
        collectionAcademicYear: '2025-2026',
        feeCategory: 'current_year',
        amount: 5000,
        mode: 'upi',
        paymentDate: new Date('2025-07-01'),
        breakdown: { tuition: 5000 },
      },
    });
    created.payments.push(pay._id);

    const dupReq = await TCDuplicateRequest.create({
      studentId: stu._id,
      requestedBy: admin._id,
      reason: 'WS5 benchmark synthetic',
      status: 'approved',
      reviewedBy: admin._id,
      reviewedAt: new Date(),
      consumed: false,
      documentData: 'data:image/png;base64,iVBORw0KGgo=',
      documentMimeType: 'image/png',
      documentSize: 12,
    });
    created.dupReqs.push(dupReq._id);

    // 1) Isolated DB query vs Template Render timings (warm cache)
    documentService.clearDocumentCaches();
    let t0 = performance.now();
    const stuDb = await Student.findById(stu._id).select('-passportPhoto').lean();
    const dbStuMs = Number((performance.now() - t0).toFixed(2));
    t0 = performance.now();
    const payDb = await Payment.findOne({ _id: pay._id, studentId: stu._id }).lean();
    const feeDb = await Fee.findById(payDb.feeId).select('_id academicYear obligationAcademicYear feeCategory totalAmount paidAmount dueAmount status').lean();
    const dbFeePayMs = Number((performance.now() - t0).toFixed(2));

    t0 = performance.now();
    const coldReceiptHtml = documentService.generateFeeReceiptHtml(stuDb, payDb, feeDb);
    const coldReceiptRenderMs = Number((performance.now() - t0).toFixed(2));
    t0 = performance.now();
    documentService.generateFeeReceiptHtml(stuDb, payDb, feeDb);
    const warmReceiptRenderMs = Number((performance.now() - t0).toFixed(2));

    t0 = performance.now();
    const bonafideHtml = await documentService.generateBonafideHtml(stuDb);
    const bonafideRenderMs = Number((performance.now() - t0).toFixed(2));

    t0 = performance.now();
    const admissionHtml = documentService.generateAdmissionFormHtml(stuDb);
    const admissionRenderMs = Number((performance.now() - t0).toFixed(2));

    t0 = performance.now();
    const tcHtml = documentService.generateTCHtml(stuDb, { tc_number: 'TC-WS5-01' });
    const tcRenderMs = Number((performance.now() - t0).toFixed(2));

    t0 = performance.now();
    const dupTcHtml = documentService.generateDuplicateTCHtml(stuDb, { duplicateTcNumber: 'DUP-WS5-01' }, { tc_number: 'TC-WS5-01' });
    const dupTcRenderMs = Number((performance.now() - t0).toFixed(2));

    const stageBreakdown = {
      dbQueryStudentMs: dbStuMs,
      dbQueryFeeAndPaymentMs: dbFeePayMs,
      renderMs: {
        feeReceiptCold: coldReceiptRenderMs,
        feeReceiptWarm: warmReceiptRenderMs,
        bonafide: bonafideRenderMs,
        admissionForm: admissionRenderMs,
        originalTC: tcRenderMs,
        duplicateTC: dupTcRenderMs,
      },
      rawHtmlBytes: {
        feeReceipt: Buffer.byteLength(coldReceiptHtml, 'utf8'),
        bonafide: Buffer.byteLength(bonafideHtml, 'utf8'),
        admissionForm: Buffer.byteLength(admissionHtml, 'utf8'),
        originalTC: Buffer.byteLength(tcHtml, 'utf8'),
        duplicateTC: Buffer.byteLength(dupTcHtml, 'utf8'),
      },
    };

    // 2) Raw vs gzip wire sizes
    const gzipChecks = {
      feeReceiptRaw: (await httpGet(baseUrl, `/api/documents/receipt/${stu._id}/html?paymentId=${pay._id}`, token, { gzip: false })),
      feeReceiptGzip: (await httpGet(baseUrl, `/api/documents/receipt/${stu._id}/html?paymentId=${pay._id}`, token, { gzip: true })),
    };

    // 3) Increasing concurrency sweep on non-consuming HTML endpoints (1, 5, 10, 20)
    const sweepResults = [];
    for (const level of [1, 5, 10, 20]) {
      sweepResults.push(
        await runConcurrency('Fee Receipt HTML', level, () =>
          httpGet(baseUrl, `/api/documents/receipt/${stu._id}/html?paymentId=${pay._id}`, token, { gzip: true })
        )
      );
      sweepResults.push(
        await runConcurrency('Bonafide HTML', level, () =>
          httpGet(baseUrl, `/api/documents/bonafide/${stu._id}`, token, { gzip: true })
        )
      );
      sweepResults.push(
        await runConcurrency('Admission Form HTML', level, () =>
          httpGet(baseUrl, `/api/documents/admission-form/${stu._id}/html`, token, { gzip: true })
        )
      );
    }

    // 4) Single live atomic Original TC & Duplicate TC HTTP calls
    const origTcRes = await httpGet(baseUrl, `/api/documents/tc/${stu._id}/html?tc_number=TC-WS5-01`, token, { gzip: true });
    assert.equal(origTcRes.status, 200);
    const dupTcRes = await httpGet(
      baseUrl,
      `/api/documents/tc/${stu._id}/duplicate-html?requestId=${dupReq._id}&tc_number=DUP-WS5-01`,
      token,
      { gzip: true }
    );
    assert.equal(dupTcRes.status, 200);

    // 5) Real Puppeteer/Chromium PDF & print-readiness probe
    let pdfBench = { available: false };
    try {
      const pColdStart = performance.now();
      const coldPdf = await documentService.generateFeeReceipt(stuDb, payDb, feeDb);
      const coldPdfMs = Number((performance.now() - pColdStart).toFixed(2));

      const pWarmStart = performance.now();
      const warmPdf = await documentService.generateFeeReceipt(stuDb, payDb, feeDb);
      const warmPdfMs = Number((performance.now() - pWarmStart).toFixed(2));

      const concPdf = await runConcurrency('Fee Receipt PDF', 4, async () => {
        const s = performance.now();
        const buf = await documentService.generateFeeReceipt(stuDb, payDb, feeDb);
        return { status: 200, ms: performance.now() - s, bytes: buf.length };
      });

      const pTcStart = performance.now();
      const tcPdf = await documentService.generateTC(stuDb, { tc_number: 'TC-WS5-PDF' });
      const tcPdfMs = Number((performance.now() - pTcStart).toFixed(2));

      pdfBench = {
        available: true,
        receiptPdfBytes: coldPdf.length,
        receiptPdfColdMs: coldPdfMs,
        receiptPdfWarmMs: warmPdfMs,
        receiptPdfWarmBytes: warmPdf.length,
        tcPdfBytes: tcPdf.length,
        tcPdfWarmMs: tcPdfMs,
        receiptPdfConcurrency4: concPdf,
      };
    } catch (err) {
      pdfBench = { available: false, error: err.message };
    } finally {
      await documentService.closePdfBrowser();
    }

    console.log(JSON.stringify({
      stageBreakdown,
      gzipCheck: {
        rawBytes: gzipChecks.feeReceiptRaw.bytes,
        gzipBytes: gzipChecks.feeReceiptGzip.bytes,
        encoding: gzipChecks.feeReceiptGzip.encoding,
        rawHttpMs: Number(gzipChecks.feeReceiptRaw.ms.toFixed(2)),
        gzipHttpMs: Number(gzipChecks.feeReceiptGzip.ms.toFixed(2)),
      },
      oneTimeTcHttp: {
        originalTcStatus: origTcRes.status,
        originalTcMs: Number(origTcRes.ms.toFixed(2)),
        originalTcGzipBytes: origTcRes.bytes,
        duplicateTcStatus: dupTcRes.status,
        duplicateTcMs: Number(dupTcRes.ms.toFixed(2)),
        duplicateTcGzipBytes: dupTcRes.bytes,
      },
      concurrencySweep: sweepResults,
      pdfBench,
    }, null, 2));
  } finally {
    await Promise.all([
      TCPrintLog.deleteMany({ studentId: { $in: created.students } }),
      TCDuplicateRequest.deleteMany({ _id: { $in: created.dupReqs } }),
      Payment.deleteMany({ _id: { $in: created.payments } }),
      Fee.deleteMany({ _id: { $in: created.fees } }),
      ClassFee.deleteMany({ _id: { $in: created.classFees } }),
      Student.deleteMany({ _id: { $in: created.students } }),
      User.deleteMany({ _id: { $in: created.users } }),
    ]);
    await new Promise((resolve) => server.close(resolve));
    const after = await captureBaselineMetrics(db);
    console.log('FINAL NON-SYNTHETIC COUNTS:', JSON.stringify(after.counts));
    await mongoose.disconnect();
  }
};

main().catch((err) => {
  console.error('[benchmarkDocumentsWS5] FAILED:', err);
  process.exit(1);
});

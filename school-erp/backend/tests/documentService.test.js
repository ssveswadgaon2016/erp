const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const documentService = require('../src/services/documentService');

const sampleStudent = {
  _id: '507f1f77bcf86cd799439011',
  studentId: 'SCH2026-001',
  generalRegisterNumber: 'GR-1042',
  prnNumber: 'SSVES-001',
  aadhaarNumber: '123456789012',
  penNumber: 'PEN998877',
  name: 'Aarav',
  surname: 'Sharma',
  dob: '2014-05-12T00:00:00.000Z',
  gender: 'male',
  contact: '9876543210',
  address: 'Siddhanath Wadgaon, Gangapur',
  previousSchool: 'Little Flower School',
  religion: 'Hindu',
  caste: 'Maratha',
  subCaste: '-',
  placeOfBirth: 'Gangapur',
  nationality: 'Indian',
  parent: {
    fatherName: 'Rajesh Sharma',
    motherName: 'Sunita Sharma',
    parentContact: '9876543210',
  },
  academic: {
    class: '5',
    section: 'A',
    rollNumber: 12,
    admissionDate: '2024-06-15T00:00:00.000Z',
  },
};

const samplePayment = {
  _id: '507f1f77bcf86cd799439022',
  receiptNo: 101,
  amount: 5500,
  date: '2026-08-01T00:00:00.000Z',
  mode: 'upi',
  breakdown: {
    tuition: 4000,
    exam: 1000,
    computer: 500,
  },
};

describe('documentService optimizations', () => {
  const originalLogoEnv = process.env.SCHOOL_LOGO_PATH;

  beforeEach(() => {
    delete process.env.SCHOOL_LOGO_PATH;
    documentService.clearDocumentCaches();
  });

  afterEach(async () => {
    if (originalLogoEnv === undefined) {
      delete process.env.SCHOOL_LOGO_PATH;
    } else {
      process.env.SCHOOL_LOGO_PATH = originalLogoEnv;
    }
    documentService._setPuppeteerLoader(null);
    await documentService.closePdfBrowser();
    documentService.clearDocumentCaches();
  });

  it('caches templates and optimized logo in memory across repeated calls', async () => {
    const before = documentService.getDocumentCacheStats();
    assert.equal(before.templateCount, 0);
    assert.equal(before.logoCached, false);

    const html1 = documentService.generateFeeReceiptHtml(sampleStudent, samplePayment, {});
    const afterFirst = documentService.getDocumentCacheStats();
    assert.equal(afterFirst.templateCount, 1);
    assert.equal(afterFirst.logoCached, true);
    assert.ok(afterFirst.logoPath.endsWith(path.join('assets', 'logo.png')));
    assert.ok(afterFirst.logoDataUriLength < 150000, `Expected compact logo dataUri, got ${afterFirst.logoDataUriLength}`);

    const origReadFileSync = fs.readFileSync;
    let diskReads = 0;
    fs.readFileSync = (...args) => {
      diskReads += 1;
      return origReadFileSync(...args);
    };

    try {
      const html2 = documentService.generateFeeReceiptHtml(sampleStudent, samplePayment, {});
      assert.equal(diskReads, 0, 'Expected zero disk reads on cached fee receipt generation');
      assert.equal(html1.length, html2.length);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
  });

  it('produces compact, valid HTML with preserved layout and no leftover placeholders', async () => {
    const tcHtml = documentService.generateTCHtml(sampleStudent, { tc_number: 'TC-2026-001' });
    const dupTcHtml = documentService.generateDuplicateTCHtml(
      sampleStudent,
      { duplicateTcNumber: 'DUP-TC-2026-001' },
      { tc_number: 'TC-2026-001' }
    );
    const receiptHtml = documentService.generateFeeReceiptHtml(sampleStudent, samplePayment, {});
    const bonafideHtml = await documentService.generateBonafideHtml(sampleStudent, { activeAcademicYear: '2026-2027' });
    const admissionHtml = documentService.generateAdmissionFormHtml(sampleStudent);

    for (const [name, html] of [
      ['TC', tcHtml],
      ['Duplicate TC', dupTcHtml],
      ['Fee Receipt', receiptHtml],
      ['Bonafide', bonafideHtml],
      ['Admission Form', admissionHtml],
    ]) {
      const sizeKb = Buffer.byteLength(html, 'utf8') / 1024;
      assert.ok(sizeKb < 450, `${name} HTML too large: ${sizeKb.toFixed(1)} KB`);
      assert.equal(/\{\{[^}]+\}\}/.test(html), false, `${name} has unresolved placeholders`);
      assert.equal(html.includes('fonts.googleapis.com'), false, `${name} should not import Google Fonts`);
      assert.ok(html.includes('watermark-overlay'), `${name} lost watermark-overlay`);
    }

    assert.ok(receiptHtml.includes('#101') || receiptHtml.includes('101'));
    assert.ok(receiptHtml.includes('Rupees Five Thousand Five Hundred Only'));
    assert.ok(receiptHtml.includes('Aarav Sharma'));
    assert.ok(tcHtml.includes('TC-2026-001'));
    assert.ok(dupTcHtml.includes('DUP-TC-2026-001'));
    assert.ok(bonafideHtml.includes('Aarav Sharma'));
    assert.ok(bonafideHtml.includes('2026-2027'));
    assert.ok(admissionHtml.includes('AARAV'));

    const tcFromDateObjects = documentService.generateTCHtml(
      {
        ...sampleStudent,
        dob: new Date('2014-05-12T00:00:00.000Z'),
        academic: { ...sampleStudent.academic, admissionDate: new Date('2025-06-01T00:00:00.000Z') },
      },
      { tc_number: 'TC-DATE-001' }
    );
    assert.equal(
      /GMT[+-]\d{4}|India Standard Time/.test(tcFromDateObjects),
      false,
      'TC must format JS Date instances cleanly without GMT string leakage'
    );
    assert.ok(tcFromDateObjects.includes('01 Jun 2025'), 'TC must render formatted admissionDate');
  });

  it('escapes HTML-unsafe input safely', async () => {
    const xssStudent = {
      ...sampleStudent,
      name: '<script>alert(1)</script>',
    };
    const html = await documentService.generateBonafideHtml(xssStudent);
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  it('handles missing or unavailable logo assets gracefully without broken images', async () => {
    process.env.SCHOOL_LOGO_PATH = '/tmp/non-existent-school-logo-12345.png';
    documentService.clearDocumentCaches();

    const tcHtml = documentService.generateTCHtml(sampleStudent, { tc_number: 'TC-1' });
    const receiptHtml = documentService.generateFeeReceiptHtml(sampleStudent, samplePayment, {});
    const bonafideHtml = await documentService.generateBonafideHtml(sampleStudent, { activeAcademicYear: '2026-2027' });
    const admissionHtml = documentService.generateAdmissionFormHtml(sampleStudent);

    assert.ok(tcHtml.includes('>SEAL<'));
    assert.equal(tcHtml.includes('alt="watermark"'), false);
    assert.equal(receiptHtml.includes('alt="watermark"'), false);
    assert.equal(bonafideHtml.includes('alt="watermark"'), false);
    assert.equal(admissionHtml.includes('alt="School Logo"'), false);
  });

  it('handles 50 concurrent HTML document generations consistently', async () => {
    const jobs = Array.from({ length: 50 }, (_, idx) =>
      Promise.resolve().then(() =>
        idx % 2 === 0
          ? documentService.generateFeeReceiptHtml(sampleStudent, { ...samplePayment, receiptNo: idx + 1 }, {})
          : documentService.generateTCHtml(sampleStudent, { tc_number: `TC-${idx + 1}` })
      )
    );

    const outputs = await Promise.all(jobs);
    assert.equal(outputs.length, 50);
    assert.ok(outputs[0].includes('1'));
    assert.ok(outputs[49].includes('TC-50'));
  });

  it('reuses a single browser, bounds concurrency, and recovers from browser crashes in renderPdf', async () => {
    let launchCount = 0;
    let activePages = 0;
    let maxObservedConcurrentPages = 0;
    let closedPages = 0;
    let currentBrowser = null;
    let shouldFailNextPdf = false;
    let capturedLaunchArgs = null;

    documentService._setPuppeteerLoader(() => ({
      launch: async (opts) => {
        launchCount += 1;
        capturedLaunchArgs = opts.args;
        const listeners = {};
        currentBrowser = {
          connected: true,
          once: (evt, cb) => {
            listeners[evt] = cb;
          },
          newPage: async () => ({
            evaluateOnNewDocument: async () => {},
            setContent: async (renderedHtml) => {
              assert.equal(renderedHtml.includes('window.print()'), false, 'renderPdf must neutralize window.print() before setContent');
            },
            pdf: async () => {
              activePages += 1;
              maxObservedConcurrentPages = Math.max(maxObservedConcurrentPages, activePages);
              await new Promise((r) => setTimeout(r, 10));
              activePages -= 1;
              if (shouldFailNextPdf) {
                shouldFailNextPdf = false;
                currentBrowser.connected = false;
                if (listeners.disconnected) listeners.disconnected();
                throw new Error('Simulated Chromium crash');
              }
              return Buffer.from('%PDF-1.4 mock');
            },
            close: async () => {
              closedPages += 1;
            },
          }),
          close: async () => {
            currentBrowser.connected = false;
          },
        };
        return currentBrowser;
      },
    }));

    // 10 concurrent PDF jobs should reuse 1 browser and respect PDF_CONCURRENCY (default 2)
    const pdfs = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        documentService.generateFeeReceipt(sampleStudent, { ...samplePayment, receiptNo: i + 1 }, {})
      )
    );

    assert.equal(pdfs.length, 10);
    assert.equal(launchCount, 1);
    assert.equal(closedPages, 10);
    assert.ok(maxObservedConcurrentPages <= 2, `Expected bounded concurrency <= 2, got ${maxObservedConcurrentPages}`);
    assert.equal(capturedLaunchArgs.includes('--single-process'), false);

    // Simulate crash then verify recovery on subsequent call
    shouldFailNextPdf = true;
    await assert.rejects(
      () => documentService.generateTC(sampleStudent, { tc_number: 'TC-CRASH' }),
      /Simulated Chromium crash/
    );

    const recoveredPdf = await documentService.generateTC(sampleStudent, { tc_number: 'TC-OK' });
    assert.ok(recoveredPdf.toString().startsWith('%PDF-1.4'));
    assert.equal(launchCount, 2, 'Expected browser to relaunch cleanly after crash');
  });
});

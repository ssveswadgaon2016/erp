const zlib = require('zlib');
const { performance } = require('perf_hooks');
const documentService = require('../src/services/documentService');

const student = {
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

const payment = {
  _id: '507f1f77bcf86cd799439022',
  receiptNo: 101,
  amount: 5500,
  date: '2026-08-01T00:00:00.000Z',
  mode: 'upi',
  breakdown: { tuition: 4000, exam: 1000, computer: 500 },
};

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];

async function bench(label, fn) {
  documentService.clearDocumentCaches();
  const coldStart = performance.now();
  const html = await fn(0);
  const coldMs = performance.now() - coldStart;

  const rawBytes = Buffer.byteLength(html, 'utf8');
  const gzipBytes = zlib.gzipSync(html).length;

  const levels = [5, 10, 20, 50];
  const concurrencyResults = {};

  for (const n of levels) {
    const batchStart = performance.now();
    const durations = await Promise.all(
      Array.from({ length: n }, async (_, i) => {
        const s = performance.now();
        await fn(i + 1);
        return performance.now() - s;
      })
    );
    const totalMs = performance.now() - batchStart;
    durations.sort((a, b) => a - b);
    concurrencyResults[`${n}x`] = {
      totalMs: Number(totalMs.toFixed(2)),
      p50Ms: Number(percentile(durations, 0.5).toFixed(2)),
      p95Ms: Number(percentile(durations, 0.95).toFixed(2)),
    };
  }

  return {
    label,
    rawKB: Number((rawBytes / 1024).toFixed(1)),
    gzipKB: Number((gzipBytes / 1024).toFixed(1)),
    coldMs: Number(coldMs.toFixed(2)),
    concurrencyResults,
  };
}

(async () => {
  const results = [
    await bench('Fee Receipt HTML', (i) => documentService.generateFeeReceiptHtml(student, { ...payment, receiptNo: i + 1 }, {})),
    await bench('Bonafide HTML', () => documentService.generateBonafideHtml(student)),
    await bench('Admission Form HTML', () => documentService.generateAdmissionFormHtml(student)),
    await bench('Original TC HTML', (i) => documentService.generateTCHtml(student, { tc_number: `TC-2026-${i}` })),
    await bench('Duplicate TC HTML', (i) => documentService.generateDuplicateTCHtml(student, { duplicateTcNumber: `DUP-${i}` }, { tc_number: `TC-${i}` })),
  ];

  console.log(JSON.stringify(results, null, 2));
})();

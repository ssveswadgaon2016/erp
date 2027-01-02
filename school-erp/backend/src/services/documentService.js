const fs = require('fs');
const path = require('path');

const TEMPLATES_DIR = path.join(__dirname, '..', 'templates');
const DEFAULT_LOGO_PATHS = [
  path.join(__dirname, '..', 'assets', 'logo.png'),     // optimized backend asset
  path.join(__dirname, '..', 'templates', 'logo.png'),  // templates dir override
  path.join(__dirname, '..', '..', 'logo.png'),         // backend root
  path.join(__dirname, '..', '..', '..', 'logo.png'),   // project root fallback
];

const PDF_CONCURRENCY = Math.max(1, Number(process.env.PDF_CONCURRENCY || 1));

const templateCache = new Map();
let cachedLogoState = { resolved: false, path: null, dataUri: '' };

let puppeteerLoader = () => require('puppeteer');
let browserPromise = null;
let activePdfJobs = 0;
const pdfWaitQueue = [];

/**
 * Resolve and cache a static HTML template in memory to eliminate repeated
 * synchronous disk I/O on the request path.
 */
const readTemplateFile = (templatePath) => {
  if (templateCache.has(templatePath)) {
    return templateCache.get(templatePath);
  }

  if (!fs.existsSync(templatePath)) {
    throw new Error(`Template not found: ${templatePath}`);
  }

  const content = fs.readFileSync(templatePath, 'utf-8');
  templateCache.set(templatePath, content);
  return content;
};

/**
 * Load and cache the optimized school logo as a Base64 data URI once per process.
 * Returns an empty string if no logo asset is available.
 */
const getLogoBase64 = () => {
  if (cachedLogoState.resolved) {
    return cachedLogoState.dataUri;
  }

  try {
    const candidatePaths = process.env.SCHOOL_LOGO_PATH
      ? [process.env.SCHOOL_LOGO_PATH]
      : DEFAULT_LOGO_PATHS;

    for (const logoPath of candidatePaths) {
      if (logoPath && fs.existsSync(logoPath)) {
        const logoBuffer = fs.readFileSync(logoPath);
        const ext = path.extname(logoPath).toLowerCase();
        const mime = ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.svg'
              ? 'image/svg+xml'
              : 'image/png';
        const dataUri = `data:${mime};base64,${logoBuffer.toString('base64')}`;
        cachedLogoState = { resolved: true, path: logoPath, dataUri };
        return dataUri;
      }
    }
  } catch {
    // Fall through cleanly to empty logo fallback.
  }

  cachedLogoState = { resolved: true, path: null, dataUri: '' };
  return '';
};

const clearDocumentCaches = () => {
  templateCache.clear();
  cachedLogoState = { resolved: false, path: null, dataUri: '' };
};

const getDocumentCacheStats = () => ({
  templateCount: templateCache.size,
  cachedTemplates: Array.from(templateCache.keys()),
  logoCached: cachedLogoState.resolved,
  logoPath: cachedLogoState.path,
  logoDataUriLength: cachedLogoState.dataUri.length,
});

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const formatDate = (value) => {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return '-';
  }

  return new Intl.DateTimeFormat('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date);
};

const resolveLogoConditional = (html, logoBase64) => {
  if (logoBase64) {
    html = html.replace(/\{\{#logo_base64\}\}([\s\S]*?)\{\{\/logo_base64\}\}/g, '$1');
    html = html.replace(/\{\{\^logo_base64\}\}[\s\S]*?\{\{\/logo_base64\}\}/g, '');
  } else {
    html = html.replace(/\{\{#logo_base64\}\}[\s\S]*?\{\{\/logo_base64\}\}/g, '');
    html = html.replace(/\{\{\^logo_base64\}\}([\s\S]*?)\{\{\/logo_base64\}\}/g, '$1');
  }
  return html;
};

/**
 * Render an HTML template in a single token-substitution pass after resolving
 * logo conditionals and optional block replacements.
 */
const renderTemplate = (templatePath, placeholders, preTransform = null) => {
  let html = readTemplateFile(templatePath);
  const logoBase64 = getLogoBase64();

  html = resolveLogoConditional(html, logoBase64);
  if (typeof preTransform === 'function') {
    html = preTransform(html);
  }

  return html.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key) => {
    if (key === 'logo_base64') {
      return logoBase64;
    }
    if (Object.prototype.hasOwnProperty.call(placeholders, key)) {
      return escapeHtml(placeholders[key]);
    }
    return '';
  });
};

const withPdfSlot = async (task) => {
  if (activePdfJobs >= PDF_CONCURRENCY) {
    await new Promise((resolve) => pdfWaitQueue.push(resolve));
  }

  activePdfJobs += 1;
  try {
    return await task();
  } finally {
    activePdfJobs -= 1;
    const next = pdfWaitQueue.shift();
    if (next) {
      next();
    }
  }
};

const getPdfBrowser = async () => {
  if (browserPromise) {
    try {
      const existing = await browserPromise;
      if (existing && existing.connected !== false) {
        return existing;
      }
    } catch {
      // Previous launch failed; reset and relaunch cleanly.
    }
    browserPromise = null;
  }

  const puppeteer = puppeteerLoader();
  const launchOptions = {
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
    ],
  };

  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    launchOptions.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
  }

  browserPromise = puppeteer.launch(launchOptions).then((browser) => {
    if (browser && typeof browser.once === 'function') {
      browser.once('disconnected', () => {
        browserPromise = null;
      });
    }
    return browser;
  }).catch((err) => {
    browserPromise = null;
    throw new Error(`PDF generation failed — could not launch browser: ${err.message}`);
  });

  return browserPromise;
};

const closePdfBrowser = async () => {
  if (!browserPromise) return;
  const currentPromise = browserPromise;
  browserPromise = null;
  try {
    const browser = await currentPromise;
    if (browser && typeof browser.close === 'function') {
      await browser.close();
    }
  } catch {
    // Ignore close errors during shutdown.
  }
};

const _setPuppeteerLoader = (loader) => {
  puppeteerLoader = typeof loader === 'function' ? loader : () => require('puppeteer');
};

const renderPdf = async (html, pdfOptions = {}) => {
  return withPdfSlot(async () => {
    const browser = await getPdfBrowser();
    const page = await browser.newPage();

    try {
      // Suppress browser auto-print scripts (e.g. fee receipt window.onload = window.print)
      // that otherwise collide with CDP Page.printToPDF ("Page is already being printed").
      if (typeof page.evaluateOnNewDocument === 'function') {
        await page.evaluateOnNewDocument(() => {
          window.print = () => {};
        });
      }
      const sanitizedHtml = String(html || '').replace(/window\.print\s*\(\s*\)\s*;?/g, '/* print disabled for pdf */');
      await page.setContent(sanitizedHtml, { waitUntil: 'domcontentloaded', timeout: 30000 });
      return await page.pdf({
        format: 'A4',
        printBackground: true,
        margin: {
          top: '14mm',
          right: '12mm',
          bottom: '14mm',
          left: '12mm',
        },
        ...pdfOptions,
      });
    } catch (err) {
      // If the browser crashed mid-render, drop singleton so next request relaunches.
      if (browser.connected === false) {
        browserPromise = null;
      }
      throw err;
    } finally {
      await page.close().catch(() => {});
    }
  });
};

const generateBonafideHtml = async (student, options = {}) => {
  const templatePath = path.join(TEMPLATES_DIR, 'bonafide_certificate.html');

  let academicYear = options.activeAcademicYear ? String(options.activeAcademicYear).trim() : '';
  if (!academicYear && student.academic && student.academic.admissionDate) {
    const startYear = new Date(student.academic.admissionDate).getFullYear();
    if (!Number.isNaN(startYear)) {
      academicYear = `${startYear}-${startYear + 1}`;
    }
  }
  if (!academicYear) {
    academicYear = `${new Date().getFullYear()}-${new Date().getFullYear() + 1}`;
  }

  const dob = new Date(student.dob);
  const dobDd = !Number.isNaN(dob.getTime()) ? String(dob.getDate()).padStart(2, '0') : '';
  const dobMm = !Number.isNaN(dob.getTime()) ? String(dob.getMonth() + 1).padStart(2, '0') : '';
  const dobYyyy = !Number.isNaN(dob.getTime()) ? String(dob.getFullYear()) : '';
  const issueDate = new Date().toLocaleDateString('en-GB');
  const fullStudentName = [student.name, student.surname].filter(Boolean).join(' ').trim();

  return renderTemplate(templatePath, {
    student_name: fullStudentName,
    academic_year: academicYear,
    class: student.academic?.class || '',
    dob_dd: dobDd,
    dob_mm: dobMm,
    dob_yyyy: dobYyyy,
    issue_date: issueDate,
    gr_no: student.generalRegisterNumber || '',
  });
};

const dateToWords = (value) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';

  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];

  const day = date.getDate();
  const month = months[date.getMonth()];
  const year = date.getFullYear();

  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
    'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen',
    'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty'];

  const dayWord = day < 20 ? ones[day] : `${tens[Math.floor(day / 10)]} ${ones[day % 10]}`.trim();

  const yearStr = String(year);
  const century = parseInt(yearStr.slice(0, 2), 10);
  const remainder = parseInt(yearStr.slice(2), 10);
  const centuryWord = remainder < 20 ? ones[remainder] : `${tens[Math.floor(remainder / 10)]} ${ones[remainder % 10]}`.trim();

  const thousandsMap = { 19: 'Nineteen Hundred', 20: 'Two Thousand' };
  const centuryPrefix = thousandsMap[century] || `${century}`;

  const yearWord = remainder === 0 ? centuryPrefix : `${centuryPrefix} ${centuryWord}`;

  return `${dayWord} ${month} ${yearWord}`;
};

const buildTcPlaceholders = (student, extras = {}) => {
  const now = new Date();
  const currentYear = now.getFullYear();

  const dobVal = extras.dob || student.dob;
  const dobFormatted = formatDate(dobVal);
  const dobInWords = dateToWords(dobVal);

  const formatCustomDate = (dateVal) => {
    if (!dateVal) return '-';
    if (dateVal instanceof Date) {
      return formatDate(dateVal);
    }
    const str = String(dateVal).trim();
    if (/GMT|\d{4}-\d{2}-\d{2}|^\w{3}\s+\w{3}\s+\d{1,2}\s+\d{4}/.test(str)) {
      return formatDate(str);
    }
    if (str.includes(' ') && str.split(/\s+/).length >= 2) {
      return str;
    }
    return formatDate(str);
  };

  const surname = student.surname || '';
  const studentName = student.name || '';
  const computedFullName = surname ? `${surname} ${studentName}`.trim() : studentName;

  const safeExtras = Object.fromEntries(
    Object.entries(extras).filter(([, v]) => v !== undefined && v !== null && v !== '')
  );

  const placeholders = {
    register_no: student.generalRegisterNumber || '',
    roll_no: '',
    year: String(currentYear),
    full_name: computedFullName,
    aadhaar_no: student.aadhaarNumber || '',
    pen_no: student.penNumber || '',
    udise_no: process.env.SCHOOL_UDISE_NO || '',
    surname: student.surname || (student.name ? student.name.split(' ').pop() : ''),
    student_name: student.name || '',
    father_name: student.parent?.fatherName || '',
    mother_name: student.parent?.motherName || '',
    religion: student.religion || '',
    nationality: student.nationality || 'Indian',
    caste: student.caste || '',
    subcaste: student.subCaste || '',
    place_of_birth: student.placeOfBirth || student.address || '',
    dob: dobFormatted,
    dob_in_words: dobInWords,
    last_school_attended: student.previousSchool || '',
    date_of_admission: formatCustomDate(extras.date_of_admission || student.academic?.admissionDate),
    standard: student.academic?.class || '',
    division: student.academic?.section || '',
    since_when: formatCustomDate(extras.since_when || student.academic?.admissionDate),
    progress: student.progress || 'Good',
    conduct: student.conduct || 'Good',
    date_of_leaving: formatCustomDate(extras.date_of_leaving || now),
    reason_of_leaving: student.reasonOfLeaving || 'As per request',
    remarks: student.remarks || '',
    issue_date: formatCustomDate(extras.issue_date || now),
    tc_number: '',
    verification_code: '',
    ...safeExtras,
  };

  if (safeExtras.dob) {
    placeholders.dob = formatCustomDate(safeExtras.dob);
    placeholders.dob_in_words = dateToWords(safeExtras.dob);
  }
  if (safeExtras.date_of_admission) {
    placeholders.date_of_admission = formatCustomDate(safeExtras.date_of_admission);
  }
  if (safeExtras.since_when) {
    placeholders.since_when = formatCustomDate(safeExtras.since_when);
  }
  if (safeExtras.date_of_leaving) {
    placeholders.date_of_leaving = formatCustomDate(safeExtras.date_of_leaving);
  }

  return placeholders;
};

const generateTC = async (student, extras = {}) => {
  const html = generateTCHtml(student, extras);
  return renderPdf(html, {
    margin: { top: '0', right: '0', bottom: '0', left: '0' },
  });
};

const generateTCHtml = (student, extras = {}) => {
  const templatePath = path.join(TEMPLATES_DIR, 'tc_template.html');
  const placeholders = buildTcPlaceholders(student, extras);
  return renderTemplate(templatePath, placeholders);
};

const generateDuplicateTCHtml = (student, duplicateRequest, extras = {}) => {
  const templatePath = path.join(TEMPLATES_DIR, 'tc_template_duplicate.html');
  const now = new Date();
  const placeholders = buildTcPlaceholders(student, {
    duplicate_tc_number: duplicateRequest.duplicateTcNumber || '',
    duplicate_issue_date: formatDate(now),
    ...extras,
  });
  return renderTemplate(templatePath, placeholders);
};

const numberToWords = (num) => {
  const safeNum = Math.floor(Math.abs(Number(num) || 0));
  if (safeNum === 0) return 'Zero';

  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
    'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen',
    'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

  const convertChunk = (n) => {
    if (n === 0) return '';
    if (n < 20) return ones[n];
    if (n < 100) return `${tens[Math.floor(n / 10)]} ${ones[n % 10]}`.trim();
    return `${ones[Math.floor(n / 100)]} Hundred ${convertChunk(n % 100)}`.trim();
  };

  const parts = [];
  let remaining = safeNum;

  if (remaining >= 10000000) {
    parts.push(`${convertChunk(Math.floor(remaining / 10000000))} Crore`);
    remaining %= 10000000;
  }
  if (remaining >= 100000) {
    parts.push(`${convertChunk(Math.floor(remaining / 100000))} Lakh`);
    remaining %= 100000;
  }
  if (remaining >= 1000) {
    parts.push(`${convertChunk(Math.floor(remaining / 1000))} Thousand`);
    remaining %= 1000;
  }
  if (remaining > 0) {
    parts.push(convertChunk(remaining));
  }

  return parts.join(' ');
};

const splitRsPs = (amount) => {
  const safeAmount = Number(amount) || 0;
  const rs = Math.floor(safeAmount);
  const ps = Math.round((safeAmount - rs) * 100);
  return { rs: String(rs), ps: String(ps).padStart(2, '0') };
};

const generateFeeReceiptHtml = (student = {}, payment = {}, fee = {}) => {
  const templatePath = path.join(TEMPLATES_DIR, 'fee_receipt_template.html');

  const now = new Date();
  const snap =
    payment?.snapshot && (payment.snapshot.studentName || payment.snapshot.capturedAt)
      ? payment.snapshot
      : null;

  const isReversed = String(payment?.status || '').trim().toLowerCase() === 'reversed';
  const isInactiveSettlement = Boolean(
    snap?.isInactiveSettlement || payment?.isInactiveSettlement
  );
  const feeCategory = String(snap?.feeCategory || payment?.feeCategory || fee?.feeCategory || 'current_year')
    .trim()
    .toLowerCase();
  const obligationYear =
    snap?.obligationAcademicYear ||
    payment?.obligationAcademicYear ||
    payment?.academicYear ||
    fee?.obligationAcademicYear ||
    fee?.academicYear ||
    '';
  const collectionYear =
    snap?.collectionAcademicYear ||
    payment?.collectionAcademicYear ||
    obligationYear;

  const displayAmount = snap?.amount ?? payment?.amount;
  const paymentAmount = splitRsPs(displayAmount);
  const breakdown = snap?.breakdown || payment?.breakdown || {};
  const getFeeVal = (key) => (breakdown[key] ? splitRsPs(breakdown[key]) : { rs: '-', ps: '-' });

  const admission = getFeeVal('admission');
  const bdf = getFeeVal('bdf');
  const tuition = getFeeVal('tuition');
  const exam = getFeeVal('exam');
  const computer = getFeeVal('computer');
  const sport = getFeeVal('sport');
  const medical = getFeeVal('medical');
  const craft = getFeeVal('craft');
  const library = getFeeVal('library');
  const laboratory = getFeeVal('laboratory');
  const misc = getFeeVal('misc');
  const other = getFeeVal('other');
  const late = getFeeVal('late');
  const discount = getFeeVal('discount');

  const studentName = snap
    ? snap.studentName || ''
    : [student?.name, student?.surname].filter(Boolean).join(' ');
  const className = snap ? snap.className || '' : student?.academic?.class || '';
  const division = snap ? snap.section || '' : student?.academic?.section || '';
  const grNo = snap ? snap.grNo || '' : student?.generalRegisterNumber || '';
  const rollNo = snap
    ? snap.rollNumber !== null && snap.rollNumber !== undefined
      ? String(snap.rollNumber)
      : ''
    : student?.academic?.rollNumber !== null && student?.academic?.rollNumber !== undefined
      ? String(student.academic.rollNumber)
      : '';
  const fatherName = snap ? snap.fatherName || '' : student?.parent?.fatherName || '';
  const paymentModeBase = String(snap?.mode || payment?.mode || '').toUpperCase();
  const paymentModeDisplay = isReversed ? `${paymentModeBase} (REVERSED)` : paymentModeBase;

  let academicYearDisplay = obligationYear || 'Legacy (Year Unset)';
  if (feeCategory === 'old_dues') {
    academicYearDisplay = collectionYear && collectionYear !== obligationYear
      ? `${obligationYear} (Old Dues; Coll. ${collectionYear})`
      : `${obligationYear} (Old Dues)`;
  }
  if (isInactiveSettlement) {
    academicYearDisplay = `${academicYearDisplay} [Historical Settlement]`;
  }

  let documentTitlePrefix = feeCategory === 'old_dues' ? 'Old Fees Receipt' : 'Fee Receipt';
  if (isInactiveSettlement) documentTitlePrefix = `${documentTitlePrefix} [Historical Settlement]`;
  if (isReversed) documentTitlePrefix = `[REVERSED] ${documentTitlePrefix}`;
  if (!snap) documentTitlePrefix = `${documentTitlePrefix} (Legacy Reprint)`;

  const placeholders = {
    document_title: `${documentTitlePrefix} - ${studentName}`,
    receipt_no: String(snap?.receiptNo ?? payment?.receiptNo ?? payment?._id ?? ''),
    academic_year: academicYearDisplay,
    date: formatDate(snap?.paymentDate || payment?.date || now),
    payment_mode: paymentModeDisplay,
    transaction_id: String(payment?._id || ''),
    lp_no: '',
    cashier_name: '',

    student_name: studentName,
    class: className,
    division,
    gr_no: grNo,
    roll_no: rollNo,
    father_name: fatherName,

    admission_fee: admission.rs, admission_fee_ps: admission.ps,
    bdf_fee: bdf.rs, bdf_fee_ps: bdf.ps,
    tuition_fee: tuition.rs, tuition_fee_ps: tuition.ps,
    exam_fee: exam.rs, exam_fee_ps: exam.ps,
    computer_fee: computer.rs, computer_fee_ps: computer.ps,
    sport_fee: sport.rs, sport_fee_ps: sport.ps,
    medical_fee: medical.rs, medical_fee_ps: medical.ps,
    craft_fee: craft.rs, craft_fee_ps: craft.ps,
    library_fee: library.rs, library_fee_ps: library.ps,
    laboratory_fee: laboratory.rs, laboratory_fee_ps: laboratory.ps,
    misc_fee: misc.rs, misc_fee_ps: misc.ps,
    other_fee: other.rs, other_fee_ps: other.ps,

    late_fee: late.rs, late_fee_ps: late.ps,
    discount: discount.rs, discount_ps: discount.ps,
    total_amount: paymentAmount.rs,
    total_amount_ps: paymentAmount.ps,
    amount_in_words: `Rupees ${numberToWords(Math.floor(Number(displayAmount) || 0))} Only`,
  };

  return renderTemplate(templatePath, placeholders);
};

const generateFeeReceipt = async (student = {}, payment = {}, fee = {}) => {
  const html = generateFeeReceiptHtml(student, payment, fee);
  return renderPdf(html, {
    margin: { top: '0', right: '0', bottom: '0', left: '0' },
  });
};

const generateAdmissionFormHtml = (student) => {
  const templatePath = path.join(TEMPLATES_DIR, 'admission_form.html');

  const nameParts = (student.name || '').trim().split(/\s+/);
  const student_surname = student.surname || (nameParts.length > 1 ? nameParts[nameParts.length - 1] : '');
  const student_first_name = student.surname ? student.name : (nameParts[0] || '');

  const padName = (str) => (str || '').toUpperCase().padEnd(15, ' ').slice(0, 15);
  const surnamePadded = padName(student_surname);
  const firstNamePadded = padName(student_first_name);
  const fatherNamePadded = padName(student.parent?.fatherName);
  const motherNamePadded = padName(student.parent?.motherName);

  const admissionYear = student.academic?.admissionDate
    ? new Date(student.academic.admissionDate).getFullYear()
    : new Date().getFullYear();

  const placeholders = {
    student_first_name: student_first_name.toUpperCase(),
    student_surname: student_surname.toUpperCase(),
    full_name_marathi: student.surname ? `${student.surname} ${student.name}` : (student.name || ''),
    gender: student.gender ? student.gender.toUpperCase() : '',

    nationality: student.nationality || 'INDIAN',
    phone_no: student.contact || '',
    mobile_no: student.parent?.parentContact || '',
    dob_words: student.dob ? dateToWords(student.dob).toUpperCase() : '',
    place_of_birth: student.placeOfBirth || '',
    religion: student.religion || '',
    caste: student.caste || '',
    sub_caste: student.subCaste || '',
    parent_full_name: student.parent?.fatherName || '',
    guardian_relation: 'FATHER',
    father_education: student.fatherEducation || '',
    mother_education: student.motherEducation || '',
    division: student.academic?.section || '',
    office_reg_no: student.generalRegisterNumber || '',
    prn_number: student.prnNumber || '',
    aadhaar_number: student.aadhaarNumber || '',
    pen_number: student.penNumber || '',
    admission_class: student.academic?.class || '',
    term_from: String(admissionYear).slice(-2),
    term_to: String(admissionYear + 1).slice(-2),
  };

  for (let i = 0; i < 15; i++) {
    placeholders[`s${i + 1}`] = surnamePadded[i] || ' ';
    placeholders[`f${i + 1}`] = firstNamePadded[i] || ' ';
    placeholders[`fn${i + 1}`] = fatherNamePadded[i] || ' ';
    placeholders[`mn${i + 1}`] = motherNamePadded[i] || ' ';
  }

  const formNumMatch = (student.studentId || '').match(/-(\d+)$/);
  const formNum = formNumMatch ? parseInt(formNumMatch[1], 10).toString() : '1';
  const formIdPadded = formNum.padStart(8, '0').slice(-8);

  const grNoRaw = (student.generalRegisterNumber || '').replace(/[^0-9]/g, '');
  const regIdPadded = grNoRaw ? grNoRaw.padStart(8, '0').slice(-8) : '        ';

  for (let i = 0; i < 8; i++) {
    placeholders[`form_no_${i + 1}`] = formIdPadded[i] || '0';
    placeholders[`reg_no_${i + 1}`] = regIdPadded[i] || ' ';
  }

  const dobDate = student.dob ? new Date(student.dob) : new Date();
  const dayStr = String(dobDate.getDate()).padStart(2, '0');
  const monthStr = String(dobDate.getMonth() + 1).padStart(2, '0');
  const yearStr = String(dobDate.getFullYear()).padStart(4, '0');

  placeholders.dob_day_1 = dayStr[0];
  placeholders.dob_day_2 = dayStr[1];
  placeholders.dob_month_1 = monthStr[0];
  placeholders.dob_month_2 = monthStr[1];
  placeholders.dob_year_1 = yearStr[0];
  placeholders.dob_year_2 = yearStr[1];
  placeholders.dob_year_3 = yearStr[2];
  placeholders.dob_year_4 = yearStr[3];

  const address = student.address || '';
  placeholders.residential_address = address;
  placeholders.residential_address_1 = address.slice(0, 30);
  placeholders.residential_address_2 = address.slice(30, 60);
  placeholders.residential_address_3 = address.slice(60, 90);

  const previousSchoolsHtml = student.previousSchool
    ? `
      <tr>
        <td class="tc-y">-</td>
        <td class="tc-s">${escapeHtml(student.previousSchool)}</td>
        <td class="tc-c">-</td>
        <td class="tc-m">-</td>
      </tr>
      <tr>
        <td class="tc-y"></td>
        <td class="tc-s"></td>
        <td class="tc-c"></td>
        <td class="tc-m"></td>
      </tr>
    `
    : `
      <tr>
        <td class="tc-y"></td>
        <td class="tc-s"></td>
        <td class="tc-c"></td>
        <td class="tc-m"></td>
      </tr>
      <tr>
        <td class="tc-y"></td>
        <td class="tc-s"></td>
        <td class="tc-c"></td>
        <td class="tc-m"></td>
      </tr>
    `;

  return renderTemplate(templatePath, placeholders, (html) =>
    html.replace(/\{\{#each previous_schools\}\}[\s\S]*?\{\{\/each\}\}/g, previousSchoolsHtml)
  );
};

const formatInrCurrency = (amount) => {
  const num = Number(amount) || 0;
  return `₹${new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num)}`;
};

const amountToWordsInr = (amount) => {
  const safe = Math.abs(Number(amount) || 0);
  const rounded = Math.round(safe * 100);
  const rupees = Math.floor(rounded / 100);
  const paise = rounded % 100;
  const rupeePart = `Rupees ${numberToWords(rupees)}`;
  if (paise > 0) {
    return `${rupeePart} and ${numberToWords(paise)} Paise Only`;
  }
  return `${rupeePart} Only`;
};

const formatLedgerSourceLabel = (sourceType) => {
  const map = {
    expense: 'Expense Debit',
    expense_reversal: 'Expense Reversal',
    expense_settlement: 'Expense Settlement',
  };
  return map[String(sourceType || '').toLowerCase()] || String(sourceType || 'Ledger Entry');
};

const generateExpenseLedgerBillHtml = (expense = {}, options = {}) => {
  const templatePath = path.join(TEMPLATES_DIR, 'expense_ledger_bill.html');
  const { ledgerEntries = [], accountMap = {}, schoolSetting = null } = options;

  const isReversed = String(expense.status || 'posted').trim().toLowerCase() === 'reversed';
  const defaultSchoolName = 'Shree Swami Vivekanand English School';
  const defaultSchoolAddress = 'Siddhnath Wadgaon, Tq.Gangapur Dist.Chhatrapati Sambhajinagar (M.S.)';

  const rawSchoolName = String(schoolSetting?.schoolName || '').trim();
  const schoolName = rawSchoolName && rawSchoolName.toLowerCase() !== 'school name'
    ? rawSchoolName
    : defaultSchoolName;
  const schoolAddress = String(schoolSetting?.address || '').trim() || defaultSchoolAddress;
  const contactParts = [];
  if (schoolSetting?.phone) contactParts.push(`Phone: ${String(schoolSetting.phone).trim()}`);
  if (schoolSetting?.email) contactParts.push(`Email: ${String(schoolSetting.email).trim()}`);
  const schoolContact = contactParts.join(' | ');

  const accountIdKey = expense.accountId ? String(expense.accountId) : '';
  const accountName =
    expense.accountNameSnapshot ||
    (accountIdKey && accountMap[accountIdKey]) ||
    'Unlinked (No Account Selected)';

  const createdByObj = expense.createdBy && typeof expense.createdBy === 'object' ? expense.createdBy : null;
  const recordedByName = createdByObj?.name || 'System';
  const recordedByRole = createdByObj?.role ? String(createdByObj.role).toUpperCase() : '';
  const recordedBy = recordedByRole ? `${recordedByName} (${recordedByRole})` : recordedByName;

  const vendorName = String(expense.vendor?.name || '').trim() || '—';
  const vendorContact = String(expense.vendor?.contact || '').trim() || '—';
  const vendorInvoiceNo = String(expense.vendor?.invoiceNo || '').trim() || '—';
  const attachmentCount = Array.isArray(expense.attachments) ? expense.attachments.length : 0;

  const reversedByObj = expense.reversedBy && typeof expense.reversedBy === 'object' ? expense.reversedBy : null;
  const reversalBannerHtml = isReversed
    ? `<div class="reversal-banner"><strong>REVERSED VOUCHER:</strong> This expense was reversed${expense.reversedAt ? ` on ${escapeHtml(formatDate(expense.reversedAt))}` : ''}${reversedByObj?.name ? ` by ${escapeHtml(reversedByObj.name)}` : ''}. Reason: ${escapeHtml(expense.reversalReason || '—')}. Compensating credit entry (if account-linked) is listed below.</div>`
    : '';
  const reversedWatermarkHtml = isReversed ? '<div class="reversed-watermark">REVERSED</div>' : '';

  const sortedEntries = [...ledgerEntries].sort((a, b) => {
    const da = new Date(a.entryDate || a.createdAt || 0).getTime();
    const db = new Date(b.entryDate || b.createdAt || 0).getTime();
    if (da !== db) return da - db;
    return new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
  });

  const ledgerRowsHtml = sortedEntries.length
    ? sortedEntries
        .map((entry) => {
          const isDebit = String(entry.direction || '').toLowerCase() === 'debit';
          const entryAccName =
            accountMap[String(entry.accountId || '')] ||
            expense.accountNameSnapshot ||
            'Account';
          const debitText = isDebit ? formatInrCurrency(entry.amount) : '—';
          const creditText = !isDebit ? formatInrCurrency(entry.amount) : '—';
          const refParts = [entry.referenceNo || '', entry.paymentMode ? String(entry.paymentMode).toUpperCase() : ''].filter(Boolean);
          return `
            <tr>
              <td>${escapeHtml(formatDate(entry.entryDate || entry.createdAt))}</td>
              <td><span class="${isDebit ? 'dir-debit' : 'dir-credit'}">${escapeHtml(formatLedgerSourceLabel(entry.sourceType))}</span></td>
              <td>${escapeHtml(entryAccName)}</td>
              <td>${escapeHtml(refParts.join(' / ') || '—')}</td>
              <td>${escapeHtml(entry.description || '—')}</td>
              <td class="num">${escapeHtml(debitText)}</td>
              <td class="num">${escapeHtml(creditText)}</td>
            </tr>
          `;
        })
        .join('')
    : '<tr><td colspan="7" class="empty-ledger">No financial account ledger entry linked (unlinked expense).</td></tr>';

  const now = new Date();
  const placeholders = {
    school_name: schoolName,
    school_address: schoolAddress,
    school_contact: schoolContact,
    voucher_no: expense.voucherNo || '—',
    expense_date: formatDate(expense.date || expense.createdAt),
    academic_year: expense.academicYear || '—',
    status_label: isReversed ? 'Reversed' : 'Posted',
    status_badge_class: isReversed ? 'status-reversed' : 'status-posted',
    expense_title: expense.title || '—',
    category_label: expense.categoryLabel || expense.category || '—',
    payment_mode: String(expense.paymentMode || 'cash').toUpperCase(),
    account_name: accountName,
    vendor_invoice_no: vendorInvoiceNo,
    vendor_name: vendorName,
    vendor_name_short: vendorName === '—' ? 'Payee / Vendor' : vendorName,
    vendor_contact: vendorContact,
    recorded_by: recordedBy,
    recorded_by_short: recordedByName,
    attachment_count: attachmentCount > 0 ? `${attachmentCount} file(s)` : 'None',
    notes: String(expense.notes || '').trim() || '—',
    amount_formatted: formatInrCurrency(expense.amount),
    amount_class: isReversed ? 'reversed' : '',
    amount_in_words: amountToWordsInr(expense.amount),
    printed_at: `${formatDate(now)} ${new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true }).format(now)}`,
  };

  const rendered = renderTemplate(templatePath, placeholders);
  return rendered
    .replace('<!--REVERSED_WATERMARK-->', reversedWatermarkHtml)
    .replace('<!--REVERSAL_BANNER-->', reversalBannerHtml)
    .replace('<!--LEDGER_ROWS-->', ledgerRowsHtml);
};

module.exports = {
  generateBonafideHtml,
  generateTC,
  generateTCHtml,
  generateDuplicateTCHtml,
  generateFeeReceiptHtml,
  generateFeeReceipt,
  generateAdmissionFormHtml,
  generateExpenseLedgerBillHtml,
  getLogoBase64,
  clearDocumentCaches,
  getDocumentCacheStats,
  closePdfBrowser,
  _setPuppeteerLoader,
};

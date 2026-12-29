/**
 * ERP Master Phase 1B.2 — Concurrency-Safe, Crash-Recoverable Multi-Year Migration Tool
 *
 * SAFETY GUARANTEES:
 * - Defaults to --dry-run (zero database writes).
 * - Refuses mutating operations against non-staging DBs unless --allow-non-staging is passed.
 * - Uses RAW MongoDB driver collections so Mongoose defaults NEVER mask missing legacy fields.
 * - NEVER guesses obligationAcademicYear when ownership is ambiguous (HIGH-02).
 * - Uses per-document conditional updateOne guards so concurrent live writes are NEVER overwritten (HIGH-03).
 * - NEVER resets or modifies an existing Fee.version value (HIGH-03).
 * - Streams recovery entries incrementally with fs.fsyncSync BEFORE each mutation (HIGH-03).
 *   If writing the recovery log fails, aborts immediately before mutating MongoDB.
 * - Rollback is strictly conditional on each document still matching expected post-migration state (HIGH-03).
 * - Scopes PAID_SYNC_DRIFT strictly per (obligationAcademicYear, feeCategory) ledger (MEDIUM-02).
 * - --drop-legacy-unique independently validates all preconditions from scratch (MEDIUM-03).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  isValidAcademicYear,
  compareAcademicYears,
  normalizeLegacyAcademicYear,
  inferAcademicYearFromDate,
  getObligationAcademicYear,
} = require('../src/utils/academicYear');

const LOCK_COLLECTION = 'migration_locks';
const LOCK_ID = 'phase1b_multi_year_migration';
const DEFAULT_LOCK_TTL_MS = 30 * 60 * 1000;

/**
 * P1-02: Acquire an exclusive atomic lease in MongoDB so two migration processes
 * can never interleave recovery logs or race on index cutover.
 */
const acquireMigrationLock = async (db, { ownerId = crypto.randomUUID(), mode = 'migration', ttlMs = DEFAULT_LOCK_TTL_MS } = {}) => {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);
  const col = db.collection(LOCK_COLLECTION);

  // Atomically take over an expired lease OR create a new lease document
  try {
    const res = await col.findOneAndUpdate(
      { _id: LOCK_ID, expiresAt: { $lte: now } },
      { $set: { ownerId, mode, pid: process.pid, acquiredAt: now, expiresAt } },
      { returnDocument: 'after' }
    );
    const updatedDoc = res && res.value !== undefined ? res.value : res;
    if (updatedDoc && updatedDoc.ownerId === ownerId) {
      return { ownerId, mode, acquiredAt: now, expiresAt };
    }
  } catch {
    // Fall through to insert check
  }

  try {
    await col.insertOne({ _id: LOCK_ID, ownerId, mode, pid: process.pid, acquiredAt: now, expiresAt });
    return { ownerId, mode, acquiredAt: now, expiresAt };
  } catch (err) {
    if (err && err.code === 11000) {
      const holder = await col.findOne({ _id: LOCK_ID });
      throw new Error(
        `Migration lock '${LOCK_ID}' is currently held by owner=${holder?.ownerId || 'unknown'} pid=${holder?.pid || '?'} mode=${holder?.mode || '?'} until ${holder?.expiresAt || '?'}. Refusing concurrent execution.`
      );
    }
    throw err;
  }
};

const releaseMigrationLock = async (db, lock) => {
  if (!lock || !lock.ownerId) return;
  await db.collection(LOCK_COLLECTION).deleteOne({ _id: LOCK_ID, ownerId: lock.ownerId }).catch(() => {});
};

const isMissingYear = (val) => val === undefined || val === null || String(val).trim() === '';
const isMissingField = (val) => val === undefined || val === null || val === '';

const escapeCsv = (val) => {
  const str = val === undefined || val === null ? '' : String(val);
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

const writeQuarantineFiles = (basePath, quarantined) => {
  if (!basePath) return;
  const jsonPath = basePath.endsWith('.json') ? basePath : `${basePath}.json`;
  const csvPath = basePath.endsWith('.csv')
    ? basePath
    : `${basePath.replace(/\.json$/i, '')}.csv`;

  fs.mkdirSync(path.dirname(path.resolve(jsonPath)), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify(quarantined, null, 2));

  const header = 'category,collection,documentId,reason,details';
  const rows = quarantined.map((q) =>
    [q.category, q.collection, q.documentId, q.reason, JSON.stringify(q.details || {})]
      .map(escapeCsv)
      .join(',')
  );
  fs.writeFileSync(csvPath, [header, ...rows].join('\n'));
};

const reviveObjectIdIfHex = (id) => {
  if (id && typeof id === 'object' && id._bsontype === 'ObjectId') return id;
  if (typeof id === 'string' && /^[a-fA-F0-9]{24}$/.test(id)) {
    const mongoose = require('mongoose');
    return mongoose.Types.ObjectId.createFromHexString(id);
  }
  return id;
};

/**
 * Append a single JSONL recovery record durably (fsync) before returning.
 * Throws immediately if the log cannot be written so no unlogged mutation proceeds.
 */
const appendDurableLogEntry = (backupLogPath, entry, fsImpl = fs) => {
  if (!backupLogPath) return;
  fsImpl.mkdirSync(path.dirname(path.resolve(backupLogPath)), { recursive: true });
  const line = `${JSON.stringify(entry)}\n`;
  const fd = fsImpl.openSync(backupLogPath, 'a');
  try {
    fsImpl.writeSync(fd, line, undefined, 'utf8');
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
};

/**
 * P1-01: Parse JSONL recovery log line-by-line.
 * - Mid-file corruption ALWAYS throws fatally.
 * - Truncated trailing line throws by default with explicit line context;
 *   pass { allowTruncatedTail: true } to recover all preceding valid entries.
 */
const readRecoveryEntries = (backupLogPath, { allowTruncatedTail = false } = {}) => {
  const raw = fs.readFileSync(backupLogPath, 'utf8').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    return JSON.parse(raw);
  }
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  const parsed = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      parsed.push(JSON.parse(lines[i]));
    } catch (err) {
      const isLastLine = i === lines.length - 1;
      if (isLastLine && allowTruncatedTail) {
        console.warn(
          `[readRecoveryEntries] Warning: skipping truncated trailing JSONL line #${i + 1} (${lines[i].length} bytes): ${err.message}`
        );
        break;
      }
      throw new Error(
        isLastLine
          ? `Recovery log truncated on trailing line #${i + 1} (${err.message}). Pass --allow-truncated-tail to recover the ${parsed.length} valid preceding entries.`
          : `Recovery log corrupted on mid-file line #${i + 1} (${err.message}). Manual inspection required.`
      );
    }
  }
  return parsed;
};

const buildUnsetOrExactCondition = (doc, field) => {
  if (!Object.prototype.hasOwnProperty.call(doc, field) || doc[field] === undefined) {
    return { [field]: { $exists: false } };
  }
  if (doc[field] === null) {
    return { [field]: null };
  }
  return { [field]: doc[field] };
};

const buildGuardFilter = (doc, updateFields, extraImmutableFields = []) => {
  const andConditions = [{ _id: doc._id }];
  const checked = new Set();

  for (const field of [...Object.keys(updateFields), ...extraImmutableFields]) {
    if (checked.has(field)) continue;
    checked.add(field);
    andConditions.push(buildUnsetOrExactCondition(doc, field));
  }

  return andConditions.length === 1 ? andConditions[0] : { $and: andConditions };
};

const captureBaselineMetrics = async (db) => {
  const [
    studentCount,
    feeCount,
    paymentCount,
    classFeeCount,
    examCount,
    feeDocs,
    paymentDocs,
    receiptCounter,
  ] = await Promise.all([
    db.collection('students').countDocuments(),
    db.collection('fees').countDocuments(),
    db.collection('payments').countDocuments(),
    db.collection('classfees').countDocuments(),
    db.collection('exams').countDocuments(),
    db.collection('fees').find({}, {
      projection: {
        paidAmount: 1,
        totalAmount: 1,
        dueAmount: 1,
        discountTotal: 1,
        lateFeeTotal: 1,
        overpaidCredit: 1,
      },
    }).toArray(),
    db.collection('payments').find({}, { projection: { amount: 1, status: 1, receiptNo: 1 } }).toArray(),
    db.collection('receiptcounters').findOne({ _id: 'receiptNo' }),
  ]);

  let totalAllPayments = 0;
  let totalSuccessfulPayments = 0;
  let totalReversedPayments = 0;
  let reversedCount = 0;
  let maxReceiptNo = 0;
  for (const p of paymentDocs) {
    const amt = Number(p.amount) || 0;
    totalAllPayments += amt;
    const normStatus = isMissingField(p.status) ? 'successful' : String(p.status).trim().toLowerCase();
    if (normStatus === 'successful') totalSuccessfulPayments += amt;
    if (normStatus === 'reversed') {
      totalReversedPayments += amt;
      reversedCount += 1;
    }
    if (typeof p.receiptNo === 'number' && p.receiptNo > maxReceiptNo) {
      maxReceiptNo = p.receiptNo;
    }
  }

  let totalFeePaid = 0;
  let totalFeeExpected = 0;
  let totalFeeDue = 0;
  let totalDiscount = 0;
  let totalLateFee = 0;
  let totalOverpaidCredit = 0;
  for (const f of feeDocs) {
    totalFeePaid += Number(f.paidAmount) || 0;
    totalFeeExpected += Number(f.totalAmount) || 0;
    totalFeeDue += Number(f.dueAmount) || 0;
    totalDiscount += Number(f.discountTotal) || 0;
    totalLateFee += Number(f.lateFeeTotal) || 0;
    totalOverpaidCredit += Number(f.overpaidCredit) || 0;
  }

  return {
    capturedAt: new Date().toISOString(),
    counts: {
      students: studentCount,
      fees: feeCount,
      payments: paymentCount,
      classfees: classFeeCount,
      exams: examCount,
      reversedPayments: reversedCount,
    },
    totals: {
      allPaymentsAmount: totalAllPayments,
      successfulPaymentsAmount: totalSuccessfulPayments,
      reversedPaymentsAmount: totalReversedPayments,
      feePaidAmount: totalFeePaid,
      feeExpectedAmount: totalFeeExpected,
      feeDueAmount: totalFeeDue,
      feeDiscountTotal: totalDiscount,
      feeLateFeeTotal: totalLateFee,
      feeOverpaidCredit: totalOverpaidCredit,
      maxReceiptNo,
      receiptCounterSeq: Number(receiptCounter?.seq || 0),
    },
  };
};

const verifyDropLegacyPreconditions = async (db) => {
  const failures = [];

  const [feeIndexes, cfIndexes, paymentIndexes, fees, classFees, payments, exams] = await Promise.all([
    db.collection('fees').indexes(),
    db.collection('classfees').indexes(),
    db.collection('payments').indexes(),
    db.collection('fees').find({}).toArray(),
    db.collection('classfees').find({}).toArray(),
    db.collection('payments').find({}).toArray(),
    db.collection('exams').find({}).toArray(),
  ]);

  const hasFeeCompound = feeIndexes.some(
    (i) => i.name === 'unique_fee_student_year_category' && i.unique === true
  );
  const hasCfCompound = cfIndexes.some(
    (i) => i.name === 'unique_classfee_year_pattern' && i.unique === true
  );
  if (!hasFeeCompound) failures.push('Missing unique index fees.unique_fee_student_year_category');
  if (!hasCfCompound) failures.push('Missing unique index classfees.unique_classfee_year_pattern');

  for (const requiredPaymentIndex of [
    'payment_feeId_date',
    'payment_collection_year_cat_status',
    'payment_obligation_year_cat',
    'payment_reversalOf',
  ]) {
    if (!paymentIndexes.some((i) => i.name === requiredPaymentIndex)) {
      failures.push(`Missing supporting index payments.${requiredPaymentIndex}`);
    }
  }

  // Independent data checks (never trust prior command flags)
  const feeKeys = new Set();
  for (const f of fees) {
    if (!isValidAcademicYear(f.academicYear) || !isValidAcademicYear(f.obligationAcademicYear)) {
      failures.push(`Fee ${f._id} lacks canonical YYYY-YYYY academicYear/obligationAcademicYear`);
      continue;
    }
    if (f.academicYear !== f.obligationAcademicYear) {
      failures.push(`Fee ${f._id} has diverged academicYear (${f.academicYear}) vs obligationAcademicYear (${f.obligationAcademicYear})`);
      continue;
    }
    if (!['current_year', 'old_dues'].includes(String(f.feeCategory || '').trim())) {
      failures.push(`Fee ${f._id} has missing or invalid feeCategory`);
      continue;
    }
    const key = `${String(f.studentId)}::${f.academicYear}::${f.feeCategory}`;
    if (feeKeys.has(key)) failures.push(`Duplicate Fee ledger key detected: ${key}`);
    feeKeys.add(key);
  }

  const cfKeys = new Set();
  for (const cf of classFees) {
    if (!isValidAcademicYear(cf.academicYear)) {
      failures.push(`ClassFee ${cf._id} lacks canonical YYYY-YYYY academicYear`);
      continue;
    }
    const key = `${cf.academicYear}::${cf.classPattern}`;
    if (cfKeys.has(key)) failures.push(`Duplicate ClassFee key detected: ${key}`);
    cfKeys.add(key);
  }

  for (const p of payments) {
    if (
      !isValidAcademicYear(p.academicYear) ||
      !isValidAcademicYear(p.obligationAcademicYear) ||
      !isValidAcademicYear(p.collectionAcademicYear)
    ) {
      failures.push(`Payment ${p._id} lacks canonical YYYY-YYYY academic/obligation/collection years`);
    } else if (p.academicYear !== p.obligationAcademicYear) {
      failures.push(`Payment ${p._id} has diverged academicYear (${p.academicYear}) vs obligationAcademicYear (${p.obligationAcademicYear})`);
    }
    if (!['current_year', 'old_dues'].includes(String(p.feeCategory || '').trim())) {
      failures.push(`Payment ${p._id} has missing or invalid feeCategory`);
    }
  }

  // P2-04: Reject legacy short-format exams before Step 5 index cutover
  for (const ex of exams) {
    if (ex.academicYear !== undefined && ex.academicYear !== null && String(ex.academicYear).trim() !== '' && !isValidAcademicYear(ex.academicYear)) {
      failures.push(`Exam ${ex._id} has non-canonical academicYear (${ex.academicYear})`);
    }
  }

  return failures;
};

const runMigration = async (db, options = {}) => {
  const {
    execute = false,
    sessionStartMonth = null,
    classFeeYear = null,
    limit = null,
    buildIndexes = false,
    dropLegacyUnique = false,
    backupLogPath = null,
    reportFilePath = null,
    quarantineFilePath = null,
    failOnConflict = false,
    logWriter = appendDurableLogEntry,
    beforeEachUpdate = null, // optional test hook to simulate concurrent writes/crashes
  } = options;

  const isMutating = Boolean(execute || buildIndexes || dropLegacyUnique);
  const lock = isMutating && !options.skipLock
    ? await acquireMigrationLock(db, { mode: dropLegacyUnique ? 'drop_legacy' : buildIndexes ? 'build_indexes' : 'execute' })
    : null;

  try {
  const mode = execute ? 'execute' : 'dry-run';
  const before = await captureBaselineMetrics(db);

  const quarantined = [];
  const stats = {
    mode,
    modified: { classfees: 0, fees: 0, payments: 0, exams: 0 },
    skippedAlreadyTagged: { classfees: 0, fees: 0, payments: 0, exams: 0 },
    conflicts: 0,
    quarantinedCount: 0,
    indexesCreated: [],
    legacyIndexesReplaced: [],
    limitReached: false,
  };

  let remainingOps = typeof limit === 'number' && limit > 0 ? limit : Infinity;
  const consumeOp = () => {
    if (remainingOps <= 0) {
      stats.limitReached = true;
      return false;
    }
    remainingOps -= 1;
    return true;
  };

  const addQuarantine = (category, collection, documentId, reason, details = {}) => {
    quarantined.push({ category, collection, documentId: String(documentId), reason, details });
  };

  // Load raw collections (zero Mongoose defaults!)
  const [students, classFees, fees, payments, exams] = await Promise.all([
    db.collection('students').find({}).toArray(),
    db.collection('classfees').find({}).toArray(),
    db.collection('fees').find({}).toArray(),
    db.collection('payments').find({}).toArray(),
    db.collection('exams').find({}).toArray(),
  ]);

  const studentById = new Map(students.map((s) => [String(s._id), s]));
  const feesByStudent = new Map();
  for (const f of fees) {
    const sid = String(f.studentId);
    if (!feesByStudent.has(sid)) feesByStudent.set(sid, []);
    feesByStudent.get(sid).push(f);
  }
  const paymentsByStudent = new Map();
  const receiptCounts = new Map();
  for (const p of payments) {
    const sid = String(p.studentId);
    if (!paymentsByStudent.has(sid)) paymentsByStudent.set(sid, []);
    paymentsByStudent.get(sid).push(p);

    if (p.receiptNo === undefined || p.receiptNo === null) {
      addQuarantine('MISSING_RECEIPT_NO', 'payments', p._id, 'Payment lacks receiptNo', { amount: p.amount });
    } else {
      receiptCounts.set(p.receiptNo, (receiptCounts.get(p.receiptNo) || 0) + 1);
    }
  }
  for (const [rNo, cnt] of receiptCounts.entries()) {
    if (cnt > 1) {
      addQuarantine('DUPLICATE_RECEIPT_NO', 'payments', rNo, `receiptNo ${rNo} appears ${cnt} times`);
    }
  }

  // Audit student status values
  for (const s of students) {
    const normStatus = String(s.status || '').trim().toLowerCase();
    if (!['active', 'inactive'].includes(normStatus)) {
      addQuarantine('INVALID_STUDENT_STATUS', 'students', s._id, 'Missing or unrecognized status', {
        rawStatus: s.status ?? null,
      });
    }
  }

  const executeGuardedUpdate = async ({
    collection,
    doc,
    setUpdates,
    extraImmutableFields = [],
  }) => {
    if (typeof beforeEachUpdate === 'function') {
      await beforeEachUpdate({ collection, doc, setUpdates });
    }

    const previous = {};
    for (const k of Object.keys(setUpdates)) {
      previous[k] = Object.prototype.hasOwnProperty.call(doc, k) ? doc[k] : '__UNSET__';
    }
    const expectedAfter = { ...setUpdates };
    const guardFilter = buildGuardFilter(doc, setUpdates, extraImmutableFields);
    const entryId = `${collection}:${String(doc._id)}:${crypto.randomUUID()}`;

    // Durable write-ahead recovery record BEFORE mutating MongoDB
    logWriter(backupLogPath, {
      entryId,
      phase: 'intent',
      collection,
      _id: doc._id,
      previous,
      expectedAfter,
      recordedAt: new Date().toISOString(),
    });

    const res = await db.collection(collection).updateOne(guardFilter, { $set: setUpdates });
    if (!res || res.matchedCount !== 1) {
      logWriter(backupLogPath, {
        entryId,
        phase: 'conflict',
        collection,
        _id: doc._id,
        recordedAt: new Date().toISOString(),
      });
      stats.conflicts += 1;
      addQuarantine(
        'CONCURRENT_MODIFICATION_CONFLICT',
        collection,
        doc._id,
        'Document changed concurrently during migration; skipped without overwriting newer data',
        { fields: Object.keys(setUpdates) }
      );
      if (failOnConflict) {
        throw new Error(`Concurrent modification detected on ${collection}.${doc._id}; aborting migration.`);
      }
      return false;
    }

    logWriter(backupLogPath, {
      entryId,
      phase: 'committed',
      collection,
      _id: doc._id,
      previous,
      expectedAfter,
      committedAt: new Date().toISOString(),
    });
    return true;
  };

  // 1. ClassFee backfill (never guess year without --classfee-year!)
  const classFeeKeyMap = new Map();
  for (const cf of classFees) {
    const rawYear = cf.academicYear;
    let targetYear = null;

    if (!isMissingYear(rawYear)) {
      targetYear = normalizeLegacyAcademicYear(rawYear);
      if (!targetYear) {
        addQuarantine('AMBIGUOUS_CLASSFEE_YEAR', 'classfees', cf._id, 'Malformed academicYear', {
          rawYear,
          classPattern: cf.classPattern,
        });
        continue;
      }
    } else if (classFeeYear && isValidAcademicYear(classFeeYear)) {
      targetYear = classFeeYear;
    } else {
      addQuarantine(
        'AMBIGUOUS_CLASSFEE_YEAR',
        'classfees',
        cf._id,
        'Missing academicYear and --classfee-year not supplied',
        { classPattern: cf.classPattern }
      );
      continue;
    }

    const dupKey = `${targetYear}::${cf.classPattern}`;
    if (classFeeKeyMap.has(dupKey)) {
      addQuarantine('DUPLICATE_CLASSFEE_KEY', 'classfees', cf._id, 'Duplicate (academicYear, classPattern)', {
        dupKey,
      });
      continue;
    }
    classFeeKeyMap.set(dupKey, cf._id);

    if (cf.academicYear === targetYear) {
      stats.skippedAlreadyTagged.classfees += 1;
      continue;
    }

    if (!consumeOp()) continue;
    if (execute) {
      const ok = await executeGuardedUpdate({
        collection: 'classfees',
        doc: cf,
        setUpdates: { academicYear: targetYear },
        extraImmutableFields: ['totalAmount'],
      });
      if (ok) stats.modified.classfees += 1;
    } else {
      stats.modified.classfees += 1;
    }
  }

  // 2. Fee backfill + per-ledger drift/RTE/duplicate checks (MEDIUM-02)
  const feeKeyMap = new Map();
  const feeEffectiveYearMap = new Map();
  for (const f of fees) {
    const sid = String(f.studentId);
    const stu = studentById.get(sid) || null;
    const stuFees = feesByStudent.get(sid) || [];
    const stuPayments = paymentsByStudent.get(sid) || [];
    const stuSuccessPayments = stuPayments.filter(
      (p) => isMissingField(p.status) || String(p.status).trim().toLowerCase() === 'successful'
    );

    // Resolve obligation year deterministically without guessing
    let targetYear = null;
    const existingRawYear = !isMissingYear(f.obligationAcademicYear)
      ? f.obligationAcademicYear
      : f.academicYear;

    if (!isMissingYear(existingRawYear)) {
      targetYear = normalizeLegacyAcademicYear(existingRawYear);
      if (!targetYear) {
        addQuarantine('MISSING_FEE_OBLIGATION_YEAR', 'fees', f._id, 'Invalid academicYear format', {
          rawYear: existingRawYear,
          studentId: sid,
        });
        continue;
      }
    } else if (sessionStartMonth) {
      const earliestPayment = stuSuccessPayments
        .map((p) => new Date(p.date || p.createdAt))
        .filter((d) => !Number.isNaN(d.getTime()))
        .sort((a, b) => a - b)[0];
      const feeCreated = f.createdAt ? new Date(f.createdAt) : null;
      const refDate = earliestPayment || feeCreated;
      if (refDate && !Number.isNaN(refDate.getTime())) {
        targetYear = inferAcademicYearFromDate(refDate, sessionStartMonth);
        // P2-05: Flag late-paying legacy Fees where earliestPayment is >180 days after Fee.createdAt
        if (
          earliestPayment &&
          feeCreated &&
          !Number.isNaN(feeCreated.getTime()) &&
          earliestPayment.getTime() - feeCreated.getTime() > 180 * 24 * 60 * 60 * 1000
        ) {
          addQuarantine(
            'LATE_PAYMENT_YEAR_REVIEW',
            'fees',
            f._id,
            'earliestPayment is >180 days after Fee.createdAt; verify candidate obligation year with Admin',
            {
              studentId: sid,
              candidateYear: targetYear,
              feeCreatedAt: feeCreated.toISOString(),
              earliestPaymentAt: earliestPayment.toISOString(),
            }
          );
        }
      }
    }

    if (!targetYear) {
      addQuarantine(
        'MISSING_FEE_OBLIGATION_YEAR',
        'fees',
        f._id,
        'Missing academicYear and cannot derive safely (pass --session-start-month or map manually)',
        { studentId: sid, totalAmount: f.totalAmount, paidAmount: f.paidAmount }
      );
      continue;
    }

    const targetCategory = !isMissingField(f.feeCategory) ? String(f.feeCategory).trim() : 'current_year';

    // Scope PAID_SYNC_DRIFT strictly to payments matching THIS exact (feeId | obligationYear + feeCategory) ledger
    let hasAmbiguousUnlinkedPayment = false;
    const ledgerPayments = stuSuccessPayments.filter((p) => {
      if (p.feeId) return String(p.feeId) === String(f._id);
      const pCat = !isMissingField(p.feeCategory) ? String(p.feeCategory).trim() : 'current_year';
      const pYear = normalizeLegacyAcademicYear(getObligationAcademicYear(p));
      if (pYear) {
        return pYear === targetYear && pCat === targetCategory;
      }
      if (stuFees.length === 1 && pCat === targetCategory) {
        return true;
      }
      hasAmbiguousUnlinkedPayment = true;
      return false;
    });
    const paidSum = ledgerPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

    if (stu?.isRTE && ((Number(f.totalAmount) || 0) > 0 || paidSum > 0)) {
      addQuarantine('RTE_WITH_PAYMENT', 'fees', f._id, 'RTE student has positive Fee or Payment', {
        studentId: sid,
        totalAmount: f.totalAmount,
        paidSum,
      });
    }

    if (hasAmbiguousUnlinkedPayment) {
      addQuarantine(
        'AMBIGUOUS_LEDGER_PAYMENT_LINK',
        'fees',
        f._id,
        'One or more payments for this multi-ledger student lack feeId and obligationAcademicYear',
        { studentId: sid, targetYear, targetCategory }
      );
    } else if (Math.abs((Number(f.paidAmount) || 0) - paidSum) > 0) {
      addQuarantine('PAID_SYNC_DRIFT', 'fees', f._id, 'Fee.paidAmount differs from SUM(ledger successful Payments)', {
        studentId: sid,
        academicYear: targetYear,
        feeCategory: targetCategory,
        storedPaid: Number(f.paidAmount) || 0,
        paymentSum: paidSum,
        delta: paidSum - (Number(f.paidAmount) || 0),
        paymentIds: ledgerPayments.map((p) => String(p._id)),
      });
    }

    const dupKey = `${sid}::${targetYear}::${targetCategory}`;
    if (feeKeyMap.has(dupKey)) {
      addQuarantine('DUPLICATE_FEE_KEY', 'fees', f._id, 'Duplicate (studentId, academicYear, feeCategory)', {
        dupKey,
      });
      continue;
    }
    feeKeyMap.set(dupKey, f._id);
    feeEffectiveYearMap.set(String(f._id), { academicYear: targetYear, feeCategory: targetCategory });

    const setUpdates = {};
    if (f.academicYear !== targetYear) setUpdates.academicYear = targetYear;
    if (f.obligationAcademicYear !== targetYear) setUpdates.obligationAcademicYear = targetYear;
    if (isMissingField(f.feeCategory)) setUpdates.feeCategory = targetCategory;
    if (f.baseFee === undefined || f.baseFee === null) setUpdates.baseFee = Math.max(0, Number(f.totalAmount) || 0);
    if (f.discountTotal === undefined || f.discountTotal === null) setUpdates.discountTotal = 0;
    if (f.lateFeeTotal === undefined || f.lateFeeTotal === null) setUpdates.lateFeeTotal = 0;
    if (f.overpaidCredit === undefined || f.overpaidCredit === null) {
      setUpdates.overpaidCredit = Math.max(0, (Number(f.paidAmount) || 0) - (Number(f.totalAmount) || 0));
    }
    if (!Array.isArray(f.adjustments)) setUpdates.adjustments = [];
    // HIGH-03: Never overwrite or reset an existing Fee.version!
    if (f.version === undefined || f.version === null) setUpdates.version = 0;

    if (Object.keys(setUpdates).length === 0) {
      stats.skippedAlreadyTagged.fees += 1;
      continue;
    }

    if (!consumeOp()) continue;
    if (execute) {
      const ok = await executeGuardedUpdate({
        collection: 'fees',
        doc: f,
        setUpdates,
        extraImmutableFields: ['version', 'paidAmount', 'dueAmount', 'totalAmount'],
      });
      if (ok) stats.modified.fees += 1;
    } else {
      stats.modified.fees += 1;
    }
  }

  // 3. Payment backfill (HIGH-02: ZERO obligation-year guessing!)
  for (const p of payments) {
    const sid = String(p.studentId);
    const stu = studentById.get(sid) || null;
    const stuFees = feesByStudent.get(sid) || [];

    if (!Number.isInteger(Number(p.amount)) || Number(p.amount) < 1) {
      addQuarantine('FRACTIONAL_LEGACY_PAYMENT', 'payments', p._id, 'Non-integer or sub-rupee legacy payment preserved untouched', {
        amount: p.amount,
      });
    }

    const bd = p.breakdown || {};
    if ((Number(bd.discount) || 0) > 0 || (Number(bd.late) || 0) > 0) {
      addQuarantine(
        'HISTORICAL_DISCOUNT_REVIEW',
        'payments',
        p._id,
        'Legacy payment contains breakdown.discount or breakdown.late; NOT auto-converted into Fee.adjustments[]',
        { discount: bd.discount || 0, late: bd.late || 0 }
      );
    }

    const rawObligationYear = !isMissingYear(p.obligationAcademicYear)
      ? p.obligationAcademicYear
      : p.academicYear;
    const rawCollectionYear = p.collectionAcademicYear;

    let targetObligationYear = !isMissingYear(rawObligationYear)
      ? normalizeLegacyAcademicYear(rawObligationYear)
      : null;
    let targetCollectionYear = !isMissingYear(rawCollectionYear)
      ? normalizeLegacyAcademicYear(rawCollectionYear)
      : null;

    if (!targetCollectionYear && sessionStartMonth) {
      const refDate = p.date || p.createdAt;
      if (refDate) targetCollectionYear = inferAcademicYearFromDate(refDate, sessionStartMonth);
    }

    // P1-03: Only infer missing obligationAcademicYear from a sole Fee ledger when
    // collectionYear >= soleFeeYear and category matches (never back-date a later obligation year!).
    const inferredPayCat = !isMissingField(p.feeCategory) ? String(p.feeCategory).trim() : 'current_year';
    if (!targetObligationYear && p.feeId) {
      const linkedFee = stuFees.find((f) => String(f._id) === String(p.feeId));
      if (linkedFee && feeEffectiveYearMap.has(String(linkedFee._id))) {
        const eff = feeEffectiveYearMap.get(String(linkedFee._id));
        if (!targetCollectionYear || compareAcademicYears(targetCollectionYear, eff.academicYear) >= 0) {
          targetObligationYear = eff.academicYear;
        }
      }
    }
    if (!targetObligationYear && stuFees.length === 1 && feeEffectiveYearMap.has(String(stuFees[0]._id))) {
      const eff = feeEffectiveYearMap.get(String(stuFees[0]._id));
      const yearOrderOk = !targetCollectionYear || compareAcademicYears(targetCollectionYear, eff.academicYear) >= 0;
      const catOk = eff.feeCategory === inferredPayCat;
      if (yearOrderOk && catOk) {
        targetObligationYear = eff.academicYear;
      }
    }

    if (!targetCollectionYear) {
      addQuarantine(
        'AMBIGUOUS_SESSION_DATE',
        'payments',
        p._id,
        'Cannot determine collectionAcademicYear without explicit --session-start-month',
        {
          studentId: sid,
          amount: p.amount,
          receiptNo: p.receiptNo ?? null,
          rawCollectionYear: rawCollectionYear ?? null,
          date: p.date ?? null,
        }
      );
      continue;
    }

    if (!targetObligationYear) {
      addQuarantine(
        'AMBIGUOUS_OBLIGATION_YEAR',
        'payments',
        p._id,
        stuFees.length === 0
          ? 'Payment lacks obligationAcademicYear and student has zero Fee ledgers; never defaults to collectionAcademicYear'
          : 'Payment lacks obligationAcademicYear and student has multiple Fee ledgers; manual reconciliation required',
        {
          studentId: sid,
          amount: p.amount,
          receiptNo: p.receiptNo ?? null,
          mode: p.mode ?? null,
          date: p.date ?? null,
          collectionAcademicYear: targetCollectionYear,
          candidateFeeIds: stuFees.map((f) => String(f._id)),
        }
      );
      continue;
    }

    const targetCategory = !isMissingField(p.feeCategory) ? String(p.feeCategory).trim() : 'current_year';

    // Link feeId deterministically — NEVER fabricate a dummy Fee!
    let targetFeeId = p.feeId || null;
    if (!targetFeeId) {
      const matchingFees = stuFees.filter((f) => {
        const eff = feeEffectiveYearMap.get(String(f._id));
        const fYear = eff?.academicYear || normalizeLegacyAcademicYear(f.obligationAcademicYear || f.academicYear);
        const fCat = eff?.feeCategory || f.feeCategory || 'current_year';
        return fYear === targetObligationYear && fCat === targetCategory;
      });
      if (matchingFees.length === 1) {
        targetFeeId = matchingFees[0]._id;
      } else {
        addQuarantine(
          'ORPHAN_PAYMENT_NO_FEE',
          'payments',
          p._id,
          matchingFees.length === 0
            ? 'No matching Fee ledger exists for historical payment; never creates dummy Fee automatically'
            : 'Multiple matching Fee ledgers found for historical payment; manual mapping required',
          { studentId: sid, amount: p.amount, targetObligationYear, targetCategory }
        );
      }
    }

    const setUpdates = {};
    if (p.academicYear !== targetObligationYear) setUpdates.academicYear = targetObligationYear;
    if (p.obligationAcademicYear !== targetObligationYear) setUpdates.obligationAcademicYear = targetObligationYear;
    if (p.collectionAcademicYear !== targetCollectionYear) setUpdates.collectionAcademicYear = targetCollectionYear;
    if (isMissingField(p.feeCategory)) setUpdates.feeCategory = targetCategory;
    if (isMissingField(p.status)) setUpdates.status = 'successful';
    if (!p.feeId && targetFeeId) setUpdates.feeId = targetFeeId;

    // Populate legacy reconstructed snapshot ONLY if absent (never overwrite existing snapshot!)
    if (!p.snapshot) {
      const fullName = stu ? [stu.name, stu.surname].filter(Boolean).join(' ').trim() : '';
      setUpdates.snapshot = {
        studentMongoId: stu?._id || p.studentId,
        studentCode: stu?.studentId || '',
        studentName: fullName,
        grNo: stu?.generalRegisterNumber || '',
        fatherName: stu?.parent?.fatherName || '',
        className: stu?.academic?.class || '',
        section: stu?.academic?.section || '',
        rollNumber:
          stu?.academic?.rollNumber !== undefined && stu?.academic?.rollNumber !== null
            ? Number(stu.academic.rollNumber)
            : null,
        obligationAcademicYear: targetObligationYear,
        collectionAcademicYear: targetCollectionYear,
        feeCategory: targetCategory,
        receiptNo: p.receiptNo,
        amount: p.amount,
        mode: p.mode,
        paymentDate: p.date || p.createdAt,
        breakdown: p.breakdown || {},
        capturedAt: new Date(),
        isBackfilled: true,
        snapshotSource: 'legacy_reconstructed',
      };
    }

    if (Object.keys(setUpdates).length === 0) {
      stats.skippedAlreadyTagged.payments += 1;
      continue;
    }

    if (!consumeOp()) continue;
    if (execute) {
      const ok = await executeGuardedUpdate({
        collection: 'payments',
        doc: p,
        setUpdates,
        extraImmutableFields: ['amount', 'receiptNo', 'status'],
      });
      if (ok) stats.modified.payments += 1;
    } else {
      stats.modified.payments += 1;
    }
  }

  // 4. Exam academicYear normalization (e.g., "2025-26" -> "2025-2026")
  for (const ex of exams) {
    if (isMissingYear(ex.academicYear)) {
      stats.skippedAlreadyTagged.exams += 1;
      continue;
    }
    const normalized = normalizeLegacyAcademicYear(ex.academicYear);
    if (!normalized) {
      addQuarantine('AMBIGUOUS_EXAM_YEAR', 'exams', ex._id, 'Invalid Exam academicYear', {
        rawYear: ex.academicYear,
      });
      continue;
    }
    if (ex.academicYear === normalized) {
      stats.skippedAlreadyTagged.exams += 1;
      continue;
    }
    if (!consumeOp()) continue;
    if (execute) {
      const ok = await executeGuardedUpdate({
        collection: 'exams',
        doc: ex,
        setUpdates: { academicYear: normalized },
      });
      if (ok) stats.modified.exams += 1;
    } else {
      stats.modified.exams += 1;
    }
  }

  // 5. Optional Step 4: Build new compound unique + supporting indexes (keeps legacy unique indexes!)
  if (buildIndexes) {
    // P2-03: Refuse to build compound unique indexes on a truncated --limit run!
    if (stats.limitReached) {
      throw new Error(
        'Refusing to build compound unique indexes after a --limit truncated run. Complete a full scan first.'
      );
    }
    const blockingIssues = quarantined.filter((q) =>
      [
        'DUPLICATE_FEE_KEY',
        'DUPLICATE_CLASSFEE_KEY',
        'MISSING_FEE_OBLIGATION_YEAR',
        'AMBIGUOUS_CLASSFEE_YEAR',
        'AMBIGUOUS_OBLIGATION_YEAR',
        'AMBIGUOUS_SESSION_DATE',
        'CONCURRENT_MODIFICATION_CONFLICT',
      ].includes(q.category)
    );
    if (blockingIssues.length > 0) {
      throw new Error(
        `Refusing to build compound unique indexes while ${blockingIssues.length} blocking duplicate/untagged/ambiguous issues exist.`
      );
    }

    const specs = [
      {
        col: 'fees',
        keys: { studentId: 1, academicYear: 1, feeCategory: 1 },
        opts: { unique: true, name: 'unique_fee_student_year_category' },
      },
      {
        col: 'fees',
        keys: { academicYear: 1, feeCategory: 1, status: 1 },
        opts: { name: 'fee_year_category_status' },
      },
      {
        col: 'classfees',
        keys: { academicYear: 1, classPattern: 1 },
        opts: { unique: true, name: 'unique_classfee_year_pattern' },
      },
      {
        col: 'payments',
        keys: { feeId: 1, date: -1 },
        opts: { name: 'payment_feeId_date' },
      },
      {
        col: 'payments',
        keys: { collectionAcademicYear: 1, feeCategory: 1, status: 1, date: -1 },
        opts: { name: 'payment_collection_year_cat_status' },
      },
      {
        col: 'payments',
        keys: { obligationAcademicYear: 1, feeCategory: 1, status: 1 },
        opts: { name: 'payment_obligation_year_cat' },
      },
      {
        col: 'payments',
        keys: { reversalOf: 1 },
        opts: { sparse: true, name: 'payment_reversalOf' },
      },
    ];

    for (const s of specs) {
      await db.collection(s.col).createIndex(s.keys, s.opts);
      stats.indexesCreated.push(`${s.col}.${s.opts.name}`);
    }
  }

  // 6. Optional Step 5: Independently enforce ALL preconditions before dropping legacy unique indexes (MEDIUM-03)
  if (dropLegacyUnique) {
    const failures = await verifyDropLegacyPreconditions(db);
    if (failures.length > 0) {
      throw new Error(
        `Refusing to drop legacy unique indexes; ${failures.length} precondition(s) failed: ${failures.join('; ')}`
      );
    }

    const feeIndexes = await db.collection('fees').indexes();
    const cfIndexes = await db.collection('classfees').indexes();

    const legacyFeeUnique = feeIndexes.find(
      (i) => i.unique === true && i.key && i.key.studentId === 1 && Object.keys(i.key).length === 1
    );
    if (legacyFeeUnique) {
      await db.collection('fees').dropIndex(legacyFeeUnique.name);
      await db.collection('fees').createIndex({ studentId: 1 }, { name: 'studentId_1' });
      stats.legacyIndexesReplaced.push(`fees.${legacyFeeUnique.name} -> non-unique studentId_1`);
    }

    const legacyCfUnique = cfIndexes.find(
      (i) => i.unique === true && i.key && i.key.classPattern === 1 && Object.keys(i.key).length === 1
    );
    if (legacyCfUnique) {
      await db.collection('classfees').dropIndex(legacyCfUnique.name);
      await db.collection('classfees').createIndex({ classPattern: 1 }, { name: 'classPattern_1' });
      stats.legacyIndexesReplaced.push(`classfees.${legacyCfUnique.name} -> non-unique classPattern_1`);
    }
  }

  const after = await captureBaselineMetrics(db);
  const deltas = {
    students: after.counts.students - before.counts.students,
    fees: after.counts.fees - before.counts.fees,
    payments: after.counts.payments - before.counts.payments,
    classfees: after.counts.classfees - before.counts.classfees,
    allPaymentsAmount: after.totals.allPaymentsAmount - before.totals.allPaymentsAmount,
    successfulPaymentsAmount: after.totals.successfulPaymentsAmount - before.totals.successfulPaymentsAmount,
    reversedPaymentsAmount: after.totals.reversedPaymentsAmount - before.totals.reversedPaymentsAmount,
    feePaidAmount: after.totals.feePaidAmount - before.totals.feePaidAmount,
    feeDiscountTotal: after.totals.feeDiscountTotal - before.totals.feeDiscountTotal,
    feeLateFeeTotal: after.totals.feeLateFeeTotal - before.totals.feeLateFeeTotal,
    feeOverpaidCredit: after.totals.feeOverpaidCredit - before.totals.feeOverpaidCredit,
    maxReceiptNo: after.totals.maxReceiptNo - before.totals.maxReceiptNo,
    receiptCounterSeq: after.totals.receiptCounterSeq - before.totals.receiptCounterSeq,
  };

  stats.quarantinedCount = quarantined.length;
  const report = {
    dbName: db.databaseName,
    stats,
    before,
    after,
    deltas,
    quarantinedSummary: quarantined.reduce((acc, q) => {
      acc[q.category] = (acc[q.category] || 0) + 1;
      return acc;
    }, {}),
    quarantined,
  };

  if (quarantineFilePath) writeQuarantineFiles(quarantineFilePath, quarantined);
  if (reportFilePath) {
    fs.mkdirSync(path.dirname(path.resolve(reportFilePath)), { recursive: true });
    fs.writeFileSync(reportFilePath, JSON.stringify(report, null, 2));
  }

  return report;
  } finally {
    await releaseMigrationLock(db, lock);
  }
};

/**
 * Conditionally roll back migration writes from an incremental JSONL recovery log.
 * Refuses to overwrite any document that changed after the migration wrote it (HIGH-03).
 * P1-01: supports { allowTruncatedTail: true }.
 * P1-02: acquires exclusive migration lock.
 * P3-02: reports alreadyRolledBack separately from skippedPostMigrationModified.
 */
const rollbackFromLog = async (db, backupLogPath, { allowTruncatedTail = false, skipLock = false } = {}) => {
  const lock = skipLock ? null : await acquireMigrationLock(db, { mode: 'rollback' });
  try {
  const rawEntries = readRecoveryEntries(backupLogPath, { allowTruncatedTail });

  // Deduplicate JSONL intent/committed/conflict entries by entryId
  const candidates = [];
  const conflictIds = new Set();
  const seenCommitted = new Set();
  const hasPhases = rawEntries.some((e) => e && e.phase);

  if (hasPhases) {
    for (const e of rawEntries) {
      if (e.phase === 'conflict') conflictIds.add(e.entryId);
      if (e.phase === 'committed') seenCommitted.add(e.entryId);
    }
    const pushed = new Set();
    for (const e of rawEntries) {
      if (conflictIds.has(e.entryId)) continue;
      if (e.phase === 'committed' || (e.phase === 'intent' && !seenCommitted.has(e.entryId))) {
        if (!pushed.has(e.entryId)) {
          pushed.add(e.entryId);
          candidates.push(e);
        }
      }
    }
  } else {
    candidates.push(...rawEntries);
  }

  let restored = 0;
  let alreadyRolledBack = 0;
  let skippedPostMigrationModified = 0;
  const skipped = [];

  for (let i = candidates.length - 1; i >= 0; i--) {
    const entry = candidates[i];
    const id = reviveObjectIdIfHex(entry._id);
    const $set = {};
    const $unset = {};

    for (const [k, v] of Object.entries(entry.previous || {})) {
      if (v === '__UNSET__') $unset[k] = '';
      else $set[k] = v;
    }

    const update = {};
    if (Object.keys($set).length > 0) update.$set = $set;
    if (Object.keys($unset).length > 0) update.$unset = $unset;
    if (Object.keys(update).length === 0) continue;

    // Build strict post-migration guard so legitimate post-migration updates are NEVER overwritten
    const filterAnd = [{ _id: id }];
    if (entry.expectedAfter && typeof entry.expectedAfter === 'object') {
      for (const [k, v] of Object.entries(entry.expectedAfter)) {
        if (k === 'snapshot' && v && typeof v === 'object') {
          filterAnd.push({ 'snapshot.snapshotSource': v.snapshotSource || 'legacy_reconstructed' });
          filterAnd.push({ 'snapshot.isBackfilled': true });
          if (v.obligationAcademicYear !== undefined) {
            filterAnd.push({ 'snapshot.obligationAcademicYear': v.obligationAcademicYear });
          }
          if (v.collectionAcademicYear !== undefined) {
            filterAnd.push({ 'snapshot.collectionAcademicYear': v.collectionAcademicYear });
          }
        } else if (k === 'adjustments' && Array.isArray(v)) {
          filterAnd.push({ adjustments: { $size: v.length } });
        } else if (k === 'feeId' && v !== null && v !== undefined) {
          filterAnd.push({ [k]: reviveObjectIdIfHex(v) });
        } else {
          filterAnd.push({ [k]: v });
        }
      }
    }

    const filter = filterAnd.length === 1 ? filterAnd[0] : { $and: filterAnd };
    const res = await db.collection(entry.collection).updateOne(filter, update);
    if (res.matchedCount === 1) {
      restored += 1;
    } else {
      // P3-02: Distinguish already-rolled-back docs from post-migration-modified docs
      const current = await db.collection(entry.collection).findOne({ _id: id });
      const matchesPrevious = Boolean(current) && Object.entries(entry.previous || {}).every(([k, v]) => {
        if (v === '__UNSET__') return !Object.prototype.hasOwnProperty.call(current, k) || current[k] === undefined;
        return String(current[k]) === String(v);
      });
      if (matchesPrevious) {
        alreadyRolledBack += 1;
      } else {
        skippedPostMigrationModified += 1;
        skipped.push({ collection: entry.collection, _id: String(entry._id), reason: 'Document modified after migration' });
      }
    }
  }

  return {
    restored,
    alreadyRolledBack,
    skippedPostMigrationModified,
    skipped,
    totalEntries: candidates.length,
  };
  } finally {
    await releaseMigrationLock(db, lock);
  }
};

const parseCliArgs = (argv) => {
  const opts = {
    execute: argv.includes('--execute'),
    buildIndexes: argv.includes('--build-indexes'),
    dropLegacyUnique: argv.includes('--drop-legacy-unique'),
    allowNonStaging: argv.includes('--allow-non-staging'),
    allowTruncatedTail: argv.includes('--allow-truncated-tail'),
    failOnConflict: argv.includes('--fail-on-conflict'),
    sessionStartMonth: null,
    classFeeYear: null,
    limit: null,
    backupLogPath: null,
    reportFilePath: null,
    quarantineFilePath: null,
    rollbackFrom: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--session-start-month') opts.sessionStartMonth = Number(argv[++i]);
    else if (a === '--classfee-year') opts.classFeeYear = argv[++i];
    else if (a === '--limit') opts.limit = Number(argv[++i]);
    else if (a === '--backup-log') opts.backupLogPath = argv[++i];
    else if (a === '--report-file') opts.reportFilePath = argv[++i];
    else if (a === '--quarantine-file') opts.quarantineFilePath = argv[++i];
    else if (a === '--rollback-from') opts.rollbackFrom = argv[++i];
  }
  return opts;
};

if (require.main === module) {
  require('dotenv').config();
  const mongoose = require('mongoose');
  const connectDatabase = require('../config/db');

  (async () => {
    const opts = parseCliArgs(process.argv.slice(2));
    await connectDatabase();
    const db = mongoose.connection.db;
    const isMutating = opts.execute || opts.buildIndexes || opts.dropLegacyUnique || Boolean(opts.rollbackFrom);

    if (isMutating && !/dev|staging/i.test(db.databaseName) && !opts.allowNonStaging) {
      throw new Error(
        `SAFETY ABORT: refusing to mutate non-staging database "${db.databaseName}" without --allow-non-staging`
      );
    }

    if (opts.rollbackFrom) {
      const rb = await rollbackFromLog(db, opts.rollbackFrom, { allowTruncatedTail: opts.allowTruncatedTail });
      console.log('ROLLBACK RESULT:', JSON.stringify(rb, null, 2));
      await mongoose.disconnect();
      return;
    }

    const report = await runMigration(db, opts);
    console.log(JSON.stringify(report, null, 2));
    await mongoose.disconnect();
  })().catch((err) => {
    console.error('[migratePhase1BMultiYear] ERROR:', err.message);
    process.exit(1);
  });
}

module.exports = {
  captureBaselineMetrics,
  verifyDropLegacyPreconditions,
  acquireMigrationLock,
  releaseMigrationLock,
  appendDurableLogEntry,
  readRecoveryEntries,
  runMigration,
  rollbackFromLog,
};

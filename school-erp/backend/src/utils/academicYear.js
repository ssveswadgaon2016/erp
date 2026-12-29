const CANONICAL_YEAR_REGEX = /^(\d{4})-(\d{4})$/;
const SHORT_YEAR_REGEX = /^(\d{4})-(\d{2})$/;

const createHttpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

/**
 * Validate canonical academic-year format: YYYY-YYYY where endYear === startYear + 1.
 */
const isValidAcademicYear = (value) => {
  const match = String(value || '').trim().match(CANONICAL_YEAR_REGEX);
  if (!match) return false;
  const startYear = Number(match[1]);
  const endYear = Number(match[2]);
  return Number.isInteger(startYear) && Number.isInteger(endYear) && endYear === startYear + 1;
};

/**
 * Compare two canonical YYYY-YYYY academic years.
 * Returns -1 if a < b, 0 if equal, 1 if a > b, or null if either is invalid.
 */
const compareAcademicYears = (a, b) => {
  if (!isValidAcademicYear(a) || !isValidAcademicYear(b)) return null;
  const startA = Number(String(a).trim().slice(0, 4));
  const startB = Number(String(b).trim().slice(0, 4));
  if (startA < startB) return -1;
  if (startA > startB) return 1;
  return 0;
};

/**
 * Assert canonical YYYY-YYYY academic year and return trimmed string, else throw 400.
 */
const assertCanonicalAcademicYear = (value, fieldName = 'academicYear') => {
  if (typeof value !== 'string' || !value.trim()) {
    throw createHttpError(400, `${fieldName} must use canonical YYYY-YYYY format (e.g., 2025-2026).`);
  }
  const trimmed = value.trim();
  if (!isValidAcademicYear(trimmed)) {
    throw createHttpError(400, `${fieldName} must use canonical YYYY-YYYY format (e.g., 2025-2026).`);
  }
  return trimmed;
};

/**
 * Convert legacy short format (e.g., "2025-26") to canonical "2025-2026".
 * Returns null for ambiguous, malformed, or mismatched ranges.
 */
const normalizeLegacyAcademicYear = (value) => {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;

  if (isValidAcademicYear(trimmed)) {
    return trimmed;
  }

  const shortMatch = trimmed.match(SHORT_YEAR_REGEX);
  if (!shortMatch) return null;

  const startYear = Number(shortMatch[1]);
  const shortEnd = Number(shortMatch[2]);
  const expectedShortEnd = (startYear + 1) % 100;
  if (shortEnd !== expectedShortEnd) return null;

  return `${startYear}-${startYear + 1}`;
};

/**
 * Map a concrete timestamp to a YYYY-YYYY session using an explicit sessionStartMonth (1..12).
 * Refuses to silently guess when sessionStartMonth is missing or invalid.
 */
const inferAcademicYearFromDate = (dateValue, sessionStartMonth) => {
  const startMonth = Number(sessionStartMonth);
  if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12) {
    throw new Error('Explicit sessionStartMonth (integer 1-12) is required to infer academic year from date.');
  }

  const date = dateValue instanceof Date ? dateValue : new Date(dateValue);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1; // 1..12

  const startYear = month >= startMonth ? year : year - 1;
  return `${startYear}-${startYear + 1}`;
};

const getObligationAcademicYear = (record) => {
  if (!record) return '';
  const explicit = record.obligationAcademicYear ? String(record.obligationAcademicYear).trim() : '';
  if (explicit) return explicit;
  return record.academicYear ? String(record.academicYear).trim() : '';
};

const getCollectionAcademicYear = (record) => {
  if (!record) return '';
  const explicit = record.collectionAcademicYear ? String(record.collectionAcademicYear).trim() : '';
  if (explicit) return explicit;
  return record.academicYear ? String(record.academicYear).trim() : '';
};

const UNTAGGED_ACADEMIC_YEAR_FILTER = {
  $or: [
    { academicYear: { $exists: false } },
    { academicYear: null },
    { academicYear: '' },
  ],
};

module.exports = {
  CANONICAL_YEAR_REGEX,
  isValidAcademicYear,
  compareAcademicYears,
  assertCanonicalAcademicYear,
  normalizeLegacyAcademicYear,
  inferAcademicYearFromDate,
  getObligationAcademicYear,
  getCollectionAcademicYear,
  UNTAGGED_ACADEMIC_YEAR_FILTER,
};

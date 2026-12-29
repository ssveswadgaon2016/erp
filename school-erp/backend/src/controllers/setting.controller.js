const SchoolSetting = require('../models/SchoolSetting');
const Fee = require('../models/Fee');
const Payment = require('../models/Payment');
const ClassFee = require('../models/ClassFee');
const { Exam } = require('../models/Exam');
const { sendSuccess, sendError } = require('../services/academic.service');
const { isValidAcademicYear } = require('../utils/academicYear');

const DEFAULT_SETTINGS = {
  schoolName: 'Delhi Public School',
  email: 'admin@dps.edu.in',
  phone: '011-23456789',
  address: '123 Education Road, New Delhi, India',
  principal: 'Dr. Sharma',
  session: '2025-2026',
};

const isCanonicalFieldMissingOrInvalid = (value) => !isValidAcademicYear(value);

const findUnresolvedYearIssues = async () => {
  const blocked = [];

  const [fees, payments, classFees, exams] = await Promise.all([
    Fee.find({}).select('academicYear obligationAcademicYear feeCategory').lean(),
    Payment.find({}).select('academicYear obligationAcademicYear collectionAcademicYear feeCategory').lean(),
    ClassFee.find({}).select('academicYear').lean(),
    Exam.find({}).select('academicYear').lean(),
  ]);

  const badFee = fees.some(
    (f) =>
      isCanonicalFieldMissingOrInvalid(f.academicYear) ||
      isCanonicalFieldMissingOrInvalid(f.obligationAcademicYear) ||
      !['current_year', 'old_dues'].includes(String(f.feeCategory || '').trim().toLowerCase())
  );
  if (badFee) blocked.push('fees');

  const badPayment = payments.some(
    (p) =>
      isCanonicalFieldMissingOrInvalid(p.academicYear) ||
      isCanonicalFieldMissingOrInvalid(p.obligationAcademicYear) ||
      isCanonicalFieldMissingOrInvalid(p.collectionAcademicYear) ||
      !['current_year', 'old_dues'].includes(String(p.feeCategory || '').trim().toLowerCase())
  );
  if (badPayment) blocked.push('payments');

  const badClassFee = classFees.some((cf) => isCanonicalFieldMissingOrInvalid(cf.academicYear));
  if (badClassFee) blocked.push('class fees');

  const badExam = exams.some(
    (ex) => ex.academicYear !== undefined && ex.academicYear !== null && String(ex.academicYear).trim() !== '' && isCanonicalFieldMissingOrInvalid(ex.academicYear)
  );
  if (badExam) blocked.push('exams');

  return blocked;
};

const getSchoolSettings = async (req, res) => {
  try {
    let settings = await SchoolSetting.findOne().lean();

    if (!settings) {
      settings = await SchoolSetting.create(DEFAULT_SETTINGS);
      settings = settings.toObject();
    }

    return sendSuccess(res, 200, 'School settings fetched', settings);
  } catch (error) {
    return sendError(res, error);
  }
};

const updateSchoolSettings = async (req, res) => {
  try {
    const updates = {};
    const fields = ['schoolName', 'email', 'phone', 'address', 'principal', 'session'];

    fields.forEach((field) => {
      if (req.body[field] !== undefined) {
        updates[field] = String(req.body[field]).trim();
      }
    });

    if (updates.session !== undefined && !isValidAcademicYear(updates.session)) {
      const error = new Error('Academic session must use YYYY-YYYY format (e.g., 2025-2026).');
      error.statusCode = 400;
      throw error;
    }

    updates.updatedBy = req.user._id;

    const existing = await SchoolSetting.findOne();

    if (existing && updates.session !== undefined && updates.session !== existing.session) {
      const blocked = await findUnresolvedYearIssues();
      if (blocked.length > 0) {
        const error = new Error(
          `Cannot change academic session from ${existing.session} to ${updates.session} while untagged or legacy-format records remain (${blocked.join(', ')}). Complete the Phase 1B academic-year backfill first.`
        );
        error.statusCode = 409;
        throw error;
      }
    }

    let saved;
    if (!existing) {
      saved = await SchoolSetting.create({
        ...DEFAULT_SETTINGS,
        ...updates,
      });
    } else {
      Object.assign(existing, updates);
      saved = await existing.save();
    }

    return sendSuccess(res, 200, 'School settings updated', saved);
  } catch (error) {
    return sendError(res, error);
  }
};

module.exports = {
  getSchoolSettings,
  updateSchoolSettings,
};

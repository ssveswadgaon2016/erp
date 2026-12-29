const crypto = require('crypto');
const mongoose = require('mongoose');
const Student = require('../models/Student').Student;
const Fee = require('../models/Fee');
const Payment = require('../models/Payment');
const { DocumentRecord, DOCUMENT_TYPES, DOCUMENT_STATUSES } = require('../models/DocumentRecord');
const { TCDuplicateRequest } = require('../models/TCDuplicateRequest');
const TCPrintLog = require('../models/TCPrintLog');

const {
  generateBonafideHtml,
  generateTC,
  generateTCHtml,
  generateDuplicateTCHtml,
  generateFeeReceipt,
  generateFeeReceiptHtml,
  generateAdmissionFormHtml,
} = require('../services/documentService');

const isValidObjectId = (value) => mongoose.Types.ObjectId.isValid(value);

const ALLOWED_UPLOAD_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

const hasValidMagicBytes = (buffer, mimeType) => {
  if (!buffer || buffer.length < 4) return false;
  if (mimeType === 'application/pdf') {
    return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (mimeType === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
};

const validateUploadedDataUrl = (rawDataUrl, { maxBytes, declaredMime = '' } = {}) => {
  const value = String(rawDataUrl || '');
  const match = value.match(/^data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    const error = new Error('Invalid document file format; expected a base64 data URL.');
    error.statusCode = 400;
    throw error;
  }

  const parsedMime = match[1].trim().toLowerCase();
  if (!ALLOWED_UPLOAD_MIME_TYPES.has(parsedMime)) {
    const error = new Error('Only PDF, JPG, PNG, and WebP files are allowed.');
    error.statusCode = 400;
    throw error;
  }

  if (declaredMime) {
    const normalizedDeclared = String(declaredMime).trim().toLowerCase();
    const canonicalParsed = parsedMime === 'image/jpg' ? 'image/jpeg' : parsedMime;
    const canonicalDeclared = normalizedDeclared === 'image/jpg' ? 'image/jpeg' : normalizedDeclared;
    if (canonicalDeclared && canonicalDeclared !== 'application/octet-stream' && canonicalDeclared !== canonicalParsed) {
      const error = new Error('Declared file MIME type does not match uploaded file data.');
      error.statusCode = 400;
      throw error;
    }
  }

  const compactBase64 = match[2].replace(/\s+/g, '');
  const decoded = Buffer.from(compactBase64, 'base64');
  if (decoded.length === 0) {
    const error = new Error('Uploaded file is empty.');
    error.statusCode = 400;
    throw error;
  }

  if (maxBytes && decoded.length > maxBytes) {
    const error = new Error(`File size must not exceed ${Math.round(maxBytes / (1024 * 1024))}MB.`);
    error.statusCode = 413;
    throw error;
  }

  if (!hasValidMagicBytes(decoded, parsedMime)) {
    const error = new Error('Uploaded file content does not match declared file type.');
    error.statusCode = 400;
    throw error;
  }

  return {
    mimeType: parsedMime === 'image/jpg' ? 'image/jpeg' : parsedMime,
    byteSize: decoded.length,
    dataUrl: `data:${parsedMime};base64,${compactBase64}`,
  };
};

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const findStudent = async (identifier) => {
  if (isValidObjectId(identifier)) {
    const byId = await Student.findById(identifier).select('-passportPhoto').lean();
    if (byId) return byId;
  }

  return Student.findOne({ studentId: identifier }).select('-passportPhoto').lean();
};

const sendPdfResponse = (res, pdfBuffer, filename) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.status(200).send(pdfBuffer);
};

const sendSuccess = (res, statusCode, message, data) => {
  return res.status(statusCode).json({ success: true, message, data });
};

const sendError = (res, error) => {
  const statusCode = error.statusCode || 500;
  console.error(`[sendError] ${statusCode} — ${error.message}`, statusCode >= 500 ? error.stack : '');
  return res.status(statusCode).json({
    success: false,
    message: error.message || 'Internal Server Error',
    stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    data: null,
  });
};

const noDataHtml = (title, message) => `
<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; padding: 60px 32px; font-family: Arial, sans-serif; background: #f8fafc; color: #1f2937; text-align: center; }
    .card { max-width: 480px; margin: 0 auto; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 40px 32px; }
    h1 { font-size: 22px; margin-bottom: 12px; color: #dc2626; }
    p { font-size: 14px; color: #4b5563; line-height: 1.6; }
    .btn { margin-top: 24px; display: inline-block; padding: 10px 28px; background: #1e293b; color: #fff; border: none; border-radius: 8px; font-size: 14px; cursor: pointer; }
    .btn:hover { background: #334155; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <button class="btn" onclick="window.close()">Close Window</button>
  </div>
</body>
</html>
`;

const makeVerificationCode = (tcNumber) => {
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `SVES-${tcNumber}-${rand}`;
};

const getClientIp = (req) =>
  req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
  req.socket?.remoteAddress ||
  '';

/* ============================================================
   DOCUMENT RECORDS
   ============================================================ */

const getDocumentRecords = async (req, res) => {
  try {
    const pipeline = [
      { $sort: { createdAt: -1 } },
    ];

    if (req.query.studentId && isValidObjectId(req.query.studentId)) {
      pipeline.unshift({
        $match: { studentId: new mongoose.Types.ObjectId(req.query.studentId) },
      });
    }

    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined;
    if (hasPagination) {
      const page = Math.max(Number.parseInt(req.query.page || '1', 10) || 1, 1);
      const limit = Math.min(Math.max(Number.parseInt(req.query.limit || '50', 10) || 50, 1), 500);
      pipeline.push({ $skip: (page - 1) * limit }, { $limit: limit });
    }

    pipeline.push(
      {
        $lookup: {
          from: 'students',
          localField: 'studentId',
          foreignField: '_id',
          as: 'studentDoc',
          pipeline: [{ $project: { name: 1, studentId: 1 } }],
        },
      },
      {
        $project: {
          _id: 1,
          name: 1,
          type: 1,
          status: 1,
          fileName: 1,
          fileMimeType: 1,
          fileSize: 1,
          date: '$createdAt',
          studentId: 1,
          student: { $ifNull: [{ $arrayElemAt: ['$studentDoc.name', 0] }, '-'] },
          hasFile: { $ne: [{ $ifNull: ['$fileData', ''] }, ''] },
        },
      }
    );

    const formatted = await DocumentRecord.aggregate(pipeline);
    return sendSuccess(res, 200, 'Document records fetched', formatted);
  } catch (error) {
    return sendError(res, error);
  }
};

const getDocumentFile = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      const error = new Error('Invalid document id');
      error.statusCode = 400;
      throw error;
    }

    const record = await DocumentRecord.findById(id)
      .select('name type fileName fileMimeType fileSize fileData')
      .lean();

    if (!record) {
      const error = new Error('Document record not found');
      error.statusCode = 404;
      throw error;
    }

    if (!record.fileData) {
      const error = new Error('No file attached to this document record');
      error.statusCode = 404;
      throw error;
    }

    return sendSuccess(res, 200, 'Document file fetched', record);
  } catch (error) {
    return sendError(res, error);
  }
};

const createDocumentRecord = async (req, res) => {
  try {
    const {
      studentId,
      name,
      type = 'Other',
      status = 'Uploaded',
      fileName = '',
      fileMimeType = '',
      fileSize = 0,
      fileData = '',
    } = req.body;

    if (!studentId || !name) {
      const error = new Error('studentId and name are required');
      error.statusCode = 400;
      throw error;
    }

    if (!fileData) {
      const error = new Error('Document file is required');
      error.statusCode = 400;
      throw error;
    }

    const validatedUpload = validateUploadedDataUrl(fileData, {
      maxBytes: 3 * 1024 * 1024,
      declaredMime: fileMimeType,
    });

    if (!isValidObjectId(studentId)) {
      const error = new Error('Invalid studentId');
      error.statusCode = 400;
      throw error;
    }

    if (!DOCUMENT_TYPES.includes(type)) {
      const error = new Error(`type must be one of: ${DOCUMENT_TYPES.join(', ')}`);
      error.statusCode = 400;
      throw error;
    }

    if (!DOCUMENT_STATUSES.includes(status)) {
      const error = new Error(`status must be one of: ${DOCUMENT_STATUSES.join(', ')}`);
      error.statusCode = 400;
      throw error;
    }

    const student = await Student.findById(studentId).select('_id name').lean();
    if (!student) {
      const error = new Error('Student not found');
      error.statusCode = 404;
      throw error;
    }

    const record = await DocumentRecord.create({
      studentId,
      name: String(name).trim(),
      type,
      status,
      fileName: String(fileName || '').trim(),
      fileMimeType: validatedUpload.mimeType,
      fileSize: validatedUpload.byteSize,
      fileData: validatedUpload.dataUrl,
      uploadedBy: req.user._id,
    });

    return sendSuccess(res, 201, 'Document record created', {
      _id: record._id,
      name: record.name,
      student: student.name || '-',
      studentId: student._id,
      type: record.type,
      date: record.createdAt,
      status: record.status,
      fileName: record.fileName,
      fileMimeType: record.fileMimeType,
      fileSize: record.fileSize,
      hasFile: Boolean(record.fileData),
    });
  } catch (error) {
    return sendError(res, error);
  }
};

const deleteDocumentRecord = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      const error = new Error('Invalid document id');
      error.statusCode = 400;
      throw error;
    }

    const record = await DocumentRecord.findByIdAndDelete(id)
      .select('-fileData')
      .lean();

    if (!record) {
      const error = new Error('Document record not found');
      error.statusCode = 404;
      throw error;
    }

    return sendSuccess(res, 200, 'Document record deleted', record);
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   BONAFIDE
   ============================================================ */

const getActiveSessionSafe = async () => {
  try {
    const SchoolSetting = require('../models/SchoolSetting');
    if (SchoolSetting && typeof SchoolSetting.findOne === 'function') {
      if (SchoolSetting.base && SchoolSetting.db && SchoolSetting.db.readyState !== 1) return '';
      const doc = await SchoolSetting.findOne().select('session').lean();
      return String(doc?.session || '').trim();
    }
  } catch {
    // Fall back cleanly in tests or when unconfigured
  }
  return '';
};

const getBonafide = async (req, res) => {
  try {
    const { studentId } = req.params;

    const [student, activeAcademicYear] = await Promise.all([
      findStudent(studentId),
      getActiveSessionSafe(),
    ]);
    if (!student) {
      return res.status(200).send(noDataHtml('Student Not Found', 'The selected student could not be found in the system.'));
    }

    const html = await generateBonafideHtml(student, { activeAcademicYear });

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(html);
  } catch (error) {
    return res.status(200).send(noDataHtml('Error', `An error occurred while generating the bonafide: ${error.message}`));
  }
};

/* ============================================================
   TC — STATUS CHECK (SINGLE & BULK)
   ============================================================ */

const getTCStatus = async (req, res) => {
  try {
    const { studentId } = req.params;

    const student = await findStudent(studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found', data: null });
    }

    const printCount = student.tcCertificate?.downloadCount || 0;
    const firstPrintedAt = student.tcCertificate?.firstDownloadedAt || null;

    const [pendingDuplicates, totalDuplicates] = await Promise.all([
      TCDuplicateRequest.countDocuments({
        studentId: student._id,
        status: 'approved',
        consumed: false,
      }),
      TCDuplicateRequest.countDocuments({
        studentId: student._id,
      }),
    ]);

    return sendSuccess(res, 200, 'TC status fetched', {
      studentId: student._id,
      studentCode: student.studentId,
      studentName: student.name,
      printCount,
      firstPrintedAt,
      canPrintOriginal: printCount === 0,
      pendingDuplicates,
      totalDuplicates,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

const getBulkTCStatuses = async (req, res) => {
  try {
    const studentFilter = {};

    if (req.query.studentIds) {
      const ids = String(req.query.studentIds)
        .split(',')
        .map((id) => id.trim())
        .filter(isValidObjectId);

      if (ids.length > 0) {
        studentFilter._id = { $in: ids };
      }
    }

    const students = await Student.find(studentFilter)
      .select('_id studentId name tcCertificate.downloadCount tcCertificate.firstDownloadedAt')
      .lean();

    const studentObjectIds = students.map((s) => s._id);

    const requestAgg = studentObjectIds.length > 0
      ? await TCDuplicateRequest.aggregate([
          { $match: { studentId: { $in: studentObjectIds } } },
          {
            $group: {
              _id: '$studentId',
              totalDuplicates: { $sum: 1 },
              pendingDuplicates: {
                $sum: {
                  $cond: [
                    { $and: [{ $eq: ['$status', 'approved'] }, { $eq: ['$consumed', false] }] },
                    1,
                    0,
                  ],
                },
              },
            },
          },
        ])
      : [];

    const dupMap = new Map(
      requestAgg.map((entry) => [
        String(entry._id),
        {
          totalDuplicates: entry.totalDuplicates || 0,
          pendingDuplicates: entry.pendingDuplicates || 0,
        },
      ])
    );

    const statuses = {};
    for (const student of students) {
      const printCount = student.tcCertificate?.downloadCount || 0;
      const dupStats = dupMap.get(String(student._id)) || {
        totalDuplicates: 0,
        pendingDuplicates: 0,
      };

      statuses[student.studentId] = {
        studentId: student._id,
        studentCode: student.studentId,
        studentName: student.name,
        printCount,
        firstPrintedAt: student.tcCertificate?.firstDownloadedAt || null,
        canPrintOriginal: printCount === 0,
        pendingDuplicates: dupStats.pendingDuplicates,
        totalDuplicates: dupStats.totalDuplicates,
      };
    }

    return sendSuccess(res, 200, 'Bulk TC statuses fetched', statuses);
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   TC — ORIGINAL HTML (for print window — one-time enforced)
   ============================================================ */

const getTCHtml = async (req, res) => {
  try {
    const { studentId } = req.params;

    const student = await findStudent(studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found', data: null });
    }

    if ((student.tcCertificate?.downloadCount || 0) > 0) {
      const error = new Error('Original Transfer Certificate has already been printed. Please request a Duplicate TC.');
      error.statusCode = 409;
      throw error;
    }

    const manualTcNumber = req.query.tc_number;
    if (!manualTcNumber) {
      const error = new Error('TC Number is required.');
      error.statusCode = 400;
      throw error;
    }
    const tcNumber = manualTcNumber;
    const verificationCode = makeVerificationCode(tcNumber);

    const html = generateTCHtml(student, {
      ...req.query,
      tc_number: tcNumber,
      verification_code: verificationCode,
    });

    const now = new Date();
    const claimed = await Student.findOneAndUpdate(
      {
        _id: student._id,
        $or: [
          { 'tcCertificate.downloadCount': 0 },
          { 'tcCertificate.downloadCount': { $exists: false } },
          { 'tcCertificate.downloadCount': null },
        ],
      },
      {
        $inc: { 'tcCertificate.downloadCount': 1 },
        $set: {
          'tcCertificate.tcNumber': tcNumber,
          'tcCertificate.firstDownloadedAt': now,
          'tcCertificate.lastDownloadedAt': now,
          'tcCertificate.lastDownloadedBy': req.user._id,
        },
      },
      { new: true }
    );

    if (!claimed) {
      const error = new Error('Original Transfer Certificate has already been printed. Please request a Duplicate TC.');
      error.statusCode = 409;
      throw error;
    }

    await TCPrintLog.create({
      studentId: student._id,
      printedBy: req.user._id,
      printType: 'original',
      tcNumber,
      ipAddress: getClientIp(req),
      userAgent: req.headers['user-agent'] || '',
    });

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('X-TC-Number', tcNumber);
    return res.status(200).send(html);
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   TC — LEGACY PDF (one-time enforced)
   ============================================================ */

const getTC = async (req, res) => {
  try {
    const { studentId } = req.params;

    const student = await findStudent(studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found', data: null });
    }

    if ((student.tcCertificate?.downloadCount || 0) > 0) {
      const error = new Error('Original Transfer Certificate has already been printed. Please request a Duplicate TC.');
      error.statusCode = 409;
      throw error;
    }

    const pdfBuffer = await generateTC(student);
    const now = new Date();

    const claimed = await Student.findOneAndUpdate(
      {
        _id: student._id,
        $or: [
          { 'tcCertificate.downloadCount': 0 },
          { 'tcCertificate.downloadCount': { $exists: false } },
          { 'tcCertificate.downloadCount': null },
        ],
      },
      {
        $inc: { 'tcCertificate.downloadCount': 1 },
        $set: {
          'tcCertificate.firstDownloadedAt': now,
          'tcCertificate.lastDownloadedAt': now,
          'tcCertificate.lastDownloadedBy': req.user._id,
        },
      },
      { new: true }
    );

    if (!claimed) {
      const error = new Error('Original Transfer Certificate has already been printed. Please request a Duplicate TC.');
      error.statusCode = 409;
      throw error;
    }

    return sendPdfResponse(res, pdfBuffer, `transfer-certificate-${student.studentId}.pdf`);
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   TC — DUPLICATE HTML (for print window)
   ============================================================ */

const getDuplicateTCHtml = async (req, res) => {
  try {
    const { studentId } = req.params;
    const { requestId } = req.query;

    const student = await findStudent(studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found', data: null });
    }

    if (!requestId || !isValidObjectId(requestId)) {
      const error = new Error('Valid requestId is required');
      error.statusCode = 400;
      throw error;
    }

    const request = await TCDuplicateRequest.findOne({
      _id: requestId,
      studentId: student._id,
      status: 'approved',
      consumed: false,
    });

    if (!request) {
      const error = new Error('No approved duplicate TC request found for this student.');
      error.statusCode = 404;
      throw error;
    }

    const manualTcNumber = req.query.tc_number;
    if (!manualTcNumber) {
      const error = new Error('TC Number is required.');
      error.statusCode = 400;
      throw error;
    }

    const html = generateDuplicateTCHtml(student, request, {
      ...req.query,
      duplicate_tc_number: manualTcNumber,
      verification_code: makeVerificationCode(manualTcNumber),
    });

    const consumedAt = new Date();
    const consumedRequest = await TCDuplicateRequest.findOneAndUpdate(
      {
        _id: request._id,
        studentId: student._id,
        status: 'approved',
        consumed: false,
      },
      {
        $set: {
          duplicateTcNumber: manualTcNumber,
          consumed: true,
          consumedAt,
        },
      },
      { new: true }
    );

    if (!consumedRequest) {
      const error = new Error('Duplicate TC request has already been consumed.');
      error.statusCode = 409;
      throw error;
    }

    await TCPrintLog.create({
      studentId: student._id,
      printedBy: req.user._id,
      printType: 'duplicate',
      tcNumber: consumedRequest.duplicateTcNumber,
      duplicateRequestId: consumedRequest._id,
      ipAddress: getClientIp(req),
      userAgent: req.headers['user-agent'] || '',
    });

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    return res.status(200).send(html);
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   TC — DUPLICATE REQUESTS
   ============================================================ */

const createDuplicateTCRequest = async (req, res) => {
  try {
    const { studentId } = req.params;
    const { reason, documentData, documentName, documentMimeType, documentSize } = req.body;

    const student = await findStudent(studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found', data: null });
    }

    if ((student.tcCertificate?.downloadCount || 0) === 0) {
      const error = new Error('Original TC has not been printed yet. Print the original TC first.');
      error.statusCode = 400;
      throw error;
    }

    if (!reason || !String(reason).trim()) {
      const error = new Error('Reason for duplicate TC is required.');
      error.statusCode = 400;
      throw error;
    }

    if (!documentData) {
      const error = new Error('A supporting document is required for duplicate TC requests.');
      error.statusCode = 400;
      throw error;
    }

    const validatedUpload = validateUploadedDataUrl(documentData, {
      maxBytes: 5 * 1024 * 1024,
      declaredMime: documentMimeType,
    });

    const request = await TCDuplicateRequest.create({
      studentId: student._id,
      requestedBy: req.user._id,
      reason: String(reason).trim(),
      status: 'approved',
      reviewedBy: req.user._id,
      reviewedAt: new Date(),
      documentData: validatedUpload.dataUrl,
      documentName: documentName || '',
      documentMimeType: validatedUpload.mimeType,
      documentSize: validatedUpload.byteSize,
      ipAddress: getClientIp(req),
      userAgent: req.headers['user-agent'] || '',
    });

    return sendSuccess(res, 201, 'Duplicate TC request created and approved', {
      id: request._id,
      studentId: student._id,
      studentName: student.name || '-',
      studentCode: student.studentId || '-',
      requestedById: req.user._id,
      requestedByName: req.user.name || '-',
      status: request.status,
      reason: request.reason,
      adminComment: request.adminComment,
      consumed: request.consumed,
      createdAt: request.createdAt,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

const getDuplicateTCRequests = async (req, res) => {
  try {
    const { studentId, status } = req.query;

    const match = {};
    if (studentId && isValidObjectId(studentId)) {
      match.studentId = new mongoose.Types.ObjectId(studentId);
    }
    if (status) {
      match.status = status;
    }

    const formatted = await TCDuplicateRequest.aggregate([
      { $match: match },
      { $sort: { createdAt: -1 } },
      {
        $lookup: {
          from: 'students',
          localField: 'studentId',
          foreignField: '_id',
          as: 'studentDoc',
          pipeline: [{ $project: { name: 1, studentId: 1 } }],
        },
      },
      {
        $lookup: {
          from: 'users',
          localField: 'requestedBy',
          foreignField: '_id',
          as: 'reqUserDoc',
          pipeline: [{ $project: { name: 1 } }],
        },
      },
      {
        $lookup: {
          from: 'users',
          localField: 'reviewedBy',
          foreignField: '_id',
          as: 'revUserDoc',
          pipeline: [{ $project: { name: 1 } }],
        },
      },
      {
        $project: {
          _id: 0,
          id: '$_id',
          studentId: '$studentId',
          studentName: { $ifNull: [{ $arrayElemAt: ['$studentDoc.name', 0] }, '-'] },
          studentCode: { $ifNull: [{ $arrayElemAt: ['$studentDoc.studentId', 0] }, '-'] },
          requestedById: '$requestedBy',
          requestedByName: { $ifNull: [{ $arrayElemAt: ['$reqUserDoc.name', 0] }, '-'] },
          reviewedByName: { $ifNull: [{ $arrayElemAt: ['$revUserDoc.name', 0] }, ''] },
          status: 1,
          reason: 1,
          adminComment: 1,
          consumed: 1,
          reviewedAt: 1,
          createdAt: 1,
          hasDocument: { $ne: [{ $ifNull: ['$documentData', ''] }, ''] },
          documentName: 1,
          duplicateTcNumber: 1,
        },
      },
    ]);

    return sendSuccess(res, 200, 'Duplicate TC requests fetched', formatted);
  } catch (error) {
    return sendError(res, error);
  }
};

const reviewDuplicateTCRequest = async (req, res) => {
  try {
    const { id } = req.params;
    const { action, adminComment = '' } = req.body;

    if (!['approved', 'rejected'].includes(action)) {
      const error = new Error('action must be "approved" or "rejected"');
      error.statusCode = 400;
      throw error;
    }

    if (!isValidObjectId(id)) {
      const error = new Error('Invalid request ID');
      error.statusCode = 400;
      throw error;
    }

    const request = await TCDuplicateRequest.findById(id);
    if (!request) {
      const error = new Error('Request not found');
      error.statusCode = 404;
      throw error;
    }

    if (request.status !== 'pending') {
      const error = new Error(`Request is already ${request.status}`);
      error.statusCode = 400;
      throw error;
    }

    request.status = action;
    request.adminComment = String(adminComment).trim();
    request.reviewedBy = req.user._id;
    request.reviewedAt = new Date();
    await request.save();

    const populated = await TCDuplicateRequest.findById(request._id)
      .select('-documentData')
      .populate('studentId', 'name studentId')
      .populate('requestedBy', 'name')
      .populate('reviewedBy', 'name')
      .lean();

    return sendSuccess(res, 200, `Request ${action}`, {
      id: populated._id,
      studentId: populated.studentId?._id,
      studentName: populated.studentId?.name || '-',
      studentCode: populated.studentId?.studentId || '-',
      requestedByName: populated.requestedBy?.name || '-',
      reviewedByName: populated.reviewedBy?.name || '',
      status: populated.status,
      reason: populated.reason,
      adminComment: populated.adminComment,
      consumed: populated.consumed,
      reviewedAt: populated.reviewedAt,
      createdAt: populated.createdAt,
    });
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   TC — PRINT LOGS
   ============================================================ */

const getTCPrintLogs = async (req, res) => {
  try {
    const { studentId } = req.query;

    const filter = {};
    if (studentId && isValidObjectId(studentId)) filter.studentId = studentId;

    const logs = await TCPrintLog.find(filter)
      .populate('studentId', 'name studentId')
      .populate('printedBy', 'name email')
      .sort({ printedAt: -1 })
      .lean();

    const formatted = logs.map((log) => ({
      id: log._id,
      studentId: log.studentId?._id,
      studentName: log.studentId?.name || '-',
      studentCode: log.studentId?.studentId || '-',
      printedByName: log.printedBy?.name || '-',
      printType: log.printType,
      tcNumber: log.tcNumber,
      ipAddress: log.ipAddress,
      printedAt: log.printedAt,
    }));

    return sendSuccess(res, 200, 'Print logs fetched', formatted);
  } catch (error) {
    return sendError(res, error);
  }
};

/* ============================================================
   FEE RECEIPT
   ============================================================ */

const findFeeAndPayment = async (studentObjectId, paymentId) => {
  const payment = paymentId
    ? await Payment.findOne({ _id: paymentId, studentId: studentObjectId }).lean()
    : await Payment.findOne({ studentId: studentObjectId }).sort({ date: -1, createdAt: -1 }).lean();

  if (!payment) {
    return { fee: null, payment: null };
  }

  // Always resolve the exact Fee ledger referenced by payment.feeId in multi-year mode;
  // fall back to studentId solely for pre-Phase-1B legacy payments lacking feeId.
  const feeSelect = '_id studentId academicYear obligationAcademicYear feeCategory totalAmount paidAmount dueAmount overpaidCredit status';
  const fee = payment.feeId
    ? await Fee.findById(payment.feeId).select(feeSelect).lean()
    : await Fee.findOne({ studentId: studentObjectId }).select(feeSelect).lean();

  return { fee, payment };
};

const getFeeReceipt = async (req, res) => {
  try {
    const { studentId } = req.params;
    const { paymentId } = req.query;

    const student = await findStudent(studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found', data: null });
    }

    const { fee, payment } = await findFeeAndPayment(student._id, paymentId);

    if (!fee) {
      return res.status(404).json({ success: false, message: 'Fee record not found', data: null });
    }

    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment not found', data: null });
    }

    const pdfBuffer = await generateFeeReceipt(student, payment, fee);
    return sendPdfResponse(res, pdfBuffer, `fee-receipt-${student.studentId}.pdf`);
  } catch (error) {
    console.error('[getFeeReceipt] Receipt generation error:', error);
    return sendError(res, error);
  }
};

const getFeeReceiptHtml = async (req, res) => {
  try {
    const { studentId } = req.params;
    const { paymentId } = req.query;

    const student = await findStudent(studentId);
    if (!student) {
      return res.status(200).send(noDataHtml('Student Not Found', 'The selected student could not be found in the system.'));
    }

    const { fee, payment } = await findFeeAndPayment(student._id, paymentId);

    if (!fee) {
      return res.status(200).send(noDataHtml('No Fee Record', `No fee structure has been created for ${student.name || 'this student'} yet. Please set up fees first.`));
    }

    if (!payment) {
      return res.status(200).send(noDataHtml('No Payment Found', `No payments have been recorded for ${student.name || 'this student'} yet. Please record a payment first.`));
    }

    const html = generateFeeReceiptHtml(student, payment, fee);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(html);
  } catch (error) {
    console.error('[getFeeReceiptHtml] Receipt HTML generation error:', error);
    return res.status(200).send(noDataHtml('Error', `An error occurred while generating the receipt: ${error.message}`));
  }
};

const getAdmissionFormHtml = async (req, res) => {
  try {
    const { studentId } = req.params;
    const student = await findStudent(studentId);
    if (!student) {
      return res.status(200).send(noDataHtml('Student Not Found', 'The selected student could not be found in the system.'));
    }

    const html = generateAdmissionFormHtml(student);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(html);
  } catch (error) {
    return res.status(200).send(noDataHtml('Error', `An error occurred while generating the admission form: ${error.message}`));
  }
};

module.exports = {
  getDocumentRecords,
  getDocumentFile,
  createDocumentRecord,
  deleteDocumentRecord,
  getBonafide,
  getTC,
  getTCStatus,
  getBulkTCStatuses,
  getTCHtml,
  getDuplicateTCHtml,
  createDuplicateTCRequest,
  getDuplicateTCRequests,
  reviewDuplicateTCRequest,
  getTCPrintLogs,
  getFeeReceipt,
  getFeeReceiptHtml,
  getAdmissionFormHtml,
};

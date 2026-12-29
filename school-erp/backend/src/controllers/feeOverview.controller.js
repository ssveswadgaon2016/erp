const { sendSuccess, sendError } = require('../services/fee.service');
const {
  calculateSchoolFeeSnapshot,
  getPaymentReceiptsAndAnalytics,
} = require('../services/feeCalculation.service');

const getPendingFeesOverview = async (req, res) => {
  try {
    const academicYear = req.query.academicYear ? String(req.query.academicYear).trim() : null;
    const snapshot = await calculateSchoolFeeSnapshot({
      academicYear,
      status: 'active',
      includePaymentHistory: false,
    });

    const studentWiseDetails = snapshot.records.map((rec) => ({
      id: rec.studentMongoId,
      studentId: rec.studentId,
      name: rec.name,
      className: rec.className,
      section: rec.section,
      rollNumber: rec.rollNumber,
      baseFee: rec.baseFee,
      discountTotal: rec.discountTotal,
      lateFeeTotal: rec.lateFeeTotal,
      totalFee: rec.expectedFee,
      collectedFee: rec.paidAmount,
      pendingFee: rec.pendingAmount,
      overpaidAmount: rec.overpaidAmount,
      status: rec.status,
      feeSource: rec.feeSource,
      matchedPattern: rec.matchedPattern,
      hasFeeDocument: rec.hasFeeDocument,
      isRTE: rec.isRTE,
      customFee: rec.customFee,
      customFeeReason: rec.customFeeReason,
      adjustments: rec.adjustments,
      storedFeeDrift: rec.storedFeeDrift,
    }));

    return sendSuccess(res, 200, 'Pending fees overview fetched successfully', {
      academicYear: snapshot.academicYear,
      schoolTotals: snapshot.schoolTotals,
      classWiseTotals: snapshot.classWiseTotals,
      studentWiseDetails,
    });
  } catch (error) {
    console.error('Error fetching pending fees overview:', error);
    return sendError(res, error);
  }
};

const getReceiptsAndAnalytics = async (req, res) => {
  try {
    const data = await getPaymentReceiptsAndAnalytics({
      academicYear: req.query.academicYear || null,
      feeCategory: req.query.feeCategory || null,
      studentStatus: req.query.studentStatus || 'all',
      period: req.query.period || 'all',
      from: req.query.from || null,
      to: req.query.to || null,
      yearAxis: req.query.yearAxis || 'collection',
      includeReversed: req.query.includeReversed === 'true',
    });

    return sendSuccess(res, 200, 'Fee receipts and analytics fetched successfully', data);
  } catch (error) {
    console.error('Error fetching receipts and analytics:', error);
    return sendError(res, error);
  }
};

module.exports = {
  getPendingFeesOverview,
  getReceiptsAndAnalytics,
};

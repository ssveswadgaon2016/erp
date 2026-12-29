const express = require('express');

const {
  createFeeStructure,
  getAllFees,
  getStudentFees,
  getDefaulters,
  getFeeImpactPreview,
} = require('../controllers/fee.controller');
const {
  getPendingFeesOverview,
  getReceiptsAndAnalytics,
} = require('../controllers/feeOverview.controller');
const { verifyToken, allowRoles } = require('../middleware/auth.middleware');

const router = express.Router();

router.use(verifyToken);

router.get('/', allowRoles('admin', 'clerk'), getAllFees);
router.post('/', allowRoles('admin'), createFeeStructure);
router.get('/defaulters', allowRoles('admin', 'clerk'), getDefaulters);
router.get('/pending-overview', allowRoles('admin', 'clerk'), getPendingFeesOverview);
router.get('/receipts', allowRoles('admin', 'clerk'), getReceiptsAndAnalytics);
router.get('/analytics', allowRoles('admin', 'clerk'), getReceiptsAndAnalytics);
router.post('/impact-preview', allowRoles('admin'), getFeeImpactPreview);
router.get('/:studentId', allowRoles('admin', 'clerk'), getStudentFees);

module.exports = router;

const express = require('express');
const {
  listOldFees,
  searchStudentsForOldFees,
  assignOldFee,
  adjustOldFee,
  collectOldFee,
  getOldFeesReportSummary,
} = require('../controllers/oldFees.controller');
const { verifyToken, allowRoles } = require('../middleware/auth.middleware');

const router = express.Router();

router.use(verifyToken);

// Admin & Clerk read/report/collect access
router.get('/', allowRoles('admin', 'clerk'), listOldFees);
router.get('/students', allowRoles('admin', 'clerk'), searchStudentsForOldFees);
router.get('/reports/summary', allowRoles('admin', 'clerk'), getOldFeesReportSummary);
router.post('/:feeId/collect', allowRoles('admin', 'clerk'), collectOldFee);

// Admin-only assignment & adjustment
router.post('/assign', allowRoles('admin'), assignOldFee);
router.patch('/:feeId', allowRoles('admin'), adjustOldFee);

module.exports = router;

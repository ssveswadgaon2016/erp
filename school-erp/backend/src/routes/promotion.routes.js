const express = require('express');
const {
  getPromotionCandidates,
  previewPromotions,
  commitPromotions,
  getPromotionHistory,
  correctPromotionEntry,
} = require('../controllers/promotion.controller');
const { verifyToken, allowRoles } = require('../middleware/auth.middleware');

const router = express.Router();

router.use(verifyToken);

// All promotion and academic-year transition actions are Admin-only
router.get('/candidates', allowRoles('admin'), getPromotionCandidates);
router.post('/preview', allowRoles('admin'), previewPromotions);
router.post('/commit', allowRoles('admin'), commitPromotions);
router.get('/history', allowRoles('admin'), getPromotionHistory);
router.post('/:batchId/entries/:studentId/correct', allowRoles('admin'), correctPromotionEntry);

module.exports = router;

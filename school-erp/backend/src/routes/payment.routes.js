const express = require('express');

const { recordPayment, reversePayment } = require('../controllers/fee.controller');
const { verifyToken, allowRoles } = require('../middleware/auth.middleware');

const router = express.Router();

router.use(verifyToken);

router.post('/', allowRoles('admin', 'clerk'), recordPayment);
router.post('/:id/reverse', allowRoles('admin'), reversePayment);

module.exports = router;

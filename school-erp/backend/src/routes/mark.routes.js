const express = require('express');

const {
  getMarks,
  saveMarks,
  getStudentMarks,
  getClassResultSheet,
  unlockSubmission,
} = require('../controllers/mark.controller');
const { verifyToken, allowRoles } = require('../middleware/auth.middleware');

const router = express.Router();

router.use(verifyToken);

router.get('/', allowRoles('admin', 'teacher'), getMarks);
router.post('/bulk', allowRoles('admin', 'teacher'), saveMarks);
router.put('/unlock', allowRoles('admin', 'teacher'), unlockSubmission);

// Using verifyToken + allowRoles to ensure only authorized staff roles can access student marks
router.get('/student/:studentId/exam/:examName', allowRoles('admin', 'clerk', 'teacher'), getStudentMarks);

// Class Result Sheet for Admins/Clerks (Module 7)
router.get('/class-sheet', allowRoles('admin', 'clerk'), getClassResultSheet);

module.exports = router;

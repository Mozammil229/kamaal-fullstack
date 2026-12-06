const express = require('express');
const router = express.Router();
const crashReportController = require('../controllers/crashReportController');
const { authenticateUser } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

// ZD-BE-06 (2026-12-06): per-user cap on crash-report submissions
// (a crash-looping app cannot flood the collection).
const crashReportLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 60, message: 'Too many crash reports. Please try again later.' });

// POST /api/crash-reports — app one-tap crash report send.
// Username is taken ONLY from the verified JWT (never the request body).
router.post('/crash-reports', authenticateUser, crashReportLimit, crashReportController.submitCrashReport);

module.exports = router;

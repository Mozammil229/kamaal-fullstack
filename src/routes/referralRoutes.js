// ============================================================================
// PHASE D — Referral routes. Mounted at /api/referral (see src/app.js).
// Both endpoints require the user JWT (authenticateUser); identity always
// comes from the VERIFIED token, never from client-supplied fields.
// ============================================================================
const express = require('express');
const router = express.Router();
const { authenticateUser } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');
const { applyReferral, myReferrals, referralMe, resolveCode } = require('../controllers/referralController');

// v91 (BugHunter backend F27): referral-apply was unthrottled — code
// guessing in a loop. 5 attempts/min per user.
const applyRateLimit = rateLimit({ windowMs: 60 * 1000, max: 5, message: 'Too many referral attempts. Try again in a minute.' });
// R2: code->username resolve is a lookup oracle; keep it tight too.
const resolveRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many lookups. Try again in a minute.' });

router.post('/apply', authenticateUser, applyRateLimit, applyReferral);
router.get('/my', authenticateUser, myReferrals);
// R1 (2026-12-05): PWA Refer & Earn analytics + share link.
router.get('/me', authenticateUser, referralMe);
// R2 (2026-12-05): QR/code transfer receiver lookup (username only).
router.get('/resolve', authenticateUser, resolveRateLimit, resolveCode);

module.exports = router;

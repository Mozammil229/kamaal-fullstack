const express = require('express');
const router = express.Router();
const tiktokController = require('../controllers/tiktokController');
const { authenticateUser } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

// TikTok Analyzer (Mode A) — official oEmbed proxy (2026-12-02).
// JWT-authenticated + per-user rate limited (findings §6.1): 30/min/user
// is generous for honest lookups (5-min server cache absorbs repeats)
// and stops proxy-abuse loops against an endpoint with no published
// upstream rate limit. The shared limiter keys on req.user.username
// (set by authenticateUser, which runs first) and always sends
// Retry-After on 429.
const tiktokRateLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: 'Too many lookups — try again in a moment.'
});

router.get('/tiktok/profile', authenticateUser, tiktokRateLimit, tiktokController.getProfile);
router.get('/tiktok/video', authenticateUser, tiktokRateLimit, tiktokController.getVideo);
// Video analyzer (stats + quality, free — credits nahi kat-te): wahi
// login gate + 30/min rate limit jo oEmbed routes par hai.
router.get('/tiktok/analyze', authenticateUser, tiktokRateLimit, tiktokController.analyzeVideo);

module.exports = router;

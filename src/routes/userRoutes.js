const express = require('express');
const router = express.Router();
const userProfileController = require('../controllers/userProfileController');
const { authenticateUser } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

// BYOK (Bring Your Own Gemini Key) endpoints were removed on 2026-10-21
// (Backend Safai package): the app no longer ships a BYOK surface, so
// POST/DELETE /user/gemini-key and GET /user/gemini-key/status are gone,
// along with their controller (userKeyController.js, deleted).
// The User.customGeminiKey schema field is deliberately left in place —
// harmless in already-stored documents.
//
// PROFILE ARCHITECTURE (2026-12-02): this router now carries the
// user-facing profile endpoints (mounted at /api in app.js). Identity
// always comes from the verified JWT; every query is own-data scoped.
const profileRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many profile updates. Try again in a minute.' });

router.patch('/me/profile', authenticateUser, profileRateLimit, userProfileController.updateMyProfile);
router.get('/my/transactions', authenticateUser, userProfileController.getMyTransactions);
router.get('/my/devices', authenticateUser, userProfileController.getMyDevices);

module.exports = router;

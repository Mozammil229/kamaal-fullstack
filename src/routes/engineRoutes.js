const express = require('express');
const router = express.Router();
const engineController = require('../controllers/engineController');
const { authenticateUser } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

// PROFILE ARCHITECTURE (2026-12-02): the patch-engine decryption key is
// served only to JWT-authenticated users. 30/min/user is generous for
// honest clients (one fetch per session) and stops key-scraping loops.
const engineKeyRateLimit = rateLimit({ windowMs: 60 * 1000, max: 30, message: 'Too many engine key requests. Try again in a minute.' });

router.get('/engine/key', authenticateUser, engineKeyRateLimit, engineController.getEngineKey);

module.exports = router;

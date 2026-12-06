const express = require('express');
const router = express.Router();
const onlineToolController = require('../controllers/onlineToolController');
const { authenticateUser } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

// ZD-BE-06 (2026-12-06): per-user cap on token issuance (the endpoint
// is credits-gated too; this bounds minting abuse per account).
const onlineToolLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 60, message: 'Too many requests. Please try again later.' });

// POST /api/online-tool/token — auth + credits gate, issues a 5-min single-use token.
router.post('/online-tool/token', authenticateUser, onlineToolLimit, onlineToolController.issueToken);

module.exports = router;

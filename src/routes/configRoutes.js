const express = require('express');
const router = express.Router();
const configController = require('../controllers/configController');
const { rateLimit } = require('../middleware/rateLimit');

// ZD-BE-06 (2026-12-06): light per-IP limit on the public config reads
// (generous — app boot + health probes stay far below this).
const configReadLimit = rateLimit({ windowMs: 60 * 1000, max: 300, message: 'Too many requests. Please slow down.' });

router.get(['/app/config', '/app-config', '/app/status'], configReadLimit, configController.getAppConfig);
router.get('/app/version', configReadLimit, configController.getAppVersion);
router.get('/health', configReadLimit, configController.getHealth);
router.get('/geo', configReadLimit, configController.getGeo);

module.exports = router;

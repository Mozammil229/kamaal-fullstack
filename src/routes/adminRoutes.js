const express = require('express');
const router = express.Router();
const adminController = require('../controllers/adminController');
const crashReportController = require('../controllers/crashReportController');
const { requireAdminAuth } = require('../middleware/auth');
const { cronOnlyAuth } = require('../middleware/cronAuth');
const { rateLimit } = require('../middleware/rateLimit');

// v91 (BugHunter backend F27): the admin login was unthrottled — password
// guessing in a loop against the single owner password. 4A (M-P1-04): 5/min per IP.
const adminLoginRateLimit = rateLimit({ windowMs: 60 * 1000, max: 5, message: 'Too many admin login attempts. Try again in a minute.' });
// SECURITY (2026-12-10): per-username bound on top of per-IP — the
// single owner account must stay bounded even from many IPs. 10/min
// (looser than user login's 5) so the owner is not locked out by a
// couple of typos during an attack; the 400ms failure delay stays.
const adminLoginUserRateLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    keyFn: (req) => {
        const id = String(req.body?.username || '').trim().toLowerCase();
        return id ? `admin-login-user:${id}` : null;
    },
    message: 'Too many admin login attempts. Try again in a minute.'
});

router.post('/login', adminLoginRateLimit, adminLoginUserRateLimit, adminController.adminLogin);
// 4D: admin logout is admin-authenticated (was unprotected before) and
// clears the `kamaal_admin` cookie (see adminController.adminLogout).
router.post('/logout', requireAdminAuth, adminController.adminLogout);

// SCREENSHOT RETENTION (2026-12-04): daily Vercel Cron sweep that
// permanently deletes payment-screenshot image bytes older than
// 2 days (proof records stay). Cron-secret auth ONLY (never cookie
// admin auth — this is a state-changing GET; see middleware/cronAuth.js
// + donutRoutes 4E F-03). Registered BEFORE the admin-auth wall below
// because Vercel Cron carries no admin JWT. Lazy purge on the
// list/fetch/submit paths covers the gap if the cron never fires.
router.get('/payments/purge-screenshots', cronOnlyAuth, adminController.purgePaymentScreenshots);

// Protected Admin Endpoints
router.use(requireAdminAuth);
router.get('/telemetry', adminController.getTelemetry);
// P3 #80 AI cost dashboard (admin-only, requireAdminAuth upar laga hai).
router.get('/ai-cost', async (req, res) => {
    try {
        const aiUsage = require('../services/aiUsageService');
        res.json({ success: true, ...(await aiUsage.costDashboardToday()) });
    } catch (e) {
        res.status(500).json({ success: false, error: 'Cost dashboard failed.' });
    }
});
router.get('/users', adminController.getUsers);
router.post('/user/update', adminController.updateUser);
// ADMIN SET PASSWORD (2026-12-06): panel sets a user's new password
// (merged list row id + source); revokes all of the user's sessions.
router.post('/users/:id/set-password', adminController.setUserPassword);
router.get('/transactions', adminController.getTransactions);
router.post('/chat/broadcast', adminController.broadcast);
router.post('/chat/send-direct', adminController.sendDirectMessage);
router.get('/payments/list', adminController.listPayments);
router.get('/payments/:id/screenshot', adminController.getPaymentScreenshot);
router.post('/payments/review', adminController.reviewPayment);
router.get('/keys/list', adminController.listKeys);
router.post('/keys/create', adminController.createKeys);
// KAMAAL API KEYS (2026-11-05) — provider pools + kml_ access tokens.
// Separate namespace from the REDEEM voucher /keys/* above; do not merge.
const apikeyAdminController = require('../controllers/apikeyAdminController');
router.get('/apikeys/providers', apikeyAdminController.getProviders);
router.post('/apikeys/provider-key', apikeyAdminController.addProviderKey);
router.post('/apikeys/provider-key/revoke', apikeyAdminController.revokeProviderKey);
router.post('/apikeys/kamaal-key', apikeyAdminController.createKamaalKey);
router.get('/apikeys/kamaal-keys', apikeyAdminController.listKamaalKeys);
router.post('/apikeys/kamaal-key/attach', apikeyAdminController.attachKamaalKey);
router.post('/apikeys/kamaal-key/revoke', apikeyAdminController.revokeKamaalKey);
// PANEL-STORED ENCRYPTION KEY (2026-11-08) — set inside this admin panel,
// not in the Vercel dashboard. The key value is never returned or logged.
router.get('/apikeys/encryption-key/status', apikeyAdminController.getEncryptionKeyStatus);
router.post('/apikeys/encryption-key', apikeyAdminController.setEncryptionKey);
router.get('/config', adminController.getAdminConfig);
// DECEMBER SPECIAL (2026-12-10): promo campaign + notification bar control.
const promoController = require('../controllers/promoController');
router.get('/promo', promoController.getAdminPromo);
router.post('/promo/update', promoController.updateAdminPromo);
router.post('/config/update', adminController.updateConfig);
// ADMIN ECONOMY OVERVIEWS (2026-12-05): referral + transfer visibility.
router.get('/referral/overview', adminController.getReferralOverview);
router.get('/transfers/overview', adminController.getTransfersOverview);
// DEVICE BAN (2026-12-26): device list + ban/unban (admin auth upar
// router.use(requireAdminAuth) se lazmi hai).
const deviceBanController = require('../controllers/deviceBanController');
router.get('/devices', deviceBanController.listDevices);
router.post('/devices/:hash/ban', deviceBanController.banDevice);
router.post('/devices/:hash/unban', deviceBanController.unbanDevice);
router.get('/crash-reports', crashReportController.listCrashReports);
router.delete('/crash-reports/:id', crashReportController.deleteCrashReport);
router.delete('/crash-reports', crashReportController.clearCrashReports);

module.exports = router;
// Exported for the security regression test (same pattern as authRoutes).
module.exports.adminLoginUserRateLimit = adminLoginUserRateLimit;

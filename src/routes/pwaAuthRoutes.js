'use strict';

// 4D (PWA cookie auth) — POST /api/pwa/auth/*.
// Mounted BEFORE socialRoutes in app.js on purpose: socialRoutes' blanket
// router.use(authenticateUser) would 401 the unauthenticated login/refresh
// calls before these handlers ever run (same trap as donut/news/ops/web).

const express = require('express');
const router = express.Router();
const pwaAuthController = require('../controllers/pwaAuthController');
const passkeyController = require('../controllers/passkeyController');
const qrLoginController = require('../controllers/qrLoginController');
const { authenticateUser } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');

// Login throttle: 10/min per IP AND 5/min per username (shared in-memory
// buckets, same pattern as the app login limiter).
const pwaLoginIpLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many login attempts. Try again in a minute.'
});
const pwaLoginUserLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    keyFn: (req) => {
        const id = String(req.body?.email || req.body?.username || req.body?.phone || '').trim().toLowerCase();
        return id ? `pwa-login-user:${id}` : null;
    },
    message: 'Too many login attempts for this account. Try again in a minute.'
});

router.post('/login', pwaLoginIpLimit, pwaLoginUserLimit, pwaAuthController.login);
// 4E F-05: refresh had no limiter — a stolen refresh token could be
// hammered forever. 30/min per IP (shared rateLimit, so 429s carry
// Retry-After). Legit clients refresh at most once per 15 min.
const pwaRefreshLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: 'Too many refresh attempts. Try again in a minute.'
});
router.post('/refresh', pwaRefreshLimit, pwaAuthController.refresh);
// STAGE B (2026-12-05): one-time legacy-Bearer -> cookie-session
// exchange for existing localStorage sessions (FE-01 migration).
// 10/min per IP — a legit client calls it once, ever.
const pwaExchangeLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many session exchange attempts. Try again in a minute.'
});
router.post('/exchange', pwaExchangeLimit, pwaAuthController.exchange);
// 4E F-01/F-02: GET /api/pwa/auth/csrf — hands the double-submit CSRF
// value to an already-authenticated (cookie) session. GET, so the CSRF
// guard does not apply to it.
router.get('/csrf', pwaAuthController.getCsrfToken);
// PASSKEY (2026-12-10) — face/fingerprint login. Register/list/remove
// need a live session; login options/verify are session-establishing
// (CSRF-exempt like login, rate-limited like login).
const pwaPasskeyLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many passkey attempts. Try again in a minute.'
});
router.post('/passkey/register/options', authenticateUser, passkeyController.registerOptions);
router.post('/passkey/register/verify', authenticateUser, passkeyController.registerVerify);
router.post('/passkey/login/options', pwaPasskeyLimit, passkeyController.loginOptions);
router.post('/passkey/login/verify', pwaPasskeyLimit, passkeyController.loginVerify);
router.get('/passkey/list', authenticateUser, passkeyController.list);
router.delete('/passkey/:id', authenticateUser, passkeyController.remove);
// QR LOGIN (2026-12-11) — WhatsApp-Web style. create/status are
// session-establishing (no session exists yet); approve needs a live
// session on the phone + CSRF header (authedPost on the client).
const pwaQrLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many QR login attempts. Try again in a minute.'
});
router.post('/qr/create', pwaQrLimit, qrLoginController.create);
router.get('/qr/:qrId/status', qrLoginController.status);
router.post('/qr/:qrId/approve', pwaQrLimit, authenticateUser, qrLoginController.approve);
router.post('/logout', pwaAuthController.logoutAuth, pwaAuthController.logout);
router.post('/logout-everywhere', pwaAuthController.logoutAuth, pwaAuthController.logoutEverywhere);

module.exports = router;

'use strict';

// PATCHER SITE — web auth routes (2026-11-09).
//
// Public: POST /register, POST /login (rate-limited, same budgets as the
// app auth routes: 5 registrations/min, 10 logins/min per IP).
// Web JWT: GET /me (the site gate verifies a stored token here).
// Site admin (admin panel "Site" section): GET /admin/users,
// PATCH /admin/users/:id (disable/enable), DELETE /admin/users/:id —
// admin JWT only (requireAdminAuth), never a web JWT.
// Mounted at /api/web in app.js, BEFORE socialRoutes (same trap as the
// probe/donut/news/ops routes: socialRoutes' blanket authenticateUser
// would 401 the web/admin Bearer before these handlers ever run).

const express = require('express');
const router = express.Router();
const { rateLimit } = require('../middleware/rateLimit');
const { requireAdminAuth } = require('../middleware/auth');
const { checkDeviceBan } = require('../middleware/deviceBan');
const { authenticateWebUser } = require('../middleware/webAuth');
const { authenticateUser } = require('../middleware/auth');
const { createWebAuthHandlers } = require('../controllers/webAuthController');
const userProfileController = require('../controllers/userProfileController');

const webRegisterRateLimit = rateLimit({ windowMs: 60 * 1000, max: 5, message: 'Too many registrations. Try again in a minute.' });
const webLoginRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many login attempts. Try again in a minute.' });
// SECURITY (2026-12-10): per-identifier bound, mirroring app/PWA login —
// web login had only the per-IP bucket, so distributed guessing against
// ONE account was unbounded per-account.
const webLoginUserRateLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    keyFn: (req) => {
        const id = String(req.body?.email || req.body?.username || req.body?.phone || '').trim().toLowerCase();
        return id ? `web-login-user:${id}` : null;
    },
    message: 'Too many login attempts for this account. Try again in a minute.'
});

const h = createWebAuthHandlers();

router.post('/register', webRegisterRateLimit, checkDeviceBan, h.register);
router.post('/login', webLoginRateLimit, webLoginUserRateLimit, checkDeviceBan, h.login);
router.get('/me', authenticateWebUser, h.getMe);
// AUTO-DOWNLOAD SETTING (2026-12-29): exact frontend contract path
// /api/web/me/settings, lekin identity APP/PWA user hai (Bearer JWT
// ya kamaal_access cookie) — WebUser nahi. Cookie mode mein global
// CSRF guard (app.js) X-CSRF-Token mangta hai; Bearer skip karta hai.
router.patch('/me/settings', authenticateUser, userProfileController.updateMySettings);
router.get('/admin/users', requireAdminAuth, h.listWebUsers);
router.patch('/admin/users/:id', requireAdminAuth, h.updateWebUser);
router.delete('/admin/users/:id', requireAdminAuth, h.deleteWebUser);

module.exports = router;
// Exported for the security regression test (same pattern as authRoutes).
module.exports.webLoginUserRateLimit = webLoginUserRateLimit;

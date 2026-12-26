'use strict';

// 4D (PWA cookie auth) — CSRF guard (double-submit cookie pattern).
//
// Enforces ONLY when the request is cookie-authenticated (the
// `kamaal_access` OR the `kamaal_admin` cookie is present — 4E F-02:
// the admin panel is same-origin, so the browser attaches the admin
// cookie to its mutating calls too, and a cross-site POST from an evil
// page would carry it just the same). Bearer-authenticated requests
// carry no cookie the browser would attach cross-site, so they are
// naturally CSRF-resistant and SKIP the check — the Android app never
// sends the header and must never 403. Requests with no cookie at all
// also skip: unauthenticated public routes are unaffected.
//
// Exempt (session-establishing, no authenticated session exists yet):
//   POST /api/pwa/auth/login, POST /api/pwa/auth/refresh,
//   POST /api/admin/login, POST /api/auth/login, POST /api/login,
//   POST /api/auth/google.
// Everything else state-changing (POST/PUT/DELETE/PATCH) under /api with
// an access or admin cookie requires header X-CSRF-Token to equal the
// `kamaal_csrf` cookie value (compared on SHA-256 digests, timing-safe).
// The admin panel sends the header via getAuthHeaders() in public/admin.html
// (and public/js/admin-chats.js reuses it); the PWA fetches the value from
// GET /api/pwa/auth/csrf.

const crypto = require('crypto');
const { parseCookies, ACCESS_COOKIE, ADMIN_COOKIE, CSRF_COOKIE } = require('../utils/pwaCookies');

const STATE_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);

// req.path inside a router mounted at /api is the path after /api.
const EXEMPT_PATHS = new Set([
    'POST /pwa/auth/login',
    'POST /pwa/auth/refresh',
    // STAGE B (2026-12-05): session-establishing like login/refresh —
    // requires a valid legacy Bearer token, so a cross-site POST
    // without the token cannot use it.
    'POST /pwa/auth/exchange',
    'POST /admin/login',
    'POST /auth/login',
    'POST /login',
    // 2026-12-24: register is session-establishing like login. A stale
    // access cookie (e.g. left from the Vercel origin, sent cross-site to
    // the backend from kammal.groups.id) made the guard 403 every register
    // attempt with CSRF_INVALID ("Security token expired") even though no
    // authenticated action is performed — a new account is created.
    'POST /auth/register',
    'POST /register',
    'POST /web/register',
    'POST /auth/google',
    // GOLDEN-100 G2 (2026-12-05): pre-login password reset — no session
    // exists yet (the OTP itself is the credential), same class as login.
    'POST /auth/password-reset/request',
    'POST /auth/password-reset/verify',
    // DEVICE BAN (2026-12-26): fingerprint koi authenticated action nahi
    // hai (guest bhi bhejta hai, identity sirf verified token se parhi
    // jati hai) — stale access cookie par CSRF 403 asal device ko
    // record hi nahi hone dega, register wali hi class hai.
    'POST /security/fingerprint'
]);

function csrfGuard(req, res, next) {
    if (!STATE_METHODS.has(req.method)) return next();
    // Bearer-authenticated requests are not ambient credentials — a
    // cross-site page cannot attach the header — so they skip CSRF even
    // when a session cookie also rides along (2026-12-25: PWA bearer
    // backup mode on cookie-capable browsers sent both and 403d).
    const auth = req.headers['authorization'];
    if (typeof auth === 'string' && /^Bearer\s+\S/i.test(auth)) return next();
    const cookies = parseCookies(req);
    if (!cookies[ACCESS_COOKIE] && !cookies[ADMIN_COOKIE]) return next(); // Bearer / anonymous: skip.
    if (EXEMPT_PATHS.has(`${req.method} ${req.path}`)) return next();

    const header = req.headers['x-csrf-token'];
    const cookie = cookies[CSRF_COOKIE];
    const fail = () => res.status(403).json({
        success: false,
        error: 'CSRF token missing or invalid.',
        errorCode: 'CSRF_INVALID'
    });
    if (typeof header !== 'string' || !header || typeof cookie !== 'string' || !cookie) return fail();
    const h = crypto.createHash('sha256').update(header).digest();
    const c = crypto.createHash('sha256').update(cookie).digest();
    if (!crypto.timingSafeEqual(h, c)) return fail();
    return next();
}

module.exports = { csrfGuard };

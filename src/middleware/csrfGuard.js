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
    // PASSKEY (2026-12-10): session-establishing like login — the
    // biometric assertion itself is the credential.
    'POST /pwa/auth/passkey/login/options',
    'POST /pwa/auth/passkey/login/verify',
    // QR LOGIN (2026-12-12): POST /pwa/auth/qr/create mints an
    // unauthenticated pending row (public, rate-limited, like login).
    // Without this, a browser holding a STALE kamaal_access cookie
    // (expired 15-min access token, no CSRF header — qrCreate sends
    // none) got 403 CSRF_INVALID, so the QR image never appeared and
    // the login screen showed "Session expired. Please login again."
    // Approve stays guarded (authedPost + authenticateUser).
    'POST /pwa/auth/qr/create',
    'POST /admin/login',
    'POST /auth/login',
    'POST /login',
    'POST /auth/google',
    // GOLDEN-100 G2 (2026-12-05): pre-login password reset — no session
    // exists yet (the OTP itself is the credential), same class as login.
    'POST /auth/password-reset/request',
    'POST /auth/password-reset/verify'
]);

function csrfGuard(req, res, next) {
    if (!STATE_METHODS.has(req.method)) return next();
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

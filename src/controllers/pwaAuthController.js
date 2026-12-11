'use strict';

// 4D (PWA cookie auth) — the Kamaal app on web, SAME app users as Android
// (User model, username/password). Do NOT confuse with the patcher-site
// WebUser system (src/controllers/webAuthController.js) — different product.
//
// Sessions (fixed 30-day cap, 2026-12-11):
//   - Short-lived access JWT (15 min, same claims as generateToken plus
//     typ:'pwa-access') in httpOnly cookie `kamaal_access` (Path=/api).
//   - Opaque rotating refresh token in httpOnly cookie `kamaal_refresh`
//     (Path=/api/pwa/auth). Only its SHA-256 hash is stored, in a family
//     (familyId) so reuse of an already-rotated token revokes the whole
//     family. The family has a FIXED 30-day expiry from login
//     (familyExpiresAt, set once at login, never extended by rotation):
//     after 30 days the refresh call 401s and the app shows the login
//     screen again — "month long logout". Within the 30 days the app
//     auto-logs-in on launch (silent refresh) straight to the home page.
//   - Double-submit CSRF token in cookie `kamaal_csrf` (NOT httpOnly,
//     Path=/), checked by src/middleware/csrfGuard.js.
// NO token value is ever returned in a response body, and NO token value
// is ever logged. The stored Android token (User.token) is stripped from
// the PWA login/refresh user object — the web client must never see it.
//
// Handlers are built by createPwaAuthHandlers(deps) so tests can inject a
// stub model + stub DB gate (same pattern as webAuthController). The routes
// file uses the defaults (real models, real DB).

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { serverError } = require('../utils/serverError');
const { connectToDatabase, isDbConnected } = require('../config/db');
const DefaultUser = require('../models/User');
const DefaultRefreshToken = require('../models/RefreshToken');
const authController = require('./authController');
const { revokeToken } = require('../middleware/auth');
const {
    ACCESS_COOKIE,
    REFRESH_COOKIE,
    CSRF_COOKIE,
    ADMIN_COOKIE,
    parseCookies,
    setCookie,
    clearCookie
} = require('../utils/pwaCookies');

const GENERIC_LOGIN_ERROR = 'Invalid credentials.';
const GENERIC_SESSION_ERROR = 'Invalid or expired session.';

function accessTtlMinutes() {
    const n = Number(require('../config/env').PWA_ACCESS_TTL_MINUTES);
    return Number.isFinite(n) && n > 0 ? n : 15;
}

function refreshTtlDays() {
    const n = Number(require('../config/env').PWA_REFRESH_TTL_DAYS);
    return Number.isFinite(n) && n > 0 ? n : 30;
}

function sha256Hex(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function signAccessToken(user) {
    return jwt.sign(
        { username: user.username, sub: user.username, role: 'user', typ: 'pwa-access' },
        require('../config/env').JWT_SECRET,
        { expiresIn: `${accessTtlMinutes()}m` }
    );
}

// Safe user shape, exactly as app login — minus ANY token value.
function toSafePwaUser(u) {
    const safe = authController.toSafeUser(u);
    if (safe) delete safe.token;
    return safe;
}

function setSessionCookies(res, req, accessToken, refreshToken, csrfToken) {
    const accessMs = accessTtlMinutes() * 60 * 1000;
    const refreshMs = refreshTtlDays() * 24 * 60 * 60 * 1000;
    setCookie(res, req, ACCESS_COOKIE, accessToken, '/api', accessMs, true);
    setCookie(res, req, REFRESH_COOKIE, refreshToken, '/api/pwa/auth', refreshMs, true);
    // CSRF cookie lives as long as the refresh session; its VALUE is
    // rotated on every login/refresh alongside the tokens.
    setCookie(res, req, CSRF_COOKIE, csrfToken, '/', refreshMs, false);
}

function clearSessionCookies(res, req) {
    clearCookie(res, req, ACCESS_COOKIE, '/api', true);
    clearCookie(res, req, REFRESH_COOKIE, '/api/pwa/auth', true);
    clearCookie(res, req, CSRF_COOKIE, '/', false);
}

function createPwaAuthHandlers(deps = {}) {
    const UserModel = deps.UserModel || DefaultUser;
    const RefreshTokenModel = deps.RefreshTokenModel || DefaultRefreshToken;
    const db = deps.db || { connect: connectToDatabase, isConnected: isDbConnected };

    async function issueSession(res, req, user, familyId) {
        const refreshValue = crypto.randomBytes(32).toString('hex');
        const csrfValue = crypto.randomBytes(32).toString('hex');
        const accessToken = signAccessToken(user);
        const now = new Date();
        // Fixed 30-day family cap from THIS login — rotation must never
        // extend it (see header comment).
        const familyExpiresAt = new Date(now.getTime() + refreshTtlDays() * 24 * 60 * 60 * 1000);
        await RefreshTokenModel.create({
            tokenHash: sha256Hex(refreshValue),
            userId: user._id,
            familyId,
            expiresAt: familyExpiresAt,
            familyExpiresAt,
            revokedAt: null,
            replacedByHash: null,
            createdAt: now
        });
        setSessionCookies(res, req, accessToken, refreshValue, csrfValue);
    }

    // POST /api/pwa/auth/login — same credential semantics as app login
    // (username/email/phone lookup, bcrypt + legacy fallback + transparent
    // migration, same generic failure message, no user enumeration).
    async function login(req, res) {
        await db.connect();
        let conf;
        try {
            const { getActiveConfig } = require('./configController');
            conf = await getActiveConfig();
        } catch (_) {
            return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
        }
        if (conf?.maintenance?.enabled) {
            return res.status(503).json({ success: false, error: conf.maintenance.message });
        }

        const { email, username, password } = req.body || {};
        const rawIdentifier = String(email || username || req.body?.phone || '').trim();
        if (!rawIdentifier || !password) {
            return res.status(400).json({ success: false, error: 'Username/Email and Password are required.' });
        }
        const identifier = authController.normalizeLoginIdentifier(rawIdentifier);
        let plainPassword;
        try {
            plainPassword = authController.maybeDecryptPassword(password, req.body.passwordEncrypted);
        } catch (e) {
            // ZD-BE-04: only intentional errors (with .status) pass
            // their message; anything unexpected stays generic.
            return res.status(e.status || 500).json({ success: false, error: e.status ? e.message : 'Password error.' });
        }

        if (!db.isConnected()) {
            return res.status(503).json({ success: false, error: 'Database offline. User login requires database connection.' });
        }

        try {
            const user = await UserModel.findOne({
                $or: [{ username: identifier }, { email: identifier }, { phone: identifier }]
            }).select('+passwordHash');

            // GOLDEN-100 #39: dummy bcrypt compare so the missing-user
            // path costs the same time as a real password check.
            if (!user) {
                authController.dummyPasswordCompare(plainPassword);
                return res.status(401).json({ success: false, error: GENERIC_LOGIN_ERROR });
            }

            const { ok, migrate, legacyRejected } = authController.verifyPassword(plainPassword, user);
            if (legacyRejected) {
                return res.status(403).json({ success: false, error: 'Password reset required. Please reset your password.', passwordResetRequired: true });
            }
            if (!ok) {
                return res.status(401).json({ success: false, error: GENERIC_LOGIN_ERROR });
            }

            if (user.status === 'banned') {
                return res.status(403).json({ success: false, error: `Account Suspended: ${user.banReason || 'Policy violation'}` });
            }

            // PWA login does NOT touch the Android hardware binding
            // (deviceId) and does NOT overwrite User.token — the Android
            // client's stored 30d token must keep working untouched.
            const set = { lastActiveAt: new Date() };
            if (migrate) set.passwordHash = authController.hashPassword(plainPassword);
            await UserModel.updateOne({ _id: user._id }, { $set: set });

            await issueSession(res, req, user, crypto.randomUUID());
            return res.json({ success: true, user: toSafePwaUser(user) });
        } catch (e) {
            return serverError(res, e);
        }
    }

    // POST /api/pwa/auth/refresh — rotate the refresh token. No CSRF check
    // (cookie-to-cookie rotation; standard exemption — see csrfGuard).
    async function refresh(req, res) {
        await db.connect();
        if (!db.isConnected()) {
            return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
        }
        const presented = parseCookies(req)[REFRESH_COOKIE];
        if (!presented) {
            // SMART LOGOUT (2026-12-12): frontend ko wajah batao taake
            // sirf asal session-khatam par logout ho — transient fail
            // (network/DB) par nahi. SESSION_MISSING = cookie hi nahi.
            return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR, errorCode: 'SESSION_MISSING' });
        }
        try {
            const oldHash = sha256Hex(presented);
            const row = await RefreshTokenModel.findOne({ tokenHash: oldHash });
            if (!row || (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now())) {
                return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR, errorCode: 'SESSION_EXPIRED' });
            }
            // FIXED 30-day family cap (2026-12-11): the session ends 30
            // days after LOGIN, however often it was refreshed. Pre-cap
            // rows have no familyExpiresAt — fall back to createdAt+TTL,
            // else the row's own expiry (same sliding behaviour as before).
            const ttlMs = refreshTtlDays() * 24 * 60 * 60 * 1000;
            const familyEnd = row.familyExpiresAt
                ? new Date(row.familyExpiresAt).getTime()
                : (row.createdAt ? new Date(row.createdAt).getTime() + ttlMs
                    : new Date(row.expiresAt).getTime());
            if (Date.now() >= familyEnd) {
                await RefreshTokenModel.updateMany(
                    { familyId: row.familyId },
                    { $set: { revokedAt: new Date() } }
                );
                return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR, errorCode: 'SESSION_EXPIRED' });
            }
            // REUSE DETECTED: this token was already rotated away. Revoke
            // the WHOLE family — the token was likely stolen.
            if (row.revokedAt || row.replacedByHash) {
                const now = new Date();
                await RefreshTokenModel.updateMany(
                    { familyId: row.familyId },
                    { $set: { revokedAt: now } }
                );
                return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR, errorCode: 'SESSION_REVOKED' });
            }

            const user = await UserModel.findById(row.userId);
            if (!user || user.status === 'banned') {
                return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR, errorCode: 'SESSION_REVOKED' });
            }

            const newValue = crypto.randomBytes(32).toString('hex');
            const newHash = sha256Hex(newValue);
            const now = new Date();
            // 4E F-04: ATOMIC rotation — the old check-then-act (findOne,
            // then updateOne) let two concurrent presenters of the same
            // token both pass the live check and both mint a session.
            // findOneAndUpdate claims the row ONLY while it is still live
            // (revokedAt:null AND replacedByHash:null) in a single atomic
            // step. A null return means another presenter claimed it first
            // — treat that as reuse and revoke the whole family.
            const claimed = await RefreshTokenModel.findOneAndUpdate(
                { tokenHash: oldHash, revokedAt: null, replacedByHash: null },
                { $set: { revokedAt: now, replacedByHash: newHash } },
                { new: true }
            );
            if (!claimed) {
                await RefreshTokenModel.updateMany(
                    { familyId: row.familyId },
                    { $set: { revokedAt: new Date() } }
                );
                return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR, errorCode: 'SESSION_REVOKED' });
            }
            await RefreshTokenModel.create({
                tokenHash: newHash,
                userId: row.userId,
                familyId: row.familyId,
                // Rotation never extends the family: new row ends at the
                // earlier of (now + TTL) and the fixed family cap.
                expiresAt: new Date(Math.min(now.getTime() + ttlMs, familyEnd)),
                familyExpiresAt: new Date(familyEnd),
                revokedAt: null,
                replacedByHash: null,
                createdAt: now
            });
            const csrfValue = crypto.randomBytes(32).toString('hex');
            setSessionCookies(res, req, signAccessToken(user), newValue, csrfValue);
            return res.json({ success: true, user: toSafePwaUser(user) });
        } catch (e) {
            return serverError(res, e);
        }
    }

    // Current access token, from Bearer header (Android-style) or cookie.
    function currentAccessToken(req) {
        const bearer = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
        if (bearer && typeof bearer === 'string' && bearer.trim()) return bearer.trim();
        const cookie = parseCookies(req)[ACCESS_COOKIE];
        return cookie || null;
    }

    // GET /api/pwa/auth/csrf — 4E F-01/F-02: the PWA (cross-origin) cannot
    // read its own httpOnly session cookies, and the double-submit CSRF
    // cookie is the one value the client JS needs for mutating calls.
    // Requires EITHER a valid `kamaal_access` cookie (pwa-access JWT) OR
    // a valid `kamaal_admin` cookie (admin JWT); 401 otherwise. Returns
    // the current `kamaal_csrf` cookie value; if none is present, mints a
    // fresh value, sets it as the `kamaal_csrf` cookie (same attributes as
    // the login path) and returns it. GET, so the CSRF guard never applies
    // to this route. The returned value is a CSRF token, not a session
    // token — it is useless without the matching session cookie.
    async function getCsrfToken(req, res) {
        const cookies = parseCookies(req);
        let authed = false;
        const access = cookies[ACCESS_COOKIE];
        if (access) {
            try {
                const decoded = jwt.verify(access, require('../config/env').JWT_SECRET);
                if (decoded && decoded.typ === 'pwa-access') authed = true;
            } catch (_) { /* not a valid access session — try admin */ }
        }
        if (!authed) {
            const admin = cookies[ADMIN_COOKIE];
            if (admin) {
                try {
                    const decoded = jwt.verify(admin, require('../config/env').ADMIN_JWT_SECRET);
                    if (decoded && decoded.role === 'admin') authed = true;
                } catch (_) { /* not a valid admin session */ }
            }
        }
        if (!authed) {
            return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR });
        }
        let csrfValue = cookies[CSRF_COOKIE];
        if (!csrfValue || typeof csrfValue !== 'string') {
            csrfValue = crypto.randomBytes(32).toString('hex');
            const refreshMs = refreshTtlDays() * 24 * 60 * 60 * 1000;
            setCookie(res, req, CSRF_COOKIE, csrfValue, '/', refreshMs, false);
        }
        return res.json({ success: true, csrfToken: csrfValue });
    }

    // 4E F-07 — logout auth: the normal access-token path FIRST (same
    // checks as authenticateUser: revocation, jwt.verify, pwa-access typ
    // for cookie tokens), then a REFRESH-COOKIE fallback. The access token
    // lives only 15 min, so after 15 idle minutes a plain logout 401d and
    // the 30-day refresh row survived. A live refresh row proves the
    // session just as well for the narrow purpose of killing it: if the
    // access token is expired/invalid BUT a valid refresh cookie is
    // present, the logout still revokes and clears cookies with 200.
    // A banned-user check is deliberately skipped here — logging out is
    // always allowed.
    async function logoutAuth(req, res, next) {
        const { isTokenRevoked } = require('../middleware/auth');
        const access = currentAccessToken(req);
        if (access) {
            try {
                const viaCookie = !req.headers['authorization'];
                if (!(await isTokenRevoked(access))) {
                    const decoded = jwt.verify(access, require('../config/env').JWT_SECRET);
                    if (!viaCookie || decoded.typ === 'pwa-access') {
                        req.user = decoded;
                        return next();
                    }
                }
            } catch (_) { /* fall through to the refresh-cookie path */ }
        }
        const presented = parseCookies(req)[REFRESH_COOKIE];
        if (presented) {
            try {
                const row = await RefreshTokenModel.findOne({ tokenHash: sha256Hex(presented) });
                const live = row && !row.revokedAt && !row.replacedByHash
                    && !(row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now());
                if (live) {
                    const user = await UserModel.findById(row.userId);
                    if (user) {
                        req.user = { username: user.username };
                        req.refreshAuth = true;
                        return next();
                    }
                }
            } catch (_) { /* fall through to 401 */ }
        }
        return res.status(401).json({ success: false, error: 'Authorization header required.' });
    }

    // STAGE B (2026-12-05) — POST /api/pwa/auth/exchange: one-time
    // migration for existing PWA sessions that still hold the legacy
    // 30-day Bearer JWT in localStorage (FE-01). The client presents
    // that Bearer token ONCE; the server runs the same checks as
    // authenticateUser (revocation, jwt.verify with JWT_SECRET, banned),
    // issues a full cookie session (new refresh family), and REVOKES
    // the legacy token so the localStorage copy is dead from that
    // moment. A pwa-access token is refused — it is already a cookie
    // session and must never mint a fresh 30-day refresh family.
    // Response shape matches pwa login: {success, user}, no token value.
    async function exchange(req, res) {
        await db.connect();
        if (!db.isConnected()) {
            return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
        }
        const { isTokenRevoked } = require('../middleware/auth');
        const bearer = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
        const legacyToken = (typeof bearer === 'string' && bearer.trim()) ? bearer.trim() : null;
        if (!legacyToken) {
            return res.status(401).json({ success: false, error: 'Authorization header required.' });
        }
        if (await isTokenRevoked(legacyToken)) {
            return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR });
        }
        let decoded;
        try {
            decoded = jwt.verify(legacyToken, require('../config/env').JWT_SECRET);
        } catch (_) {
            return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR });
        }
        if (!decoded || !decoded.username || decoded.typ === 'pwa-access') {
            return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR });
        }
        try {
            const user = await UserModel.findOne({ username: decoded.username });
            if (!user) {
                return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR });
            }
            if (user.status === 'banned') {
                return res.status(403).json({ success: false, error: 'Account banned.' });
            }
            await issueSession(res, req, user, crypto.randomUUID());
            // Kill the legacy token AFTER the new session is issued, so a
            // failure above never strands the user logged-out.
            await revokeToken(legacyToken, 'pwa_exchange');
            return res.json({ success: true, user: toSafePwaUser(user) });
        } catch (e) {
            return serverError(res, e);
        }
    }

    // POST /api/pwa/auth/logout — requires auth (route middleware).
    // Revokes this session's refresh token + the access token, clears cookies.
    async function logout(req, res) {
        await db.connect();
        try {
            const presented = parseCookies(req)[REFRESH_COOKIE];
            if (presented) {
                await RefreshTokenModel.updateOne(
                    { tokenHash: sha256Hex(presented) },
                    { $set: { revokedAt: new Date() } }
                );
            }
            const access = currentAccessToken(req);
            if (access) await revokeToken(access, 'pwa_logout');
        } catch (e) {
            console.warn('PWA logout revocation error:', e.message);
        }
        clearSessionCookies(res, req);
        return res.json({ success: true, message: 'Logged out.' });
    }

    // POST /api/pwa/auth/logout-everywhere — requires auth. Revokes ALL
    // refresh-token rows for the user + the current access token.
    async function logoutEverywhere(req, res) {
        await db.connect();
        try {
            const username = req.user?.username;
            const user = username
                ? await UserModel.findOne({ username })
                : null;
            if (user) {
                await RefreshTokenModel.updateMany(
                    { userId: user._id },
                    { $set: { revokedAt: new Date() } }
                );
            }
            const access = currentAccessToken(req);
            if (access) await revokeToken(access, 'pwa_logout_everywhere');
        } catch (e) {
            console.warn('PWA logout-everywhere revocation error:', e.message);
        }
        clearSessionCookies(res, req);
        return res.json({ success: true, message: 'Logged out everywhere.' });
    }

    return { login, refresh, getCsrfToken, logoutAuth, logout, logoutEverywhere, exchange };
}

// Default handlers (real models, real DB) — what the routes file uses.
const defaultHandlers = createPwaAuthHandlers();

// STAGE B (2026-12-05): issue a full PWA cookie session for an
// already-authenticated user OUTSIDE the pwa login flow (Google sign-in
// in authController). Same cookies/family semantics as pwa login —
// additive only: the caller still returns its legacy {token, user}
// body unchanged for Android/existing-client compatibility.
async function issueSessionForUser(res, req, user) {
    const refreshValue = crypto.randomBytes(32).toString('hex');
    const csrfValue = crypto.randomBytes(32).toString('hex');
    const now = new Date();
    const familyExpiresAt = new Date(now.getTime() + refreshTtlDays() * 24 * 60 * 60 * 1000);
    await DefaultRefreshToken.create({
        tokenHash: sha256Hex(refreshValue),
        userId: user._id,
        familyId: crypto.randomUUID(),
        expiresAt: familyExpiresAt,
        familyExpiresAt,
        revokedAt: null,
        replacedByHash: null,
        createdAt: now
    });
    setSessionCookies(res, req, signAccessToken(user), refreshValue, csrfValue);
}

module.exports = {
    createPwaAuthHandlers,
    ...defaultHandlers,
    issueSessionForUser,
    GENERIC_LOGIN_ERROR,
    GENERIC_SESSION_ERROR
};

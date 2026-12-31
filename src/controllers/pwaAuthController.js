'use strict';

// 4D (PWA cookie auth) — the Kamaal app on web, SAME app users as Android
// (User model, username/password). Do NOT confuse with the patcher-site
// WebUser system (src/controllers/webAuthController.js) — different product.
//
// Sessions:
//   - Short-lived access JWT (15 min, same claims as generateToken plus
//     typ:'pwa-access') in httpOnly cookie `kamaal_access` (Path=/api).
//   - Opaque rotating refresh token in httpOnly cookie `kamaal_refresh`
//     (Path=/api/pwa/auth). Only its SHA-256 hash is stored, in a family
//     (familyId) so reuse of an already-rotated token revokes the whole
//     family.
//   - Double-submit CSRF token in cookie `kamaal_csrf` (NOT httpOnly,
//     Path=/), checked by src/middleware/csrfGuard.js.
// NO token value is ever logged. Login/refresh bodies carry `token`:
// the same 30-day bearer JWT app/Google login returns (2026-12-29
// session-save fix — frontend audit: setUser callback bina token ke
// localStorage bearer hata deta tha, aur cross-site cookie block honay
// par session toot jata tha; ab har login/refresh par token milta hai
// taake localStorage session cookie ke baghair bhi chale). Ye naya
// mint hota hai — stored Android token (User.token) overwrite NAHI
// hota aur user object se stripped rehta hai.
// EXCEPTION pair (2026-12-25, iPhone Safari session fix): a client
// that explicitly sends tokenMode:'bearer' (body) or header
// X-Kamaal-Token-Mode: bearer ALSO gets the access+refresh pair in
// the body, because Safari ITP blocks the cross-site cookies outright
// (kammal.groups.id -> *.vercel.app). Same rotating refresh family,
// same reuse detection; access 15m, refresh kam az kam 90 din
// rotating. Cookies are still set as well.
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
const { deviceFromRequest, linkDevice, unlinkDevice } = require('../services/deviceSession');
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
    // Kam az kam 90 din (2026-12-29) — env/config jo bhi ho.
    const n = Number(require('../config/env').PWA_REFRESH_TTL_DAYS);
    return Number.isFinite(n) && n > 90 ? n : 90;
}

// 30-day bearer JWT, bilkul app/Google login wala (authController
// generateToken). Sirf mint hota hai, User.token par save NAHI hota —
// Android stored token untouched rehta hai.
function bearerTokenFor(user) {
    return authController.generateToken(user.username, user.tokenVersion);
}

function wantsBodyTokens(req) {
    const h = req && req.headers ? String(req.headers['x-kamaal-token-mode'] || '') : '';
    const b = req && req.body ? String(req.body.tokenMode || '') : '';
    return h.toLowerCase() === 'bearer' || b.toLowerCase() === 'bearer';
}

// Refresh token presented via cookie (normal) OR header/body (cookie-
// blocked browsers). Header/body presence also implies body-token mode.
function presentedRefreshToken(req) {
    const cookie = parseCookies(req)[REFRESH_COOKIE];
    if (cookie) return { value: cookie, viaBody: false };
    const header = req && req.headers ? req.headers['x-kamaal-refresh-token'] : '';
    if (typeof header === 'string' && header.trim()) return { value: header.trim(), viaBody: true };
    const body = req && req.body ? req.body.refreshToken : '';
    if (typeof body === 'string' && body.trim()) return { value: body.trim(), viaBody: true };
    return { value: null, viaBody: false };
}

function sha256Hex(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function signAccessToken(user) {
    return jwt.sign(
        { username: user.username, sub: user.username, role: 'user', typ: 'pwa-access', tv: Number(user.tokenVersion) || 0 },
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

    async function issueSession(res, req, user, familyId, deviceHash = '') {
        const refreshValue = crypto.randomBytes(32).toString('hex');
        const csrfValue = crypto.randomBytes(32).toString('hex');
        const accessToken = signAccessToken(user);
        const now = new Date();
        await RefreshTokenModel.create({
            tokenHash: sha256Hex(refreshValue),
            userId: user._id,
            familyId,
            deviceHash: deviceHash || '',
            expiresAt: new Date(now.getTime() + refreshTtlDays() * 24 * 60 * 60 * 1000),
            revokedAt: null,
            replacedByHash: null,
            createdAt: now
        });
        setSessionCookies(res, req, accessToken, refreshValue, csrfValue);
        return { accessToken, refreshToken: refreshValue, csrfToken: csrfValue };
    }

    // POST /api/pwa/auth/login — same credential semantics as app login
    // (username/email/phone lookup, bcrypt + legacy fallback + transparent
    // migration, same generic failure message, no user enumeration).
    async function login(req, res) {
        // LOGIN CSRF (audit F10, 2026-12-31): refresh wala hi Origin
        // pattern login par bhi — ajnabi Origin se cross-site form
        // victim ke browser mein attacker ka account login nahi
        // karwa sakta. Sirf production mein, sirf jab Origin header
        // aye (native/no-Origin client waisa hi chalta hai); allowed
        // origins groups.id + backend + operator ke testing origins
        // (allowedOrigins). Android auth route (/api/auth/login,
        // /api/auth/register — PWA register bhi wahi shared hai)
        // is change se bahar hai, usay chhera nahi gaya.
        const origin = String(req.headers?.origin || '');
        if (origin && process.env.NODE_ENV === 'production') {
            const { isAllowedOrigin } = require('../utils/allowedOrigins');
            if (!isAllowedOrigin(origin)) {
                return res.status(403).json({ success: false, error: GENERIC_LOGIN_ERROR });
            }
        }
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

            const device = deviceFromRequest(req);
            const familyId = crypto.randomUUID();
            const pair = await issueSession(res, req, user, familyId, device.deviceHash);
            // Device server par user se link (best-effort: link fail
            // ho to login nahi rukta, refresh phir bhi device-bound hai).
            try { await linkDevice(user, device, familyId); } catch (_) {}
            const body = { success: true, token: bearerTokenFor(user), user: toSafePwaUser(user), deviceLinked: !!device.deviceHash };
            if (wantsBodyTokens(req)) Object.assign(body, pair);
            return res.json(body);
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
        const presentedInfo = presentedRefreshToken(req);
        const presented = presentedInfo.value;
        if (!presented) {
            return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR });
        }
        try {
            const oldHash = sha256Hex(presented);
            const row = await RefreshTokenModel.findOne({ tokenHash: oldHash });
            if (!row || (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now())) {
                return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR });
            }
            // DEVICE MEL (2026-12-31): refresh family jis device se
            // juri hai, wahi device hona chahiye. Device ID gayab ya
            // badli hui (chherchhar ka shak) to poora session rok kar
            // dobara login — saada message, raw error nahi. Legacy
            // row (deviceHash khali) par pehli device link ho jati hai.
            const device = deviceFromRequest(req);
            // AUDIT F6: ajnabi Origin se refresh (CSRF forced-logout)
            // session nahi marega — sirf ye request rukegi.
            const origin = String(req.headers.origin || '');
            // SECURITY M4: sirf locked origins (testing default band).
            const { isAllowedOrigin } = require('../utils/allowedOrigins');
            if (origin && !isAllowedOrigin(origin) && process.env.NODE_ENV === 'production') {
                return res.status(403).json({ success: false, error: GENERIC_SESSION_ERROR });
            }
            if (row.deviceHash && !device.deviceHash) {
                // Device ID gayab: shak hai lekin family revoke nahi
                // (cross-site form bhi aisa hi dikhta hai) — sirf 401.
                return res.status(401).json({ success: false, error: 'Dobara sign in karen.', code: 'DEVICE_MISMATCH' });
            }
            if (row.deviceHash && device.deviceHash !== row.deviceHash) {
                await RefreshTokenModel.updateMany(
                    { familyId: row.familyId },
                    { $set: { revokedAt: new Date() } }
                );
                try { await unlinkDevice(row.deviceHash, row.userId); } catch (_) {}
                clearSessionCookies(res, req);
                return res.status(401).json({ success: false, error: 'Dobara sign in karen.', code: 'DEVICE_MISMATCH' });
            }
            const boundDeviceHash = row.deviceHash || device.deviceHash || '';
            // REUSE DETECTED: this token was already rotated away.
            // GRACE WINDOW (2026-12-26 race fix): two tabs of the SAME
            // session refreshing together both present the old token; the
            // loser used to revoke the whole family and log the real user
            // out. If the rotation happened within the grace window and
            // the successor is still live, mint a fresh token in the same
            // family instead of revoking. Older reuse still revokes all.
            if (row.revokedAt || row.replacedByHash) {
                const graceMs = 30 * 1000;
                const rotatedAt = row.revokedAt ? new Date(row.revokedAt).getTime() : 0;
                if (row.replacedByHash && rotatedAt && Date.now() - rotatedAt <= graceMs) {
                    const successor = await RefreshTokenModel.findOne({ tokenHash: row.replacedByHash });
                    const successorLive = successor && !successor.revokedAt && !successor.replacedByHash
                        && !(successor.expiresAt && new Date(successor.expiresAt).getTime() <= Date.now());
                    if (successorLive) {
                        const user = await UserModel.findById(row.userId);
                        if (user && user.status !== 'banned') {
                            const pair = await issueSession(res, req, user, row.familyId, boundDeviceHash);
                            const body = { success: true, token: bearerTokenFor(user), user: toSafePwaUser(user) };
                            if (wantsBodyTokens(req) || presentedInfo.viaBody) Object.assign(body, pair);
                            return res.json(body);
                        }
                    }
                }
                const now = new Date();
                await RefreshTokenModel.updateMany(
                    { familyId: row.familyId },
                    { $set: { revokedAt: now } }
                );
                return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR });
            }

            const user = await UserModel.findById(row.userId);
            if (!user || user.status === 'banned') {
                return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR });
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
                // Concurrent presenter lost the atomic claim — same grace
                // window as above: if the winner rotated just now, mint a
                // fresh token in the family instead of revoking it.
                const fresh = await RefreshTokenModel.findOne({ tokenHash: oldHash });
                const rotatedAt = fresh && fresh.revokedAt ? new Date(fresh.revokedAt).getTime() : 0;
                if (fresh && fresh.replacedByHash && rotatedAt && Date.now() - rotatedAt <= 30 * 1000) {
                    const pair = await issueSession(res, req, user, row.familyId, boundDeviceHash);
                    const body = { success: true, token: bearerTokenFor(user), user: toSafePwaUser(user) };
                    if (wantsBodyTokens(req) || presentedInfo.viaBody) Object.assign(body, pair);
                    return res.json(body);
                }
                await RefreshTokenModel.updateMany(
                    { familyId: row.familyId },
                    { $set: { revokedAt: new Date() } }
                );
                return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR });
            }
            await RefreshTokenModel.create({
                tokenHash: newHash,
                userId: row.userId,
                familyId: row.familyId,
                deviceHash: boundDeviceHash,
                expiresAt: new Date(now.getTime() + refreshTtlDays() * 24 * 60 * 60 * 1000),
                revokedAt: null,
                replacedByHash: null,
                createdAt: now
            });
            try { await linkDevice(user, device, row.familyId); } catch (_) {}
            const csrfValue = crypto.randomBytes(32).toString('hex');
            const accessToken = signAccessToken(user);
            setSessionCookies(res, req, accessToken, newValue, csrfValue);
            const body = { success: true, token: bearerTokenFor(user), user: toSafePwaUser(user) };
            if (wantsBodyTokens(req) || presentedInfo.viaBody) {
                body.accessToken = accessToken;
                body.refreshToken = newValue;
                body.csrfToken = csrfValue;
            }
            return res.json(body);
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
    // the long-lived refresh row survived. A live refresh row proves the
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
        const presented = presentedRefreshToken(req).value;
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
            // SECURITY M1: reset ke baad ka purana token exchange se
            // naya session nahi bana sakta.
            if ((Number(decoded.tv) || 0) !== (Number(user.tokenVersion) || 0)) {
                return res.status(401).json({ success: false, error: GENERIC_SESSION_ERROR });
            }
            const device = deviceFromRequest(req);
            const familyId = crypto.randomUUID();
            await issueSession(res, req, user, familyId, device.deviceHash);
            try { await linkDevice(user, device, familyId); } catch (_) {}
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
            const presented = presentedRefreshToken(req).value;
            if (presented) {
                const row = await RefreshTokenModel.findOne({ tokenHash: sha256Hex(presented) });
                await RefreshTokenModel.updateOne(
                    { tokenHash: sha256Hex(presented) },
                    { $set: { revokedAt: new Date() } }
                );
                // Logout par device unlink.
                try { await unlinkDevice((row && row.deviceHash) || deviceFromRequest(req).deviceHash, row && row.userId); } catch (_) {}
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
                // SECURITY M1: tokenVersion bump — saare purane
                // bearer/access tokens (Android sameet) mar jate
                // hain, sirf refresh family nahi. Stored token saaf.
                await UserModel.updateOne(
                    { _id: user._id },
                    { $inc: { tokenVersion: 1 }, $set: { token: '' } }
                );
                if (user.token) await revokeToken(user.token, 'pwa_logout_everywhere');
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
    const device = deviceFromRequest(req);
    const familyId = crypto.randomUUID();
    await DefaultRefreshToken.create({
        tokenHash: sha256Hex(refreshValue),
        userId: user._id,
        familyId,
        deviceHash: device.deviceHash || '',
        expiresAt: new Date(now.getTime() + refreshTtlDays() * 24 * 60 * 60 * 1000),
        revokedAt: null,
        replacedByHash: null,
        createdAt: now
    });
    setSessionCookies(res, req, signAccessToken(user), refreshValue, csrfValue);
    try { await linkDevice(user, device, familyId); } catch (_) {}
}

module.exports = {
    createPwaAuthHandlers,
    ...defaultHandlers,
    issueSessionForUser,
    GENERIC_LOGIN_ERROR,
    GENERIC_SESSION_ERROR
};

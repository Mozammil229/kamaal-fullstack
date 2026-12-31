'use strict';

// PATCHER SITE — web auth (2026-11-09).
//
// Public web accounts for the patcher site. COMPLETELY separate from the
// app auth system (src/controllers/authController.js + User model):
//   - own collection (WebUser / 'webusers'), own JWT (type:'web'),
//   - own middleware (src/middleware/webAuth.js),
//   - register/login/me never read or write the app User model.
// ADMIN EXCEPTION (2026-12-04): the site-admin handlers at the bottom
// (list/update/delete) ALSO read/write the app User collection, because
// the Antigravity PWA registers its users there (authController) — the
// panel showed "0 of 0" while PWA users existed. Rows are merged and
// tagged source:'web'|'app'; update/delete act on the row's own model.
// Passwords: bcrypt (salt rounds 10, same as the app). Passwords and
// hashes are NEVER logged and NEVER returned in any response.
// Login failures always answer the SAME generic message (unknown email,
// wrong password, disabled account) — no user enumeration.
// Tokens: JWT, 7-day expiry, enforced on verify. Secret is WEB_JWT_SECRET
// when set in the server env, else the app JWT_SECRET (the type:'web'
// claim + WebUser-only lookup still keep app/web tokens from ever mixing;
// setting a dedicated WEB_JWT_SECRET in Vercel is recommended).
// Handlers are built by createWebAuthHandlers(deps) so tests can inject a
// stub model + stub DB gate (same pattern as flowController's
// createGenerateFlowHandler). The routes file uses the defaults (real
// model, real DB).

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { connectToDatabase, isDbConnected } = require('../config/db');
const DefaultWebUser = require('../models/WebUser');
const DefaultAppUser = require('../models/User');
const DefaultPaymentProof = require('../models/PaymentProof');

const WEB_TOKEN_TTL = '7d';
const GENERIC_LOGIN_ERROR = 'Invalid email or password.';
// GOLDEN-100 #39 (2026-12-05): timing-oracle guard — same precomputed
// cost-10 dummy hash as authController (throwaway plaintext, not a
// credential). Kept local: web auth is deliberately separate from app
// auth. A login for a missing/disabled user must pay the same bcrypt
// cost as a real password check.
const DUMMY_PASSWORD_HASH = '$2a$10$S/IZSXzAATqzUDPBRLDGN.HIgPQRaH2RNGE9OoslVRohzWQ8pcX8u';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MIN_PASSWORD_LEN = 8;

function getWebJwtSecret() {
    if (process.env.WEB_JWT_SECRET && String(process.env.WEB_JWT_SECRET).trim()) {
        return String(process.env.WEB_JWT_SECRET).trim();
    }
    // Lazy require: ../config/env throws at load when JWT_SECRET is unset;
    // web handlers only need the secret at sign/verify time.
    return require('../config/env').JWT_SECRET;
}

function validateWebEmail(email) {
    return typeof email === 'string' && EMAIL_RE.test(email.trim().toLowerCase());
}

// ZD-BE-03 (2026-12-06): logs must never carry a full email (PII in
// platform logs). Mask to first char + domain: a***@example.com.
function maskEmailForLog(email) {
    const s = String(email || '');
    const at = s.indexOf('@');
    if (at <= 0) return '***';
    return s[0] + '***@' + s.slice(at + 1);
}

function validateWebPassword(password) {
    return typeof password === 'string' && password.length >= MIN_PASSWORD_LEN;
}

function signWebToken(webUser) {
    return jwt.sign(
        { type: 'web', sub: String(webUser._id), email: webUser.email },
        getWebJwtSecret(),
        { expiresIn: WEB_TOKEN_TTL }
    );
}

function verifyWebToken(token) {
    return jwt.verify(token, getWebJwtSecret());
}

// ADMIN USERS ENRICHMENT (2026-12-06): derived plan label for the
// admin panel. Vocabulary follows the User model (proPlan enum
// none|trial|monthly|yearly|lifetime + isPro + role) — no invented
// tiers. 'Premium' is not a code concept; Pro/Monthly/Yearly/Lifetime
// are the real ones.
function planLabelFor(u) {
    if (!u) return 'Free';
    // Trial kabhi Premium nahi; expiry guzri to Free (2026-12-09).
    const label = require('../services/premiumService').premiumLabel(u);
    if (label !== 'Free') return label;
    if (u.role === 'vip') return 'VIP';
    return 'Free';
}

function planExpiredFor(u) {
    if (!u || u.proPlan === 'lifetime' || !u.planExpiryDate) return false;
    const t = new Date(u.planExpiryDate).getTime();
    return Number.isFinite(t) && t < Date.now();
}

// Payment summary per username (PaymentProof is keyed by username).
// Pure reducer — screenshot bytes are NEVER part of this shape.
function summarizePayments(proofs) {
    const byUser = {};
    for (const p of proofs || []) {
        const key = p.username;
        if (!key) continue;
        if (!byUser[key]) {
            byUser[key] = { totalPaid: 0, approvedCount: 0, pendingCount: 0, rejectedCount: 0, lastPayment: null };
        }
        const s = byUser[key];
        if (p.status === 'approved') { s.approvedCount += 1; s.totalPaid += Number(p.amount) || 0; }
        else if (p.status === 'pending') { s.pendingCount += 1; }
        else if (p.status === 'rejected') { s.rejectedCount += 1; }
        // proofs arrive newest-first; first seen per user = last payment.
        if (!s.lastPayment) {
            s.lastPayment = {
                amount: Number(p.amount) || 0,
                method: p.method || '',
                status: p.status || '',
                requestedPlan: p.requestedPlan || '',
                createdAt: p.createdAt || null
            };
        }
    }
    return byUser;
}

// SECURITY: explicit allowlist for web-user objects sent to clients.
// NEVER includes passwordHash (also select:false in the schema).
// Web (patcher-site) accounts have no credits/plan/payments system —
// the enrichment keys are present with null/0 so the panel renders
// one consistent shape; '—' in the UI, never fake numbers.
function toSafeWebUser(u) {
    if (!u) return null;
    return {
        id: u._id ? u._id.toString() : undefined,
        email: u.email,
        name: u.name || '',
        username: null,
        status: u.status,
        lastLoginAt: u.lastLoginAt || null,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt,
        source: 'web',
        autoDownload: false,
        credits: null,
        promoCredits: null,
        creditsEarned: null,
        isPro: false,
        proPlan: null,
        planLabel: null,
        planExpiry: null,
        planExpiryDate: null,
        planExpired: false,
        role: null,
        videosPatched: null,
        videosEnhanced4K: null,
        payments: null
    };
}

// ADMIN WEB-USERS FIX (2026-12-04): same allowlist shape for app/PWA
// accounts (User model). Field mapping for the panel: lastActiveAt is
// the app's last-login stamp; status 'banned' maps to the panel's
// 'disabled' vocabulary; email may be '' (username-only accounts) — the
// panel falls back to '@username'. NEVER includes passwordHash/token/
// customGeminiKey/fcmToken — this mapper only copies the fields below
// (passwordHash/customGeminiKey/fcmToken are also select:false in the
// schema; token is not, so this allowlist is its barrier).
function toSafeAppUser(u) {
    if (!u) return null;
    const stats = u.stats || {};
    return {
        id: u._id ? u._id.toString() : undefined,
        email: u.email || '',
        name: u.name || '',
        username: u.username || null,
        status: u.status === 'banned' ? 'disabled' : 'active',
        lastLoginAt: u.lastActiveAt || null,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt || u.lastActiveAt || null,
        source: 'app',
        registeredVia: u.registeredVia || '',
        autoDownload: u.autoDownload === true,
        // DEVICE SESSION + NEW YEAR OFFER (2026-12-31)
        linkedDevices: Number(u.linkedDevices) || 0,
        newYearOfferUsedToday: require('../services/newYearOffer').offerUsedToday(u),
        // ADMIN USERS ENRICHMENT (2026-12-06): credits/plan/usage for
        // the Site Admin list. Read-only copies — credits logic and
        // hold/commit live in creditController/ledgerService, untouched.
        credits: Number(u.credits) || 0,
        promoCredits: Number(u.promoCredits) || 0,
        creditsEarned: Number(u.creditsEarned) || 0,
        isPro: require('../services/premiumService').effectivePremium(u),
        proPlan: u.proPlan || 'none',
        planLabel: planLabelFor(u),
        planExpiry: u.planExpiry || '',
        planExpiryDate: u.planExpiryDate || null,
        planExpired: planExpiredFor(u),
        role: u.role || 'user',
        videosPatched: Number(stats.videosPatched) || 0,
        videosEnhanced4K: Number(stats.videosEnhanced4K) || 0,
        // Filled by listWebUsers from PaymentProof; null = not loaded.
        payments: null
    };
}

function createWebAuthHandlers(deps = {}) {
    const WebUserModel = deps.WebUserModel || DefaultWebUser;
    // Admin handlers only. deps.AppUserModel === null disables the app
    // side (tests); undefined uses the real User model.
    const AppUserModel = deps.AppUserModel === null ? null : (deps.AppUserModel || DefaultAppUser);
    // Payments enrichment (2026-12-06): deps.PaymentProofModel === null
    // disables it; undefined uses the real model, but the list handler
    // only queries it when injected (tests) or mongoose is connected —
    // a buffered query against a dead connection must never hang the list.
    const PaymentProofModel = deps.PaymentProofModel === null ? null : (deps.PaymentProofModel || DefaultPaymentProof);
    const paymentsInjected = !!deps.PaymentProofModel;
    const db = deps.db || { connect: connectToDatabase, isConnected: isDbConnected };

    async function ensureDb(res) {
        await db.connect();
        if (!db.isConnected()) {
            res.status(503).json({ success: false, error: 'Database offline. Please try again.', errorCode: 'DB_OFFLINE' });
            return false;
        }
        return true;
    }

    async function register(req, res) {
        try {
            if (!(await ensureDb(res))) return;
            const body = req.body || {};
            const email = String(body.email || '').trim().toLowerCase();
            const password = body.password;
            if (!validateWebEmail(email)) {
                return res.status(400).json({ success: false, error: 'A valid email address is required.', errorCode: 'EMAIL_INVALID' });
            }
            if (!validateWebPassword(password)) {
                return res.status(400).json({ success: false, error: `Password must be at least ${MIN_PASSWORD_LEN} characters.`, errorCode: 'PASSWORD_WEAK' });
            }
            const existing = await WebUserModel.findOne({ email });
            if (existing) {
                return res.status(409).json({ success: false, error: 'An account with this email already exists.', errorCode: 'EMAIL_EXISTS' });
            }
            const passwordHash = bcrypt.hashSync(String(password), 10);
            const created = await WebUserModel.create({ email, passwordHash });
            // Log masked email + outcome only — never the password/hash.
            console.log(`[web-auth] register ok email=${maskEmailForLog(email)}`);
            return res.status(201).json({ success: true, token: signWebToken(created), user: toSafeWebUser(created) });
        } catch (e) {
            console.error('[web-auth] register error:', e.message);
            return res.status(500).json({ success: false, error: 'Registration failed. Please try again.' });
        }
    }

    async function login(req, res) {
        try {
            if (!(await ensureDb(res))) return;
            const body = req.body || {};
            const email = String(body.email || '').trim().toLowerCase();
            const password = body.password;
            if (!email || !password) {
                return res.status(400).json({ success: false, error: 'Email and password are required.', errorCode: 'MISSING_FIELDS' });
            }
            // Generic failure for every credential problem (unknown email,
            // wrong password, disabled account) — no user enumeration.
            if (!validateWebEmail(email)) {
                return res.status(401).json({ success: false, error: GENERIC_LOGIN_ERROR, errorCode: 'INVALID_CREDENTIALS' });
            }
            const user = await WebUserModel.findOne({ email }).select('+passwordHash');
            // GOLDEN-100 #39: always run the bcrypt compare (against the
            // dummy hash when there is no usable stored hash) so missing,
            // disabled and wrong-password logins all cost the same time.
            const hashToCheck = (user && user.passwordHash) ? user.passwordHash : DUMMY_PASSWORD_HASH;
            let passwordOk = false;
            try { passwordOk = bcrypt.compareSync(String(password), hashToCheck); } catch (_) { passwordOk = false; }
            if (!user || user.status !== 'active' || !passwordOk) {
                console.log(`[web-auth] login failed email=${maskEmailForLog(email)}`);
                return res.status(401).json({ success: false, error: GENERIC_LOGIN_ERROR, errorCode: 'INVALID_CREDENTIALS' });
            }
            if (typeof user.save === 'function') {
                try { user.lastLoginAt = new Date(); await user.save(); } catch (_) { /* last-login is best-effort */ }
            }
            console.log(`[web-auth] login ok email=${maskEmailForLog(email)}`);
            return res.json({ success: true, token: signWebToken(user), user: toSafeWebUser(user) });
        } catch (e) {
            console.error('[web-auth] login error:', e.message);
            return res.status(500).json({ success: false, error: 'Login failed. Please try again.' });
        }
    }

    // GET /api/web/me — the site gate calls this to verify a stored token.
    async function getMe(req, res) {
        return res.json({ success: true, user: toSafeWebUser(req.webUser) });
    }

    // --- Site admin (admin panel "Site" section; admin JWT only) ---

    // ADMIN WEB-USERS FIX (2026-12-04): merged list — patcher-site
    // WebUser rows + app/PWA User rows, each tagged with its source,
    // newest first. The PWA registers into the User collection, so a
    // WebUser-only list showed "0 of 0" while PWA users existed.
    async function listWebUsers(req, res) {
        try {
            if (!(await ensureDb(res))) return;
            const webDocs = await WebUserModel.find({}).sort({ createdAt: -1 });
            let users = webDocs.map(toSafeWebUser);
            if (AppUserModel) {
                const appDocs = await AppUserModel.find({}).sort({ createdAt: -1 });
                users = users.concat(appDocs.map(toSafeAppUser));
            }
            // Payments enrichment (2026-12-06): one bounded query keyed
            // by username (PaymentProof.username), newest first.
            // screenshotData/screenshotUrl are excluded — financial PII
            // image bytes never leave through a list endpoint. A
            // payments failure degrades to payments:null, never a 500.
            const canQueryPayments = PaymentProofModel && (paymentsInjected || mongoose.connection.readyState === 1);
            if (canQueryPayments) {
                try {
                    const usernames = users.filter((x) => x.source === 'app' && x.username).map((x) => x.username);
                    if (usernames.length) {
                        const proofs = await PaymentProofModel
                            .find({ username: { $in: usernames } })
                            .select('-screenshotData -screenshotUrl')
                            .sort({ createdAt: -1 });
                        const byUser = summarizePayments(proofs);
                        for (const x of users) {
                            if (x.source === 'app' && x.username && byUser[x.username]) {
                                x.payments = byUser[x.username];
                            }
                        }
                    }
                } catch (pe) {
                    console.error('[web-auth] payments enrichment skipped:', pe.message);
                }
            }
            // Linked devices gin-ti (hash kabhi nahi), best-effort.
            try {
                if (mongoose.connection.readyState === 1) {
                    const Device = require('../models/Device');
                    const counts = await Device.aggregate([
                        { $match: { revokedAt: null, userId: { $ne: null } } },
                        { $group: { _id: '$userId', n: { $sum: 1 } } }
                    ]);
                    const byId = new Map(counts.map((c) => [String(c._id), c.n]));
                    for (const x of users) if (x.source === 'app') x.linkedDevices = byId.get(String(x.id)) || 0;
                }
            } catch (_) { /* gin-ti na mile to list phir bhi chalegi */ }
            users.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
            return res.json({ success: true, users, count: users.length, newYearOffer: await require('../services/newYearOffer').loadOfferState() });
        } catch (e) {
            console.error('[web-auth] list error:', e.message);
            return res.status(500).json({ success: false, error: 'Could not list web users.' });
        }
    }

    // Resolve which model an admin update/delete targets. Explicit
    // source ('web'|'app') wins; missing source (old cached panel) tries
    // WebUser first, then User. Returns { model, isApp } or null when an
    // explicit-but-invalid source was sent.
    function resolveAdminTarget(source) {
        if (source === 'web') return { model: WebUserModel, isApp: false };
        if (source === 'app') return AppUserModel ? { model: AppUserModel, isApp: true } : null;
        if (source === undefined || source === null || source === '') return { model: null, isApp: false };
        return null;
    }

    async function updateWebUser(req, res) {
        try {
            if (!(await ensureDb(res))) return;
            const id = String(req.params.id || '');
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ success: false, error: 'Invalid user id.', errorCode: 'INVALID_ID' });
            }
            const disabled = req.body && req.body.disabled;
            // ADMIN USER EDIT (2026-12-06): the panel's Edit modal also
            // sends `name` (display name). Either field may come alone;
            // at least one must be present and valid. Old panel calls
            // ({disabled, source}) behave exactly as before.
            const rawName = req.body && req.body.name;
            const hasDisabled = typeof disabled === 'boolean';
            const hasName = rawName !== undefined;
            if (hasName && (typeof rawName !== 'string' || rawName.trim().length > 100)) {
                return res.status(400).json({ success: false, error: 'Field "name" must be a string of at most 100 characters.', errorCode: 'INVALID_BODY' });
            }
            if (!hasDisabled && !hasName) {
                return res.status(400).json({ success: false, error: 'Field "disabled" (true/false) or "name" is required.', errorCode: 'INVALID_BODY' });
            }
            const cleanName = hasName ? rawName.trim() : undefined;
            const target = resolveAdminTarget(req.body && req.body.source);
            if (!target) {
                return res.status(400).json({ success: false, error: 'Field "source" must be "web" or "app".', errorCode: 'INVALID_BODY' });
            }
            // App rows: disable = status 'banned' (the User enum); web
            // rows keep 'disabled'. No source sent (old panel): web first,
            // then app — the row's own model is the one that matches.
            let doc = null;
            let isApp = target.isApp;
            // Patch builder: status only when `disabled` was sent, name
            // only when sent — a name-only edit never flips status.
            const patchFor = (appRow) => {
                const p = {};
                if (hasDisabled) p.status = appRow ? (disabled ? 'banned' : 'active') : (disabled ? 'disabled' : 'active');
                if (cleanName !== undefined) p.name = cleanName;
                return p;
            };
            if (target.model) {
                doc = await target.model.findByIdAndUpdate(id, patchFor(isApp), { new: true });
            } else {
                doc = await WebUserModel.findByIdAndUpdate(id, patchFor(false), { new: true });
                if (!doc && AppUserModel) {
                    doc = await AppUserModel.findByIdAndUpdate(id, patchFor(true), { new: true });
                    isApp = !!doc;
                }
            }
            if (!doc) {
                return res.status(404).json({ success: false, error: 'Web user not found.', errorCode: 'NOT_FOUND' });
            }
            return res.json({ success: true, user: isApp ? toSafeAppUser(doc) : toSafeWebUser(doc) });
        } catch (e) {
            console.error('[web-auth] update error:', e.message);
            return res.status(500).json({ success: false, error: 'Could not update web user.' });
        }
    }

    async function deleteWebUser(req, res) {
        try {
            if (!(await ensureDb(res))) return;
            const id = String(req.params.id || '');
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ success: false, error: 'Invalid user id.', errorCode: 'INVALID_ID' });
            }
            const target = resolveAdminTarget(req.query && req.query.source);
            if (!target) {
                return res.status(400).json({ success: false, error: 'Query "source" must be "web" or "app".', errorCode: 'INVALID_BODY' });
            }
            let doc = null;
            let isApp = target.isApp;
            if (target.model) {
                doc = await target.model.findByIdAndDelete(id);
            } else {
                doc = await WebUserModel.findByIdAndDelete(id);
                if (!doc && AppUserModel) {
                    doc = await AppUserModel.findByIdAndDelete(id);
                    isApp = !!doc;
                }
            }
            if (!doc) {
                return res.status(404).json({ success: false, error: 'Web user not found.', errorCode: 'NOT_FOUND' });
            }
            console.log(`[web-auth] deleted ${isApp ? 'app' : 'web'} user ${isApp ? `username=${doc.username}` : `email=${maskEmailForLog(doc.email)}`}`);
            return res.json({ success: true, message: 'Web user deleted.' });
        } catch (e) {
            console.error('[web-auth] delete error:', e.message);
            return res.status(500).json({ success: false, error: 'Could not delete web user.' });
        }
    }

    return { register, login, getMe, listWebUsers, updateWebUser, deleteWebUser };
}

module.exports = {
    createWebAuthHandlers,
    validateWebEmail,
    validateWebPassword,
    signWebToken,
    verifyWebToken,
    getWebJwtSecret,
    toSafeWebUser,
    toSafeAppUser,
    planLabelFor,
    planExpiredFor,
    summarizePayments,
    WEB_TOKEN_TTL,
    GENERIC_LOGIN_ERROR
};

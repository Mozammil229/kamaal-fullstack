const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const passwordResetController = require('../controllers/passwordResetController');
const { authenticateUser } = require('../middleware/auth');
const { checkDeviceBan } = require('../middleware/deviceBan');
const { rateLimit } = require('../middleware/rateLimit');

// v91 (BugHunter backend F27): registration was unthrottled — mass account
// creation for referral farming / quota abuse. 5 registrations/min per IP.
const registerRateLimit = rateLimit({ windowMs: 60 * 1000, max: 5, message: 'Too many registrations. Try again in a minute.' });

// SECURITY FIX (#9): simple per-IP login throttle (best-effort in-memory;
// Vercel serverless instances each keep their own bucket).
const loginAttempts = new Map();
function loginRateLimit(req, res, next) {
    const key = req.ip || req.headers['x-forwarded-for'] || 'unknown';
    const now = Date.now();
    const windowMs = 60 * 1000;
    const max = 10;
    let entry = loginAttempts.get(key);
    if (!entry || now - entry.start > windowMs) entry = { start: now, count: 0 };
    entry.count += 1;
    loginAttempts.set(key, entry);
    // SECURITY (2026-12-10): evict expired/oldest instead of clear() —
    // a key flood must not reset live login buckets (see rateLimit.js).
    if (loginAttempts.size > 2000) {
        for (const [k, v] of loginAttempts) {
            if (loginAttempts.size <= 2000) break;
            if (now - v.start > windowMs) loginAttempts.delete(k);
        }
        for (const k of loginAttempts.keys()) {
            if (loginAttempts.size <= 2000) break;
            if (k !== key) loginAttempts.delete(k);
        }
    }
    if (entry.count > max) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((entry.start + windowMs - now) / 1000)))); // 4D (W4): every 429 carries Retry-After (seconds until this bucket resets).
        return res.status(429).json({ success: false, error: 'Too many login attempts. Try again in a minute.' });
    }
    next();
}

// STAGE B (2026-12-05): per-identifier login throttle — the legacy login
// had only the 10/min per-IP bucket, so a distributed guess against ONE
// account was unbounded per-account. Mirrors the pwaAuth 5/min per-user
// limiter (shared rateLimit, so 429s carry Retry-After). Keyed on the
// normalized identifier (username/email/phone) when present.
const loginUserRateLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    keyFn: (req) => {
        const id = String(req.body?.email || req.body?.username || req.body?.phone || '').trim().toLowerCase();
        return id ? `login-user:${id}` : null;
    },
    message: 'Too many login attempts for this account. Try again in a minute.'
});

router.post('/register', registerRateLimit, checkDeviceBan, authController.register);
router.post('/login', loginRateLimit, loginUserRateLimit, checkDeviceBan, authController.login);
// ANTIGRAVITY LOGIN (2026-12-02): Google Sign-In — verifies the ID token
// server-side, find-or-creates by verified email, same session shape as
// password login. Same per-IP throttle as /login.
router.post('/google', loginRateLimit, checkDeviceBan, authController.googleLogin);
// GOLDEN-100 G2 (2026-12-05) — WhatsApp OTP password reset throttles.
// Request: per-IP 20/10min (stops bulk abuse) AND per-phone 3/10min
// (stops WhatsApp spam against one number — the real guard). Verify:
// per-IP 30/min AND per-phone 10/10min, on top of the per-code 5-attempt
// cap in the controller. Shared rateLimit, so 429s carry Retry-After.
const resetPhoneKey = (prefix) => (req) => {
    const digits = String(req.body?.phone || '').replace(/\D/g, '');
    return digits ? `${prefix}:${digits}` : null;
};
const resetRequestIpLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 20, message: 'Too many reset requests. Try again later.' });
const resetRequestPhoneLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 3, keyFn: resetPhoneKey('reset-req-phone'), message: 'Too many reset requests for this number. Try again later.' });
const resetVerifyIpLimit = rateLimit({ windowMs: 60 * 1000, max: 30, message: 'Too many attempts. Try again in a minute.' });
const resetVerifyPhoneLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 10, keyFn: resetPhoneKey('reset-verify-phone'), message: 'Too many attempts for this number. Try again later.' });

router.post('/password-reset/request', resetRequestIpLimit, resetRequestPhoneLimit, passwordResetController.requestReset);
router.post('/password-reset/verify', resetVerifyIpLimit, resetVerifyPhoneLimit, passwordResetController.verifyReset);

// v91 (BugHunter frontback F7): the app never called logout — the token
// stayed valid after the user "logged out". The app now calls this on logout.
router.post('/logout', authenticateUser, authController.userLogout);
// PHASE F — transport encryption: public RSA key for opportunistic
// password encryption (public route; needed pre-login).
router.get('/pubkey', authController.serverPubkey);
// SECURITY FIX (#3): /verify requires auth and returns an allowlisted user
// object (no passwordHash / customGeminiKey).
router.get('/verify', authenticateUser, authController.verify);

module.exports = router;
module.exports.loginRateLimit = loginRateLimit;
// STAGE B (2026-12-05): exported so the /api/register alias in app.js gets
// the same 5/min per-IP throttle as /api/auth/register (it had none).
module.exports.registerRateLimit = registerRateLimit;
module.exports.loginUserRateLimit = loginUserRateLimit;

const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { authenticateUser } = require('../middleware/auth');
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
    if (loginAttempts.size > 2000) loginAttempts.clear();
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

router.post('/register', registerRateLimit, authController.register);
router.post('/login', loginRateLimit, loginUserRateLimit, authController.login);
// ANTIGRAVITY LOGIN (2026-12-02): Google Sign-In — verifies the ID token
// server-side, find-or-creates by verified email, same session shape as
// password login. Same per-IP throttle as /login.
router.post('/google', loginRateLimit, authController.googleLogin);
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

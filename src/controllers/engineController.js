const crypto = require('crypto');
const env = require('../config/env');
const { serverError } = require('../utils/serverError');

// PROFILE ARCHITECTURE (2026-12-02) — GET /api/engine/key
//
// The PWA patch engine ships as an AES-256-GCM-encrypted blob
// (engine-<keyId>.enc, built at frontend build time). The decryption
// key is NEVER in the frontend bundle: it is served here, only to a
// JWT-authenticated user, and the client decrypts in memory inside a
// Web Worker. Stealing the .enc file alone is useless (no key = no
// decrypt). Honest boundary: a determined attacker WITH a valid
// account and runtime access can still extract code from memory —
// this endpoint raises the bar from "download one file" to "must hold
// a live account and instrument the runtime"; it does not claim
// absolute impossibility.
//
// Fail closed: when ENGINE_ENCRYPTION_KEY is unset or malformed the
// endpoint answers 503 — it never invents a fallback key.

function parseEngineKey() {
    const raw = String(env.ENGINE_ENCRYPTION_KEY || '').trim();
    if (!raw) return null;
    let buf;
    try {
        buf = Buffer.from(raw, 'base64');
    } catch (_) {
        return null;
    }
    if (!buf || buf.length !== 32) return null;
    return buf;
}

function engineKeyId(keyBuf) {
    return crypto.createHash('sha256').update(keyBuf).digest('hex').slice(0, 8);
}

async function getEngineKey(req, res) {
    // Route uses authenticateUser — a username on the verified token is
    // required; the key is never served anonymously.
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Authentication required.' });

    // SECURITY M6 (2026-12-31): engine key sirf valid patch hold +
    // method haq par. Pehle koi bhi login user key le sakta tha.
    // Hold token header x-patch-auth-token ya query authToken se
    // aata hai; hold zinda (unused, unexpired, patch purpose) hona
    // chahiye, aur Premium method par user ka Premium haq bhi
    // dobara check hota hai (Trial != Premium). Deployed PWA bundle
    // mein is endpoint ka caller nahi mila (2026-12-31 grep) — gate
    // sakht hai, asal patch flow authorize ke baad hi key mangega.
    try {
        const holdToken = String(req.headers['x-patch-auth-token'] || req.query?.authToken || '').trim();
        if (!holdToken) {
            return res.status(403).json({ success: false, code: 'ENGINE_HOLD_REQUIRED', error: 'Patch authorize karo, phir engine milega.' });
        }
        const { connectToDatabase, isDbConnected } = require('../config/db');
        await connectToDatabase();
        if (!isDbConnected()) {
            return res.status(503).json({ success: false, error: 'Database offline.' });
        }
        const PatchAuthorization = require('../models/PatchAuthorization');
        const hold = await PatchAuthorization.findOne({
            token: holdToken, username, used: false, expiresAt: { $gt: new Date() }
        }).lean();
        if (!hold || (hold.purpose || 'patch') !== 'patch') {
            return res.status(403).json({ success: false, code: 'ENGINE_HOLD_INVALID', error: 'Patch authorization valid nahi hai. Dobara authorize karo.' });
        }
        const { isPremiumMethod } = require('../patch/pwaMethods');
        if (hold.methodId && isPremiumMethod(hold.methodId)) {
            const User = require('../models/User');
            const user = await User.findOne({ username }).lean();
            const premium = user && require('../services/premiumService').effectivePremium(user)
                && require('../services/planService').isProActive(user);
            if (!premium) {
                return res.status(403).json({ success: false, code: 'NEEDS_PRO', error: 'Ye method sirf Premium members ke liye hai.' });
            }
        }
        const keyBuf = parseEngineKey();
        if (!keyBuf) {
            return res.status(503).json({ success: false, error: 'Engine key is not configured on the server.' });
        }
        res.setHeader('Cache-Control', 'no-store');
        return res.json({
            success: true,
            key: keyBuf.toString('base64'),
            keyId: engineKeyId(keyBuf),
            algorithm: 'AES-256-GCM'
        });
    } catch (e) {
        return serverError(res, e);
    }
}

module.exports = { getEngineKey, parseEngineKey, engineKeyId };

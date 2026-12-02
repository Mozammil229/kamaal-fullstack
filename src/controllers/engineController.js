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

    try {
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

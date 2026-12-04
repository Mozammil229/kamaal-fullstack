'use strict';

// Vercel Cron auth (extracted pattern from routes/donutRoutes.js
// cronOnlyAuth, 2026-12-04 for the screenshot-retention purge cron).
// Vercel Cron sends GET with `Authorization: Bearer <CRON_SECRET>`;
// Vercel auto-provisions CRON_SECRET when a `crons` entry deploys.
// Timing-safe compare so the secret cannot be probed byte-by-byte.
// If CRON_SECRET is unset the cron path is CLOSED (401) — callers
// must have a non-cron fallback (screenshot retention also lazy-purges
// on admin/user request paths).
//
// State-changing GETs must use THIS (cron-secret only), never cookie
// admin auth: a top-level GET navigation sends Lax cookies, so cookie
// auth on a mutating GET is a CSRF hole (see donutRoutes 4E F-03 note).

const crypto = require('crypto');
const env = require('../config/env');

function cronOnlyAuth(req, res, next) {
    const secret = (env.CRON_SECRET || '').trim();
    const auth = req.headers['authorization'] || '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    if (secret && token && token.length === secret.length) {
        try {
            if (crypto.timingSafeEqual(Buffer.from(token), Buffer.from(secret))) {
                return next();
            }
        } catch (_) {
            // Lengths are equal-checked above; fall through to 401.
        }
    }
    return res.status(401).json({ success: false, error: 'Unauthorized: cron secret required.' });
}

module.exports = { cronOnlyAuth };

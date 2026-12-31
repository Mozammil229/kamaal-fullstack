'use strict';

// v91 — shared in-memory rate limiter (BugHunter backend F15).
// Best-effort per-instance buckets, same pattern as the existing limiters
// (aiRoutes/login). On Vercel the bucket is per-instance, not per-user —
// it stops casual abuse, not a distributed attack. DB-backed limiting is
// a future step, not this hotfix.

const { clientIp } = require('../utils/clientIp');

// SECURITY L1 (2026-12-31): shared bucket eviction — flood se poora
// map clear() karna sab buckets reset kar deta tha (login guessing
// bucket bhi). Ab har limiter yahi istemal karta hai: pehle expired,
// phir single-hit (flood khud), phir sab se purane — asal history
// wala bucket sab se aakhir mein jata hai. keepKey kabhi nahi urta.
// Entry shapes: {start,count} ya timestamp array (message/social).
function evictBuckets(buckets, { maxSize = 5000, windowMs = 60000, now = Date.now(), keepKey = null } = {}) {
    if (buckets.size <= maxSize) return;
    const startOf = (v) => Array.isArray(v) ? (v.length ? v[v.length - 1] : 0) : (v && v.start) || 0;
    const countOf = (v) => Array.isArray(v) ? v.length : (v && v.count) || 0;
    for (const [k, v] of buckets) {
        if (buckets.size <= maxSize) break;
        if (k !== keepKey && now - startOf(v) > windowMs) buckets.delete(k);
    }
    for (const [k, v] of buckets) {
        if (buckets.size <= maxSize) break;
        if (k !== keepKey && countOf(v) <= 1) buckets.delete(k);
    }
    for (const k of buckets.keys()) {
        if (buckets.size <= maxSize) break;
        if (k !== keepKey) buckets.delete(k);
    }
}

function rateLimit({ windowMs, max, keyFn, message }) {
    const buckets = new Map();
    return function (req, res, next) {
        const key = (keyFn ? keyFn(req) : null) || req.user?.username || clientIp(req);
        const now = Date.now();
        let entry = buckets.get(key);
        if (!entry || now - entry.start > windowMs) entry = { start: now, count: 0 };
        entry.count += 1;
        buckets.set(key, entry);
        evictBuckets(buckets, { windowMs, now, keepKey: key });
        if (entry.count > max) {
            // 4D (W2, §4.8 rule 8): every 429 carries Retry-After (seconds
            // until this bucket resets) so honest clients can back off.
            const retryAfter = Math.max(1, Math.ceil((entry.start + windowMs - now) / 1000));
            res.setHeader('Retry-After', String(retryAfter));
            return res.status(429).json({ success: false, error: message || 'Too many requests. Please slow down.' });
        }
        next();
    };
}

module.exports = { rateLimit, evictBuckets };

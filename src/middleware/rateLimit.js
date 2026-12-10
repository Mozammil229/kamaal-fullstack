'use strict';

// v91 — shared in-memory rate limiter (BugHunter backend F15).
// Best-effort per-instance buckets, same pattern as the existing limiters
// (aiRoutes/login). On Vercel the bucket is per-instance, not per-user —
// it stops casual abuse, not a distributed attack. DB-backed limiting is
// a future step, not this hotfix.

function rateLimit({ windowMs, max, keyFn, message }) {
    const buckets = new Map();
    return function (req, res, next) {
        const key = (keyFn ? keyFn(req) : null) || req.user?.username || req.ip || 'unknown';
        const now = Date.now();
        let entry = buckets.get(key);
        if (!entry || now - entry.start > windowMs) entry = { start: now, count: 0 };
        entry.count += 1;
        buckets.set(key, entry);
        // SECURITY (2026-12-10): NEVER clear() the whole map — flooding
        // 5001 distinct keys used to reset EVERY bucket, including a
        // per-account login bucket mid-guessing-attack. Evict expired
        // entries first, then oldest-inserted, keeping live buckets.
        if (buckets.size > 5000) {
            for (const [k, v] of buckets) {
                if (buckets.size <= 5000) break;
                if (now - v.start > windowMs) buckets.delete(k);
            }
            // Single-hit buckets (the flood itself) go before buckets
            // with real history — an account mid-attack keeps its count.
            for (const [k, v] of buckets) {
                if (buckets.size <= 5000) break;
                if (k !== key && v.count <= 1) buckets.delete(k);
            }
            for (const k of buckets.keys()) {
                if (buckets.size <= 5000) break;
                if (k !== key) buckets.delete(k);
            }
        }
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

module.exports = { rateLimit };

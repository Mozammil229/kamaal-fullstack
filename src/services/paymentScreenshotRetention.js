'use strict';

// PAYMENT SCREENSHOT RETENTION (2026-12-04, owner order: "wo screenshot
// 2 din bad automatic delete permanent").
//
// The payment-proof screenshot is financial PII. Its image bytes are
// PERMANENTLY deleted 2 days (48h) after submission. The proof RECORD
// (username / package / amount / method / TID / status / time) stays
// forever — only the image is purged, and the record is marked
// (screenshotDeletedAt + screenshotDeleteReason='expired') so admin UI
// can honestly say "screenshot expired (auto-deleted)".
//
// Mechanism: Vercel serverless has no always-on process, so retention
// runs two ways —
//   1. LAZY PURGE: sweep expired screenshots whenever proofs are
//      listed / fetched / submitted (wired in adminController +
//      creditController). This guarantees no admin ever SEES an
//      expired image even if the cron never fires.
//   2. DAILY CRON: GET /api/admin/payments/purge-screenshots
//      (Vercel Cron, cron-secret auth — same pattern as donutRoutes)
//      so bytes are physically removed even when nobody visits.
// Deletion is permanent: the base64 bytes are overwritten with ''
// in the document, not merely hidden. Image contents are never
// logged here (only counts).

const PaymentProof = require('../models/PaymentProof');

const SCREENSHOT_RETENTION_MS = 48 * 60 * 60 * 1000; // 2 days
const SCREENSHOT_DELETE_REASON_EXPIRED = 'expired';

// Pure: is this proof's screenshot past the retention window?
function isScreenshotExpired(proof, now = new Date()) {
    if (!proof || !proof.createdAt) return false;
    const created = new Date(proof.createdAt).getTime();
    if (Number.isNaN(created)) return false;
    return now.getTime() - created >= SCREENSHOT_RETENTION_MS;
}

// Pure: honest state for one proof —
//   'available' (bytes present, within window)
//   'expired'   (was submitted, purged by retention)
//   'none'      (no screenshot was ever attached)
function screenshotState(proof, now = new Date()) {
    if (!proof) return 'none';
    if (proof.screenshotData) {
        return isScreenshotExpired(proof, now) ? 'expired' : 'available';
    }
    if (proof.screenshotDeletedAt || proof.screenshotDeleteReason) return 'expired';
    return 'none';
}

// Physically remove image bytes from every proof older than the
// retention window. Returns how many proofs were purged. Idempotent:
// already-purged proofs have empty screenshotData and are skipped.
async function purgeExpiredScreenshots(now = new Date()) {
    const cutoff = new Date(now.getTime() - SCREENSHOT_RETENTION_MS);
    const result = await PaymentProof.updateMany(
        {
            screenshotData: { $nin: ['', null] },
            createdAt: { $lte: cutoff }
        },
        {
            $set: {
                screenshotData: '',
                screenshotDeletedAt: now,
                screenshotDeleteReason: SCREENSHOT_DELETE_REASON_EXPIRED
            }
        }
    );
    return (result && (result.modifiedCount ?? result.nModified)) || 0;
}

// Best-effort lazy purge for request paths: retention must never break
// the request that triggered it (list / fetch / submit still succeed).
async function purgeExpiredScreenshotsSafe(now = new Date()) {
    try {
        return await purgeExpiredScreenshots(now);
    } catch (_) {
        return 0;
    }
}

// Purge ONE proof if its screenshot is expired. Used by the admin
// image endpoint so an expired image is never served, even between
// sweeps. Returns true when bytes were removed by this call.
async function purgeScreenshotIfExpired(proof, now = new Date()) {
    if (!proof || !proof.screenshotData || !isScreenshotExpired(proof, now)) {
        return false;
    }
    await PaymentProof.updateOne(
        { _id: proof._id },
        {
            $set: {
                screenshotData: '',
                screenshotDeletedAt: now,
                screenshotDeleteReason: SCREENSHOT_DELETE_REASON_EXPIRED
            }
        }
    );
    return true;
}

module.exports = {
    SCREENSHOT_RETENTION_MS,
    SCREENSHOT_DELETE_REASON_EXPIRED,
    isScreenshotExpired,
    screenshotState,
    purgeExpiredScreenshots,
    purgeExpiredScreenshotsSafe,
    purgeScreenshotIfExpired
};

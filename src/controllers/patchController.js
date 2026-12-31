'use strict';

const crypto = require('crypto');
const { serverError } = require('../utils/serverError');
const { connectToDatabase, isDbConnected } = require('../config/db');
const User = require('../models/User');
const PatchRecipe = require('../models/PatchRecipe');
const { getRecipe } = require('../patch/methods');

// Recipe lifetime: 5 minutes. The client must fetch + use the recipe inside
// this window; afterwards the row is unusable and TTL-deleted.
const RECIPE_TTL_MS = 5 * 60 * 1000;

/**
 * PHASE F — POST /api/patch/request
 *
 * Authenticated (JWT) + Kamal ID device-binding check + ~10/hr per-user rate
 * limit (enforced in patchRoutes). The existing authorize-patch credit
 * HOLD is COMMITTED here, not duplicated: the client calls
 * /api/authorize-patch first (1 credit held server-side), then requests
 * the recipe here. This endpoint deducts exactly 1 credit — but ONLY when
 * it atomically consumes a live authorization (P-1b, D-12c): the
 * used:false->true flip is the single-winner lock shared with
 * confirm-patch, so a hold converts to exactly one deduction no matter
 * which commit point runs first. A refused recipe (bad device key, Pro
 * gate, device mismatch, unknown user) consumes NOTHING — the flip runs
 * after every validation passes, and a failed deduct rolls the flip
 * back, leaving the token usable for a retry after top-up.
 *
 * Recovery Phase 3 STEP 1 (A' flag-gated commit): with
 * commitMode === 'confirm' this endpoint does NOT deduct — it atomically
 * claims the recipe slot on the live hold (method '' -> recipe.method,
 * hold extended to 30 min) and issues the recipe against the still-live
 * hold. The deduction then happens at POST /api/confirm-patch after the
 * patch succeeds on-device (release-patch frees the hold on failure), so
 * a failed/abandoned patch costs nothing. Without the flag the legacy
 * deduct-at-issue behavior above is unchanged.
 *
 * Crypto envelope (all fresh per request — this is the replay protection):
 *   1. recipeId  = uuid, nonce = 12 random bytes, aesKey = 32 random bytes
 *   2. recipe JSON (from src/patch/methods.js) encrypted with AES-256-GCM
 *      using the nonce as IV  -> encRecipe = base64(ciphertext | tag)
 *   3. aesKey encrypted with the device's RSA public key (RSA-OAEP-SHA256,
 *      the device generated an ephemeral RSA-2048 keypair) -> encKey
 *   4. row stored {recipeId, username, kamalId, method, used:false, expiresAt}
 *
 * Response: {recipeId, nonce, encKey, encRecipe, expiresAt}.
 *
 * Residual risk (documented honestly): a rooted device could intercept the
 * decrypted recipe in RAM at patch time. Single-use + 5-min TTL + per-user
 * device binding bounds that exposure; the credit ledger and recipe audit
 * remain authoritative server-side.
 */
async function requestRecipe(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline. Patch recipe requires database connection.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Authentication required.' });

    const { method, devicePubkeyPem, deviceId, subMode, authToken, commitMode } = req.body || {};
    const recipe = getRecipe(method);
    if (!recipe) {
        return res.status(400).json({ success: false, error: 'Unknown patch method. Use "normal", "pro", "method3", "method4", "method5" or "method6".' });
    }
    // v91 (BugHunter backend F6): a recipe is issued ONLY against a
    // server-side authorization record created by /api/authorize-patch (1
    // credit held there). The record is consumed atomically here — a
    // client that skips authorize can no longer patch for free.
    // P-1b (D-12c): the consumption happens AFTER every validation below
    // (device key, user, Pro gate, device binding), so a refused recipe
    // never burns the hold — and the flip is immediately followed by the
    // 1-credit commit deduct (rolled back on failure, see below).
    if (!authToken || typeof authToken !== 'string') {
        return res.status(400).json({ success: false, error: 'Patch authorization required. Call /api/authorize-patch first.' });
    }
    const PatchAuthorization = require('../models/PatchAuthorization');
    const { modifyCredits } = require('../services/ledgerService');
    // v91 (BugHunter frontback F15): Moshi serializes an explicit JSON null,
    // and `subMode !== undefined` let null through as "provided" (400 for
    // Method 4). Null is now treated as absent, like undefined.
    if (recipe.method === 'method4' && subMode != null) {
        if (subMode !== 'tiktok' && subMode !== 'instagram') {
            return res.status(400).json({ success: false, error: 'Invalid subMode. Use "tiktok" or "instagram".' });
        }
        recipe.subMode = subMode;
    }

    let deviceKey;
    try {
        if (!devicePubkeyPem || typeof devicePubkeyPem !== 'string') throw new Error('missing');
        deviceKey = crypto.createPublicKey(devicePubkeyPem.trim());
        if (deviceKey.asymmetricKeyType !== 'rsa') throw new Error('not-rsa');
    } catch (_) {
        return res.status(400).json({ success: false, error: 'Invalid device public key (RSA PEM required).' });
    }

    try {
        // VIDVIP Phase 4 cross-purpose guard: recipe sirf patch-purpose
        // hold par milti hai (legacy missing purpose = 'patch'). Vidvip
        // export / live-call token yahan patch authorization nahi hai —
        // purpose kabhi badalta nahi, is liye read-first check mehfooz
        // hai; asal claim neeche atomic hi rehta hai.
        const purposeRow = await PatchAuthorization.findOne({ token: authToken.trim(), username });
        if (purposeRow && (purposeRow.purpose || 'patch') !== 'patch') {
            return res.status(400).json({ success: false, error: 'Patch authorization missing, already used, or expired. Call /api/authorize-patch first.' });
        }
        const user = await User.findOne({ username });
        if (!user) return res.status(404).json({ success: false, error: 'User not found.' });
        if (user.status === 'banned') return res.status(403).json({ success: false, error: 'Account banned.' });

        // Pro recipes are a Pro entitlement: UI gating alone is bypassable,
        // so the server enforces it here too. Method 4 + Method 5 are
        // PRO-gated like Forge (v90 decision); Method 6 is PRO-gated the
        // same way (v92 decision, user-approved on defaults); Method 3
        // stays free.
        // Merge (2026-12-16): BOTH gates — effectivePremium (trial is
        // never premium, deploy rule) AND isProActive (expired Pro no
        // longer unlocks, v148 fix; isPro alone was never flipped off
        // at expiry).
        const { isProActive } = require('../services/planService');
        if ((recipe.method === 'pro' || recipe.method === 'method4' || recipe.method === 'method5' || recipe.method === 'method6')
            && !(require('../services/premiumService').effectivePremium(user) && isProActive(user))) {
            return res.status(403).json({ success: false, error: 'Pro patching requires a Pro plan.' });
        }

        // Kamal ID binding check (mirrors login semantics): a bound device
        // that does not match is rejected; first use binds the device.
        const cleanDevice = String(deviceId || '').trim();
        if (user.deviceId && cleanDevice && user.deviceId !== cleanDevice) {
            return res.status(403).json({
                success: false,
                error: `Device mismatch: this account is bound to another device. Please login from the bound device or contact Admin for a hardware reset.`
            });
        }
        if (!user.deviceId && cleanDevice) {
            // v91 (BugHunter DB P1-13): targeted $set, not whole-doc save().
            await User.updateOne({ _id: user._id }, { $set: { deviceId: cleanDevice } });
        }

        // Credits fix (2026-12-16): prepare ALL recipe crypto BEFORE any
        // claim/deduct. Legacy mode used to deduct first and encrypt
        // after — an encrypt/create failure then charged the user for a
        // recipe that was never issued, with the token burned.
        const recipeId = crypto.randomUUID();
        const nonce = crypto.randomBytes(12);
        const aesKey = crypto.randomBytes(32);
        const expiresAt = new Date(Date.now() + RECIPE_TTL_MS);
        const plaintext = Buffer.from(JSON.stringify(recipe), 'utf8');
        const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, nonce);
        const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        const tag = cipher.getAuthTag();
        const encRecipe = Buffer.concat([ct, tag]).toString('base64');
        const encKey = crypto.publicEncrypt(
            {
                key: deviceKey,
                padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
                oaepHash: 'sha256'
            },
            aesKey
        ).toString('base64');
        let authTag = ''; // attempt-scoped below (token + commitClaimAt)

        // Recovery Phase 3 STEP 1 (A' flag-gated commit, B-P0-1 fix):
        // commitMode === 'confirm' claims the recipe slot WITHOUT
        // deducting — the credit moves only at POST /api/confirm-patch
        // after the patch succeeds on-device. Release after this claim
        // is refused server-side (409, creditController.releasePatch):
        // recipe -> patch -> release was a free patch. A failed patch
        // still costs no credit; its hold frees at expiry.
        let legacyPaid = false;
        if (commitMode === 'confirm') {
            const claimed = await PatchAuthorization.findOneAndUpdate(
                { token: authToken.trim(), username, used: false, method: '', expiresAt: { $gt: new Date() } },
                { $set: { method: recipe.method, expiresAt: new Date(Date.now() + 30 * 60 * 1000) } },
                { new: true }
            );
            if (!claimed) {
                const existing = await PatchAuthorization.findOne({ token: authToken.trim(), username });
                if (existing && !existing.used && existing.method) {
                    return res.status(400).json({ success: false, error: 'Recipe already issued for this authorization.' });
                }
                return res.status(400).json({ success: false, error: 'Patch authorization missing, already used, or expired. Call /api/authorize-patch first.' });
            }
            // NO modifyCredits, NO stats inc in this branch — the hold
            // stays live (used:false) until confirm-patch commits it.
        } else if (purposeRow && purposeRow.offerFree === true) {
            // NEW YEAR OFFER legacy recipe: credit nahi katega, roz
            // count confirm walay atomic rastay se hi barhega.
            const { _commitHold } = require('./creditController');
            const offerResult = await _commitHold(username, authToken.trim(), 'patch');
            if (offerResult.outcome !== 'offer' && offerResult.outcome !== 'already') {
                return res.status(409).json({ success: false, error: 'Aaj ki 2 free video ho gayi hain. Agli patch par credits lagenge.' });
            }
            legacyPaid = false;
        } else {
            // P-1b (D-12c) — COMMIT the hold (legacy path): atomically
            // consume the live authorization, then deduct 1. The flip
            // stamps paidAt:null + commitClaimAt so confirm can tell
            // paid from crashed-unpaid (used != paid).
            const flipClaimAt = new Date();
            authTag = crypto.createHash('sha256').update(`${authToken.trim()}:${flipClaimAt.getTime()}`).digest('hex').slice(0, 16);
            const authRecord = await PatchAuthorization.findOneAndUpdate(
                { token: authToken.trim(), username, used: false, method: '', expiresAt: { $gt: new Date() } },
                { $set: { used: true, method: recipe.method, paidAt: null, commitClaimAt: flipClaimAt } },
                { new: true }
            );
            if (!authRecord) {
                return res.status(400).json({ success: false, error: 'Patch authorization missing, already used, or expired. Call /api/authorize-patch first.' });
            }
            try {
                await modifyCredits({
                    username,
                    amount: -Math.max(1, Number(authRecord.creditCost) || 1),
                    type: 'usage_deduct',
                    description: 'Credit deducted for video_patch (request-recipe commit)',
                    authTag,
                    adminUser: 'System'
                });
                legacyPaid = true;
            } catch (deductErr) {
                try {
                    await PatchAuthorization.findOneAndUpdate(
                        { token: authToken.trim(), username, used: true },
                        { $set: { used: false, method: '', commitClaimAt: null } },
                        { new: true }
                    );
                } catch (rollbackErr) {
                    console.error('[request-recipe] deduct failed AND flip rollback failed:', rollbackErr.message);
                }
                if (deductErr.message && deductErr.message.includes('Insufficient credits')) {
                    return res.status(402).json({ success: false, error: 'No credits remaining. Please upgrade or redeem voucher.' });
                }
                throw deductErr;
            }
        }

        try {
            await PatchRecipe.create({
                recipeId,
                username,
                kamalId: cleanDevice || user.deviceId || '',
                method: recipe.method,
                used: false,
                expiresAt
            });
        } catch (createErr) {
            // Recipe row failed AFTER claim/deduct: compensate so the
            // user is never charged (legacy: refund) nor stuck with a
            // burned token (both modes: roll the claim/flip back).
            if (legacyPaid) {
                try {
                    await modifyCredits({
                        username,
                        amount: 1,
                        type: 'usage_refund',
                        description: 'Refund: recipe issue failed after legacy deduct',
                        authTag,
                        adminUser: 'System'
                    });
                } catch (refundErr) {
                    console.error('[request-recipe] recipe create failed AND refund failed:', refundErr.message);
                }
            }
            try {
                await PatchAuthorization.findOneAndUpdate(
                    { token: authToken.trim(), username },
                    {
                        $set: {
                            used: false, method: '', commitClaimAt: null,
                            expiresAt: new Date(Date.now() + 10 * 60 * 1000)
                        }
                    },
                    { new: true }
                );
            } catch (rollbackErr) {
                console.error('[request-recipe] recipe create failed AND claim rollback failed:', rollbackErr.message);
            }
            throw createErr;
        }

        if (legacyPaid) {
            // Recipe issued + paid: stamp paidAt (confirm idempotency)
            // and stats, both best-effort after the money moved.
            try {
                await PatchAuthorization.findOneAndUpdate(
                    { token: authToken.trim(), username, used: true },
                    { $set: { paidAt: new Date() } },
                    { new: true }
                );
            } catch (_) { /* stale-claim recovery proves payment via ledger authTag */ }
            try {
                await User.updateOne({ username }, { $inc: { 'stats.videosPatched': 1 } });
            } catch (_) { /* stats are non-critical */ }
        }

        return res.json({
            success: true,
            recipeId,
            nonce: nonce.toString('base64'),
            encKey,
            encRecipe,
            expiresAt: expiresAt.getTime()
        });
    } catch (e) {
        return serverError(res, e);
    }
}

/**
 * PHASE F — POST /api/patch/apply {recipeId, success}
 *
 * Marks the recipe used EXACTLY once (atomic findOneAndUpdate guarded by
 * used:false + unexpired). This is the audit trail; a second call for the
 * same recipeId is rejected. The client calls this best-effort after the
 * patch finishes — the TTL still expires the row if the call never lands.
 */
async function applyRecipe(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Authentication required.' });

    const { recipeId, success } = req.body || {};
    if (!recipeId || typeof recipeId !== 'string') {
        return res.status(400).json({ success: false, error: 'recipeId required.' });
    }

    try {
        const row = await PatchRecipe.findOneAndUpdate(
            {
                recipeId: recipeId.trim(),
                username,
                used: false,
                expiresAt: { $gt: new Date() }
            },
            { $set: { used: true, success: success === true, appliedAt: new Date() } },
            { new: true }
        );
        if (!row) {
            return res.status(410).json({
                success: false,
                error: 'Recipe not found, already used, or expired.'
            });
        }
        return res.json({ success: true, ok: true });
    } catch (e) {
        return serverError(res, e);
    }
}

module.exports = { requestRecipe, applyRecipe };

const User = require('../models/User');
const { serverError } = require('../utils/serverError');
const RedeemKey = require('../models/RedeemKey');
const PaymentProof = require('../models/PaymentProof');
const SupportMessage = require('../models/SupportMessage');
const Transaction = require('../models/Transaction');
const { modifyCredits } = require('../services/ledgerService');
const { effectivePremium, premiumLabel } = require('../services/premiumService');
const { isProActive } = require('../services/planService');
const { connectToDatabase, isDbConnected } = require('../config/db');
// SCREENSHOT RETENTION (2026-12-04): payment screenshots auto-delete
// permanently 2 days after submission (record stays, image purged).
const { purgeExpiredScreenshotsSafe } = require('../services/paymentScreenshotRetention');

// Get Credits (JWT-authenticated; username from verified token only)
async function getCredits(req, res) {
    await connectToDatabase();
    // v91 (BugHunter backend F29): the 503 guard its siblings have.
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Authentication required.' });

    try {
        const user = await User.findOne({ username });
        if (!user) return res.status(404).json({ success: false, error: 'User not found.' });
        // v91 (BugHunter frontback F2): the ban watchdog polls this endpoint
        // expecting a 403 for banned users — it never got one.
        if (user.status === 'banned') return res.status(403).json({ success: false, error: 'Account banned.' });

        // P-1b (D-12c, HOLD MODEL): credits currently reserved by live
        // (unused + unexpired) patch authorizations, and what is left to
        // authorize with. Additive fields — the balance itself is unchanged
        // by a hold; only confirm / recipe-issue deducts.
        const held = await countLiveHolds(username);
        // R2 (2026-12-05): credit-type split (additive). promoCredits =
        // non-transferable subset; transferable = total - promo - holds.
        const promoCredits = Math.max(0, Math.min(Number(user.promoCredits) || 0, Number(user.credits) || 0));
        return res.json({
            success: true,
            credits: user.credits,
            promoCredits,
            transferableCredits: Math.max(0, (Number(user.credits) || 0) - promoCredits - held),
            creditsHeld: held,
            creditsAvailable: Math.max(0, (Number(user.credits) || 0) - held),
            tier: user.tier,
            // Merge: effective premium (trial kabhi premium nahi —
            // 2026-12-09) AND not expired (v148 isProActive).
            isPro: effectivePremium(user) && isProActive(user),
            plan: user.proPlan,
            planLabel: premiumLabel(user),
            planExpiry: user.planExpiry,
            // NEW YEAR OFFER (2026-12-31): front sirf dikhaye, faisla server ka.
            newYearOffer: await newYearOfferForUser(user)
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// =====================================================================
// VIDVIP Phase 4 (2026-12-27) — shared Kamaal account/credits.
// User faislay: Free = 1 credit + watermark; Pro = 1 credit, saaf;
// Trial = sirf aik bar 2 FREE watermark-free videos (credit nahi
// katega) — 3-din wala trial plan superseded, premium/trial gates
// (effectivePremium/isProActive) bilkul nahi badle. isPro hamesha
// dono existing gates ka AND hai. Watermark policy sirf server
// entitlement se banti hai; client jo bheje us par bharosa nahi.
// =====================================================================
const VIDVIP_TRIAL_FREE_LIMIT = 2;
const VIDVIP_TAG = 'Vidvip';
const VIDVIP_EXPORT_CREDIT_COST = 1;

function vidvipTrialUsedCount(user) {
    const n = Number(user && user.vidvipTrialUsed);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function vidvipTrialFreeRemaining(user) {
    return Math.max(0, VIDVIP_TRIAL_FREE_LIMIT - vidvipTrialUsedCount(user));
}

function vidvipIsPro(user) {
    return effectivePremium(user) && isProActive(user);
}

// NEW YEAR OFFER (2026-12-31): 1-3 Jan 2027 PKT roz 2 free patch.
async function newYearOfferForUser(user, now = new Date()) {
    const { loadOfferState, offerUsedToday, OFFER_DAILY_FREE } = require('../services/newYearOffer');
    const state = await loadOfferState(now);
    let used = offerUsedToday(user, now);
    if (state.active && user && user.username) {
        const PatchAuthorization = require('../models/PatchAuthorization');
        const live = await PatchAuthorization.countDocuments({
            username: user.username, purpose: 'patch', offerFree: true,
            offerDate: state.date, used: false, expiresAt: { $gt: now }
        });
        used += live;
    }
    return {
        enabled: state.enabled, active: state.active, date: state.date, dates: state.dates,
        dailyFree: OFFER_DAILY_FREE, title: state.title, message: state.message,
        usedToday: Math.min(used, OFFER_DAILY_FREE),
        remainingToday: state.active ? Math.max(0, OFFER_DAILY_FREE - used) : 0
    };
}

// GET /api/vidvip/membership (Bearer) — aik hi sach Home/Profile ke
// liye: balance + holds + plan + watermark policy preview + trial.
// Asal faisla authorize wala snapshot hai; ye sirf preview hai, lekin
// dono aik hi functions se bante hain taake jawab kabhi alag na ho.
async function getVidvipMembership(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Authentication required.' });

    try {
        const user = await User.findOne({ username });
        if (!user) return res.status(404).json({ success: false, error: 'User not found.' });
        if (user.status === 'banned') return res.status(403).json({ success: false, error: 'Account banned.' });

        const held = await countLiveHolds(username);
        const isPro = vidvipIsPro(user);
        const trialFreeRemaining = vidvipTrialFreeRemaining(user);
        return res.json({
            success: true,
            username: user.username,
            credits: user.credits,
            creditsHeld: held,
            creditsAvailable: Math.max(0, (Number(user.credits) || 0) - held),
            plan: user.proPlan,
            planLabel: premiumLabel(user),
            isPro,
            // Trial bacha ho to agla export watermark-free hai; Pro
            // hamesha saaf. watermarkRequired = !isPro && !trialFree.
            watermarkRequired: !isPro && trialFreeRemaining === 0,
            trialFreeRemaining,
            exportCreditCost: VIDVIP_EXPORT_CREDIT_COST,
            tag: VIDVIP_TAG,
            serverNow: new Date().toISOString()
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// Deduct Credit (Concurrency-Safe)
async function deductCredit(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline. Financial operations require authoritative database connection.' });
    }

    const { amount, reason } = req.body;
    // SECURITY FIX: username comes from the verified JWT only — never from
    // the body — so one user cannot deduct another user's credits.
    const targetUser = req.user?.username;
    if (!targetUser) return res.status(401).json({ success: false, error: 'Authentication required.' });

    // SECURITY FIX: amount must be a positive finite number. Previously
    // amount=-100 was flipped to +100 credits via modifyCredits (free money).
    const decAmt = Number(amount);
    if (!Number.isFinite(decAmt) || decAmt <= 0) {
        return res.status(400).json({ success: false, error: 'Amount must be a positive number.' });
    }
    // v91 (BugHunter backend F7): a non-string `reason` threw TypeError on
    // `reason?.includes('4K')` AFTER modifyCredits had already deducted —
    // the 500 made the client retry and double-deduct. Validate first.
    if (reason !== undefined && reason !== null && typeof reason !== 'string') {
        return res.status(400).json({ success: false, error: 'Reason must be a string.' });
    }

    try {
        const user = await User.findOne({ username: targetUser });
        if (!user) return res.status(404).json({ success: false, error: 'User not found.' });

        // Recovery Phase 3 STEP 1 (B-P0-2 fix): hold-aware refusal. A
        // credit reserved by a live patch hold is NOT spendable here —
        // spending it would strand the hold and make its confirm fail
        // 402. Refuse when the amount exceeds credits minus live holds.
        // (The Android callers of this endpoint are being deleted; the
        // endpoint stays live for other clients, now hold-safe.)
        const held = await countLiveHolds(targetUser);
        const available = (Number(user.credits) || 0) - held;
        if (decAmt > available) {
            return res.status(402).json({ success: false, error: 'Insufficient credits. Please upgrade or redeem voucher.' });
        }

        // Deduct using atomic ledger service. holdGuard (2026-12-10):
        // the held-credit check above is a stale read — the guard makes
        // "balance covers amount + live holds, no new hold minted
        // since" part of the atomic update itself.
        const { user: updatedUser } = await modifyCredits({
            username: targetUser,
            amount: -decAmt,
            type: 'usage_deduct',
            description: `Credit deducted for ${reason || 'video patch'}`,
            adminUser: 'System',
            holdGuard: { held, holdSeq: user.holdSeq }
        });

        // v91 (BugHunter backend F7): the stats save used to run as a whole-
        // doc save AFTER the deduct — a failure there 500d with the credit
        // already spent. Stats are now a best-effort atomic $inc.
        try {
            const statField = (typeof reason === 'string' && reason.includes('4K'))
                ? 'stats.videosEnhanced4K' : 'stats.videosPatched';
            await User.updateOne({ username: targetUser }, { $inc: { [statField]: 1 } });
        } catch (_) { /* stats are non-critical */ }

        return res.json({ success: true, remaining: updatedUser.credits, isPro: effectivePremium(updatedUser) });
    } catch (e) {
        if (e.message.includes('Insufficient credits')) {
            return res.status(402).json({ success: false, error: 'Insufficient credits. Please upgrade or redeem voucher.' });
        }
        return serverError(res, e);
    }
}

// R2 (2026-12-05) — POST /api/credits/transfer {toUsername, amount}.
// Moves PURCHASED (transferable) credits between users. Promo/referral
// credits NEVER transfer (server-enforced: amount must fit inside
// credits - promoCredits - liveHolds). Limits are admin-configurable
// (AppConfig.transferMaxPerTx / transferDailyCap). Both sides get ledger
// rows (transfer_out / transfer_in) visible in GET /api/my/transactions.
// Hold/commit code paths are untouched — this is a separate path that
// only reads the live-hold count, exactly like deductCredit does.
async function transferCredits(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline. Financial operations require authoritative database connection.' });
    }
    const senderName = req.user?.username;
    if (!senderName) return res.status(401).json({ success: false, error: 'Authentication required.' });

    const { toUsername, amount } = req.body || {};
    const amt = Number(amount);
    if (!Number.isInteger(amt) || amt < 1) {
        return res.status(400).json({ success: false, error: 'Amount must be a whole number of at least 1 credit.' });
    }
    const receiverName = String(toUsername || '').trim().toLowerCase();
    if (!receiverName) {
        return res.status(400).json({ success: false, error: 'Receiver username likho.' });
    }
    if (receiverName === String(senderName).toLowerCase()) {
        return res.status(400).json({ success: false, error: 'Apne aap ko credits nahi bhej sakte.' });
    }

    try {
        // Admin-configurable limits (sane defaults when config is absent).
        // F-4 (2026-12-05): an explicit 0 now DISABLES transfers (admin
        // kill-switch) instead of silently falling back to the default.
        let maxPerTx = 50;
        let dailyCap = 100;
        try {
            const { getActiveConfig } = require('./configController');
            const conf = await getActiveConfig();
            const m = Number(conf?.transferMaxPerTx);
            if (Number.isFinite(m) && m >= 0) maxPerTx = Math.floor(m);
            const d = Number(conf?.transferDailyCap);
            if (Number.isFinite(d) && d >= 0) dailyCap = Math.floor(d);
        } catch (_) { /* defaults stand */ }
        if (maxPerTx === 0 || dailyCap === 0) {
            return res.status(403).json({ success: false, error: 'Credit transfers are currently disabled by the admin.' });
        }
        if (amt > maxPerTx) {
            return res.status(400).json({ success: false, error: `Ek transfer mein zyada se zyada ${maxPerTx} credits bhej sakte ho.` });
        }

        const receiver = await User.findOne({ username: receiverName });
        if (!receiver) {
            return res.status(404).json({ success: false, error: 'Receiver account nahi mila. Username check karo.' });
        }
        if (receiver.status === 'banned') {
            return res.status(403).json({ success: false, error: 'Receiver account banned hai.' });
        }

        const sender = await User.findOne({ username: senderName });
        if (!sender) return res.status(404).json({ success: false, error: 'User not found.' });
        if (sender.status === 'banned') return res.status(403).json({ success: false, error: 'Account banned.' });

        // Daily cap: sum of today's (UTC) outgoing transfers + this one.
        const dayStart = new Date();
        dayStart.setUTCHours(0, 0, 0, 0);
        const sentToday = await Transaction.aggregate([
            { $match: { username: sender.username, type: 'transfer_out', createdAt: { $gte: dayStart } } },
            { $group: { _id: null, total: { $sum: { $abs: '$creditsChange' } } } }
        ]);
        const sentTotal = sentToday.length ? Number(sentToday[0].total) || 0 : 0;
        if (sentTotal + amt > dailyCap) {
            return res.status(429).json({ success: false, error: `Daily transfer limit (${dailyCap} credits) poori ho gayi hai.` });
        }

        // Transferable = purchased balance only: total - promo - live holds.
        const held = await countLiveHolds(sender.username);
        const promo = Math.max(0, Math.min(Number(sender.promoCredits) || 0, Number(sender.credits) || 0));
        const transferable = (Number(sender.credits) || 0) - promo - held;
        if (amt > transferable) {
            return res.status(402).json({
                success: false,
                error: 'Transferable credits kam hain. Referral/promo credits transfer nahi hote — sirf purchased credits bheje ja sakte hain.',
                transferableCredits: Math.max(0, transferable)
            });
        }

        // Deduct sender first (atomic balance guard inside modifyCredits;
        // promoFirst:false so the promo subset is untouched by transfers).
        // F-2 fix (2026-12-05): requireTransferable makes the purchased-
        // subset check atomic inside the deduct — the pre-read check above
        // stays as the friendly 402, this guard closes the race.
        let deducted;
        try {
            deducted = await modifyCredits({
                username: sender.username,
                amount: -amt,
                type: 'transfer_out',
                description: `Sent ${amt} credit${amt === 1 ? '' : 's'} to @${receiver.username}`,
                adminUser: 'transfer-system',
                promoFirst: false,
                requireTransferable: true,
                // 2026-12-10: same atomic hold guard as deduct — a hold
                // minted after the count above must not be transferable.
                holdGuard: { held, holdSeq: sender.holdSeq }
            });
        } catch (e) {
            if (String(e.message || '').includes('Insufficient credits')) {
                return res.status(402).json({ success: false, error: 'Insufficient credits.' });
            }
            throw e;
        }

        // Credit receiver; on failure refund the sender in full.
        try {
            await modifyCredits({
                username: receiver.username,
                amount: amt,
                type: 'transfer_in',
                description: `Received ${amt} credit${amt === 1 ? '' : 's'} from @${sender.username}`,
                adminUser: 'transfer-system'
            });
        } catch (creditErr) {
            try {
                await modifyCredits({
                    username: sender.username,
                    amount: amt,
                    type: 'transfer_in',
                    description: `Transfer refund: ${amt} credit${amt === 1 ? '' : 's'} returned (receiver credit failed)`,
                    adminUser: 'transfer-system'
                });
            } catch (_) { /* refund best-effort; original error surfaces */ }
            return serverError(res, creditErr);
        }

        // GOLDEN-100 G2: WhatsApp credits-received message to the
        // receiver (fire-and-forget; phone on record only). Money has
        // already moved — this hook never alters transfer logic.
        try {
            require('../services/whatsappService').notifyUserWhatsApp(receiver, 'credits_received', { credits: amt });
        } catch (_) { /* notifications never fail a transfer */ }

        const fresh = deducted.user;
        return res.json({
            success: true,
            sent: amt,
            toUsername: receiver.username,
            newBalance: fresh.credits,
            transferableCredits: Math.max(0, (Number(fresh.credits) || 0) - promo - held)
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// P-1b (D-12c, HOLD MODEL) — what a "hold" is, and why this shape:
// A hold IS a live PatchAuthorization row (used:false, expiresAt > now).
// No creditsHeld counter is stored on the User: available = credits -
// count(live rows), computed on demand. That makes expiry release
// automatic — the row's TTL deletes it at expiry (and even before the
// TTL fires, the expiresAt guard excludes it from the count), so a
// hold can never be stranded by a crashed request or a missed sweep.
//
// Credits CRITICAL/HIGH fix (2026-12-16) — authorize RACE: the old
// holdSeq CAS serialized only the sequence BUMP. A bumped, recounted,
// and before A minted, B read the new seq, bumped it too, recounted
// (A's row not there yet) and both minted against the last credit
// (1 credit, 2 holds; v147 recount-after-lock did not close this).
// Count->mint now runs under a short-TTL per-user mutex on the User
// doc (holdLockUntil/holdLockId, shared by patch + live authorize),
// acquired by one atomic findOneAndUpdate. The loser waits and
// re-counts after the winner's row exists. Merge note: holdSeq is
// bumped ONLY by the deploy CAS inside the mutex, not on mutex
// acquire — an acquire bump poisoned concurrent holdGuard spenders
// (deduct/transfer) even when authorize then failed its gates and
// minted nothing, so neither side won the last credit.
// The commit step (confirm-patch, and requestRecipe for Android)
// deducts via the atomic used:false->true flip + paidAt (below), so
// a hold converts to exactly one deduction.
// BH-02 (2026-12-31): patch/vidvip hold 45 minute — 1 GB tak file ka
// ffmpeg.wasm encode kamzor phone par 10 minute se zyada ja sakta tha,
// confirm expire (410) par tayyar video gayab ho jati thi. Risk: hold
// ke doran credit band rehta hai (available se kata hua) — patch
// cancel/fail par release se foran free, warna 45 minute par khud
// expire. Live-call hold setup fori hota hai, wo 10 minute hi hai
// (mintAndRespond mein purpose ke hisaab se).
const HOLD_TTL_MS = 45 * 60 * 1000;
const LIVE_HOLD_TTL_MS = 10 * 60 * 1000;
// Expired-hold recovery grace (neeche commitHold): expiry ke baad
// itni der tak confirm par mehfooz recovery, us ke baad 410 pakka.
const HOLD_RECOVERY_GRACE_MS = 60 * 60 * 1000;
const HOLD_MAX_ATTEMPTS = 5;
const HOLD_LOCK_TTL_MS = 10 * 1000;
const HOLD_LOCK_ATTEMPTS = 40;
const HOLD_LOCK_WAIT_MS = 25;

async function countLiveHolds(username) {
    const PatchAuthorization = require('../models/PatchAuthorization');
    const now = new Date();
    const total = await PatchAuthorization.countDocuments({ username, used: false, expiresAt: { $gt: now } });
    // VIDVIP Phase 4: trial-free export rows hold NO credit, so they
    // must not shrink the available balance or block a patch/live
    // authorize. Subtracted (not $ne-filtered) so legacy rows without
    // the trialFree field still count exactly as before.
    const trialFreeLive = await PatchAuthorization.countDocuments({
        username, used: false, expiresAt: { $gt: now }, trialFree: true
    });
    // NEW YEAR OFFER: offerFree hold bhi credit nahi rokta.
    const offerFreeLive = await PatchAuthorization.countDocuments({
        username, used: false, expiresAt: { $gt: now }, offerFree: true
    });
    // Quality darjay (2026-12-29): hold row 1 hoti hai lekin credits
    // darjay jitne reserve hote hain (2/3/5/6) — held gin-ti mein har
    // row ke creditCost ka (cost-1) extra hissa shamil karo, warna
    // balance se zyada hold ban sakta hai. Legacy rows (field nahi
    // ya creditCost 1) pehle ki tarah 1 gini jati hain.
    let extraHeld = 0;
    for (const cost of [2, 3, 5, 6]) {
        const rows = await PatchAuthorization.countDocuments({
            username, used: false, expiresAt: { $gt: now }, creditCost: cost
        });
        const freeRows = await PatchAuthorization.countDocuments({
            username, used: false, expiresAt: { $gt: now }, creditCost: cost, offerFree: true
        }) + await PatchAuthorization.countDocuments({
            username, used: false, expiresAt: { $gt: now }, creditCost: cost, trialFree: true
        });
        extraHeld += Math.max(0, rows - freeRows) * (cost - 1);
    }
    return Math.max(0, total - trialFreeLive - offerFreeLive + extraHeld);
}

function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Acquire the per-user authorize mutex. Returns { user, lockId } or
// null when the user row does not exist or contention outlasts the
// bounded wait (caller distinguishes via its pre-read).
async function acquireHoldLock(username) {
    const crypto = require('crypto');
    for (let attempt = 0; attempt < HOLD_LOCK_ATTEMPTS; attempt++) {
        const now = new Date();
        const lockId = crypto.randomUUID();
        const locked = await User.findOneAndUpdate(
            {
                username,
                $or: [
                    { holdLockUntil: { $exists: false } },
                    { holdLockUntil: null },
                    { holdLockUntil: { $lte: now } }
                ]
            },
            {
                $set: { holdLockUntil: new Date(now.getTime() + HOLD_LOCK_TTL_MS), holdLockId: lockId }
            },
            { new: true }
        );
        if (locked) return { user: locked, lockId };
        await sleepMs(HOLD_LOCK_WAIT_MS);
    }
    return null;
}

async function releaseHoldLock(username, lockId) {
    try {
        await User.updateOne(
            { username, holdLockId: lockId },
            { $set: { holdLockUntil: null, holdLockId: '' } }
        );
    } catch (e) {
        // Lock TTL (10s) is the backstop; never fail the request for this.
        console.error('[authorize] hold-lock release failed (TTL will free it):', e.message);
    }
}

// Attempt-scoped: token + commitClaimAt, so a refunded attempt's ledger
// row can never prove payment for a later retry of the same token.
function authTagFor(authToken, claimAt) {
    const crypto = require('crypto');
    const stamp = claimAt ? new Date(claimAt).getTime() : 0;
    return crypto.createHash('sha256').update(`${authToken}:${stamp}`).digest('hex').slice(0, 16);
}

// Shared authorize for patch + live-call + vidvip-export holds
// (purpose-scoped rows, one shared mutex + hold count, so the last
// credit can only ever be held once across all). Deducts NOTHING.
// Idempotent per requestId: the check runs INSIDE the lock, so
// parallel retries with the same requestId return the same hold
// instead of racing the unique index. VIDVIP trial-free holds are
// the one exception to the credit hold: no credit is reserved, the
// row only reserves a trial slot (confirm counts it, max 2 ever).
async function authorizeHold(req, res, purpose) {
    const isLive = purpose === 'live_call';
    const isVidvip = purpose === 'vidvip_export';
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ authorized: false, error: 'Database offline. Authorization requires authoritative database connection.' });
    }
    // Username comes from the verified JWT — never from the body.
    const target = req.user?.username;
    if (!target) return res.status(401).json({ authorized: false, error: 'Authentication required.' });

    // BUGHUNTER H5 (2026-12-31): maintenance freeze + videoPatching
    // flag authorize par bhi — logged-in user freeze mein kharcha
    // na kare, admin patching band kare to server bhi band.
    {
        const { gateConfig, maintenanceBlock, flagOff } = require('../middleware/featureGate');
        const conf = await gateConfig();
        const maint = maintenanceBlock(conf);
        if (maint) return res.status(503).json({ success: false, authorized: false, error: maint, code: 'MAINTENANCE' });
        if (purpose === 'patch' && flagOff(conf, 'videoPatching')) {
            return res.status(403).json({ success: false, authorized: false, error: 'Video patching abhi band hai. Thodi der baad try karein.', code: 'FEATURE_OFF' });
        }
    }

    const PatchAuthorization = require('../models/PatchAuthorization');
    const crypto = require('crypto');
    const requestId = typeof req.body?.requestId === 'string' && req.body.requestId.length <= 80
        ? req.body.requestId : null;

    try {
        const pre = await User.findOne({ username: target });
        if (!pre) return res.status(404).json({ authorized: false, error: 'User not found.' });
        if (pre.status === 'banned') return res.status(403).json({ authorized: false, error: 'Account banned.' });

        const lock = await acquireHoldLock(target);
        if (!lock) {
            return res.status(503).json({ success: false, authorized: false, error: 'Authorization is busy. Please try again.' });
        }
        try {
            const user = lock.user;
            if (user.status === 'banned') return res.status(403).json({ authorized: false, error: 'Account banned.' });

            // Merge (2026-12-16): premium = BOTH gates — effectivePremium
            // (trial != premium, deploy) AND isProActive (expiry, v148).
            const premium = effectivePremium(user) && isProActive(user);

            // 100 MB rule + admin method control (2026-12-08, deploy).
            // PATCH holds only: a live-call hold has no file/method, and
            // fileSizeVerdict fails closed on a missing size — applying
            // it to live would block free users' 1-credit calls. Checked
            // BEFORE any hold is minted (and before the idempotent
            // requestId return, so a retry cannot smuggle a bigger file
            // or a premium/disabled method past the server lock), so a
            // blocked patch costs nothing. Credit still deducts on both
            // free and Pro patches at confirm time (unchanged rule).
            let canonicalMethodId = '';
            // Quality darjay (2026-12-29): 1/2/3/5/6 credits (live/vidvip 1).
            let creditCost = 1;
            let qualityTier = '';
            if (purpose === 'patch') {
                const { fileSizeVerdict, methodDisplayName, isKnownMethod, canonicalMethodId: toCanonicalMethodId } = require('../patch/pwaMethods');
                const rawMethodId = typeof req.body?.methodId === 'string' ? req.body.methodId.trim() : '';
                // BUGHUNTER H3 (2026-12-31): PWA se aane wali request
                // (Origin groups.id ya x-kamaal-client: web) par
                // methodId lazmi hai — baghair method ke sasta hold
                // bana kar Premium darja chalana band. Android
                // (Origin nahi, client header nahi) pehle ki tarah
                // {requestId} se authorize kar sakta hai.
                const originHdr = String(req.headers?.origin || '');
                const clientHdr = String(req.headers?.['x-kamaal-client'] || '').trim().toLowerCase();
                if (!rawMethodId && (originHdr === 'https://kammal.groups.id' || clientHdr === 'web')) {
                    return res.status(400).json({
                        authorized: false,
                        code: 'METHOD_REQUIRED',
                        error: 'Patch method select karo, phir try karo.'
                    });
                }
                // Trim + alias -> internal id ONCE; premium/disabled
                // checks and the stored hold all use the canonical id,
                // so ' kammal-method-1 ' cannot bypass an OFF method.
                canonicalMethodId = toCanonicalMethodId(rawMethodId) || '';
                // Unknown methodId = 400 (2026-12-24): a made-up id must
                // not sail through as an unnamed free method. A MISSING
                // methodId stays allowed — the Android app authorizes
                // with {requestId} only (on-device patch, no PWA method).
                if (rawMethodId && !isKnownMethod(rawMethodId)) {
                    return res.status(400).json({
                        authorized: false,
                        code: 'UNKNOWN_METHOD',
                        error: 'Unknown patch method. Please select a valid Kammal Method.'
                    });
                }
                // A client that names a method (the PWA always does)
                // must also declare a positive fileSizeBytes — omitting
                // it must not bypass the 100 MB free limit.
                // F1 (2026-12-31): methodId-gayab hold par fileSize
                // LAZMI nahi kar sakte — Android sirf {requestId}
                // bhejta hai (AuthModels.kt AuthorizePatchRequest,
                // VideoPatcherManager authorize calls), fileSize
                // bhejta hi nahi; lazmi karne se Android tootega.
                // Lekin jo client fileSize BHEJE, us par size gate
                // lazmi lagega — methodId chhor kar bara size declare
                // karke bhi 100 MB/1 GB gate nahi talega. Asal band
                // (attestation/HMAC client proof) Mozammil faisla hai.
                const sizeDeclared = req.body?.fileSizeBytes !== undefined
                    && req.body?.fileSizeBytes !== null && req.body?.fileSizeBytes !== '';
                if (rawMethodId || sizeDeclared) {
                    const declaredSize = Number(req.body?.fileSizeBytes);
                    if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
                        return res.status(400).json({
                            authorized: false,
                            code: 'FILE_SIZE_REQUIRED',
                            error: 'File size is required to authorize a patch.'
                        });
                    }
                }
                const verdict = (rawMethodId || sizeDeclared)
                    ? fileSizeVerdict(req.body?.fileSizeBytes, premium)
                    : 'ok';
                if (verdict === 'needs-pro') {
                    return res.status(403).json({
                        authorized: false,
                        code: 'NEEDS_PRO',
                        error: '100 MB se bari file sirf Pro subscription walon ke liye hai.'
                    });
                }
                if (verdict === 'too-large') {
                    return res.status(413).json({
                        authorized: false,
                        code: 'TOO_LARGE',
                        error: 'Ye file bohat bari hai (1 GB se zyada). Video ko chhota karke (compress/split) dobara try karein, ya Kamaal Android app use karein.'
                    });
                }
                const methodId = canonicalMethodId;
                // Premium method lock SERVER par (2026-12-10): Free/Trial
                // DevTools/custom code se methodId badal kar bhi Premium
                // method authorize nahi kar sakta. Trial != Premium.
                const { isPremiumMethod, methodCreditCost, methodQuality } = require('../patch/pwaMethods');
                creditCost = methodCreditCost(methodId);
                qualityTier = methodQuality(methodId);
                if (isPremiumMethod(methodId) && !premium) {
                    return res.status(403).json({
                        authorized: false,
                        code: 'NEEDS_PRO',
                        error: 'Ye method sirf Premium members ke liye hai.'
                    });
                }
                if (methodId) {
                    const AppConfig = require('../models/AppConfig');
                    const conf = await AppConfig.findOne({ key: 'global_config' }).lean();
                    // Legacy disabled ids canonical darjay par map karo,
                    // taake purani admin config bhi wahi method off rakhe.
                    const { canonicalMethodId: toCanonicalDisabled } = require('../patch/pwaMethods');
                    const disabled = (conf?.patchMethods?.disabledIds || [])
                        .map((id) => toCanonicalDisabled(id));
                    if (disabled.includes(methodId)) {
                        return res.status(403).json({
                            authorized: false,
                            code: 'METHOD_OFF',
                            error: `${methodDisplayName(methodId)} abhi available nahi hai. Doosra method select karo.`
                        });
                    }
                }
            }

            // VIDVIP: fileSizeBytes optional hai (koi size gate faisla
            // nahi hua — invent nahi karna), lekin bheja jaye to sahi
            // number ho; snapshot par audit ke liye save hota hai.
            let vidvipFileSizeBytes = 0;
            if (isVidvip && req.body?.fileSizeBytes !== undefined && req.body?.fileSizeBytes !== null) {
                const declaredSize = Number(req.body.fileSizeBytes);
                if (!Number.isFinite(declaredSize) || declaredSize < 0) {
                    return res.status(400).json({ success: false, authorized: false, error: 'fileSizeBytes must be a valid number.' });
                }
                vidvipFileSizeBytes = Math.floor(declaredSize);
            }

            // Authorize jawab aik jagah se: patch/live shape bilkul
            // waisa hi, vidvip shape contract ke mutabiq exact.
            const authorizeResponse = async (row, credits, creditsAvailable, creditsHeld, extra = {}) => {
                if (isVidvip) {
                    return res.json({
                        success: true,
                        authorized: true,
                        authToken: row.token,
                        watermarkRequired: row.watermarkRequired === true,
                        trialFree: row.trialFree === true,
                        trialFreeRemaining: vidvipTrialFreeRemaining(user),
                        credits,
                        creditsAvailable,
                        tag: VIDVIP_TAG,
                        ...extra
                    });
                }
                return res.json({
                    success: true,
                    authorized: true,
                    ...(isLive ? { purpose: 'live_call' } : {}),
                    authToken: row.token,
                    credits,
                    creditsRemaining: credits,
                    ...(creditsHeld !== undefined ? { creditsHeld } : {}),
                    ...(creditsAvailable !== undefined ? { creditsAvailable } : {}),
                    isPro: premium,
                    creditCost,
                    ...(qualityTier ? { quality: qualityTier } : {}),
                    ...extra
                });
            };

            // Hold row mint + jawab. Callers MUST `return await` this
            // (aur authorizeResponse ko bhi): baghair await ke finally
            // wala releaseHoldLock mint se pehle chal jata hai aur
            // parallel authorizes aik hi credit par sab jeet jate hain
            // (CCF-2 regression, 2026-12-27). Unique (username, requestId)
            // backstop: same-requestId row lock ke bahar land ho jaye
            // to wahi wapas karo (purpose exact match par), 500 kabhi
            // nahi; doosray purpose ki row 409 hai.
            const mintAndRespond = async ({ trialFree, watermarkRequired, credits, creditsAvailable, creditsHeld, offerFree = false, offerDate = '', offerDeviceHash = '' }) => {
                const authToken = crypto.randomBytes(24).toString('base64url');
                let row;
                try {
                    row = await PatchAuthorization.create({
                        token: authToken,
                        username: target,
                        requestId,
                        method: isLive ? 'live_call' : '',
                        methodId: purpose === 'patch' ? canonicalMethodId : '',
                        purpose,
                        watermarkRequired: isVidvip ? watermarkRequired : false,
                        trialFree: isVidvip ? trialFree : false,
                        offerFree: purpose === 'patch' ? offerFree === true : false,
                        offerDate: purpose === 'patch' ? offerDate : '',
                        offerDeviceHash: purpose === 'patch' ? offerDeviceHash : '',
                        fileSizeBytes: isVidvip ? vidvipFileSizeBytes : 0,
                        creditCost,
                        used: false,
                        paidAt: null,
                        commitClaimAt: null,
                        expiresAt: new Date(Date.now() + (isLive ? LIVE_HOLD_TTL_MS : HOLD_TTL_MS))
                    });
                } catch (authErr) {
                    if (authErr && authErr.code === 11000 && requestId) {
                        const existing = await PatchAuthorization.findOne({
                            username: target, requestId, used: false, expiresAt: { $gt: new Date() }
                        });
                        if (existing) {
                            if ((existing.purpose || 'patch') !== purpose) {
                                return res.status(409).json({ success: false, authorized: false, error: 'requestId already used for another authorization.' });
                            }
                            if (purpose === 'patch' && ((existing.methodId || '') !== canonicalMethodId || (Number(existing.creditCost) || 1) !== creditCost)) {
                                return res.status(409).json({ success: false, authorized: false, code: 'REQUEST_ID_MISMATCH', error: 'Ye request pehle kisi aur method ke liye use ho chuki hai. Dobara try karo.' });
                            }
                            const held = await countLiveHolds(target);
                            return authorizeResponse(
                                existing, user.credits,
                                Math.max(0, (Number(user.credits) || 0) - held),
                                undefined, { idempotent: true }
                            );
                        }
                    }
                    console.error('[authorize] auth record failed, no credit moved:', authErr.message);
                    return res.status(500).json({ success: false, authorized: false, error: 'Authorization could not be recorded. No credit was held — please try again.' });
                }
                return authorizeResponse(row || { token: authToken, trialFree, watermarkRequired, offerFree }, credits, creditsAvailable, creditsHeld, offerFree ? { offerFree: true, newYearOffer: await newYearOfferForUser(user) } : {});
            };

            // BUGHUNTER H3: idempotent requestId sirf tab wahi hold
            // wapas kare jab methodId + creditCost bhi mel khayein —
            // sasta (1 credit) hold Premium (6) par reuse band.
            const idempotentMismatch = (row) => purpose === 'patch'
                && ((row.methodId || '') !== canonicalMethodId || (Number(row.creditCost) || 1) !== creditCost);

            // Idempotent per requestId (v148, inside the mutex): parallel
            // retries return the SAME hold; a requestId minted for the
            // other purpose is a 409, never a cross-purpose token.
            if (requestId) {
                const existing = await PatchAuthorization.findOne({
                    username: target, requestId, used: false, expiresAt: { $gt: new Date() }
                });
                if (existing) {
                    // Exact purpose match (legacy missing purpose =
                    // 'patch'): vidvip requestId patch/live se, aur
                    // ulta, kabhi wapas nahi milta — 409.
                    if ((existing.purpose || 'patch') !== purpose) {
                        return res.status(409).json({ success: false, authorized: false, error: 'requestId already used for another authorization.' });
                    }
                    if (idempotentMismatch(existing)) {
                        return res.status(409).json({ success: false, authorized: false, code: 'REQUEST_ID_MISMATCH', error: 'Ye request pehle kisi aur method ke liye use ho chuki hai. Dobara try karo.' });
                    }
                    const held = await countLiveHolds(target);
                    return await authorizeResponse(
                        existing, user.credits,
                        Math.max(0, (Number(user.credits) || 0) - held),
                        undefined, { idempotent: true }
                    );
                }
            }

            // NEW YEAR OFFER (2026-12-31): offer dinon mein pehli 2
            // patch FREE — credit hold bilkul nahi, balance 0 par bhi
            // authorize hoga. Hadd do jagah: account roz 2, aur device
            // roz 2 (naya account bana kar baar baar free na mile).
            // Premium/file-size/method gates upar pehle hi lag chuke.
            if (purpose === 'patch') {
                const { loadOfferState, offerUsedToday, hashDeviceId, OFFER_DAILY_FREE } = require('../services/newYearOffer');
                const state = await loadOfferState();
                if (state.active) {
                    const liveOffer = await PatchAuthorization.countDocuments({
                        username: target, purpose: 'patch', offerFree: true,
                        offerDate: state.date, used: false, expiresAt: { $gt: new Date() }
                    });
                    const accountUsed = offerUsedToday(user) + liveOffer;
                    const offerDeviceHash = hashDeviceId(req.body?.deviceId || req.headers['x-kamaal-device-id']);
                    // AUDIT 2026-12-31: deviceId na ho to offer-free nahi,
                    // aam paid rasta chalega (multi-account farming rok).
                    let deviceOk = !!offerDeviceHash;
                    if (offerDeviceHash) {
                        const OfferDeviceClaim = require('../models/OfferDeviceClaim');
                        const claim = await OfferDeviceClaim.findOne({ deviceHash: offerDeviceHash, date: state.date }).lean();
                        const liveDeviceOffer = await PatchAuthorization.countDocuments({
                            purpose: 'patch', offerFree: true, offerDate: state.date,
                            offerDeviceHash, used: false, expiresAt: { $gt: new Date() }
                        });
                        deviceOk = ((claim && claim.used) || 0) + liveDeviceOffer < OFFER_DAILY_FREE;
                    }
                    if (accountUsed < OFFER_DAILY_FREE && deviceOk) {
                        const held = await countLiveHolds(target);
                        return await mintAndRespond({
                            trialFree: false, watermarkRequired: false,
                            offerFree: true, offerDate: state.date, offerDeviceHash,
                            credits: user.credits,
                            creditsAvailable: Math.max(0, (Number(user.credits) || 0) - held),
                            creditsHeld: held
                        });
                    }
                }
            }

            // VIDVIP trial: Free user ke paas trial bacha ho to export
            // FREE hai — credit hold bilkul nahi rokega (available < 1
            // par bhi authorize hoga), watermark bhi nahi. Pro trial
            // consume nahi karta (Pro 1 credit saaf deta hai, trial
            // baad ke liye bacha rehta hai). Slot reservation: live
            // trial holds bhi ginay jate hain taake parallel authorizes
            // 2 se zyada free export mint na kar dein; slot na mile to
            // aam credit+watermark rasta lagta hai. Confirm par count
            // atomic +1 hota hai (max 2), authorize par nahi.
            if (isVidvip && !premium && vidvipTrialFreeRemaining(user) > 0) {
                const liveTrialHolds = await PatchAuthorization.countDocuments({
                    username: target, purpose: 'vidvip_export', trialFree: true,
                    used: false, expiresAt: { $gt: new Date() }
                });
                if (vidvipTrialUsedCount(user) + liveTrialHolds < VIDVIP_TRIAL_FREE_LIMIT) {
                    const held = await countLiveHolds(target);
                    return await mintAndRespond({
                        trialFree: true,
                        watermarkRequired: false,
                        credits: user.credits,
                        creditsAvailable: Math.max(0, (Number(user.credits) || 0) - held)
                    });
                }
            }

            // Merge: per-user mutex (v148, held across count->mint) AND
            // holdSeq CAS + recount (deploy). The mutex serializes
            // authorizes against each other; the CAS additionally guards
            // credits >= held + 1 atomically against non-mutex spenders
            // (deduct/transfer/API spend bump holdSeq via ledgerService
            // holdGuard), so a spend that landed after our balance read
            // cannot leave us minting a hold on an already-spent credit.
            // Legacy docs created before holdSeq existed have NO holdSeq
            // field, so the $exists:false arm lets a missing field win
            // the same CAS; $inc then creates it. CAS loss re-reads and
            // re-counts (bounded); sustained contention fails closed.
            let lockedUser = null;
            let heldNow = 0;
            let availableNow = 0;
            for (let attempt = 0; attempt < HOLD_MAX_ATTEMPTS; attempt++) {
                const fresh = attempt === 0 ? user : await User.findOne({ username: target });
                if (!fresh) return res.status(404).json({ authorized: false, error: 'User not found.' });
                if (fresh.status === 'banned') return res.status(403).json({ authorized: false, error: 'Account banned.' });

                const held = await countLiveHolds(target);
                const available = (Number(fresh.credits) || 0) - held;
                if (available < creditCost) {
                    return res.status(402).json({
                        authorized: false,
                        code: 'INSUFFICIENT_CREDITS',
                        creditCost,
                        credits: Number(fresh.credits) || 0,
                        creditsHeld: held,
                        creditsAvailable: Math.max(0, available),
                        error: creditCost > 1
                            ? `Is quality ke liye ${creditCost} credits chahiye. Aap ke paas ${Math.max(0, available)} available hain — credits kam hain.`
                            : 'No credits remaining. Please upgrade or redeem voucher.'
                    });
                }

                const locked = await User.findOneAndUpdate(
                    { username: target, credits: { $gte: held + creditCost }, $or: [{ holdSeq: fresh.holdSeq || 0 }, { holdSeq: { $exists: false } }] },
                    { $inc: { holdSeq: 1 } },
                    { new: true }
                );
                if (!locked) continue; // lost the race — re-read and re-count

                // v147 F2: CAS ke BAAD dobara count karo, phir mint.
                heldNow = await countLiveHolds(target);
                availableNow = (Number(locked.credits) || 0) - heldNow;
                if (availableNow < creditCost) {
                    return res.status(402).json({
                        authorized: false,
                        code: 'INSUFFICIENT_CREDITS',
                        creditCost,
                        credits: Number(locked.credits) || 0,
                        creditsHeld: heldNow,
                        creditsAvailable: Math.max(0, availableNow),
                        error: creditCost > 1
                            ? `Is quality ke liye ${creditCost} credits chahiye. Aap ke paas ${Math.max(0, availableNow)} available hain — credits kam hain.`
                            : 'No credits remaining. Please upgrade or redeem voucher.'
                    });
                }
                lockedUser = locked;
                break;
            }
            if (!lockedUser) {
                return res.status(503).json({ success: false, authorized: false, error: 'Authorization is busy. Please try again.' });
            }

            // We own the sequence + mutex: mint the authorization
            // row (patch/vidvip 45 minute, live 10 minute). No credit
            // moves here — the hold IS
            // this row. A mint failure costs the user nothing.
            // VIDVIP paid export snapshot: watermarkRequired =
            // !isPro && !trialFree (trialFree yahan false hai).
            return await mintAndRespond({
                trialFree: false,
                watermarkRequired: isVidvip ? !premium : false,
                credits: lockedUser.credits,
                creditsAvailable: availableNow - creditCost,
                creditsHeld: heldNow + creditCost
            });
        } finally {
            await releaseHoldLock(target, lock.lockId);
        }
    } catch (e) {
        return serverError(res, e, 500, 'Something went wrong. Please try again.', { authorized: false });
    }
}

// Authorize + HOLD (P-1b, D-12c) — reserves 1 credit, deducts NOTHING.
// 402 when the AVAILABLE balance (credits minus live holds) is < 1.
async function authorizePatch(req, res) {
    return authorizeHold(req, res, 'patch');
}

// POST /api/vidvip/authorize-export — trial bacha ho to FREE hold
// (credit nahi rukta, watermark nahi); warna 1 credit hold, Free par
// watermarkRequired snapshot true, Pro par saaf. available < 1 par
// (trial ke baghair) 402.
async function authorizeVidvipExport(req, res) {
    return authorizeHold(req, res, 'vidvip_export');
}

// P-1b (D-12c, HOLD MODEL — server confirm is the COMMIT step) +
// Credits CRITICAL/HIGH fix (2026-12-16): used=true is NOT proof of
// payment. The flip stamps commitClaimAt + paidAt:null; paidAt is set
// only AFTER the deduct lands. Repeat confirm states:
//   used + paidAt set        -> alreadyConfirmed (paid, idempotent)
//   used + paidAt ABSENT     -> legacy row paid under old code,
//                               alreadyConfirmed (never re-charge)
//   used + paidAt:null + fresh claim -> commit in flight: 409, retry
//   used + paidAt:null + stale claim -> crashed unpaid: recovery
//                               completes the deduct exactly once
//                               (ledger authTag proves a deduct that
//                               landed before the crash — no double)
// If the deduct cannot happen (insufficient), the flip rolls back
// and the token stays live for a retry after top-up.
const COMMIT_CLAIM_STALE_MS = 30 * 1000;

async function commitHold(username, authToken, purpose, requestId = null) {
    const PatchAuthorization = require('../models/PatchAuthorization');
    const isLive = purpose === 'live_call';
    const isVidvip = purpose === 'vidvip_export';
    // Exact purpose match har jagah (VIDVIP Phase 4): vidvip token
    // confirm-patch/live se commit nahi hoga aur ulta bhi nahi.
    // Legacy rows jinka purpose missing hai wo 'patch' gini jati hain.
    const purposeMatches = (row) => (row.purpose || 'patch') === purpose;
    const description = isVidvip
        ? 'Credit deducted for vidvip_export (confirm-export commit)'
        : isLive
            ? 'Credit deducted for live_call (confirm-live-call commit)'
            : 'Credit deducted for video_patch (confirm-patch commit)';

    async function deductAndMarkPaid(claimAt, cost = 1, holdGuard = null) {
        const { user: updatedUser } = await modifyCredits({
            username,
            ...(holdGuard ? { holdGuard } : {}),
            amount: -Math.max(1, Number(cost) || 1),
            // Ledger/stats pehchan: vidvip export apni type se dikhe,
            // Kamaal patch/live waisay hi usage_deduct.
            type: isVidvip ? 'vidvip_export' : 'usage_deduct',
            description,
            authTag: authTagFor(authToken, claimAt),
            adminUser: 'System'
        });
        try {
            await PatchAuthorization.findOneAndUpdate(
                { token: authToken, username, used: true },
                { $set: { paidAt: new Date() } },
                { new: true }
            );
        } catch (markErr) {
            // Deduct landed; stale-claim recovery will find the ledger
            // authTag row and mark paid without deducting again.
            console.error('[confirm] paidAt mark failed (recovery via ledger authTag):', markErr.message);
        }
        return updatedUser;
    }

    async function rollbackFlip(restoreExpiresAt = null) {
        try {
            await PatchAuthorization.findOneAndUpdate(
                { token: authToken, username, used: true },
                { $set: { used: false, commitClaimAt: null, ...(restoreExpiresAt ? { expiresAt: restoreExpiresAt } : {}) } },
                { new: true }
            );
        } catch (rollbackErr) {
            console.error('[confirm] flip rollback failed:', rollbackErr.message);
        }
    }

    // VIDVIP trial-free commit: credit NAHI katega, sirf trial count
    // atomic +1 (max 2). Aik hi atomic User update mein teen guard:
    // count < 2 (ya legacy missing field), is token ka stable claim
    // tag pehle se counted na ho ($ne array par), aur $addToSet tag
    // usi update mein — crash/repeat par wahi export dobara count
    // nahi hota. Ledger row creditsChange 0 ke saath vidvip pehchan
    // ke liye hai (admin transactions mein dikhega).
    async function commitTrialFree() {
        const crypto = require('crypto');
        const claimTag = crypto.createHash('sha256').update(`vidvip-trial:${authToken}`).digest('hex').slice(0, 16);
        const updatedUser = await User.findOneAndUpdate(
            {
                username,
                $or: [
                    { vidvipTrialUsed: { $lt: VIDVIP_TRIAL_FREE_LIMIT } },
                    { vidvipTrialUsed: { $exists: false } }
                ],
                vidvipTrialClaimTags: { $ne: claimTag }
            },
            {
                $inc: { vidvipTrialUsed: 1, 'stats.vidvipExports': 1 },
                $addToSet: { vidvipTrialClaimTags: claimTag }
            },
            { new: true }
        );
        if (!updatedUser) {
            // Ya to ye export pehle hi count ho chuka hai (crash ke
            // baad recovery — idempotent already), ya trial asal mein
            // khatam hai (authorize slot reservation ke baad ye sirf
            // manual DB tabdeeli se ho sakta hai).
            const fresh = await User.findOne({ username });
            const tags = fresh && Array.isArray(fresh.vidvipTrialClaimTags) ? fresh.vidvipTrialClaimTags : [];
            if (fresh && tags.includes(claimTag)) {
                return { outcome: 'already', user: fresh };
            }
            return { outcome: 'trial-exhausted', user: fresh || null };
        }
        try {
            await Transaction.create({
                username,
                type: 'vidvip_export',
                creditsChange: 0,
                newBalance: updatedUser.credits,
                plan: updatedUser.proPlan || '',
                planExpiry: updatedUser.planExpiry || '',
                description: 'Vidvip trial free export (confirm-export, no credit deducted)',
                authTag: claimTag,
                adminUser: 'System'
            });
        } catch (txErr) {
            // Count land ho gaya; ledger best-effort hai (paid path
            // jaisa) — claim tag User par hai, double count nahi hoga.
            console.error('[confirm] vidvip trial ledger row failed:', txErr.message);
        }
        try {
            await PatchAuthorization.findOneAndUpdate(
                { token: authToken, username, used: true },
                { $set: { paidAt: new Date() } },
                { new: true }
            );
        } catch (markErr) {
            console.error('[confirm] vidvip trial paidAt mark failed (recovery via claim tag):', markErr.message);
        }
        return { outcome: 'trial', user: updatedUser };
    }

    // NEW YEAR OFFER commit: credit NAHI katega, sirf roz-wala
    // count atomic +1 (max 2, PKT tareekh hold par likhi hai) aur
    // device hadd bhi atomic. Claim tag stable hai — crash/repeat
    // par wahi patch dobara count nahi hota.
    async function commitOfferFree(row) {
        const crypto = require('crypto');
        const { OFFER_DAILY_FREE } = require('../services/newYearOffer');
        const claimTag = crypto.createHash('sha256').update(`newyear-offer:${authToken}`).digest('hex').slice(0, 16);
        const date = row.offerDate || '';
        // AUDIT 2026-12-31: purani tareekh ka hold aaj ka counter reset
        // nahi karega — commit sirf usi PKT din jab offer mila tha.
        if (date !== require('../services/newYearOffer').pktDateString()) {
            return { outcome: 'offer-exhausted', user: await User.findOne({ username }) };
        }
        let deviceClaimedNew = false;
        // Device hadd pehle atomic claim karo (naya account bhi yahi rukega).
        if (row.offerDeviceHash) {
            const OfferDeviceClaim = require('../models/OfferDeviceClaim');
            const expiresAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
            let claimed = await OfferDeviceClaim.findOneAndUpdate(
                { deviceHash: row.offerDeviceHash, date, used: { $lt: OFFER_DAILY_FREE }, claimTags: { $ne: claimTag } },
                { $inc: { used: 1 }, $addToSet: { claimTags: claimTag }, $set: { expiresAt } },
                { new: true }
            );
            if (claimed) deviceClaimedNew = true;
            if (!claimed) {
                const prior = await OfferDeviceClaim.findOne({ deviceHash: row.offerDeviceHash, date }).lean();
                if (prior && !(Array.isArray(prior.claimTags) && prior.claimTags.includes(claimTag))) {
                    return { outcome: 'offer-exhausted', user: await User.findOne({ username }) };
                }
                if (!prior) try {
                    claimed = await OfferDeviceClaim.create({
                        deviceHash: row.offerDeviceHash, date, used: 1,
                        claimTags: [claimTag], expiresAt
                    });
                    deviceClaimedNew = true;
                } catch (e) {
                    if (!e || e.code !== 11000) throw e;
                    const existing = await OfferDeviceClaim.findOne({ deviceHash: row.offerDeviceHash, date }).lean();
                    if (!(existing && Array.isArray(existing.claimTags) && existing.claimTags.includes(claimTag))) {
                        return { outcome: 'offer-exhausted', user: await User.findOne({ username }) };
                    }
                }
            }
        }
        // Account count: tareekh badli ho to count 1 se shuru, wahi
        // tareekh ho to <2 guard ke saath +1. Dono atomic.
        let updatedUser = await User.findOneAndUpdate(
            { username, newYearOfferDate: date, newYearOfferUsed: { $lt: OFFER_DAILY_FREE }, newYearOfferClaimTags: { $ne: claimTag } },
            { $inc: { newYearOfferUsed: 1, 'stats.videosPatched': 1 }, $addToSet: { newYearOfferClaimTags: claimTag } },
            { new: true }
        );
        if (!updatedUser) {
            updatedUser = await User.findOneAndUpdate(
                { username, $or: [{ newYearOfferDate: { $lt: date } }, { newYearOfferDate: { $exists: false } }], newYearOfferClaimTags: { $ne: claimTag } },
                { $set: { newYearOfferDate: date, newYearOfferUsed: 1 }, $inc: { 'stats.videosPatched': 1 }, $addToSet: { newYearOfferClaimTags: claimTag } },
                { new: true }
            );
        }
        if (!updatedUser) {
            const fresh = await User.findOne({ username });
            const tags = fresh && Array.isArray(fresh.newYearOfferClaimTags) ? fresh.newYearOfferClaimTags : [];
            if (fresh && tags.includes(claimTag)) return { outcome: 'already', user: fresh };
            // AUDIT 2026-12-31: account hadd khatam ho to device slot
            // wapas karo, warna doosre account ki free slot jal jati thi.
            if (deviceClaimedNew && row.offerDeviceHash) {
                const OfferDeviceClaim = require('../models/OfferDeviceClaim');
                await OfferDeviceClaim.findOneAndUpdate(
                    { deviceHash: row.offerDeviceHash, date, claimTags: claimTag },
                    { $inc: { used: -1 }, $pull: { claimTags: claimTag } }
                ).catch(() => {});
            }
            return { outcome: 'offer-exhausted', user: fresh || null };
        }
        try {
            await Transaction.create({
                username, type: 'usage_deduct', creditsChange: 0,
                newBalance: updatedUser.credits, plan: updatedUser.proPlan || '',
                planExpiry: updatedUser.planExpiry || '',
                description: 'New Year Offer free patch (1-3 Jan, no credit deducted)',
                authTag: claimTag, adminUser: 'System'
            });
        } catch (txErr) {
            console.error('[confirm] new year offer ledger row failed:', txErr.message);
        }
        try {
            await PatchAuthorization.findOneAndUpdate(
                { token: authToken, username, used: true },
                { $set: { paidAt: new Date() } }, { new: true }
            );
        } catch (_) { /* recovery claim tag se hogi */ }
        return { outcome: 'offer', user: updatedUser };
    }

    const flipClaimAt = new Date();
    const flipped = await PatchAuthorization.findOneAndUpdate(
        { token: authToken, username, used: false, expiresAt: { $gt: new Date() } },
        { $set: { used: true, paidAt: null, commitClaimAt: flipClaimAt } },
        { new: true }
    );
    if (flipped) {
        if (!purposeMatches(flipped)) {
            await rollbackFlip();
            return { outcome: 'notfound' };
        }
        if (!isVidvip && !isLive && flipped.offerFree === true) {
            const offerResult = await commitOfferFree(flipped);
            if (offerResult.outcome === 'offer-exhausted') await rollbackFlip();
            return offerResult;
        }
        if (isVidvip && flipped.trialFree === true) {
            const trialResult = await commitTrialFree();
            if (trialResult.outcome === 'trial-exhausted') {
                await rollbackFlip();
            }
            return trialResult;
        }
        try {
            const updatedUser = await deductAndMarkPaid(flipClaimAt, flipped.creditCost);
            return { outcome: 'paid', user: updatedUser };
        } catch (deductErr) {
            if (deductErr.message && deductErr.message.includes('Insufficient credits')) {
                await rollbackFlip();
                return { outcome: 'insufficient' };
            }
            // Unknown failure: leave the claim stamped; a repeat confirm
            // after the stale window recovers (authTag-guarded).
            throw deductErr;
        }
    }

    const row = await PatchAuthorization.findOne({ token: authToken, username });
    if (!row || !purposeMatches(row)) return { outcome: 'notfound' };
    if (row.used) {
        if (row.paidAt) return { outcome: 'already' };
        if (row.paidAt === undefined) return { outcome: 'already' }; // legacy paid row
        // paidAt === null: claimed but not (yet) paid.
        const claimAt = row.commitClaimAt ? new Date(row.commitClaimAt).getTime() : 0;
        if (claimAt > Date.now() - COMMIT_CLAIM_STALE_MS) return { outcome: 'inflight' };
        const claimed = await PatchAuthorization.findOneAndUpdate(
            {
                token: authToken, username, used: true,
                paidAt: { $type: 'null' },
                commitClaimAt: { $lt: new Date(Date.now() - COMMIT_CLAIM_STALE_MS) }
            },
            { $set: { commitClaimAt: new Date() } },
            { new: true }
        );
        if (!claimed) return { outcome: 'inflight' };
        if (!isVidvip && !isLive && row.offerFree === true) {
            const offerResult = await commitOfferFree(row);
            if (offerResult.outcome === 'offer-exhausted') await rollbackFlip();
            return offerResult;
        }
        if (isVidvip && row.trialFree === true) {
            // Trial recovery: claim tag stable hai, count pehle land
            // ho chuka ho to commitTrialFree 'already' deta hai —
            // dobara +1 kabhi nahi.
            const trialResult = await commitTrialFree();
            if (trialResult.outcome === 'trial-exhausted') {
                await rollbackFlip();
            } else if (trialResult.outcome === 'already') {
                try {
                    await PatchAuthorization.findOneAndUpdate(
                        { token: authToken, username, used: true },
                        { $set: { paidAt: new Date() } },
                        { new: true }
                    );
                } catch (_) { /* agli recovery phir koshish karegi */ }
            }
            return trialResult;
        }
        // Did the original deduct land before the crash? Ledger proof.
        const priorTx = await Transaction.findOne({ username, authTag: authTagFor(authToken, row.commitClaimAt) });
        if (priorTx) {
            await PatchAuthorization.findOneAndUpdate(
                { token: authToken, username, used: true },
                { $set: { paidAt: new Date() } },
                { new: true }
            );
            return { outcome: 'already' };
        }
        try {
            const updatedUser = await deductAndMarkPaid(claimed.commitClaimAt, row.creditCost);
            return { outcome: 'paid', user: updatedUser };
        } catch (deductErr) {
            if (deductErr.message && deductErr.message.includes('Insufficient credits')) {
                await rollbackFlip();
                return { outcome: 'insufficient' };
            }
            throw deductErr;
        }
    }
    // BH-01/BH-02 RECOVERY (2026-12-31): patch hold expire ho gaya,
    // video tayyar hai, confirm par wahi requestId aye to mehfooz
    // commit rasta. Double-charge namumkin honay ka saboot:
    //  - Sirf MAUJOOD row par recovery hai. Row gayab (TTL sweep) ho
    //    to requestId akela kuch sabit nahi karta (paid row bhi TTL
    //    se urti hai) — re-mint NAHI, 404/410 waisa hi.
    //  - used:false + paidAt:null + commitClaimAt:null (mint ke
    //    explicit null) = is token par kabhi flip/deduct nahi hua.
    //    Legacy row (paidAt field hi nahi, purana authorize-deduct
    //    model) is shart par bahar hai — wahan credit pehle kat
    //    chuka ho sakta tha.
    //  - Flip atomic hai (used:false + wahi requestId + grace
    //    window shartein filter mein) — parallel confirm mein sirf
    //    aik jeet-ta hai, deduct sirf jeetne wala karta hai.
    //  - Expiry par credit free ho chuka tha, is liye recovery
    //    per-user mutex ke andar available (credits - live holds)
    //    dobara check karti hai aur deduct holdGuard CAS se hota
    //    hai — doosray live hold ka credit nahi chhinta, balance
    //    kam ho to flip rollback + 402, paisa nahi katta.
    //  - Crash deduct ke baad ho to paidAt/authTag wala maujooda
    //    stale-claim rasta hi recovery hai, dobara katauti nahi.
    // Offer-free/trial/live rows bahar hain (un ke apne din/count
    // qanoon hain); grace khatam ho to 410 pakka.
    if (!row.used && purpose === 'patch' && requestId
        && row.requestId === requestId
        && row.offerFree !== true && row.trialFree !== true
        && row.paidAt === null && row.commitClaimAt === null
        && row.expiresAt && new Date(row.expiresAt) <= new Date()
        && new Date(row.expiresAt) > new Date(Date.now() - HOLD_RECOVERY_GRACE_MS)) {
        const lock = await acquireHoldLock(username);
        if (!lock) return { outcome: 'inflight' };
        try {
            const cost = Math.max(1, Number(row.creditCost) || 1);
            const fresh = await User.findOne({ username });
            if (!fresh) return { outcome: 'notfound' };
            const held = await countLiveHolds(username);
            if ((Number(fresh.credits) || 0) - held < cost) {
                return { outcome: 'insufficient' };
            }
            const claimAt = new Date();
            const flippedExpired = await PatchAuthorization.findOneAndUpdate(
                {
                    token: authToken, username, used: false, requestId,
                    paidAt: { $type: 'null' }, commitClaimAt: { $type: 'null' },
                    expiresAt: { $lte: claimAt, $gt: new Date(Date.now() - HOLD_RECOVERY_GRACE_MS) }
                },
                // expiresAt aage: TTL sweep commit ke beech row na uraye.
                { $set: { used: true, paidAt: null, commitClaimAt: claimAt, expiresAt: new Date(Date.now() + HOLD_TTL_MS) } },
                { new: true }
            );
            if (!flippedExpired) return { outcome: 'expired' };
            try {
                const updatedUser = await deductAndMarkPaid(claimAt, cost, { held, holdSeq: fresh.holdSeq });
                return { outcome: 'paid', user: updatedUser, recovered: true };
            } catch (deductErr) {
                if (deductErr.message && deductErr.message.includes('Insufficient credits')) {
                    await rollbackFlip(row.expiresAt);
                    return { outcome: 'insufficient' };
                }
                throw deductErr;
            }
        } finally {
            await releaseHoldLock(username, lock.lockId);
        }
    }
    if (row.expiresAt && new Date(row.expiresAt) <= new Date()) return { outcome: 'expired' };
    return { outcome: 'error' };
}

async function confirmHold(req, res, purpose) {
    const isLive = purpose === 'live_call';
    const isVidvip = purpose === 'vidvip_export';
    const label = isVidvip ? 'Vidvip export authorization'
        : isLive ? 'Live call authorization' : 'Patch authorization';
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, confirmed: false, error: 'Database offline. Confirmation requires authoritative database connection.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, confirmed: false, error: 'Authentication required.' });
    const authToken = typeof req.body?.authToken === 'string' ? req.body.authToken.trim() : '';
    if (!authToken) return res.status(400).json({ success: false, confirmed: false, error: 'authToken is required.' });
    // BH-02 recovery: client authorize wala wahi requestId confirm
    // par bheje to expired-but-unused patch hold mehfooz commit ho
    // sakta hai (commitHold). Na bheje to bartao pehle jaisa (410).
    const requestId = typeof req.body?.requestId === 'string' && req.body.requestId.length <= 80
        ? req.body.requestId : null;

    // BUGHUNTER H5: freeze mein confirm (kharcha) bhi band. Hold
    // freeze khatam honay tak zinda rahe to wahi confirm chalega;
    // expire ho jaye to credit kata hi nahi tha.
    {
        const { gateConfig, maintenanceBlock, flagOff } = require('../middleware/featureGate');
        const conf = await gateConfig();
        const maint = maintenanceBlock(conf);
        if (maint) return res.status(503).json({ success: false, confirmed: false, error: maint, code: 'MAINTENANCE' });
        if (purpose === 'patch' && flagOff(conf, 'videoPatching')) {
            return res.status(403).json({ success: false, confirmed: false, error: 'Video patching abhi band hai. Thodi der baad try karein.', code: 'FEATURE_OFF' });
        }
    }

    try {
        const result = await commitHold(username, authToken, purpose, requestId);
        if (result.outcome === 'paid' || result.outcome === 'trial' || result.outcome === 'offer') {
            if (result.outcome === 'paid' && !isLive) {
                try {
                    // Stats pehchan alag: vidvip export videosPatched
                    // mein nahi gina jayega. (Trial stats commitTrialFree
                    // ke atomic update mein pehle hi +1 ho chuka hai.)
                    const statField = isVidvip ? 'stats.vidvipExports' : 'stats.videosPatched';
                    await User.updateOne({ username }, { $inc: { [statField]: 1 } });
                } catch (_) { /* stats are non-critical */ }
            }
            const updatedUser = result.user;
            if (isVidvip) {
                return res.json({
                    success: true, confirmed: true,
                    credits: updatedUser.credits,
                    creditsAvailable: Math.max(0, updatedUser.credits - await countLiveHolds(username)),
                    trialFreeRemaining: vidvipTrialFreeRemaining(updatedUser)
                });
            }
            return res.json({
                success: true, confirmed: true,
                ...(isLive ? { purpose: 'live_call' } : {}),
                ...(result.recovered ? { recovered: true } : {}),
                ...(result.outcome === 'offer' ? { offerFree: true, newYearOffer: await newYearOfferForUser(updatedUser) } : {}),
                credits: updatedUser.credits, creditsRemaining: updatedUser.credits,
                creditsAvailable: Math.max(0, updatedUser.credits - await countLiveHolds(username))
            });
        }
        if (result.outcome === 'already') {
            if (isVidvip) {
                // Dobara confirm idempotent hai — katauti/count dobara
                // nahi, lekin jawab mein taza balance + trial bacha
                // hua hissa lazmi mile.
                const fresh = result.user || await User.findOne({ username });
                return res.json({
                    success: true, confirmed: true, alreadyConfirmed: true,
                    credits: fresh ? fresh.credits : 0,
                    creditsAvailable: Math.max(0, (fresh ? fresh.credits : 0) - await countLiveHolds(username)),
                    trialFreeRemaining: vidvipTrialFreeRemaining(fresh)
                });
            }
            return res.json({ success: true, confirmed: true, alreadyConfirmed: true });
        }
        if (result.outcome === 'offer-exhausted') {
            return res.status(409).json({ success: false, confirmed: false, error: 'Aaj ki 2 free video ho gayi hain. Agli patch par credits lagenge.' });
        }
        if (result.outcome === 'trial-exhausted') {
            return res.status(409).json({ success: false, confirmed: false, error: 'Vidvip trial free exports are already used.' });
        }
        if (result.outcome === 'inflight') {
            return res.status(409).json({ success: false, confirmed: false, error: 'Confirmation is already in progress. Please retry in a few seconds.' });
        }
        if (result.outcome === 'insufficient') {
            return res.status(402).json({ success: false, confirmed: false, error: 'No credits remaining. Please upgrade or redeem voucher.' });
        }
        if (result.outcome === 'notfound') {
            return res.status(404).json({ success: false, confirmed: false, error: `${label} not found.` });
        }
        if (result.outcome === 'expired') {
            return res.status(410).json({ success: false, confirmed: false, error: `${label} expired.` });
        }
        return res.status(500).json({ success: false, confirmed: false, error: `Could not confirm ${label.toLowerCase()}. Please try again.` });
    } catch (e) {
        return serverError(res, e, 500, 'Something went wrong. Please try again.', { success: false, confirmed: false });
    }
}

async function confirmPatch(req, res) {
    return confirmHold(req, res, 'patch');
}

// POST /api/vidvip/confirm-export — paid hold par 1 credit katega,
// trialFree hold par credit nahi, sirf trial count atomic +1.
async function confirmVidvipExport(req, res) {
    return confirmHold(req, res, 'vidvip_export');
}

// P-1b (D-12c, HOLD MODEL) — POST /api/release-patch: release the hold
// for a live unused token (patch cancelled / abandoned by the client).
// The row is deleted atomically (guarded on used:false + unexpired), so
// the hold frees immediately and the credit is spendable again — no
// money moves, because nothing was deducted yet. Repeat release of the
// same token is 404 (the row is gone); a released token can never be
// confirmed afterwards (confirm reads 404 too). States mirror confirm:
// unknown/wrong-user -> 404, already-confirmed (used) -> 409 (the credit
// was deducted — release cannot refund it), expired row still present
// -> 410 (in production the TTL usually deletes it first -> 404).
async function releaseHold(req, res, purpose) {
    const isLive = purpose === 'live_call';
    const isVidvip = purpose === 'vidvip_export';
    const label = isVidvip ? 'Vidvip export authorization'
        : isLive ? 'Live call authorization' : 'Patch authorization';
    const confirmedMessage = isVidvip
        ? 'Vidvip export already confirmed and cannot be released.'
        : isLive
            ? 'Live call already confirmed — the credit was deducted and cannot be released.'
            : 'Patch already confirmed — the credit was deducted and cannot be released.';
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, released: false, error: 'Database offline. Release requires authoritative database connection.' });
    }
    // Username comes from the verified JWT — never from the body.
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, released: false, error: 'Authentication required.' });

    const authToken = typeof req.body?.authToken === 'string' ? req.body.authToken.trim() : '';
    if (!authToken) return res.status(400).json({ success: false, released: false, error: 'authToken is required.' });

    try {
        const PatchAuthorization = require('../models/PatchAuthorization');
        // Exact purpose guard (VIDVIP Phase 4): har hold sirf apnay
        // purpose walay release se free hota hai — vidvip token
        // release-patch/live se, aur ulta, 404 parhta hai. Legacy
        // missing purpose = 'patch'. Read first (the delete below
        // stays atomic on used:false, so a racing confirm still wins
        // and the state read reports 409 exactly as before).
        const existing = await PatchAuthorization.findOne({ token: authToken, username });
        if (existing && (existing.purpose || 'patch') !== purpose) {
            return res.status(404).json({ success: false, released: false, error: `${label} not found.` });
        }
        // Atomic delete: only a live (unused + unexpired) row is released.
        // Credits CRITICAL fix (2026-12-16): method:'' is REQUIRED for
        // patch — once a recipe has been issued against this hold
        // (confirm mode sets method), release must NOT free it: recipe
        // -> patch -> release was a free patch with the credit
        // instantly reusable. Vidvip rows always carry method:'' so
        // the same guard is harmless there; live rows carry
        // method:'live_call' and keep their unguarded delete. A
        // refused release leaves the hold to confirm (paid) or expiry
        // (failed patch/export still costs nothing, it just frees at
        // expiry; trial count bhi nahi barhta).
        const deleteFilter = { token: authToken, username, used: false, expiresAt: { $gt: new Date() } };
        if (!isLive) deleteFilter.method = '';
        const released = await PatchAuthorization.findOneAndDelete(deleteFilter);
        if (released) {
            // LIVE QUOTA: mint claim shuda hold setup se pehle
            // release ho to roz-wali gin-ti wapas — nakam call din
            // ka quota na khaye.
            if (isLive && released.liveMintClaimAt) {
                try {
                    const { pktDateString } = require('../services/newYearOffer');
                    await User.updateOne(
                        { username, liveUsageDate: pktDateString(), liveMintsToday: { $gt: 0 } },
                        { $inc: { liveMintsToday: -1 } }
                    );
                } catch (_) { /* quota rollback best-effort */ }
            }
            if (isVidvip) {
                return res.json({ success: true, released: true });
            }
            const user = await User.findOne({ username });
            return res.json({
                success: true,
                released: true,
                ...(isLive ? { purpose: 'live_call' } : {}),
                credits: user ? user.credits : undefined,
                creditsHeld: await countLiveHolds(username)
            });
        }
        const row = await PatchAuthorization.findOne({ token: authToken, username });
        if (!row || (row.purpose || 'patch') !== purpose) {
            return res.status(404).json({ success: false, released: false, error: `${label} not found.` });
        }
        if (row.used) return res.status(409).json({ success: false, released: false, error: confirmedMessage });
        if (row.method && !isLive) return res.status(409).json({ success: false, released: false, error: 'Recipe already issued for this authorization — confirm the patch or let the hold expire.' });
        if (row.expiresAt && new Date(row.expiresAt) <= new Date()) {
            return res.status(410).json({ success: false, released: false, error: `${label} expired — the hold already released.` });
        }
        return res.status(500).json({ success: false, released: false, error: `Could not release ${label.toLowerCase()}. Please try again.` });
    } catch (e) {
        return serverError(res, e, 500, 'Something went wrong. Please try again.', { success: false, released: false });
    }
}

async function releasePatch(req, res) {
    return releaseHold(req, res, 'patch');
}

// POST /api/vidvip/release-export — hold free, kuch nahi kata:
// na credit, na trial count.
async function releaseVidvipExport(req, res) {
    return releaseHold(req, res, 'vidvip_export');
}

// =====================================================================
// D1 (Myra-Merge, 2026-12-03) — SERVER LIVE CALL CREDITS: 1 credit per
// call, same HOLD MODEL as patches (authorize holds, confirm commits,
// release frees; expiry frees automatically). A "call" is ONE
// user-initiated Live session start on the device: the app authorizes
// before connecting, confirms when the Gemini Live setup completes
// (setupComplete), and releases when the session ends without ever
// completing setup. Reconnects inside the same session never
// re-authorize, so a call is charged at most once. BYOK (user's own
// Gemini key, direct from the device) never touches these endpoints.
//
// The hold row is a PatchAuthorization with purpose='live_call'.
// countLiveHolds spans BOTH purposes, so a credit held for a patch
// cannot also be held for a call (and vice versa). Confirm/release
// below are purpose-scoped: a patch token presented here reads as 404,
// exactly like an unknown token. The patch functions above carry the
// mirror guard. The patch flow itself is otherwise untouched.
// =====================================================================

// POST /api/live/authorize-call — HOLD 1 credit for one server Live
// call (shared mutex/count with patch authorize; requestId stored so
// idempotent retries return the same hold). Deducts NOTHING.
async function authorizeLiveCall(req, res) {
    return authorizeHold(req, res, 'live_call');
}

// POST /api/live/confirm-call — COMMIT via the shared paidAt-aware
// commitHold (used != paid; stale unpaid claims recover exactly once).
async function confirmLiveCall(req, res) {
    return confirmHold(req, res, 'live_call');
}

// POST /api/live/release-call — free the hold for a call that never
// completed setup (connect failure / user cancel before setupComplete).
// No credit moves. Repeat release is 404; an already-confirmed token
// is 409 (the credit was deducted and cannot be released). A
// patch-purpose token reads as 404.
async function releaseLiveCall(req, res) {
    return releaseHold(req, res, 'live_call');
}

// Redeem Voucher Key
async function redeemKey(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline. Voucher redemption requires authoritative database connection.' });
    }

    const { key } = req.body;
    // SECURITY FIX: username from verified JWT only.
    const target = req.user?.username;
    if (!target) return res.status(401).json({ success: false, error: 'Authentication required.' });
    if (!key) return res.status(400).json({ success: false, error: 'Username and Key required.' });

    const cleanKey = String(key).trim();
    try {
        // Atomic voucher claim to prevent race-condition double redemption
        const voucher = await RedeemKey.findOneAndUpdate(
            { key: cleanKey, isUsed: false },
            { $set: { isUsed: true, usedBy: target, usedAt: new Date() } },
            { new: true }
        );

        if (!voucher) {
            const exists = await RedeemKey.findOne({ key: cleanKey });
            if (!exists) return res.status(404).json({ success: false, error: 'Invalid license voucher.' });
            return res.status(400).json({ success: false, error: `Voucher already used by '${exists.usedBy}'.` });
        }

        const user = await User.findOne({ username: target });
        if (!user) {
            // v91 (BugHunter backend F9): the voucher is already claimed — if
            // the user row is gone, roll the claim back so the key stays usable.
            await RedeemKey.updateOne({ _id: voucher._id }, { $set: { isUsed: false, usedBy: '', usedAt: null } });
            return res.status(404).json({ success: false, error: 'User not found.' });
        }

        // v91 (BugHunter DB P0-1): voucher.plan speaks marketing vocabulary
        // ('PRO'/'VIP'/'LIFETIME') but User.proPlan is a strict enum — the
        // old raw assignment threw ValidationError on EVERY default redeem
        // (500, voucher burned, no credits). Map first, assign second.
        const { mapPlanToEnum } = require('../services/planService');
        const { computeSocialTag } = require('../services/socialTagService');
        const mappedPlan = mapPlanToEnum(voucher.plan);
        const newEarned = (Number(user.creditsEarned) || 0) + Number(voucher.credits || 0);

        // v91 (BugHunter backend F9 / DB P1-6): the grant is ONE atomic
        // update ($inc credits/earned + $set plan fields) — the old
        // read-modify-write save() could lose increments and failed AFTER
        // the irreversible claim. On grant failure the claim is rolled back.
        let updated;
        try {
            updated = await User.findOneAndUpdate(
                { username: target },
                {
                    $inc: { credits: Number(voucher.credits || 0), creditsEarned: Number(voucher.credits || 0) },
                    $set: voucher.isPro ? {
                        // Expiry fix (2026-12-09): grant par expiry sahi
                        // set ho, purani guzri date naye grant ko band na
                        // kare (planGrantFields ek hi sach).
                        ...require('../services/premiumService').planGrantFields(mappedPlan),
                        tier: 'VIP',
                        tag: computeSocialTag(newEarned)
                    } : {
                        // Credits-only voucher: credits milte hain,
                        // premium haq NAHI (plan/isPro untouched).
                        tag: computeSocialTag(newEarned)
                    }
                },
                { new: true }
            );
        } catch (grantErr) {
            await RedeemKey.updateOne({ _id: voucher._id }, { $set: { isUsed: false, usedBy: '', usedAt: null } });
            throw grantErr;
        }
        if (!updated) {
            await RedeemKey.updateOne({ _id: voucher._id }, { $set: { isUsed: false, usedBy: '', usedAt: null } });
            return res.status(404).json({ success: false, error: 'User not found.' });
        }

        // Audit row is best-effort: the grant already landed; a ledger
        // failure must not 500 the redemption (BugHunter backend F7).
        try {
            await Transaction.create({
                username: updated.username,
                type: 'voucher_redeem',
                creditsChange: voucher.credits,
                newBalance: updated.credits,
                plan: mappedPlan,
                planExpiry: updated.planExpiry,
                description: `Redeemed VIP Voucher: ${cleanKey}`,
                adminUser: 'Voucher Engine'
            });
        } catch (e) {
            console.error('[redeem] audit row failed after grant:', e.message);
        }

        return res.json({
            success: true,
            // Credits-only voucher (isPro false) grants NO plan — the
            // message must not claim a VIP Plan it did not grant
            // (2026-12-12 watch: message used to say "& monthly VIP
            // Plan" for every voucher). `added` is the granted amount
            // the PWA toast reads (used to be absent -> "+0 credits").
            message: voucher.isPro
                ? `Success! Granted ${voucher.credits} credits & ${mappedPlan} VIP Plan.`
                : `Success! Granted ${voucher.credits} credits.`,
            credits: updated.credits,
            added: Number(voucher.credits) || 0,
            isPro: effectivePremium(updated),
            plan: updated.proPlan
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// FG-9 (R-FG9-05): JazzCash/EasyPaisa TIDs are digits-only, exactly 11 or
// 12 — the same rule the client sheet gates on. Shared with the client
// gate so both sides enforce the UI's own promise.
// DUPLICATE-TID (2026-12-22, hack idea #2): normalise before validating
// AND before the duplicate lookup/storage, so "12345 678-901" is the
// same TID as "12345678901" — a formatting trick can neither slip a
// second proof past the duplicate check nor store a variant spelling.
// Stored TIDs were always digits-only (this validation), so the
// normalised form matches every existing record.
function normalizeTransactionId(transactionId) {
    return String(transactionId || '').replace(/[\s-]/g, '').toUpperCase();
}

function isValidTransactionId(transactionId) {
    return /^\d{11,12}$/.test(normalizeTransactionId(transactionId));
}

// Submit Payment Proof
// BH-6 FIX: granted credits come from a SERVER-SIDE plan table — the old
// `Number(amount) >= 1000 ? 9999999 : 500` let the client mint 9,999,999
// credits by sending amount=1000.
// OWNER PACKAGES (2026-12-04): 10 credits = Rs 200, 100 credits = Rs 1000,
// Unlimited lifetime = Rs 4000. Priced packages enforce amount === price
// server-side. LIFETIME is the unlimited tier: 9,999,999 credits +
// proPlan 'lifetime' on approval.
// PRICE-BYPASS CLOSE (2026-12-24): legacy PRO/VIP keys stay in the table
// ONLY so admin-approve can still derive grants for proofs submitted
// before this change — submit-proof no longer accepts them (unpriced =
// any amount claimed 500/5000 credits + Premium). MONTHLY/YEARLY enum
// vocabulary is likewise rejected: no locked price exists for it, and
// no real client sends it (PWA sends the 3 priced ids; the Android buy
// sheet's ids were already unknown-package 400s).
const PLAN_PACKAGES = {
    CREDITS_10: { credits: 10, price: 200 },
    CREDITS_100: { credits: 100, price: 1000 },
    LIFETIME: { credits: 9999999, price: 4000 },
    PRO: { credits: 500, price: null },
    VIP: { credits: 5000, price: null }
};
const PLAN_CREDITS = Object.fromEntries(
    Object.entries(PLAN_PACKAGES).map(([id, pkg]) => [id, pkg.credits])
);
// Public package list for GET /api/plans — derived from the table above
// so the display can never drift from what submit-proof enforces.
const PUBLIC_PACKAGES = [
    { id: 'CREDITS_10', label: '10 Credits' },
    { id: 'CREDITS_100', label: '100 Credits' },
    { id: 'LIFETIME', label: 'Unlimited Lifetime' }
].map((p) => ({ ...p, credits: PLAN_PACKAGES[p.id].credits, price: PLAN_PACKAGES[p.id].price }));
const PAYMENT_METHODS = ['jazzcash', 'easypaisa', 'nayapay', 'bank'];

// PAYMENT SCREENSHOT (2026-12-04): the buy sheet may attach a compressed
// payment screenshot as a base64 data URL. Cap ~1.5M chars (~1.1 MB
// binary; the client resizes to <=1280px JPEG first). Empty = no
// screenshot (manual TID-only proof stays valid). The image contents
// are NEVER logged anywhere.
const SCREENSHOT_MAX_CHARS = 1500000;
const SCREENSHOT_DATA_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

function validateScreenshotData(value) {
    if (value === undefined || value === null || value === '') {
        return { ok: true, value: '' };
    }
    if (typeof value !== 'string') {
        return { ok: false, error: 'Screenshot must be an image.' };
    }
    if (value.length > SCREENSHOT_MAX_CHARS) {
        return { ok: false, error: 'Screenshot is too large. Please use a smaller image.' };
    }
    if (!SCREENSHOT_DATA_RE.test(value)) {
        return { ok: false, error: 'Screenshot must be a JPEG, PNG or WebP image.' };
    }
    return { ok: true, value };
}

// GET /api/plans — server truth for the buy sheet (packages + methods).
function getPlans(req, res) {
    return res.json({ success: true, packages: PUBLIC_PACKAGES, paymentMethods: PAYMENT_METHODS });
}

// GET /api/payment/accounts — authenticated only. Receive-account details
// live ONLY in server env (never in frontend code/bundle). Missing env =
// empty list, never a hardcoded fallback.
function getPaymentAccounts(req, res) {
    const accounts = [];
    const ep = (process.env.PAYMENT_EASYPAISA_NUMBER || '').trim();
    const np = (process.env.PAYMENT_NAYAPAY_NUMBER || '').trim();
    if (ep) accounts.push({ method: 'easypaisa', label: 'Easypaisa', name: (process.env.PAYMENT_EASYPAISA_NAME || '').trim(), number: ep });
    if (np) accounts.push({ method: 'nayapay', label: 'NayaPay', name: (process.env.PAYMENT_NAYAPAY_NAME || '').trim(), number: np });
    const wa = (process.env.WHATSAPP_SUPPORT_NUMBER || '').trim().replace(/\D/g, '');
    return res.json({ success: true, accounts, whatsappUrl: wa ? `https://wa.me/${wa}` : '' });
}

// GET /api/support/contact — public support link only (no payment data).
function getSupportContact(req, res) {
    const wa = (process.env.WHATSAPP_SUPPORT_NUMBER || '').trim().replace(/\D/g, '');
    return res.json({ success: true, whatsappUrl: wa ? `https://wa.me/${wa}` : '' });
}
// GET /api/payment/my-proofs (2026-12-25, user screenshot bug): the PWA
// Wallet > Activity > Payments tab calls this route, but it never existed
// on the backend — public users saw the raw "Route ... not found" error
// and Payments (0) even with an approved proof. JWT lazmi, username sirf
// verified token se (kabhi query/body se nahi), sirf apni proofs wapas
// hoti hain. Screenshot bytes/URL kabhi return nahi hote (financial PII,
// admin-only). Shape frontend bundle ke mutabiq hai:
// { success, proofs: [{ id, method, transactionId, amount,
//   requestedPlan, status, note, createdAt }] } newest first.
async function getMyPaymentProofs(req, res) {
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Authentication required.' });
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    try {
        const proofs = await PaymentProof.find({ username: username.trim() })
            .select('method transactionId amount requestedPlan requestedCredits status adminNote createdAt')
            .sort({ createdAt: -1 })
            .limit(50)
            .lean();
        return res.json({
            success: true,
            proofs: proofs.map((p) => ({
                id: String(p._id),
                method: p.method,
                transactionId: p.transactionId,
                amount: p.amount,
                requestedPlan: p.requestedPlan,
                requestedCredits: p.requestedCredits,
                status: p.status,
                note: p.adminNote || '',
                createdAt: p.createdAt
            }))
        });
    } catch (e) {
        return serverError(res, e);
    }
}

async function submitPaymentProof(req, res) {
    const { method, transactionId, amount, requestedPlan, screenshotUrl, screenshotData } = req.body;
    // SECURITY FIX: username from verified JWT only.
    const target = req.user?.username;
    if (!target) return res.status(401).json({ success: false, error: 'Authentication required.' });
    // FG-9 (R-FG9-05): validated BEFORE any DB work so a malformed TID
    // fails fast with 400 (and is unit-testable without a database).
    // Replaces the old non-empty-only check — the only protection used to
    // be the duplicate-TxID 409.
    if (!isValidTransactionId(transactionId)) {
        return res.status(400).json({ success: false, error: 'Transaction ID must be 11 or 12 digits.' });
    }
    // v91 (BugHunter DB P1-14): method is an enum — 'JazzCash'/'card' used to
    // 500 on Mongoose validation. Normalise + validate up front (400, not 500).
    // (2026-12-04: 'nayapay' added — owner payment detail; validation moved
    // before DB work with the price check so bad input fails fast.)
    const cleanMethod = String(method || 'jazzcash').trim().toLowerCase();
    if (!PAYMENT_METHODS.includes(cleanMethod)) {
        return res.status(400).json({ success: false, error: 'Payment method must be jazzcash, easypaisa, nayapay or bank.' });
    }
    // OWNER PACKAGES (2026-12-04) + PRICE-BYPASS CLOSE (2026-12-24):
    // only the 3 priced packages are accepted, each at its exact server
    // price. Unpriced legacy PRO/VIP, MONTHLY/YEARLY enum vocabulary,
    // unknown ids and a missing requestedPlan are all 400 before DB
    // work — an unpriced plan let any claimed amount mint credits +
    // Premium at admin approval.
    const plan = String(requestedPlan || '').trim().toUpperCase();
    const pkg = PLAN_PACKAGES[plan];
    if (!pkg || pkg.price == null) {
        return res.status(400).json({ success: false, error: 'Unknown package. Please choose a valid package.' });
    }
    if (Number(amount) !== pkg.price) {
        return res.status(400).json({
            success: false,
            error: `Amount must be Rs ${pkg.price} for the ${plan} package.`
        });
    }
    // Screenshot (optional): validated BEFORE DB work like the checks
    // above. Contents are never logged.
    const screenshot = validateScreenshotData(screenshotData);
    if (!screenshot.ok) {
        return res.status(400).json({ success: false, error: screenshot.error });
    }
    // BUGHUNTER H5: freeze + paymentUpload flag payment par bhi.
    {
        const { gateConfig, maintenanceBlock, flagOff } = require('../middleware/featureGate');
        const conf = await gateConfig();
        const maint = maintenanceBlock(conf);
        if (maint) return res.status(503).json({ success: false, error: maint, code: 'MAINTENANCE' });
        if (flagOff(conf, 'paymentUpload')) {
            return res.status(403).json({ success: false, error: 'Payment upload abhi band hai. Thodi der baad try karein.', code: 'FEATURE_OFF' });
        }
    }
    await connectToDatabase();
    // v91 (BugHunter backend F22): the 503 guard its siblings have.
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    // SCREENSHOT RETENTION (2026-12-04): lazy purge on the submit path
    // too — every new submission sweeps screenshots older than 2 days
    // (best-effort; never blocks the submission).
    await purgeExpiredScreenshotsSafe();
    // v91 (BugHunter backend F22): screenshotUrl was uncapped.
    const cleanScreenshot = String(screenshotUrl || '').slice(0, 2048);

    try {
        // BH-5 FIX: reject replayed transaction IDs (same TxID submitted twice).
        // DUPLICATE-TID (2026-12-22): lookup on the NORMALISED TID, any
        // account — one payment earns credits once. Pending/approved
        // duplicate = 409. A REJECTED proof may be resubmitted (legit
        // payer fixing a bad screenshot): the same record is claimed
        // back to pending atomically, so the unique index remains the
        // race backstop and no second document can ever exist.
        const txid = normalizeTransactionId(transactionId);
        const proofFields = {
            username: target.trim(),
            method: cleanMethod,
            transactionId: txid,
            amount: Number(amount),
            requestedPlan: plan,
            requestedCredits: PLAN_CREDITS[plan],
            screenshotUrl: cleanScreenshot,
            screenshotData: screenshot.value,
            status: 'pending'
        };
        const dup = await PaymentProof.findOne({ transactionId: txid });
        // OWNER-CHANGE CLOSE (2026-12-24): a rejected proof may be
        // resubmitted ONLY by its original owner. Another account
        // presenting the same TID gets the duplicate 409 — the record
        // (and its history) can never change hands.
        if (dup && dup.status === 'rejected'
            && String(dup.username || '').trim().toLowerCase() !== target.trim().toLowerCase()) {
            return res.status(409).json({
                success: false,
                error: 'This transaction ID was already submitted. One payment can be used only once.',
                status: dup.status
            });
        }
        if (dup && dup.status !== 'rejected') {
            return res.status(409).json({
                success: false,
                error: 'This transaction ID was already submitted. One payment can be used only once.',
                status: dup.status
            });
        }
        let proof;
        try {
            if (dup) {
                // Resubmission after rejection: atomic claim on the
                // rejected record. Losing the race (another resubmit
                // already flipped it to pending) is a 409, not a grant.
                proof = await PaymentProof.findOneAndUpdate(
                    { _id: dup._id, status: 'rejected', username: dup.username },
                    {
                        $set: {
                            ...proofFields,
                            screenshotDeletedAt: null,
                            screenshotDeleteReason: '',
                            adminNote: 'Resubmitted after rejection — please re-check.',
                            createdAt: new Date()
                        }
                    },
                    { new: true }
                );
                if (!proof) {
                    return res.status(409).json({
                        success: false,
                        error: 'This transaction ID was already submitted. One payment can be used only once.',
                        status: 'pending'
                    });
                }
            } else {
                proof = await PaymentProof.create(proofFields);
            }
        } catch (createErr) {
            // v91 (BugHunter DB P1-8): the pre-check + create race — a
            // concurrent duplicate hits the unique index as E11000. That is
            // a 409 (already submitted), never a 500.
            if (createErr && createErr.code === 11000) {
                return res.status(409).json({ success: false, error: 'This transaction ID was already submitted. One payment can be used only once.' });
            }
            throw createErr;
        }

        await SupportMessage.create({
            sender: '👑 Owner Desk',
            message: `Assalam-o-Alaikum! Your payment proof (TxID: ${transactionId}) has been submitted to Owner Desk. Once verified, your VIP credits will be activated instantly.`,
            isAdmin: true
        });

        return res.json({
            success: true,
            message: 'Payment proof submitted to Admin for approval.',
            proofId: proof._id
        });
    } catch (e) {
        return serverError(res, e);
    }
}

module.exports = {
    getCredits,
    deductCredit,
    // R2 (2026-12-05): user-to-user credit transfer (purchased balance only).
    transferCredits,
    authorizePatch,
    confirmPatch,
    releasePatch,
    // VIDVIP Phase 4 (2026-12-27): shared account/credits export flow.
    getVidvipMembership,
    authorizeVidvipExport,
    confirmVidvipExport,
    releaseVidvipExport,
    // D1 (2026-12-03): server Live call credits (1 per call, hold model).
    authorizeLiveCall,
    confirmLiveCall,
    releaseLiveCall,
    redeemKey,
    submitPaymentProof,
    getMyPaymentProofs,
    // FG-9 (R-FG9-05): exported for tests — the pure TID rule.
    isValidTransactionId,
    // DUPLICATE-TID (2026-12-22): exported for tests — TID normaliser.
    normalizeTransactionId,
    // OWNER PACKAGES (2026-12-04): plan table + /api/plans handler,
    // exported for tests.
    getPlans,
    getPaymentAccounts,
    getSupportContact,
    PLAN_PACKAGES,
    PLAN_CREDITS,
    PAYMENT_METHODS,
    // PAYMENT SCREENSHOT (2026-12-04): pure validator, exported for tests.
    validateScreenshotData,
    SCREENSHOT_MAX_CHARS,
    // NEW YEAR OFFER: patchController legacy recipe path ke liye.
    _commitHold: commitHold,
    _countLiveHolds: countLiveHolds,
    _acquireHoldLock: acquireHoldLock,
    _releaseHoldLock: releaseHoldLock,
    _newYearOfferForUser: newYearOfferForUser
};

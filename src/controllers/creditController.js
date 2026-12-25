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
            planExpiry: user.planExpiry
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
const HOLD_TTL_MS = 10 * 60 * 1000;
const HOLD_MAX_ATTEMPTS = 5;
const HOLD_LOCK_TTL_MS = 10 * 1000;
const HOLD_LOCK_ATTEMPTS = 40;
const HOLD_LOCK_WAIT_MS = 25;

async function countLiveHolds(username) {
    const PatchAuthorization = require('../models/PatchAuthorization');
    return PatchAuthorization.countDocuments({ username, used: false, expiresAt: { $gt: new Date() } });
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

// Shared authorize for patch + live-call holds (purpose-scoped rows,
// one shared mutex + hold count, so the last credit can only ever be
// held once across both). Deducts NOTHING. Idempotent per requestId:
// the check runs INSIDE the lock, so parallel retries with the same
// requestId return the same hold instead of racing the unique index.
async function authorizeHold(req, res, purpose) {
    const isLive = purpose === 'live_call';
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ authorized: false, error: 'Database offline. Authorization requires authoritative database connection.' });
    }
    // Username comes from the verified JWT — never from the body.
    const target = req.user?.username;
    if (!target) return res.status(401).json({ authorized: false, error: 'Authentication required.' });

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
            if (!isLive) {
                const { fileSizeVerdict, methodDisplayName, isKnownMethod, canonicalMethodId: toCanonicalMethodId } = require('../patch/pwaMethods');
                const rawMethodId = typeof req.body?.methodId === 'string' ? req.body.methodId.trim() : '';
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
                if (rawMethodId) {
                    const declaredSize = Number(req.body?.fileSizeBytes);
                    if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
                        return res.status(400).json({
                            authorized: false,
                            code: 'FILE_SIZE_REQUIRED',
                            error: 'File size is required to authorize a patch.'
                        });
                    }
                }
                const verdict = rawMethodId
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
                const { isPremiumMethod } = require('../patch/pwaMethods');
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
                    const disabled = conf?.patchMethods?.disabledIds || [];
                    if (disabled.includes(methodId)) {
                        return res.status(403).json({
                            authorized: false,
                            code: 'METHOD_OFF',
                            error: `${methodDisplayName(methodId)} abhi available nahi hai. Doosra method select karo.`
                        });
                    }
                }
            }

            // Idempotent per requestId (v148, inside the mutex): parallel
            // retries return the SAME hold; a requestId minted for the
            // other purpose is a 409, never a cross-purpose token.
            if (requestId) {
                const existing = await PatchAuthorization.findOne({
                    username: target, requestId, used: false, expiresAt: { $gt: new Date() }
                });
                if (existing) {
                    const existingIsLive = existing.purpose === 'live_call';
                    if (existingIsLive !== isLive) {
                        return res.status(409).json({ success: false, authorized: false, error: 'requestId already used for another authorization.' });
                    }
                    return res.json({
                        success: true, authorized: true,
                        ...(isLive ? { purpose: 'live_call' } : {}),
                        authToken: existing.token,
                        credits: user.credits, creditsRemaining: user.credits, isPro: premium,
                        idempotent: true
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
                if (available < 1) {
                    return res.status(402).json({ authorized: false, error: 'No credits remaining. Please upgrade or redeem voucher.' });
                }

                const locked = await User.findOneAndUpdate(
                    { username: target, credits: { $gte: held + 1 }, $or: [{ holdSeq: fresh.holdSeq || 0 }, { holdSeq: { $exists: false } }] },
                    { $inc: { holdSeq: 1 } },
                    { new: true }
                );
                if (!locked) continue; // lost the race — re-read and re-count

                // v147 F2: CAS ke BAAD dobara count karo, phir mint.
                heldNow = await countLiveHolds(target);
                availableNow = (Number(locked.credits) || 0) - heldNow;
                if (availableNow < 1) {
                    return res.status(402).json({ authorized: false, error: 'No credits remaining. Please upgrade or redeem voucher.' });
                }
                lockedUser = locked;
                break;
            }
            if (!lockedUser) {
                return res.status(503).json({ success: false, authorized: false, error: 'Authorization is busy. Please try again.' });
            }

            // We own the sequence + mutex: mint the 10-minute
            // authorization row. No credit moves here — the hold IS
            // this row. A mint failure costs the user nothing.
            const authToken = crypto.randomBytes(24).toString('base64url');
            try {
                await PatchAuthorization.create({
                    token: authToken,
                    username: target,
                    requestId,
                    method: isLive ? 'live_call' : '',
                    methodId: !isLive ? canonicalMethodId : '',
                    purpose: isLive ? 'live_call' : 'patch',
                    used: false,
                    paidAt: null,
                    commitClaimAt: null,
                    expiresAt: new Date(Date.now() + HOLD_TTL_MS)
                });
            } catch (authErr) {
                // Unique (username, requestId) backstop: a same-requestId
                // row landed outside the lock — return it, never 500.
                if (authErr && authErr.code === 11000 && requestId) {
                    const existing = await PatchAuthorization.findOne({
                        username: target, requestId, used: false, expiresAt: { $gt: new Date() }
                    });
                    if (existing) {
                        return res.json({
                            success: true, authorized: true,
                            ...(isLive ? { purpose: 'live_call' } : {}),
                            authToken: existing.token,
                            credits: user.credits, creditsRemaining: user.credits, isPro: premium,
                            idempotent: true
                        });
                    }
                }
                console.error('[authorize] auth record failed, no credit moved:', authErr.message);
                return res.status(500).json({ success: false, authorized: false, error: 'Authorization could not be recorded. No credit was held — please try again.' });
            }
            return res.json({
                success: true,
                authorized: true,
                ...(isLive ? { purpose: 'live_call' } : {}),
                authToken,
                credits: lockedUser.credits,
                creditsRemaining: lockedUser.credits,
                creditsHeld: heldNow + 1,
                creditsAvailable: availableNow - 1,
                isPro: premium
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

async function commitHold(username, authToken, purpose) {
    const PatchAuthorization = require('../models/PatchAuthorization');
    const isLive = purpose === 'live_call';
    const purposeMatches = (row) => isLive
        ? row.purpose === 'live_call'
        : row.purpose !== 'live_call';
    const description = isLive
        ? 'Credit deducted for live_call (confirm-live-call commit)'
        : 'Credit deducted for video_patch (confirm-patch commit)';

    async function deductAndMarkPaid(claimAt) {
        const { user: updatedUser } = await modifyCredits({
            username,
            amount: -1,
            type: 'usage_deduct',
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

    async function rollbackFlip() {
        try {
            await PatchAuthorization.findOneAndUpdate(
                { token: authToken, username, used: true },
                { $set: { used: false, commitClaimAt: null } },
                { new: true }
            );
        } catch (rollbackErr) {
            console.error('[confirm] flip rollback failed:', rollbackErr.message);
        }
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
        try {
            const updatedUser = await deductAndMarkPaid(flipClaimAt);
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
            const updatedUser = await deductAndMarkPaid(claimed.commitClaimAt);
            return { outcome: 'paid', user: updatedUser };
        } catch (deductErr) {
            if (deductErr.message && deductErr.message.includes('Insufficient credits')) {
                await rollbackFlip();
                return { outcome: 'insufficient' };
            }
            throw deductErr;
        }
    }
    if (row.expiresAt && new Date(row.expiresAt) <= new Date()) return { outcome: 'expired' };
    return { outcome: 'error' };
}

async function confirmHold(req, res, purpose) {
    const isLive = purpose === 'live_call';
    const label = isLive ? 'Live call authorization' : 'Patch authorization';
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, confirmed: false, error: 'Database offline. Confirmation requires authoritative database connection.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, confirmed: false, error: 'Authentication required.' });
    const authToken = typeof req.body?.authToken === 'string' ? req.body.authToken.trim() : '';
    if (!authToken) return res.status(400).json({ success: false, confirmed: false, error: 'authToken is required.' });

    try {
        const result = await commitHold(username, authToken, purpose);
        if (result.outcome === 'paid') {
            if (!isLive) {
                try {
                    await User.updateOne({ username }, { $inc: { 'stats.videosPatched': 1 } });
                } catch (_) { /* stats are non-critical */ }
            }
            const updatedUser = result.user;
            return res.json({
                success: true, confirmed: true,
                ...(isLive ? { purpose: 'live_call' } : {}),
                credits: updatedUser.credits, creditsRemaining: updatedUser.credits,
                creditsAvailable: Math.max(0, updatedUser.credits - await countLiveHolds(username))
            });
        }
        if (result.outcome === 'already') {
            return res.json({ success: true, confirmed: true, alreadyConfirmed: true });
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
async function releasePatch(req, res) {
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
        // D1 (2026-12-03): purpose guard — a live-call hold is released
        // only through release-live-call. Read first (the delete below
        // stays atomic on used:false, so a racing confirm still wins
        // and the state read reports 409 exactly as before).
        const existing = await PatchAuthorization.findOne({ token: authToken, username });
        if (existing && existing.purpose === 'live_call') {
            return res.status(404).json({ success: false, released: false, error: 'Patch authorization not found.' });
        }
        // Atomic delete: only a live (unused + unexpired) row is released.
        // Credits CRITICAL fix (2026-12-16): method:'' is REQUIRED — once
        // a recipe has been issued against this hold (confirm mode sets
        // method), release must NOT free it: recipe -> patch -> release
        // was a free patch with the credit instantly reusable. A refused
        // release leaves the hold to confirm (paid) or expiry (failed
        // patch still costs no credit, it just frees at expiry).
        const released = await PatchAuthorization.findOneAndDelete(
            { token: authToken, username, used: false, method: '', expiresAt: { $gt: new Date() } }
        );
        if (released) {
            const user = await User.findOne({ username });
            return res.json({
                success: true,
                released: true,
                credits: user ? user.credits : undefined,
                creditsHeld: await countLiveHolds(username)
            });
        }
        const row = await PatchAuthorization.findOne({ token: authToken, username });
        if (!row) return res.status(404).json({ success: false, released: false, error: 'Patch authorization not found.' });
        if (row.used) return res.status(409).json({ success: false, released: false, error: 'Patch already confirmed — the credit was deducted and cannot be released.' });
        if (row.method) return res.status(409).json({ success: false, released: false, error: 'Recipe already issued for this authorization — confirm the patch or let the hold expire.' });
        if (row.expiresAt && new Date(row.expiresAt) <= new Date()) {
            return res.status(410).json({ success: false, released: false, error: 'Patch authorization expired — the hold already released.' });
        }
        return res.status(500).json({ success: false, released: false, error: 'Could not release patch authorization. Please try again.' });
    } catch (e) {
        return serverError(res, e, 500, 'Something went wrong. Please try again.', { success: false, released: false });
    }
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
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, released: false, error: 'Database offline. Release requires authoritative database connection.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, released: false, error: 'Authentication required.' });

    const authToken = typeof req.body?.authToken === 'string' ? req.body.authToken.trim() : '';
    if (!authToken) return res.status(400).json({ success: false, released: false, error: 'authToken is required.' });

    try {
        const PatchAuthorization = require('../models/PatchAuthorization');
        // Purpose guard (read first; the delete stays atomic below).
        const existing = await PatchAuthorization.findOne({ token: authToken, username });
        if (existing && existing.purpose !== 'live_call') {
            return res.status(404).json({ success: false, released: false, error: 'Live call authorization not found.' });
        }
        const released = await PatchAuthorization.findOneAndDelete(
            { token: authToken, username, used: false, expiresAt: { $gt: new Date() } }
        );
        if (released) {
            const user = await User.findOne({ username });
            return res.json({
                success: true,
                released: true,
                purpose: 'live_call',
                credits: user ? user.credits : undefined,
                creditsHeld: await countLiveHolds(username)
            });
        }
        const row = await PatchAuthorization.findOne({ token: authToken, username });
        if (!row || row.purpose !== 'live_call') return res.status(404).json({ success: false, released: false, error: 'Live call authorization not found.' });
        if (row.used) return res.status(409).json({ success: false, released: false, error: 'Live call already confirmed — the credit was deducted and cannot be released.' });
        if (row.expiresAt && new Date(row.expiresAt) <= new Date()) {
            return res.status(410).json({ success: false, released: false, error: 'Live call authorization expired — the hold already released.' });
        }
        return res.status(500).json({ success: false, released: false, error: 'Could not release live call authorization. Please try again.' });
    } catch (e) {
        return serverError(res, e, 500, 'Something went wrong. Please try again.', { success: false, released: false });
    }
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
    SCREENSHOT_MAX_CHARS
};

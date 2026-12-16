const User = require('../models/User');
const { serverError } = require('../utils/serverError');
const RedeemKey = require('../models/RedeemKey');
const PaymentProof = require('../models/PaymentProof');
const SupportMessage = require('../models/SupportMessage');
const Transaction = require('../models/Transaction');
const { modifyCredits } = require('../services/ledgerService');
const { effectivePremium, premiumLabel } = require('../services/premiumService');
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
            // Effective premium (trial kabhi premium nahi — 2026-12-09).
            isPro: effectivePremium(user),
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
// automatic — the row's 10-min TTL deletes it at expiry (and even before
// the TTL fires, the expiresAt guard excludes it from the count), so a
// hold can never be stranded by a crashed request or a missed sweep.
// Race safety: only authorize mints rows. The count -> mint sequence is
// serialized by optimistic concurrency on User.holdSeq: an atomic
// findOneAndUpdate guarded on the observed seq bumps it; the loser
// retries (bounded) and re-counts. Two concurrent authorizes for the
// last credit cannot both succeed — the loser re-counts the winner's
// row and gets 402. The commit step (confirm-patch, and requestRecipe
// for the Android flow) deducts via the same atomic used:false->true
// flip, so a hold converts to exactly one deduction.
const HOLD_TTL_MS = 10 * 60 * 1000;
const HOLD_MAX_ATTEMPTS = 5;

async function countLiveHolds(username) {
    const PatchAuthorization = require('../models/PatchAuthorization');
    return PatchAuthorization.countDocuments({ username, used: false, expiresAt: { $gt: new Date() } });
}

// Authorize + HOLD (P-1b, D-12c) — reserves 1 credit, deducts NOTHING.
// The client must never deduct on its own: only a 2xx {authorized:true}
// response means a credit is held server-side. The deduct happens at
// the commit step (confirm-patch, or requestRecipe for Android) — a
// failed / abandoned / expired patch costs nothing: expiry deletes the
// row (TTL) and the hold releases itself; release-patch frees it early.
// 402 when the AVAILABLE balance (credits minus live holds) is < 1, so
// one credit can never be held twice.
async function authorizePatch(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ authorized: false, error: 'Database offline. Authorization requires authoritative database connection.' });
    }
    // Username comes from the verified JWT (route uses authenticateUser) —
    // never from the body — so an attacker cannot hold a victim's credits.
    const target = req.user?.username;
    if (!target) return res.status(401).json({ authorized: false, error: 'Authentication required.' });

    try {
        const PatchAuthorization = require('../models/PatchAuthorization');
        const crypto = require('crypto');
        // v147 F2 idempotent: wahi requestId dobara aye to wahi hold
        // wapas karo, doosra hold kabhi nahi.
        const requestId = typeof req.body?.requestId === 'string' && req.body.requestId.length <= 80
            ? req.body.requestId : null;
        if (requestId) {
            const existing = await PatchAuthorization.findOne({
                username: target, requestId, used: false, expiresAt: { $gt: new Date() }
            });
            if (existing) {
                const u = await User.findOne({ username: target });
                return res.json({
                    success: true, authorized: true, authToken: existing.token,
                    credits: u?.credits, creditsRemaining: u?.credits, isPro: u?.isPro,
                    idempotent: true
                });
            }
        }
        // Optimistic-concurrency loop: read balance + live holds, then
        // claim the sequence. A concurrent authorize that minted first
        // bumped holdSeq, so our guarded bump misses and we retry with a
        // fresh count (which now includes the winner's hold).
        for (let attempt = 0; attempt < HOLD_MAX_ATTEMPTS; attempt++) {
            const user = await User.findOne({ username: target });
            if (!user) return res.status(404).json({ authorized: false, error: 'User not found.' });
            if (user.status === 'banned') return res.status(403).json({ authorized: false, error: 'Account banned.' });

            // 100 MB rule + admin method control (2026-12-08). Checked
            // BEFORE any hold is minted, so a blocked patch costs
            // nothing. Credit still deducts on both free and Pro
            // patches at confirm time (unchanged rule).
            {
                const { fileSizeVerdict, methodDisplayName } = require('../patch/pwaMethods');
                const verdict = fileSizeVerdict(req.body?.fileSizeBytes, effectivePremium(user));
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
                        error: 'Ye file bohat bari hai (2 GB se zyada).'
                    });
                }
                const methodId = typeof req.body?.methodId === 'string' ? req.body.methodId : '';
                // Premium method lock SERVER par (2026-12-10): Free/Trial
                // DevTools/custom code se methodId badal kar bhi Premium
                // method authorize nahi kar sakta. Trial != Premium.
                const { isPremiumMethod } = require('../patch/pwaMethods');
                if (isPremiumMethod(methodId) && !effectivePremium(user)) {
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

            const held = await countLiveHolds(target);
            const available = (Number(user.credits) || 0) - held;
            if (available < 1) {
                return res.status(402).json({ authorized: false, error: 'No credits remaining. Please upgrade or redeem voucher.' });
            }

            // SECURITY (2026-12-10): the CAS also guards credits >=
            // held + 1 atomically — a deduct/transfer/API spend that
            // landed after our balance read (those bump holdSeq too,
            // see ledgerService holdGuard) can no longer leave us
            // minting a hold on an already-spent credit.
            // Legacy docs created before holdSeq existed have NO holdSeq
            // field (the schema default only applies on creation), so a
            // plain { holdSeq: 0 } filter never matches them and authorize
            // 503s forever (device bug 2026-12-05). The $exists:false arm
            // lets a missing field win the same CAS; $inc then creates it.
            const locked = await User.findOneAndUpdate(
                { username: target, credits: { $gte: held + 1 }, $or: [{ holdSeq: user.holdSeq || 0 }, { holdSeq: { $exists: false } }] },
                { $inc: { holdSeq: 1 } },
                { new: true }
            );
            if (!locked) continue; // lost the race — re-read and re-count

            // v147 F2: lock milne ke BAAD dobara count karo. Pehle wala
            // count lock se pehle tha — winner ne abhi mint nahi kiya
            // hota tha aur loser bhi available dekh kar doosra hold
            // bana leta tha (1 credit, 2 holds). Ab serialized hai.
            const heldNow = await countLiveHolds(target);
            const availableNow = (Number(locked.credits) || 0) - heldNow;
            if (availableNow < 1) {
                return res.status(402).json({ authorized: false, error: 'No credits remaining. Please upgrade or redeem voucher.' });
            }

            // We own the sequence: mint the 10-minute authorization row.
            // No credit moves here — the hold IS this row. A mint failure
            // costs the user nothing (the seq bump only serializes
            // authorize attempts); report 500 and let the client retry.
            const authToken = crypto.randomBytes(24).toString('base64url');
            try {
                await PatchAuthorization.create({
                    token: authToken,
                    username: target,
                    requestId,
                    method: typeof req.body?.methodId === 'string' ? req.body.methodId : '',
                    used: false,
                    expiresAt: new Date(Date.now() + HOLD_TTL_MS)
                });
            } catch (authErr) {
                console.error('[authorize-patch] auth record failed, no credit moved:', authErr.message);
                return res.status(500).json({ success: false, authorized: false, error: 'Authorization could not be recorded. No credit was held — please try again.' });
            }
            return res.json({
                success: true,
                authorized: true,
                authToken,
                credits: user.credits,
                creditsRemaining: user.credits,
                creditsHeld: heldNow + 1,
                creditsAvailable: availableNow - 1,
                isPro: effectivePremium(user)
            });
        }
        // Every attempt lost the sequence race (sustained contention) —
        // fail closed without minting anything; the client retries.
        return res.status(503).json({ success: false, authorized: false, error: 'Authorization is busy. Please try again.' });
    } catch (e) {
        return serverError(res, e, 500, 'Something went wrong. Please try again.', { authorized: false });
    }
}

// P-1b (D-12c, HOLD MODEL — server confirm is now the COMMIT step):
// confirm a patch authorization minted by authorize-patch. The atomic
// used:false->true flip is the single-winner lock (shared with
// requestRecipe, the Android commit point): the winner deducts exactly
// 1 credit via modifyCredits; a repeat confirm returns 200
// alreadyConfirmed and deducts nothing. If the deduct cannot happen
// (e.g. the held credit was spent elsewhere via /api/deduct while the
// hold was live), the flip is ROLLED BACK and the call fails 402 — the
// token stays live and usable, and no credit is taken for an
// unconfirmed patch. Idempotent by construction: a client retry after a
// dropped response can never double-deduct. NOTE on 404 vs 410: rows
// whose TTL already fired are DELETED by Mongo, so a long-expired token
// presents as 404, not 410; 410 only fires while the row still exists
// with a past expiresAt.
async function confirmPatch(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, confirmed: false, error: 'Database offline. Confirmation requires authoritative database connection.' });
    }
    // Username comes from the verified JWT (route uses authenticateUser) —
    // never from the body — so one user cannot confirm another user's
    // authorization.
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, confirmed: false, error: 'Authentication required.' });

    const authToken = typeof req.body?.authToken === 'string' ? req.body.authToken.trim() : '';
    if (!authToken) return res.status(400).json({ success: false, confirmed: false, error: 'authToken is required.' });

    try {
        const PatchAuthorization = require('../models/PatchAuthorization');
        // Atomic flip: only a live (unused + unexpired) row flips, guarded
        // on used:false + expiresAt > now in ONE update — two concurrent
        // confirms cannot both win. The loser falls through to the read
        // below and gets alreadyConfirmed.
        const flipped = await PatchAuthorization.findOneAndUpdate(
            { token: authToken, username, used: false, expiresAt: { $gt: new Date() } },
            { $set: { used: true } },
            { new: true }
        );
        if (flipped) {
            // D1 (2026-12-03): purpose guard — a live-call hold must
            // never commit through the patch endpoint. Roll the flip
            // back and answer 404 (same as an unknown token: the row's
            // existence for another purpose is never revealed). Rows
            // minted before the purpose field existed read as undefined
            // and stay patch-confirmable, as before.
            if (flipped.purpose === 'live_call') {
                try {
                    await PatchAuthorization.findOneAndUpdate(
                        { token: authToken, username, used: true },
                        { $set: { used: false } },
                        { new: true }
                    );
                } catch (rollbackErr) {
                    console.error('[confirm-patch] purpose-guard rollback failed:', rollbackErr.message);
                }
                return res.status(404).json({ success: false, confirmed: false, error: 'Patch authorization not found.' });
            }
            // Commit: deduct 1 against the live hold. modifyCredits is
            // itself atomic (credits >= 1 filter) and writes the ledger
            // row, so the deduction is exactly-once per flipped token.
            try {
                const { user: updatedUser } = await modifyCredits({
                    username,
                    amount: -1,
                    type: 'usage_deduct',
                    description: 'Credit deducted for video_patch (confirm-patch commit)',
                    adminUser: 'System'
                });
                // v91 (BugHunter backend F7): stats as best-effort atomic
                // $inc, never a whole-doc save after the money moved. The
                // patch count lands at COMMIT time now, not authorize.
                try {
                    await User.updateOne({ username }, { $inc: { 'stats.videosPatched': 1 } });
                } catch (_) { /* stats are non-critical */ }
                return res.json({ success: true, confirmed: true, credits: updatedUser.credits, creditsRemaining: updatedUser.credits, creditsAvailable: Math.max(0, updatedUser.credits - await countLiveHolds(username)) });
            } catch (deductErr) {
                // Fail closed WITHOUT flipping used: roll the flip back so
                // the token stays live and the client can retry after a
                // top-up. The patch itself is not undone — only the
                // charge is withheld until a confirm can actually pay.
                try {
                    await PatchAuthorization.findOneAndUpdate(
                        { token: authToken, username, used: true },
                        { $set: { used: false } },
                        { new: true }
                    );
                } catch (rollbackErr) {
                    console.error('[confirm-patch] deduct failed AND flip rollback failed:', rollbackErr.message);
                }
                if (deductErr.message && deductErr.message.includes('Insufficient credits')) {
                    return res.status(402).json({ success: false, confirmed: false, error: 'No credits remaining. Please upgrade or redeem voucher.' });
                }
                throw deductErr;
            }
        }
        // Not flipped: distinguish the three states. A wrong-user token
        // reads as 404 (row lookup is scoped to the JWT username), so the
        // existence of another user's authorization is never revealed.
        const row = await PatchAuthorization.findOne({ token: authToken, username });
        if (!row) return res.status(404).json({ success: false, confirmed: false, error: 'Patch authorization not found.' });
        if (row.used) return res.json({ success: true, confirmed: true, alreadyConfirmed: true });
        if (row.expiresAt && new Date(row.expiresAt) <= new Date()) {
            return res.status(410).json({ success: false, confirmed: false, error: 'Patch authorization expired.' });
        }
        // Unreachable in practice (the flip guard covers every live state)
        // — fail closed rather than confirming silently.
        return res.status(500).json({ success: false, confirmed: false, error: 'Could not confirm patch authorization. Please try again.' });
    } catch (e) {
        return serverError(res, e, 500, 'Something went wrong. Please try again.', { success: false, confirmed: false });
    }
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
        // A concurrent confirm that flipped first wins instead — the
        // delete then misses and the state read below reports 409.
        const released = await PatchAuthorization.findOneAndDelete(
            { token: authToken, username, used: false, expiresAt: { $gt: new Date() } }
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
// call. Deducts NOTHING. 402 when the AVAILABLE balance (credits minus
// live holds of either purpose) is < 1.
async function authorizeLiveCall(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ authorized: false, error: 'Database offline. Authorization requires authoritative database connection.' });
    }
    const target = req.user?.username;
    if (!target) return res.status(401).json({ authorized: false, error: 'Authentication required.' });

    try {
        const PatchAuthorization = require('../models/PatchAuthorization');
        const crypto = require('crypto');
        // v147 F2 idempotent: wahi requestId dobara aye to wahi hold
        // wapas karo, doosra hold kabhi nahi.
        const requestId = typeof req.body?.requestId === 'string' && req.body.requestId.length <= 80
            ? req.body.requestId : null;
        if (requestId) {
            const existing = await PatchAuthorization.findOne({
                username: target, requestId, used: false, expiresAt: { $gt: new Date() }
            });
            if (existing) {
                const u = await User.findOne({ username: target });
                return res.json({
                    success: true, authorized: true, authToken: existing.token,
                    credits: u?.credits, creditsRemaining: u?.credits, isPro: u?.isPro,
                    idempotent: true
                });
            }
        }
        // Same optimistic-concurrency loop as authorizePatch (shared
        // User.holdSeq), so patch and live authorizes serialize against
        // each other and the last credit can only be held once.
        for (let attempt = 0; attempt < HOLD_MAX_ATTEMPTS; attempt++) {
            const user = await User.findOne({ username: target });
            if (!user) return res.status(404).json({ authorized: false, error: 'User not found.' });
            if (user.status === 'banned') return res.status(403).json({ authorized: false, error: 'Account banned.' });

            const held = await countLiveHolds(target);
            const available = (Number(user.credits) || 0) - held;
            if (available < 1) {
                return res.status(402).json({ authorized: false, error: 'No credits remaining. Please upgrade or redeem voucher.' });
            }

            // Same legacy-doc guard as authorizePatch: missing holdSeq
            // must match (see note there — device bug 2026-12-05).
            const locked = await User.findOneAndUpdate(
                { username: target, credits: { $gte: held + 1 }, $or: [{ holdSeq: user.holdSeq || 0 }, { holdSeq: { $exists: false } }] },
                { $inc: { holdSeq: 1 } },
                { new: true }
            );
            if (!locked) continue; // lost the race — re-read and re-count

            // v147 F2: lock milne ke BAAD dobara count karo. Pehle wala
            // count lock se pehle tha — winner ne abhi mint nahi kiya
            // hota tha aur loser bhi available dekh kar doosra hold
            // bana leta tha (1 credit, 2 holds). Ab serialized hai.
            const heldNow = await countLiveHolds(target);
            const availableNow = (Number(locked.credits) || 0) - heldNow;
            if (availableNow < 1) {
                return res.status(402).json({ authorized: false, error: 'No credits remaining. Please upgrade or redeem voucher.' });
            }

            const authToken = crypto.randomBytes(24).toString('base64url');
            try {
                await PatchAuthorization.create({
                    token: authToken,
                    username: target,
                    method: 'live_call',
                    purpose: 'live_call',
                    used: false,
                    expiresAt: new Date(Date.now() + HOLD_TTL_MS)
                });
            } catch (authErr) {
                console.error('[authorize-live-call] auth record failed, no credit moved:', authErr.message);
                return res.status(500).json({ success: false, authorized: false, error: 'Authorization could not be recorded. No credit was held — please try again.' });
            }
            return res.json({
                success: true,
                authorized: true,
                purpose: 'live_call',
                authToken,
                credits: user.credits,
                creditsRemaining: user.credits,
                creditsHeld: heldNow + 1,
                creditsAvailable: availableNow - 1,
                isPro: effectivePremium(user)
            });
        }
        return res.status(503).json({ success: false, authorized: false, error: 'Authorization is busy. Please try again.' });
    } catch (e) {
        return serverError(res, e, 500, 'Something went wrong. Please try again.', { authorized: false });
    }
}

// POST /api/live/confirm-call — COMMIT: the Live session connected
// (setupComplete), so deduct exactly 1. Idempotent: the atomic
// used:false->true flip is the single-winner lock; a repeat confirm
// returns 200 alreadyConfirmed and deducts nothing. A patch-purpose
// token presented here reads as 404 (purpose guard with flip rollback,
// mirroring confirmPatch). If the deduct cannot happen the flip rolls
// back and the call fails 402 — no credit is taken for an unconfirmed
// call.
async function confirmLiveCall(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, confirmed: false, error: 'Database offline. Confirmation requires authoritative database connection.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, confirmed: false, error: 'Authentication required.' });

    const authToken = typeof req.body?.authToken === 'string' ? req.body.authToken.trim() : '';
    if (!authToken) return res.status(400).json({ success: false, confirmed: false, error: 'authToken is required.' });

    try {
        const PatchAuthorization = require('../models/PatchAuthorization');
        const flipped = await PatchAuthorization.findOneAndUpdate(
            { token: authToken, username, used: false, expiresAt: { $gt: new Date() } },
            { $set: { used: true } },
            { new: true }
        );
        if (flipped) {
            // Purpose guard: only a live-call hold commits here.
            if (flipped.purpose !== 'live_call') {
                try {
                    await PatchAuthorization.findOneAndUpdate(
                        { token: authToken, username, used: true },
                        { $set: { used: false } },
                        { new: true }
                    );
                } catch (rollbackErr) {
                    console.error('[confirm-live-call] purpose-guard rollback failed:', rollbackErr.message);
                }
                return res.status(404).json({ success: false, confirmed: false, error: 'Live call authorization not found.' });
            }
            try {
                const { user: updatedUser } = await modifyCredits({
                    username,
                    amount: -1,
                    type: 'usage_deduct',
                    description: 'Credit deducted for live_call (confirm-live-call commit)',
                    adminUser: 'System'
                });
                return res.json({ success: true, confirmed: true, purpose: 'live_call', credits: updatedUser.credits, creditsRemaining: updatedUser.credits, creditsAvailable: Math.max(0, updatedUser.credits - await countLiveHolds(username)) });
            } catch (deductErr) {
                try {
                    await PatchAuthorization.findOneAndUpdate(
                        { token: authToken, username, used: true },
                        { $set: { used: false } },
                        { new: true }
                    );
                } catch (rollbackErr) {
                    console.error('[confirm-live-call] deduct failed AND flip rollback failed:', rollbackErr.message);
                }
                if (deductErr.message && deductErr.message.includes('Insufficient credits')) {
                    return res.status(402).json({ success: false, confirmed: false, error: 'No credits remaining. Please upgrade or redeem voucher.' });
                }
                throw deductErr;
            }
        }
        const row = await PatchAuthorization.findOne({ token: authToken, username });
        if (!row || row.purpose !== 'live_call') return res.status(404).json({ success: false, confirmed: false, error: 'Live call authorization not found.' });
        if (row.used) return res.json({ success: true, confirmed: true, alreadyConfirmed: true });
        if (row.expiresAt && new Date(row.expiresAt) <= new Date()) {
            return res.status(410).json({ success: false, confirmed: false, error: 'Live call authorization expired.' });
        }
        return res.status(500).json({ success: false, confirmed: false, error: 'Could not confirm live call authorization. Please try again.' });
    } catch (e) {
        return serverError(res, e, 500, 'Something went wrong. Please try again.', { success: false, confirmed: false });
    }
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
function isValidTransactionId(transactionId) {
    const tid = String(transactionId || '').trim();
    return /^\d{11,12}$/.test(tid);
}

// Submit Payment Proof
// BH-6 FIX: granted credits come from a SERVER-SIDE plan table — the old
// `Number(amount) >= 1000 ? 9999999 : 500` let the client mint 9,999,999
// credits by sending amount=1000.
// OWNER PACKAGES (2026-12-04): 10 credits = Rs 200, 100 credits = Rs 1000,
// Unlimited lifetime = Rs 4000. Priced packages enforce amount === price
// server-side. Legacy PRO/VIP keys (Android/admin vocabulary) stay
// credits-only and unpriced so existing flows keep working. LIFETIME is
// the unlimited tier: 9,999,999 credits + proPlan 'lifetime' on approval.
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
    // OWNER PACKAGES (2026-12-04): a priced package only accepts its exact
    // server price — the amount the user claims to have sent must match the
    // package they picked. Legacy unpriced keys keep the old free-amount
    // behaviour (admin verifies manually at approval).
    const plan = String(requestedPlan || 'PRO').toUpperCase();
    const pkg = PLAN_PACKAGES[plan];
    // FAIL CLOSED (2026-12-12 watch): an unknown requestedPlan used to
    // sail through (no price check, requestedCredits fell back to PRO's
    // 500) and admin-approve then mapped it to 'monthly' Premium via
    // mapPlanToEnum's unknown-vocabulary default. Only the sold
    // packages + valid proPlan enum values are accepted; anything else
    // is 400 before any DB work. Real client sends 'PRO' only.
    if (!pkg && !require('../services/planService').isValidProPlan(plan)) {
        return res.status(400).json({ success: false, error: 'Unknown package. Please choose a valid package.' });
    }
    if (pkg && pkg.price != null && Number(amount) !== pkg.price) {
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
        const txid = String(transactionId).trim();
        const dup = await PaymentProof.findOne({ transactionId: txid });
        if (dup) {
            return res.status(409).json({
                success: false,
                error: 'This transaction ID was already submitted.',
                status: dup.status
            });
        }
        let proof;
        try {
            proof = await PaymentProof.create({
                username: target.trim(),
                method: cleanMethod,
                transactionId: txid,
                amount: Number(amount) || 500,
                requestedPlan: plan,
                requestedCredits: PLAN_CREDITS[plan] || PLAN_CREDITS.PRO,
                screenshotUrl: cleanScreenshot,
                screenshotData: screenshot.value,
                status: 'pending'
            });
        } catch (createErr) {
            // v91 (BugHunter DB P1-8): the pre-check + create race — a
            // concurrent duplicate hits the unique index as E11000. That is
            // a 409 (already submitted), never a 500.
            if (createErr && createErr.code === 11000) {
                return res.status(409).json({ success: false, error: 'This transaction ID was already submitted.' });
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
    // FG-9 (R-FG9-05): exported for tests — the pure TID rule.
    isValidTransactionId,
    // OWNER PACKAGES (2026-12-04): plan table + /api/plans handler,
    // exported for tests.
    getPlans,
    PLAN_PACKAGES,
    PLAN_CREDITS,
    PAYMENT_METHODS,
    // PAYMENT SCREENSHOT (2026-12-04): pure validator, exported for tests.
    validateScreenshotData,
    SCREENSHOT_MAX_CHARS
};

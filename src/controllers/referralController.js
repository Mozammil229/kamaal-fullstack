// ============================================================================
// PHASE D — "Dost lao, credits pao" (VIRAL LOOP).
//
// Referral code per user: "KML-" + 6 uppercase hex chars. Codes assigned
// before GOLDEN-100 #38 (2026-12-05) are deterministic (first 6 of
// SHA-256(username + "|" + kamalDisplayId)) and the Android client could
// derive those locally; NEW assignments are random (crypto.randomBytes)
// and the server-stored code is authoritative.
//
// Reward: 5 credits to the referrer + 5 credits to the referred user,
// granted server-side only. One referral per Kamal ID (unique index on
// Referral.referredKamalId) is the fraud guard against farming.
//
// GRACEFUL DEGRADATION: the Android app treats these endpoints as
// not-deployed-yet — share-via-WhatsApp always works, apply fails soft with
// a human message, and the counter shows local/empty honestly. No fake data.
// ============================================================================
const crypto = require('crypto');
const { connectToDatabase } = require('../config/db');
const User = require('../models/User');
const Referral = require('../models/Referral');
const Transaction = require('../models/Transaction');

// Fixed reward per spec: 5 to the referrer, 5 to the newcomer.
// R1 (2026-12-05): superseded by the split admin-configurable rates below;
// kept as the legacy fallback for /my creditsEarned on pre-R1 rows.
const REFERRAL_REWARD_CREDITS = 5;

// R1 (2026-12-05) — referral economy (admin-editable in AppConfig):
// new user via referral gets referralNewUserBonus (default 5); the referrer
// gets floor(referralReferrerReward * referralMultiplier) (default 5 x1).
// Both grants land in the PROMOTIONAL (non-transferable) balance.
// referralMaxPerDayPerReferrer caps rewarded referrals per referrer per
// UTC day (fraud threshold, default 20). Rewards fire ONLY on verified
// activation (a registered account applying a code) — never on link clicks.
const REFERRAL_DEFAULTS = { newUserBonus: 5, referrerReward: 5, multiplier: 1, maxPerDay: 20 };

async function getReferralConfig() {
    const out = { ...REFERRAL_DEFAULTS };
    try {
        const { getActiveConfig } = require('./configController');
        const conf = await getActiveConfig();
        const nb = Number(conf?.referralNewUserBonus);
        if (Number.isFinite(nb) && nb >= 0) out.newUserBonus = Math.floor(nb);
        const rr = Number(conf?.referralReferrerReward);
        if (Number.isFinite(rr) && rr >= 0) out.referrerReward = Math.floor(rr);
        const mult = Number(conf?.referralMultiplier);
        if (Number.isFinite(mult) && mult >= 0) out.multiplier = mult;
        const cap = Number(conf?.referralMaxPerDayPerReferrer);
        if (Number.isFinite(cap) && cap >= 0) out.maxPerDay = Math.floor(cap);
    } catch (_) { /* fall through to defaults */ }
    out.effectiveReferrerReward = Math.floor(out.referrerReward * out.multiplier);
    return out;
}

// v91 (BugHunter DB P1-12): the reward used to be hardcoded here while
// AppConfig.referralReward (default 10, admin-editable) was never read —
// three sources disagreed. The config is now the source of truth (default
// 5, matching the live-verified 5-5 reward); this constant is the fallback.
// R1: retained for back-compat readers; new grants use getReferralConfig().
async function getRewardCredits() {
    try {
        const { getActiveConfig } = require('./configController');
        const conf = await getActiveConfig();
        const r = Number(conf?.referralReward);
        if (Number.isFinite(r) && r >= 0) return Math.floor(r);
    } catch (_) { /* fall through to the default */ }
    return REFERRAL_REWARD_CREDITS;
}

// R1: public referral link (FE captures ?ref=CODE, persists it, applies at
// register — attribution survives install/first launch; iOS Safari has no
// install confirmation, so first-launch signup IS the verification).
// SECURITY M4: referral link default asal public site.
const REFERRAL_LINK_BASE = process.env.REFERRAL_LINK_BASE || 'https://kammal.groups.id/';
function referralLink(code) {
    return `${REFERRAL_LINK_BASE.replace(/\/$/, '')}/?ref=${encodeURIComponent(code)}`;
}

/**
 * Deterministic code: "KML-" + first 6 hex chars of
 * SHA-256(username + "|" + kamalDisplayId), uppercased.
 * MUST stay in sync with ReferralManager.deriveCode() on Android.
 *
 * GOLDEN-100 #38 (2026-12-05): DEPRECATED for new assignments — the
 * code was derivable by anyone who knew username + displayId. Kept
 * exported so pre-existing deterministic codes (already stored on
 * user rows) keep resolving; lookups always go through the stored
 * code (findReferrer). New assignments use generateUniqueReferralCode.
 * NOTE for the Android client: local derivation only matches codes
 * assigned before this change — the server-stored code (GET
 * /api/referral/me) is authoritative for newer accounts.
 */
function deriveReferralCode(username, kamalDisplayId) {
    const clean = String(username || '').trim().toLowerCase();
    const kid = String(kamalDisplayId || '').trim();
    const hex = crypto.createHash('sha256')
        .update(clean + '|' + kid, 'utf8')
        .digest('hex')
        .slice(0, 6)
        .toUpperCase();
    return 'KML-' + hex;
}

/**
 * GOLDEN-100 #38: random referral code, same public format
 * ("KML-" + 6 uppercase hex chars) so every existing validator,
 * link and QR keeps working. 3 random bytes = 16.7M space.
 */
function generateReferralCode() {
    return 'KML-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

/**
 * Random code that no existing user holds (bounded retries; on DB
 * error or repeated collision it still returns a fresh random code —
 * the referralCode index is non-unique, and a collision would only
 * share attribution, never break registration).
 */
async function generateUniqueReferralCode() {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const code = generateReferralCode();
        try {
            const clash = await User.findOne({ referralCode: code }).select('_id').lean();
            if (!clash) return code;
        } catch (_) {
            return code;
        }
    }
    return generateReferralCode();
}

/**
 * Lazy assignment: users with a valid stored KML- code keep it
 * forever (deterministic-era codes included). Empty/legacy codes
 * get a fresh RANDOM code on first read (GOLDEN-100 #38). Saves
 * only when changed.
 */
async function getOrAssignCode(user) {
    if (user.referralCode && /^KML-[0-9A-F]{6}$/.test(user.referralCode)) {
        return user.referralCode;
    }
    const code = await generateUniqueReferralCode();
    user.referralCode = code;
    // v91 (BugHunter DB P1-13): targeted $set, not whole-doc save().
    try { await User.updateOne({ _id: user._id }, { $set: { referralCode: code } }); } catch (_) { /* best-effort */ }
    return code;
}

/**
 * Look up the code owner. Matches the deterministic KML- codes; also honors
 * legacy "KAM-XXXX-NNNN" codes still stored on old accounts.
 */
async function findReferrer(rawCode) {
    const code = String(rawCode || '').trim();
    if (!code) return null;
    return await User.findOne({ referralCode: code })
        || await User.findOne({ referralCode: code.toUpperCase() });
}

/**
 * Core apply logic shared by the register hook and POST /api/referral/apply.
 * Returns { ok, error, status, referrerUsername, creditsAdded }.
 * NEVER throws on referral failure — a referral problem must not fail
 * registration or crash the endpoint; callers decide the HTTP shape.
 */
async function applyReferralFor({ code, user, kamalId }) {
    // BUGHUNTER H5: referralSystem flag OFF ho to grant band.
    try {
        const { gateConfig, flagOff } = require('../middleware/featureGate');
        if (flagOff(await gateConfig(), 'referralSystem')) {
            return { ok: false, status: 403, error: 'Refer & Earn abhi band hai. Thodi der baad try karein.' };
        }
    } catch (_) { /* config blip par purana rasta */ }
    const referrer = await findReferralFor(code);
    if (!referrer) {
        return { ok: false, status: 404, error: 'Yeh referral code ghalat hai. Code dobara check karo.' };
    }
    if (String(referrer._id) === String(user._id)) {
        return { ok: false, status: 400, error: 'Apna khud ka referral code use nahi kar sakte.' };
    }
    // REFERRAL M1 (2026-12-31): banned account ko grant nahi —
    // na referrer banned ho, na naya user.
    if (referrer.status === 'banned' || user.status === 'banned') {
        return { ok: false, status: 403, error: 'Is account par referral apply nahi ho sakta.' };
    }
    // R1 (2026-12-05): device identity when available (deviceHash/displayId
    // from register — duplicate-account guard); otherwise the referred
    // user's own id. Either way the unique index enforces ONE reward per
    // referred user/device, ever. Web registers carry no device id, so the
    // per-user key is what makes ?ref= links work there.
    const kid = String(kamalId || user.displayKamalId || '').trim() || `user:${user._id}`;
    // Fraud guard: one referral per Kamal ID / referred user, ever.
    const already = await Referral.findOne({ referredKamalId: kid });
    if (already) {
        return { ok: false, status: 409, error: 'Is device par referral pehle hi use ho chuka hai.' };
    }

    // R1 fraud threshold: cap rewarded referrals per referrer per UTC day.
    const cfg = await getReferralConfig();
    if (cfg.maxPerDay > 0) {
        const dayStart = new Date();
        dayStart.setUTCHours(0, 0, 0, 0);
        const todayCount = await Referral.countDocuments({
            referrerUserId: referrer._id, status: 'applied', createdAt: { $gte: dayStart }
        });
        if (todayCount >= cfg.maxPerDay) {
            return { ok: false, status: 429, error: 'Referral daily limit poori ho gayi hai. Kal dobara try karo.' };
        }
    }

    // Create the row FIRST: the unique index makes this atomic against races.
    const referredReward = cfg.newUserBonus;
    const referrerReward = cfg.effectiveReferrerReward;
    let row;
    try {
        row = await Referral.create({
            code: referrer.referralCode,
            referrerUserId: referrer._id,
            referrerUsername: referrer.username,
            referredUserId: user._id,
            referredUsername: user.username,
            referredKamalId: kid,
            status: 'applied',
            creditsAwarded: referredReward + referrerReward,
            referrerCredits: referrerReward,
            referredCredits: referredReward
        });
    } catch (e) {
        if (e && e.code === 11000) {
            return { ok: false, status: 409, error: 'Is device par referral pehle hi use ho chuka hai.' };
        }
        return { ok: false, status: 500, error: 'Referral save nahi ho saka. Thodi der baad try karo.' };
    }

    // Award reward + reward server-side (v91, BugHunter backend F16 /
    // DB P1-5): the old read-modify-write saves could partially fail —
    // referrer kept +5, referred got +0, and the row already existed so
    // the retry was blocked 409 forever. If either grant fails, the row
    // is deleted so the referral can be retried.
    // GOLDEN-100 #49 (2026-12-05): the Promise.all version still had a
    // partial-failure hole — if one grant landed and the other threw,
    // the landed grant was NOT rolled back, so the retry double-paid
    // that side. Grants now run sequentially and any landed grant is
    // compensated (decremented back) before the row is deleted.
    const { computeSocialTag } = require('../services/socialTagService');
    let refAfter = null;
    let userAfter = null;
    try {
        // R1/R2: referral grants land in the PROMOTIONAL (non-transferable)
        // balance — promoCredits grows alongside the total `credits`.
        refAfter = await User.findOneAndUpdate(
            { _id: referrer._id },
            {
                $inc: { credits: referrerReward, creditsEarned: referrerReward, promoCredits: referrerReward },
                $set: { tag: computeSocialTag((Number(referrer.creditsEarned) || 0) + referrerReward) }
            },
            { new: true }
        );
        if (!refAfter) throw new Error('Grant target missing.');
        userAfter = await User.findOneAndUpdate(
            { _id: user._id },
            {
                $inc: { credits: referredReward, creditsEarned: referredReward, promoCredits: referredReward },
                $set: { tag: computeSocialTag((Number(user.creditsEarned) || 0) + referredReward) }
            },
            { new: true }
        );
        if (!userAfter) throw new Error('Grant target missing.');
        referrer.credits = refAfter.credits;
        user.credits = userAfter.credits;
    } catch (grantErr) {
        // Compensate whichever grant already landed so a retry of this
        // referral can never double-pay either side.
        if (refAfter) {
            try {
                await User.updateOne(
                    { _id: referrer._id },
                    { $inc: { credits: -referrerReward, creditsEarned: -referrerReward, promoCredits: -referrerReward } }
                );
            } catch (_) { /* compensation best-effort */ }
        }
        if (userAfter) {
            try {
                await User.updateOne(
                    { _id: user._id },
                    { $inc: { credits: -referredReward, creditsEarned: -referredReward, promoCredits: -referredReward } }
                );
            } catch (_) { /* compensation best-effort */ }
        }
        try { await Referral.deleteOne({ _id: row._id }); } catch (_) { /* rollback best-effort */ }
        return { ok: false, status: 500, error: 'Referral grant nahi ho saka. Dobara try karo.' };
    }

    try {
        await Transaction.create([
            {
                username: referrer.username,
                type: 'referral_bonus',
                creditsChange: referrerReward,
                newBalance: referrer.credits,
                description: `Referral reward: ${user.username} joined with your code ${referrer.referralCode}`,
                adminUser: 'referral-system'
            },
            {
                username: user.username,
                type: 'referral_bonus',
                creditsChange: referredReward,
                newBalance: user.credits,
                description: `Welcome bonus: joined with ${referrer.username}'s code ${referrer.referralCode}`,
                adminUser: 'referral-system'
            }
        ]);
    } catch (_) { /* telemetry only; credits already granted */ }

    // GOLDEN-100 G2: WhatsApp referral-reward message to the referrer
    // (fire-and-forget; phone on record only; grants already landed).
    try {
        require('../services/whatsappService').notifyUserWhatsApp(referrer, 'referral_reward', { credits: referrerReward });
    } catch (_) { /* notifications never fail a referral */ }

    return {
        ok: true,
        status: 200,
        referrerUsername: referrer.username,
        creditsAdded: referredReward,
        referrerCreditsAdded: referrerReward,
        newBalance: user.credits,
        referralId: String(row._id)
    };
}

// Named alias kept for readability at call sites.
async function findReferralFor(code) { return findReferrer(code); }

// POST /api/referral/apply { code } — JWT identity from the VERIFIED token only.
async function applyReferral(req, res) {
    await connectToDatabase();
    try {
        const tokenUser = req.user && (req.user.username || req.user.sub);
        if (!tokenUser) {
            return res.status(401).json({ success: false, error: 'Session invalid hai. Dobara login karo.' });
        }
        const user = await User.findOne({ username: String(tokenUser).toLowerCase() });
        if (!user) {
            return res.status(404).json({ success: false, error: 'Account nahi mila.' });
        }
        const { code } = req.body || {};
        if (!code || !String(code).trim()) {
            return res.status(400).json({ success: false, error: 'Referral code likho.' });
        }
        // REFERRAL M1: code sirf NAYE account par (register ke 7
        // din andar) — purane accounts aik doosray ke code laga kar
        // farming na karein. Register par apply hamesha naya hota
        // hai, 5+5 barqarar hai.
        const ageMs = Date.now() - new Date(user.createdAt || Date.now()).getTime();
        if (ageMs > 7 * 24 * 60 * 60 * 1000) {
            return res.status(403).json({ success: false, error: 'Referral code sirf naye account par lagta hai (register ke 7 din andar).' });
        }
        const deviceHdr = String(req.headers['x-kamaal-device-id'] || req.body?.deviceId || '').trim().slice(0, 128);
        const kamalId = user.displayKamalId
            || (deviceHdr ? 'device:' + crypto.createHash('sha256').update(deviceHdr).digest('hex') : '');
        const result = await applyReferralFor({ code, user, kamalId });
        if (!result.ok) {
            return res.status(result.status).json({ success: false, error: result.error });
        }
        return res.json({
            success: true,
            message: `Mubarak! ${result.creditsAdded} credits mil gaye — ${result.referrerUsername} ko ${result.referrerCreditsAdded} mile.`,
            creditsAdded: result.creditsAdded,
            referrerCreditsAdded: result.referrerCreditsAdded,
            newBalance: result.newBalance,
            referrerUsername: result.referrerUsername
        });
    } catch (e) {
        return res.status(500).json({ success: false, error: 'Kuch ghalat ho gaya. Thodi der baad try karo.' });
    }
}

// GET /api/referral/my — { code, count, creditsEarned }. JWT identity only.
async function myReferrals(req, res) {
    await connectToDatabase();
    try {
        const tokenUser = req.user && (req.user.username || req.user.sub);
        if (!tokenUser) {
            return res.status(401).json({ success: false, error: 'Session invalid hai. Dobara login karo.' });
        }
        const user = await User.findOne({ username: String(tokenUser).toLowerCase() });
        if (!user) {
            return res.status(404).json({ success: false, error: 'Account nahi mila.' });
        }
        const code = await getOrAssignCode(user);
        const rows = await Referral.find({ referrerUserId: user._id, status: 'applied' }).lean();
        // R1: earned = sum of the referrer-side grants actually recorded;
        // legacy rows (no split fields) fall back to half of creditsAwarded.
        const creditsEarned = rows.reduce(
            (sum, r) => sum + (r.referrerCredits != null ? r.referrerCredits : Math.floor((Number(r.creditsAwarded) || 0) / 2)),
            0
        );
        return res.json({
            success: true,
            code,
            count: rows.length,
            creditsEarned
        });
    } catch (e) {
        return res.status(500).json({ success: false, error: 'Kuch ghalat ho gaya. Thodi der baad try karo.' });
    }
}

// GET /api/referral/me — R1 (2026-12-05) full referral analytics for the
// PWA Refer & Earn section: code, share link, invited/successful counts,
// credits earned, pending rewards (always 0 — grants are instant at
// verified activation, there is no pending state), and recent history.
async function referralMe(req, res) {
    await connectToDatabase();
    try {
        const tokenUser = req.user && (req.user.username || req.user.sub);
        if (!tokenUser) {
            return res.status(401).json({ success: false, error: 'Session invalid hai. Dobara login karo.' });
        }
        const user = await User.findOne({ username: String(tokenUser).toLowerCase() });
        if (!user) {
            return res.status(404).json({ success: false, error: 'Account nahi mila.' });
        }
        const code = await getOrAssignCode(user);
        const rows = await Referral.find({ referrerUserId: user._id, status: 'applied' })
            .sort({ createdAt: -1 })
            .lean();
        const creditsEarned = rows.reduce(
            (sum, r) => sum + (r.referrerCredits != null ? r.referrerCredits : Math.floor((Number(r.creditsAwarded) || 0) / 2)),
            0
        );
        const cfg = await getReferralConfig();
        return res.json({
            success: true,
            code,
            link: referralLink(code),
            referredCount: rows.length,
            invitedCount: rows.length,
            successfulReferrals: rows.length,
            creditsEarned,
            pendingRewards: 0,
            newUserBonus: cfg.newUserBonus,
            referrerReward: cfg.effectiveReferrerReward,
            history: rows.slice(0, 20).map((r) => ({
                referredUsername: r.referredUsername || '',
                credits: r.referrerCredits != null ? r.referrerCredits : Math.floor((Number(r.creditsAwarded) || 0) / 2),
                status: r.status,
                createdAt: r.createdAt
            }))
        });
    } catch (e) {
        return res.status(500).json({ success: false, error: 'Kuch ghalat ho gaya. Thodi der baad try karo.' });
    }
}

// GET /api/referral/resolve?code=KML-XXXXXX — R2 QR-transfer helper: a
// scanned/entered referral code identifies the receiver by USERNAME only
// (no other account data). The client must still show a confirm screen —
// resolving never sends anything.
async function resolveCode(req, res) {
    await connectToDatabase();
    try {
        const code = String(req.query?.code || '').trim();
        if (!code) {
            return res.status(400).json({ success: false, error: 'Code likho.' });
        }
        const owner = await findReferrer(code);
        if (!owner) {
            return res.status(404).json({ success: false, error: 'Yeh code kisi account ka nahi hai.' });
        }
        return res.json({ success: true, username: owner.username, code: owner.referralCode });
    } catch (e) {
        return res.status(500).json({ success: false, error: 'Kuch ghalat ho gaya. Thodi der baad try karo.' });
    }
}

module.exports = {
    REFERRAL_REWARD_CREDITS,
    deriveReferralCode,
    // GOLDEN-100 #38: random code generation for new assignments.
    generateReferralCode,
    generateUniqueReferralCode,
    getOrAssignCode,
    getReferralConfig,
    referralLink,
    applyReferralFor,
    applyReferral,
    myReferrals,
    referralMe,
    resolveCode
};

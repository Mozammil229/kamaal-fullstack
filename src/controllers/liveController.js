// VOXPILOT PHASE 2 (v58) — POST /api/live/token.
//
// JWT-authenticated. Mints a short-lived, single-use Gemini Live ephemeral
// token so the phone can open a Live voice session WITHOUT ever receiving
// the server-side Gemini key. Response: { success, token, wsUrl, model,
// expiresAt, newSessionExpiresAt, uses }. The token value itself is the
// only credential in the response; the server key is never included.
//
// SECURITY H1 (2026-12-31): mint ab credits/quota gate ke baghair
// nahi hota. Android asal rasta (code verify 2026-12-31:
// VoxLiveSession/LiveCallCreditFlow) pehle authorize-call se 1
// credit hold karta hai, phir connect/mint, setupComplete par
// confirm. Is liye:
//  - Mint user ke live_call hold ko CLAIM karta hai (aik hold = aik
//    call; confirm se pehle doosra mint usi hold par fail).
//  - Hold na ho (purana/direct client) to mint ke andar hold banta
//    hai aur mint kamyab honay par confirm (1 credit kata) — Live
//    muft kabhi nahi, 0-credit par 402.
//  - Reconnect: paid (confirm shuda) hold par session window ke
//    andar re-mint jaiz hai (Android reconnect dobara authorize
//    nahi karta) — Free/Trial window 10 minute, Premium 2 ghante.
//  - Roz-wala quota (PKT): Free/Trial 1 naya mint/day (10 min/day
//    rule), Premium 12/day (2 ghante/day rule). Setup se pehle
//    release honay par gin-ti wapas (creditController.releaseHold).
//  - Mint fail ho to claim + quota rollback, auto-hold delete —
//    nakam mint par kuch nahi kat-ta.
const crypto = require('crypto');
const { getActiveConfig } = require('./configController');
const { serverError } = require('../utils/serverError');
const { mintEphemeralToken, LIVE_MODELS, DEFAULT_LIVE_MODEL, LIVE_WS_URL, LIVE_VOICES } = require('../services/liveTokenService');
const { connectToDatabase, isDbConnected } = require('../config/db');
const User = require('../models/User');
const PatchAuthorization = require('../models/PatchAuthorization');
const { effectivePremium } = require('../services/premiumService');
const { isProActive } = require('../services/planService');
const { pktDateString } = require('../services/newYearOffer');

const FREE_DAILY_MINTS = 1;
const PREMIUM_DAILY_MINTS = 12;
const FREE_WINDOW_MS = 10 * 60 * 1000;
const PREMIUM_WINDOW_MS = 2 * 60 * 60 * 1000;
const HOLD_TTL_MS = 10 * 60 * 1000;

// Roz-wali gin-ti atomic barhao; hadd poori ho to null.
async function claimDailyQuota(username, cap) {
    const today = pktDateString();
    const updated = await User.findOneAndUpdate(
        {
            username,
            $or: [
                { liveUsageDate: { $ne: today } },
                { liveUsageDate: today, liveMintsToday: { $lt: cap } }
            ]
        },
        [{
            $set: {
                liveUsageDate: today,
                liveMintsToday: {
                    $cond: [{ $eq: ['$liveUsageDate', today] }, { $add: [{ $ifNull: ['$liveMintsToday', 0] }, 1] }, 1]
                }
            }
        }],
        { new: true }
    );
    return updated;
}
async function rollbackDailyQuota(username) {
    try {
        await User.updateOne(
            { username, liveUsageDate: pktDateString(), liveMintsToday: { $gt: 0 } },
            { $inc: { liveMintsToday: -1 } }
        );
    } catch (_) { /* best-effort */ }
}

async function mintLiveToken(req, res) {
    const username = req.user && req.user.username;
    if (!username) return res.status(401).json({ success: false, error: 'Login required.' });

    const requestedModel = req.body && typeof req.body.model === 'string' ? req.body.model.trim() : '';
    if (requestedModel && !LIVE_MODELS.includes(requestedModel)) {
        return res.status(400).json({ success: false, error: 'Unknown Live model: ' + requestedModel.slice(0, 80) });
    }
    const requestedVoice = req.body && typeof req.body.voice === 'string' ? req.body.voice.trim() : '';
    if (requestedVoice && !LIVE_VOICES.includes(requestedVoice)) {
        return res.status(400).json({ success: false, error: 'Unknown Live voice: ' + requestedVoice.slice(0, 40) });
    }

    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline. Live voice abhi available nahi.', code: 'LIVE_NOT_CONFIGURED' });
    }

    // Claim ki haalat — mint fail par rollback ke liye.
    let claimedHold = null;   // PatchAuthorization row jo claim hua
    let autoHold = false;     // hold mint ke andar bana (confirm bhi yahin)
    let quotaClaimed = false; // roz-wali gin-ti barhi
    let reconnect = false;    // paid hold par window ke andar re-mint

    async function rollbackClaim() {
        if (quotaClaimed) await rollbackDailyQuota(username);
        if (claimedHold && !reconnect) {
            try {
                if (autoHold) await PatchAuthorization.deleteOne({ _id: claimedHold._id, used: false });
                else await PatchAuthorization.updateOne({ _id: claimedHold._id, used: false }, { $set: { liveMintClaimAt: null } });
            } catch (_) { /* TTL backstop */ }
        }
    }

    try {
        const conf = await getActiveConfig();
        const flags = (conf && conf.featureFlags) || {};
        if (flags.liveVoice === false || flags.voiceAgent === false) {
            return res.status(503).json({ success: false, error: 'Live voice is disabled by the admin.', code: 'LIVE_DISABLED' });
        }
        const { maintenanceBlock } = require('../middleware/featureGate');
        const maint = maintenanceBlock(conf);
        if (maint) return res.status(503).json({ success: false, error: maint, code: 'MAINTENANCE' });
        const toolsEnabled = flags.liveTools !== false;

        const user = await User.findOne({ username });
        if (!user) return res.status(404).json({ success: false, error: 'User not found.' });
        if (user.status === 'banned') return res.status(403).json({ success: false, error: 'Account banned.' });
        const premium = effectivePremium(user) && isProActive(user);
        const dailyCap = premium ? PREMIUM_DAILY_MINTS : FREE_DAILY_MINTS;
        const windowMs = premium ? PREMIUM_WINDOW_MS : FREE_WINDOW_MS;
        const now = new Date();

        // 1) Hold claim: body.authToken diya ho to wahi, warna sab se
        // purana unclaimed live hold. Claim atomic hai — parallel
        // do mint aik hold nahi le sakte.
        const bodyAuthToken = typeof req.body?.authToken === 'string' ? req.body.authToken.trim() : '';
        const claimFilter = {
            username, purpose: 'live_call', used: false, expiresAt: { $gt: now },
            $or: [{ liveMintClaimAt: null }, { liveMintClaimAt: { $exists: false } }]
        };
        if (bodyAuthToken) claimFilter.token = bodyAuthToken;
        claimedHold = await PatchAuthorization.findOneAndUpdate(
            claimFilter,
            { $set: { liveMintClaimAt: now } },
            { new: true, sort: { createdAt: 1 } }
        );

        if (!claimedHold && !bodyAuthToken) {
            // 2) Reconnect: paid hold, window ke andar. Naya quota
            // nahi, naya credit nahi — wahi call jaari hai.
            const paid = await PatchAuthorization.findOne({
                username, purpose: 'live_call', used: true,
                paidAt: { $ne: null }, liveMintClaimAt: { $gt: new Date(now.getTime() - windowMs) }
            }).sort({ liveMintClaimAt: -1 });
            if (paid) {
                claimedHold = paid;
                reconnect = true;
            }
        }
        if (!claimedHold && bodyAuthToken) {
            return res.status(409).json({
                success: false, code: 'LIVE_HOLD_INVALID',
                error: 'Live call authorization valid nahi hai. Dobara call shuru karein.'
            });
        }

        if (!claimedHold) {
            // 3) Auto-hold (purana/direct client): authorize wala
            // mutex + hold count, taake last credit do jagah na jaye.
            const credit = require('./creditController');
            const lock = await credit._acquireHoldLock(username);
            if (!lock) return res.status(503).json({ success: false, error: 'Live authorization busy hai. Dobara try karein.' });
            try {
                const fresh = lock.user;
                const held = await credit._countLiveHolds(username);
                if ((Number(fresh.credits) || 0) - held < 1) {
                    return res.status(402).json({
                        success: false, code: 'INSUFFICIENT_CREDITS',
                        error: 'Live call ke liye 1 credit chahiye. Credits khatam hain — credits lein ya apni Gemini key lagayein.'
                    });
                }
                claimedHold = await PatchAuthorization.create({
                    token: crypto.randomBytes(24).toString('base64url'),
                    username, requestId: null, method: 'live_call', methodId: '',
                    purpose: 'live_call', creditCost: 1, used: false,
                    paidAt: null, commitClaimAt: null, liveMintClaimAt: now,
                    expiresAt: new Date(now.getTime() + HOLD_TTL_MS)
                });
                autoHold = true;
            } finally {
                await credit._releaseHoldLock(username, lock.lockId);
            }
        }

        // 4) Roz-wala quota (reconnect par nahi).
        if (!reconnect) {
            const quotaUser = await claimDailyQuota(username, dailyCap);
            if (!quotaUser) {
                await rollbackClaim();
                return res.status(429).json({
                    success: false, code: 'LIVE_DAILY_LIMIT',
                    error: premium
                        ? 'Aaj ki Live hadd (2 ghante) poori ho gayi hai. Kal dobara try karein.'
                        : 'Aaj ki free Live hadd (10 minute) poori ho gayi hai. Kal dobara try karein ya Premium lein.'
                });
            }
            quotaClaimed = true;
        }

        // 5) Asal mint. Fail ho to claim/quota rollback — kuch nahi kata.
        let minted;
        try {
            const claimAt = claimedHold.liveMintClaimAt ? new Date(claimedHold.liveMintClaimAt).getTime() : now.getTime();
            const remainingMin = Math.ceil((windowMs - (now.getTime() - claimAt)) / 60000);
            minted = await mintEphemeralToken({
                ttlMinutes: premium ? undefined : Math.max(1, remainingMin),
                model: requestedModel || DEFAULT_LIVE_MODEL,
                voice: requestedVoice || undefined,
                systemPrompt: conf && conf.systemPrompt,
                liveInstructions: conf && conf.liveInstructions,
                toolsEnabled
            });
        } catch (e) {
            await rollbackClaim();
            if (e && e.code === 'GEMINI_KEY_MISSING') {
                return res.status(503).json({ success: false, error: 'Live voice is not configured on the server.', code: 'LIVE_NOT_CONFIGURED' });
            }
            return serverError(res, e, 502, 'Live token mint failed.', { code: 'LIVE_MINT_FAILED' });
        }

        // 6) Auto-hold par confirm yahin (1 credit kata). Confirm
        // fail ho to token jawab mein NAHI jata.
        let creditsAfter = null;
        if (autoHold) {
            const credit = require('./creditController');
            const result = await credit._commitHold(username, claimedHold.token, 'live_call');
            if (result.outcome !== 'paid' && result.outcome !== 'already') {
                await rollbackDailyQuota(username);
                return res.status(402).json({
                    success: false, code: 'INSUFFICIENT_CREDITS',
                    error: 'Live call ke liye 1 credit chahiye. Credits khatam hain.'
                });
            }
            creditsAfter = result.user ? result.user.credits : null;
        }

        const freshUser = await User.findOne({ username }).select('credits liveMintsToday liveUsageDate').lean();
        return res.json({
            success: true,
            token: minted.token,
            wsUrl: LIVE_WS_URL,
            model: minted.model,
            voice: minted.voice,
            expiresAt: minted.expiresAt,
            newSessionExpiresAt: minted.newSessionExpiresAt,
            uses: minted.uses,
            toolsEnabled,
            credits: creditsAfter !== null ? creditsAfter : (freshUser ? freshUser.credits : undefined),
            liveDaily: {
                used: freshUser && freshUser.liveUsageDate === pktDateString() ? (freshUser.liveMintsToday || 0) : 0,
                limit: dailyCap,
                premium
            }
        });
    } catch (e) {
        await rollbackClaim().catch(() => {});
        return serverError(res, e, 502, 'Live token mint failed.', { code: 'LIVE_MINT_FAILED' });
    }
}

module.exports = { mintLiveToken, FREE_DAILY_MINTS, PREMIUM_DAILY_MINTS };

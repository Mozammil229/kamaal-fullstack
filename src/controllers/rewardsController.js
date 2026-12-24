'use strict';
// REWARDS (2026-12-24): user endpoints (JWT lazmi, username token se)
// + admin control (requireAdminAuth ke peeche, adminRoutes mein).
const AppConfig = require('../models/AppConfig');
const RewardClaim = require('../models/RewardClaim');
const { connectToDatabase, isDbConnected } = require('../config/db');
const rewards = require('../services/rewardsService');

async function ready(res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        res.status(503).json({ success: false, error: 'Database offline.' });
        return false;
    }
    return true;
}

function claimResponse(res, result, okMessage) {
    if (!result.ok) {
        const status = result.code === 'ALREADY_CLAIMED' || result.code === 'NO_SPINS' ? 409
            : result.code === 'TASK_NOT_FOUND' ? 404 : 403;
        const error = result.code === 'ALREADY_CLAIMED' ? 'Already claimed today. Come back tomorrow.'
            : result.code === 'NO_SPINS' ? 'No spins left today. Come back tomorrow.'
            : result.code === 'TASK_NOT_FOUND' ? 'Task not found.'
            : 'Rewards are not active right now.';
        return res.status(status).json({ success: false, code: result.code, claimed: false, error });
    }
    return res.json({
        success: true, claimed: true, granted: result.granted,
        credits: result.credits, prizeLabel: result.prizeLabel,
        streakDays: result.streakDays, message: okMessage(result),
    });
}

async function getOverview(req, res) {
    if (!(await ready(res))) return;
    try {
        const data = await rewards.getOverview(req.user.username);
        return res.json({ success: true, ...data });
    } catch (e) {
        console.error('[rewards] overview failed:', e.message);
        return res.status(500).json({ success: false, error: 'Rewards unavailable.' });
    }
}

async function postSpin(req, res) {
    if (!(await ready(res))) return;
    try {
        const result = await rewards.spin(req.user.username);
        return claimResponse(res, result, r => r.prizeLabel || `+${r.granted} credits`);
    } catch (e) {
        console.error('[rewards] spin failed:', e.message);
        return res.status(500).json({ success: false, error: 'Spin failed. Please try again.' });
    }
}

async function postCheckin(req, res) {
    if (!(await ready(res))) return;
    try {
        const result = await rewards.checkin(req.user.username);
        return claimResponse(res, result, r => `Daily check-in claimed! +${r.granted} credits (${r.streakDays}-day streak)`);
    } catch (e) {
        console.error('[rewards] checkin failed:', e.message);
        return res.status(500).json({ success: false, error: 'Check-in failed. Please try again.' });
    }
}

async function postClaimTask(req, res) {
    if (!(await ready(res))) return;
    try {
        const result = await rewards.claimTask(req.user.username, String(req.params.id || ''));
        return claimResponse(res, result, r => `Task reward claimed! +${r.granted} credits`);
    } catch (e) {
        console.error('[rewards] task claim failed:', e.message);
        return res.status(500).json({ success: false, error: 'Task claim failed. Please try again.' });
    }
}

async function getHistory(req, res) {
    if (!(await ready(res))) return;
    const rows = await RewardClaim.find({ username: req.user.username })
        .sort({ createdAt: -1 }).limit(30).lean();
    return res.json({
        success: true,
        history: rows.map(h => ({
            id: String(h._id), title: h.title || h.type, credits: h.credits,
            type: h.type, dateKey: h.dateKey, createdAt: h.createdAt,
        })),
    });
}

// ---- Admin control ----

async function getAdminRewards(req, res) {
    if (!(await ready(res))) return;
    const cfg = await rewards.loadRewardsConfig();
    const recent = await RewardClaim.find({}).sort({ createdAt: -1 }).limit(50).lean();
    const todayRows = await RewardClaim.find({
        dateKey: require('../services/promoService').pktDateString(),
    }).select('credits type').lean();
    return res.json({
        success: true, rewards: cfg,
        stats: {
            claimsToday: todayRows.length,
            creditsToday: todayRows.reduce((a, r) => a + (Number(r.credits) || 0), 0),
        },
        recent: recent.map(h => ({
            id: String(h._id), username: h.username, type: h.type,
            title: h.title, credits: h.credits, dateKey: h.dateKey, createdAt: h.createdAt,
        })),
    });
}

const cleanText = (v, max) => String(v ?? '').slice(0, max);
const cleanInt = (v, min, max) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null;
};
const cleanId = v => cleanText(v, 60).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');

async function updateAdminRewards(req, res) {
    if (!(await ready(res))) return;
    try {
        const body = req.body?.rewards;
        if (!body || typeof body !== 'object') {
            return res.status(400).json({ success: false, error: 'rewards object required.' });
        }
        const set = {};
        for (const k of ['enabled', 'spinEnabled', 'checkinEnabled']) {
            if (body[k] !== undefined) set[`rewards.${k}`] = body[k] === true;
        }
        if (body.spinsPerDay !== undefined) {
            const n = cleanInt(body.spinsPerDay, 0, 10);
            if (n === null) return res.status(400).json({ success: false, error: 'spinsPerDay must be 0-10.' });
            set['rewards.spinsPerDay'] = n;
        }
        if (body.dailyCap !== undefined) {
            const n = cleanInt(body.dailyCap, 0, 100);
            if (n === null) return res.status(400).json({ success: false, error: 'dailyCap must be 0-100.' });
            set['rewards.dailyCap'] = n;
        }
        if (body.spinPrizes !== undefined) {
            if (!Array.isArray(body.spinPrizes) || body.spinPrizes.length < 1 || body.spinPrizes.length > 12) {
                return res.status(400).json({ success: false, error: 'spinPrizes must be 1-12 rows.' });
            }
            set['rewards.spinPrizes'] = body.spinPrizes.map(p => ({
                credits: cleanInt(p.credits, 0, 100) ?? 0,
                weight: cleanInt(p.weight, 0, 10000) ?? 0,
                label: cleanText(p.label, 60),
            }));
        }
        if (body.checkinRewards !== undefined) {
            if (!Array.isArray(body.checkinRewards) || body.checkinRewards.length !== 7) {
                return res.status(400).json({ success: false, error: 'checkinRewards must be exactly 7 numbers.' });
            }
            set['rewards.checkinRewards'] = body.checkinRewards.map(v => cleanInt(v, 0, 100) ?? 0);
        }
        if (body.tasks !== undefined) {
            if (!Array.isArray(body.tasks) || body.tasks.length > 20) {
                return res.status(400).json({ success: false, error: 'tasks must be at most 20 rows.' });
            }
            set['rewards.tasks'] = body.tasks.map(t => ({
                id: cleanId(t.id) || cleanId(t.title),
                title: cleanText(t.title, 80),
                description: cleanText(t.description, 160),
                rewardCredits: cleanInt(t.rewardCredits, 0, 100) ?? 0,
                enabled: t.enabled !== false,
            })).filter(t => t.id && t.title);
        }
        if (body.offers !== undefined) {
            if (!Array.isArray(body.offers) || body.offers.length > 20) {
                return res.status(400).json({ success: false, error: 'offers must be at most 20 rows.' });
            }
            set['rewards.offers'] = body.offers.map(o => ({
                id: cleanId(o.id) || cleanId(o.title),
                title: cleanText(o.title, 80),
                description: cleanText(o.description, 200),
                badge: cleanText(o.badge, 30),
                enabled: o.enabled !== false,
            })).filter(o => o.id && o.title);
        }
        await AppConfig.findOneAndUpdate(
            { key: 'global_config' }, { $set: set }, { upsert: true }
        );
        const cfg = await rewards.loadRewardsConfig();
        return res.json({ success: true, rewards: cfg, message: 'Rewards settings saved.' });
    } catch (e) {
        console.error('[rewards] admin update failed:', e.message);
        return res.status(500).json({ success: false, error: 'Rewards update failed.' });
    }
}

module.exports = {
    getOverview, postSpin, postCheckin, postClaimTask, getHistory,
    getAdminRewards, updateAdminRewards,
};

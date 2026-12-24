'use strict';
// REWARDS (2026-12-24): spin / check-in / daily tasks / offers / history.
// Server authoritative: prize server par compute hota hai, claim row ka
// unique index double-claim rokta hai, credits promo (non-transferable)
// balance mein jate hain, roz ka cap abuse rokta hai.
const crypto = require('crypto');
const AppConfig = require('../models/AppConfig');
const RewardClaim = require('../models/RewardClaim');
const { modifyCredits } = require('./ledgerService');
const { pktDateString } = require('./promoService');

const DEFAULTS = {
    enabled: true, spinEnabled: true, spinsPerDay: 1,
    spinPrizes: [
        { credits: 0, weight: 40, label: 'Better luck tomorrow' },
        { credits: 1, weight: 30, label: '+1 credit' },
        { credits: 2, weight: 18, label: '+2 credits' },
        { credits: 3, weight: 9, label: '+3 credits' },
        { credits: 5, weight: 3, label: '+5 credits' },
    ],
    checkinEnabled: true, checkinRewards: [1, 1, 1, 2, 1, 1, 3],
    dailyCap: 10,
    tasks: [
        { id: 'daily-visit', title: 'Daily Visit', description: 'Open Kamaal today', rewardCredits: 1, enabled: true },
        { id: 'share-app', title: 'Share Kamaal', description: 'Share Kamaal with a friend today', rewardCredits: 1, enabled: true },
    ],
    offers: [
        { id: 'december-special', title: 'December Special', description: 'Claim 2 free credits every day until 27 December.', badge: 'Live', enabled: true },
    ],
};

function normalizeConfig(raw) {
    const r = (raw && typeof raw === 'object') ? raw : {};
    const cfg = { ...DEFAULTS, ...r };
    cfg.spinsPerDay = Math.min(10, Math.max(0, Math.floor(Number(cfg.spinsPerDay) || 0)));
    cfg.dailyCap = Math.min(100, Math.max(0, Math.floor(Number(cfg.dailyCap) || 0)));
    if (!Array.isArray(cfg.spinPrizes) || !cfg.spinPrizes.length) cfg.spinPrizes = DEFAULTS.spinPrizes;
    if (!Array.isArray(cfg.checkinRewards) || cfg.checkinRewards.length !== 7) cfg.checkinRewards = DEFAULTS.checkinRewards;
    if (!Array.isArray(cfg.tasks)) cfg.tasks = DEFAULTS.tasks;
    if (!Array.isArray(cfg.offers)) cfg.offers = DEFAULTS.offers;
    return cfg;
}

async function loadRewardsConfig() {
    const conf = await AppConfig.findOne({ key: 'global_config' }).select('rewards').lean();
    return normalizeConfig(conf?.rewards);
}

// Weighted prize pick — crypto random, server-side only.
function pickPrize(prizes, rand = () => crypto.randomInt(0, 1000000) / 1000000) {
    const clean = (prizes || []).filter(p => Number(p.weight) > 0);
    if (!clean.length) return { credits: 0, label: 'Better luck tomorrow' };
    const total = clean.reduce((a, p) => a + Number(p.weight), 0);
    let roll = rand() * total;
    for (const p of clean) {
        roll -= Number(p.weight);
        if (roll < 0) return { credits: Math.max(0, Math.floor(Number(p.credits) || 0)), label: String(p.label || '') };
    }
    const last = clean[clean.length - 1];
    return { credits: Math.max(0, Math.floor(Number(last.credits) || 0)), label: String(last.label || '') };
}

function prevDateKey(dateKey) {
    const [y, m, d] = dateKey.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d - 1));
    return dt.toISOString().slice(0, 10);
}

// Streak: aaj ya kal se peeche lagatar checkin din ginno.
function computeStreak(claimedDateKeys, todayKey) {
    const set = new Set(claimedDateKeys);
    let cursor = set.has(todayKey) ? todayKey : prevDateKey(todayKey);
    if (!set.has(cursor)) return 0;
    let streak = 0;
    while (set.has(cursor)) { streak += 1; cursor = prevDateKey(cursor); }
    return streak;
}

async function todayRewardTotal(username, dateKey) {
    const rows = await RewardClaim.find({ username, dateKey }).select('credits').lean();
    return rows.reduce((a, r) => a + (Number(r.credits) || 0), 0);
}

// Claim row pehle banao (unique index = double-claim guard), phir credits
// do. Credits fail hon to row hata do taake user dobara try kar sake.
// spin type mein taskId = spin number (spin-1, spin-2...) taake
// spinsPerDay > 1 bhi unique index ke andar rahe.
async function grantClaim({ username, type, taskId = '', dateKey, credits, title, dailyCap }) {
    const already = await todayRewardTotal(username, dateKey);
    const grant = Math.max(0, Math.min(credits, dailyCap - already));
    let row;
    try {
        row = await RewardClaim.create({ username, type, taskId, dateKey, credits: grant, title });
    } catch (e) {
        if (e && e.code === 11000) return { ok: false, code: 'ALREADY_CLAIMED' };
        throw e;
    }
    if (grant > 0) {
        try {
            const { user } = await modifyCredits({
                username, amount: grant, type: 'reward', promo: true,
                description: `Reward: ${title}`, adminUser: 'Rewards',
            });
            return { ok: true, granted: grant, credits: user.credits, claimId: String(row._id) };
        } catch (e) {
            await RewardClaim.deleteOne({ _id: row._id }).catch(() => {});
            throw e;
        }
    }
    return { ok: true, granted: 0, credits: null, claimId: String(row._id) };
}

async function getOverview(username, now = new Date()) {
    const cfg = await loadRewardsConfig();
    const today = pktDateString(now);
    const [claims, checkins, history] = await Promise.all([
        RewardClaim.find({ username, dateKey: today }).lean(),
        RewardClaim.find({ username, type: 'checkin' }).select('dateKey').sort({ dateKey: -1 }).limit(60).lean(),
        RewardClaim.find({ username }).sort({ createdAt: -1 }).limit(10).lean(),
    ]);
    const spinsUsed = claims.filter(c => c.type === 'spin').length;
    const claimedToday = claims.some(c => c.type === 'checkin');
    const streak = computeStreak(checkins.map(c => c.dateKey), today);
    const cycleDay = claimedToday ? ((streak - 1) % 7) + 1 : (streak % 7) + 1;
    const calendar = cfg.checkinRewards.map((rewardCredits, i) => ({
        day: i + 1, rewardCredits,
        status: (i + 1) < cycleDay || ((i + 1) === cycleDay && claimedToday) ? 'claimed'
            : (i + 1) === cycleDay ? 'today' : 'upcoming',
    }));
    const on = cfg.enabled === true;
    return {
        checkin: {
            status: on && cfg.checkinEnabled ? 'eligible' : 'locked',
            streakDays: streak, claimedToday, calendar,
        },
        spin: {
            status: on && cfg.spinEnabled && spinsUsed < cfg.spinsPerDay ? 'eligible' : 'locked',
            spinsRemaining: on && cfg.spinEnabled ? Math.max(0, cfg.spinsPerDay - spinsUsed) : 0,
        },
        tasks: on ? cfg.tasks.filter(t => t.enabled !== false && t.id).map(t => {
            const done = claims.some(c => c.type === 'task' && c.taskId === t.id);
            return {
                id: t.id, title: t.title, description: t.description,
                progress: done ? 1 : 0, target: 1,
                rewardCredits: Math.max(0, Math.floor(Number(t.rewardCredits) || 0)),
                status: done ? 'claimed' : 'eligible',
            };
        }) : [],
        offers: on ? cfg.offers.filter(o => o.enabled !== false && o.id)
            .map(o => ({ id: o.id, title: o.title, description: o.description, badge: o.badge || '' })) : [],
        history: history.map(h => ({ id: String(h._id), title: h.title || h.type, credits: h.credits })),
    };
}

async function spin(username, now = new Date()) {
    const cfg = await loadRewardsConfig();
    if (!cfg.enabled || !cfg.spinEnabled) return { ok: false, code: 'REWARDS_OFF' };
    const today = pktDateString(now);
    const used = await RewardClaim.countDocuments({ username, type: 'spin', dateKey: today });
    if (used >= cfg.spinsPerDay) return { ok: false, code: 'NO_SPINS' };
    const prize = pickPrize(cfg.spinPrizes);
    const res = await grantClaim({
        username, type: 'spin', taskId: `spin-${used + 1}`, dateKey: today,
        credits: prize.credits, title: `Spin to Earn: ${prize.label || `+${prize.credits}`}`,
        dailyCap: cfg.dailyCap,
    });
    if (!res.ok) return res;
    return { ...res, prizeLabel: prize.label || `+${res.granted} credits` };
}

async function checkin(username, now = new Date()) {
    const cfg = await loadRewardsConfig();
    if (!cfg.enabled || !cfg.checkinEnabled) return { ok: false, code: 'REWARDS_OFF' };
    const today = pktDateString(now);
    const checkins = await RewardClaim.find({ username, type: 'checkin' })
        .select('dateKey').sort({ dateKey: -1 }).limit(60).lean();
    const streakBefore = computeStreak(checkins.map(c => c.dateKey), today);
    const reward = Math.max(0, Math.floor(Number(cfg.checkinRewards[streakBefore % 7]) || 0));
    const res = await grantClaim({
        username, type: 'checkin', dateKey: today, credits: reward,
        title: `Daily Check-in (Day ${(streakBefore % 7) + 1})`, dailyCap: cfg.dailyCap,
    });
    if (!res.ok) return res;
    return { ...res, streakDays: streakBefore + 1 };
}

async function claimTask(username, taskId, now = new Date()) {
    const cfg = await loadRewardsConfig();
    if (!cfg.enabled) return { ok: false, code: 'REWARDS_OFF' };
    const task = cfg.tasks.find(t => t.id === taskId && t.enabled !== false);
    if (!task) return { ok: false, code: 'TASK_NOT_FOUND' };
    return grantClaim({
        username, type: 'task', taskId: task.id, dateKey: pktDateString(now),
        credits: Math.max(0, Math.floor(Number(task.rewardCredits) || 0)),
        title: `Daily Task: ${task.title}`, dailyCap: cfg.dailyCap,
    });
}

module.exports = {
    DEFAULTS, normalizeConfig, loadRewardsConfig, pickPrize,
    computeStreak, prevDateKey, getOverview, spin, checkin, claimTask,
};

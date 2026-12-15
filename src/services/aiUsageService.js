const AiUsage = require('../models/AiUsage');

// DAILY FREE-AI TIME BUDGET (user order 2026-10-20).
// FREE tier: 20 minutes (1200s) of ONLINE AI per PKT calendar day, shared
// by AI text chat and online voice calls. PAID/PRO: unlimited.
// OFFLINE (on-device) AI never touches this service — zero server cost.
const DAILY_LIMIT_SECONDS = 20 * 60;

/** Today's date string (YYYY-MM-DD) in Asia/Karachi. */
function pktToday() {
    // en-CA yields YYYY-MM-DD; timeZone pins it to Karachi midnight.
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi',
        year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
}

/** PAID/PRO = unlimited. Mirrors the app tier mapping (proPlan 'trial' = FREE). */
function isUnlimited(user) {
    // Trial kabhi unlimited nahi (2026-12-09 premiumService truth).
    return require('./premiumService').effectivePremium(user);
}

async function getUsage(username, user) {
    const unlimited = isUnlimited(user);
    if (unlimited) {
        return { unlimited: true, limitSeconds: DAILY_LIMIT_SECONDS, secondsUsed: 0, remainingSeconds: DAILY_LIMIT_SECONDS };
    }
    const doc = await AiUsage.findOne({ username, date: pktToday() }).lean();
    const used = doc?.secondsUsed || 0;
    return {
        unlimited: false,
        limitSeconds: DAILY_LIMIT_SECONDS,
        secondsUsed: used,
        remainingSeconds: Math.max(0, DAILY_LIMIT_SECONDS - used),
    };
}

/** True when a FREE user still has daily budget left (server-side enforcement). */
async function hasBudgetLeft(username, user) {
    if (isUnlimited(user)) return true;
    const u = await getUsage(username, user);
    return u.remainingSeconds > 0;
}

/**
 * Atomically adds elapsed seconds to today's pool for [username].
 * Returns the fresh usage snapshot (same shape as getUsage).
 * v91 (BugHunter DB P1-15): the upsert raced on first-report (E11000) and
 * the $inc had no cap, so concurrent reports could push secondsUsed past
 * the daily limit. Now: pre-read the used total, add at most the remaining
 * headroom, and retry once on E11000 (a concurrent insert won the race).
 */
async function addUsage(username, kamalId, seconds, user) {
    const s = Math.max(0, Math.min(Math.floor(Number(seconds) || 0), 3600)); // sanity cap per report
    if (s > 0) {
        const today = pktToday();
        const current = await AiUsage.findOne({ username, date: today }).lean();
        const used = current?.secondsUsed || 0;
        const headroom = Math.max(0, DAILY_LIMIT_SECONDS - used);
        const add = Math.min(s, headroom);
        if (add > 0) {
            const update = {
                $inc: { secondsUsed: add },
                $set: { updatedAt: new Date(), ...(kamalId ? { kamalId } : {}) },
                $setOnInsert: { username, date: today },
            };
            try {
                await AiUsage.findOneAndUpdate({ username, date: today }, update, { upsert: true, new: true });
            } catch (e) {
                if (e && e.code === 11000) {
                    // Concurrent first-report won the insert race — retry
                    // without upsert; the row now exists.
                    await AiUsage.findOneAndUpdate(
                        { username, date: today },
                        { $inc: { secondsUsed: add }, $set: { updatedAt: new Date(), ...(kamalId ? { kamalId } : {}) } }
                    );
                } else {
                    throw e;
                }
            }
        }
    }
    return getUsage(username, user);
}

// P3 #65 token budget (user faisla 2026-12-10: Free kam, Premium zyada).
// Numbers: Free 50,000 tokens/day (~38k alfaaz, 20-min pool se mail khata
// hai), Premium 1,000,000/day (20x). Cost andaza $0.30/1M tokens
// (flash-class) — dashboard par estimate likhna lazmi, ye bill nahi.
// Enforcement naram hai: budget khatam par hasTokenBudgetLeft false,
// lekin waqt wala cap asal gate rehta hai taake user beech kaam mein
// achanak na ruke; sakht enforcement data dekh kar user faisle se hoga.
const FREE_DAILY_TOKENS = 50000;
const PREMIUM_DAILY_TOKENS = 1000000;
const COST_USD_PER_MILLION_TOKENS = 0.30;

function estimateTokens(text) {
    return Math.ceil(String(text || '').length / 4);
}

function tokenBudgetFor(user) {
    return isUnlimited(user) ? PREMIUM_DAILY_TOKENS : FREE_DAILY_TOKENS;
}

async function recordTokens(username, kamalId, inputText, outputText) {
    const tokensIn = estimateTokens(inputText);
    const tokensOut = estimateTokens(outputText);
    if (!username || (tokensIn === 0 && tokensOut === 0)) return null;
    const today = pktToday();
    try {
        return await AiUsage.findOneAndUpdate(
            { username, date: today },
            {
                $inc: { tokensIn, tokensOut },
                $set: { updatedAt: new Date(), ...(kamalId ? { kamalId } : {}) },
                $setOnInsert: { username, date: today },
            },
            { upsert: true, new: true }
        ).lean();
    } catch (e) {
        if (e && e.code === 11000) {
            return AiUsage.findOneAndUpdate(
                { username, date: today },
                { $inc: { tokensIn, tokensOut }, $set: { updatedAt: new Date() } },
                { new: true }
            ).lean();
        }
        throw e;
    }
}

async function getTokenUsage(username, user) {
    const doc = await AiUsage.findOne({ username, date: pktToday() }).lean();
    const tokens = (doc?.tokensIn || 0) + (doc?.tokensOut || 0);
    const budget = tokenBudgetFor(user);
    return {
        date: pktToday(), tokensUsed: tokens, tokenBudget: budget,
        tokensRemaining: Math.max(0, budget - tokens),
        estimatedCostUsd: (tokens / 1000000) * COST_USD_PER_MILLION_TOKENS,
        estimate: true,
    };
}

// P3 #80 cost dashboard data: aaj ke saare users ka token/cost jama.
async function costDashboardToday() {
    const rows = await AiUsage.find({ date: pktToday() }).lean();
    const users = rows.map((r) => {
        const tokens = (r.tokensIn || 0) + (r.tokensOut || 0);
        return {
            username: r.username, kamalId: r.kamalId || '',
            secondsUsed: r.secondsUsed || 0, tokens,
            estimatedCostUsd: (tokens / 1000000) * COST_USD_PER_MILLION_TOKENS,
        };
    }).sort((a, b) => b.tokens - a.tokens);
    const totalTokens = users.reduce((s, u) => s + u.tokens, 0);
    return {
        date: pktToday(), estimate: true,
        costUsdPerMillionTokens: COST_USD_PER_MILLION_TOKENS,
        freeDailyTokens: FREE_DAILY_TOKENS,
        premiumDailyTokens: PREMIUM_DAILY_TOKENS,
        totalTokens,
        totalEstimatedCostUsd: (totalTokens / 1000000) * COST_USD_PER_MILLION_TOKENS,
        users,
    };
}

module.exports = {
    DAILY_LIMIT_SECONDS, pktToday, isUnlimited, getUsage, hasBudgetLeft, addUsage,
    FREE_DAILY_TOKENS, PREMIUM_DAILY_TOKENS, COST_USD_PER_MILLION_TOKENS,
    estimateTokens, tokenBudgetFor, recordTokens, getTokenUsage, costDashboardToday,
};

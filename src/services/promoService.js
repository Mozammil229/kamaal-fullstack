'use strict';
// DECEMBER SPECIAL (user order 2026-12-10): popup on app open,
// 1-27 December roz 2 free credits, 24 ghante mein expire, backend
// se claim (ek user din mein ek baar). Credits promo subset mein
// jate hain — transfer nahi hote, spend promo-first hota hai
// (ledgerService), credit rule waisa hi: 1 per successful patch.
// NEW YEAR ka malik sirf newYearOffer.js hai (1-3 Jan roz 2 free
// patch, toggle default ON) — BH-11 (2026-12-31) par yahan wala
// purana newYearEnabled daily-credits switch DEAD qarar diya gaya:
// admin panel mein us ka control hi nahi tha, DB mein true reh gaya
// ho to 1-2 Jan dohari offer chalti. Field/schema remove NAHI kiya
// (Mozammil order baghair kuch remove nahi), sirf asar band hai.
const User = require('../models/User');
const AppConfig = require('../models/AppConfig');
const Transaction = require('../models/Transaction');
const crypto = require('crypto');

const DAY_MS = 24 * 60 * 60 * 1000;

/** Asia/Karachi calendar date (YYYY-MM-DD) — claim din PKT se gina jata hai. */
function pktDateString(now = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now);
}

/**
 * Campaign window verdict. Admin dates (startsAt/endsAt) hon to wahi;
 * warna default: 1 Dec 00:00 PKT se 27 Dec 23:59 PKT (current year).
 * New Year yahan NAHI hai — us ka aik hi malik newYearOffer.js hai
 * (BH-11, upar wala note).
 */
function campaignState(campaign, now = new Date()) {
    const c = campaign || {};
    const dailyCredits = Math.max(0, Math.min(10, Math.floor(Number(c.dailyCredits ?? 2)) || 0));
    if (c.enabled === false || dailyCredits <= 0) {
        return { active: false, dailyCredits, title: c.title || '', message: c.message || '' };
    }
    const pkt = pktDateString(now); // YYYY-MM-DD PKT
    const [y, m, d] = pkt.split('-').map(Number);
    let active = false;
    let title = c.title || 'December Special';
    let message = c.message || 'Patch 2 videos FREE every day until 27 December.';
    if (c.startsAt || c.endsAt) {
        const t = now.getTime();
        // Offer 27 December tak hai (user order 2026-12-10): admin ne
        // endsAt aage bhi lagaya ho (maslan 5 Jan) to Dec 27 23:59 PKT
        // par cap — JAN 5 kabhi active na ho. New Year alag switch hai.
        const dec27End = Date.parse(`${y}-12-27T23:59:59+05:00`);
        const end = c.endsAt ? Math.min(new Date(c.endsAt).getTime(), dec27End) : dec27End;
        active = (!c.startsAt || t >= new Date(c.startsAt).getTime()) && t <= end;
    } else if (m === 12 && d >= 1 && d <= 27) {
        active = true;
    }
    // BH-11 (2026-12-31): purana newYearEnabled (26 Dec-2 Jan daily
    // credits) yahan active NAHI karta — New Year offer ka malik
    // sirf newYearOffer.js hai (1-3 Jan roz 2 free patch, admin
    // toggle promoNewYear, default ON). DB mein purana switch true
    // para ho tab bhi dohari offer nahi chalegi. December window
    // (1-27 Dec) waisi ki waisi hai.
    return { active, dailyCredits, title, message, year: y };
}

async function loadCampaign() {
    const conf = await AppConfig.findOne({ key: 'global_config' })
        .select('promoCampaign appNotification').lean();
    return {
        campaign: conf?.promoCampaign || {},
        notification: conf?.appNotification || { enabled: false },
    };
}

/**
 * Lazy expiry sweep: claim ke 24h guzar gaye hon to bache hue free
 * credits hata do. Atomic conditional update — do parallel calls
 * mein sirf ek jeet-ta hai, balance kabhi negative nahi jata
 * (deduction expiring/promo/total teeno se capped hai).
 */
async function expirePromoCredits(username, now = new Date()) {
    const u = await User.findOne({ username })
        .select('credits promoCredits promoExpiringCredits promoExpiresAt').lean();
    if (!u || !u.promoExpiresAt || new Date(u.promoExpiresAt).getTime() > now.getTime()) return 0;
    const expiring = Math.max(0, Math.floor(Number(u.promoExpiringCredits) || 0));
    const remove = Math.min(expiring, Math.max(0, u.promoCredits || 0), Math.max(0, u.credits || 0));
    const updated = await User.findOneAndUpdate(
        { username, promoExpiresAt: u.promoExpiresAt, promoExpiringCredits: expiring },
        {
            $inc: { credits: -remove, promoCredits: -remove },
            $set: { promoExpiringCredits: 0, promoExpiresAt: null },
        },
        { new: true },
    );
    if (!updated) return 0; // kisi aur call ne pehle sweep kar diya
    if (remove > 0) {
        try {
            await Transaction.create({
                username, type: 'promo_expire', creditsChange: -remove,
                newBalance: updated.credits, plan: updated.proPlan || '',
                description: 'December Special free credits expired (24h).',
                adminUser: 'System',
            });
        } catch (e) { console.error('[promo] expire audit failed:', e.message); }
    }
    return remove;
}

/**
 * Daily claim — atomic: promoClaimDate aaj ka na ho tabhi credits
 * milte hain, is liye double-tap / parallel request do baar nahi de
 * sakti. Pehle purane expired credits sweep hote hain taake naya
 * claim purani expiry ke neeche na dabe.
 */
function hashDeviceId(deviceId) {
    const raw = String(deviceId || '').trim();
    if (!raw || raw.length > 128) return '';
    return crypto.createHash('sha256').update(raw).digest('hex');
}

async function claimDailyPromo(username, now = new Date(), deviceId = '') {
    const { campaign } = await loadCampaign();
    const state = campaignState(campaign, now);
    if (!state.active) return { ok: false, code: 'CAMPAIGN_OFF', ...state };
    await expirePromoCredits(username, now);
    const today = pktDateString(now);
    // Device pehchan: ek device se din mein ek hi claim, naya
    // account bana kar bhi nahi (hash store hota hai, raw id nahi).
    const deviceHash = hashDeviceId(deviceId);
    if (deviceHash) {
        const other = await User.findOne({
            promoDeviceHash: deviceHash, promoClaimDate: today,
            username: { $ne: username },
        }).select('username').lean();
        if (other) return { ok: false, code: 'DEVICE_ALREADY_CLAIMED', ...state };
    }
    const expiresAt = new Date(now.getTime() + DAY_MS);
    const updated = await User.findOneAndUpdate(
        { username, promoClaimDate: { $ne: today } },
        {
            $inc: {
                credits: state.dailyCredits,
                promoCredits: state.dailyCredits,
                promoExpiringCredits: state.dailyCredits,
                creditsEarned: state.dailyCredits,
            },
            $set: { promoClaimDate: today, promoExpiresAt: expiresAt, ...(deviceHash ? { promoDeviceHash: deviceHash } : {}) },
        },
        { new: true },
    );
    if (!updated) {
        const existing = await User.findOne({ username }).select('credits promoExpiresAt').lean();
        if (!existing) return { ok: false, code: 'USER_NOT_FOUND' };
        return {
            ok: false, code: 'ALREADY_CLAIMED', credits: existing.credits,
            expiresAt: existing.promoExpiresAt, ...state,
        };
    }
    try {
        await Transaction.create({
            username, type: 'promo_daily_claim', creditsChange: state.dailyCredits,
            newBalance: updated.credits, plan: updated.proPlan || '',
            description: `${state.title}: ${state.dailyCredits} free credits (expire in 24h).`,
            adminUser: 'System',
        });
    } catch (e) { console.error('[promo] claim audit failed:', e.message); }
    return {
        ok: true, granted: state.dailyCredits, credits: updated.credits,
        expiresAt, ...state,
    };
}

module.exports = { pktDateString, campaignState, loadCampaign, expirePromoCredits, claimDailyPromo };

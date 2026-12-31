'use strict';
// NEW YEAR OFFER (Mozammil faisla 2026-12-31): 1-3 January 2027,
// Pakistan waqt, har login user ko roz pehli 2 patch FREE (credits
// nahi kat-te). Teesri par aam credits qanoon. 3 Jan ke baad khud band.
const crypto = require('crypto');

const OFFER_DATES = ['2027-01-01', '2027-01-02', '2027-01-03'];
const OFFER_DAILY_FREE = 2;

function pktDateString(now = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now);
}

// ADMIN POWER (2026-12-31): toggle asal hai — admin OFF kare to
// tareekh ke andar bhi offer band. Default ON (Mozammil order
// 1-3 Jan roz 2 free); sirf wazeh false band karta hai. Ye field
// December daily-credits wale newYearEnabled se ALAG hai — wo
// purana claim 26 Dec-2 Jan chalata hai, usay default-ON karne se
// December claim wapas zinda ho jata (order takrao).
function offerState(now = new Date(), enabled = true) {
    const date = pktDateString(now);
    return {
        enabled: enabled !== false,
        active: enabled !== false && OFFER_DATES.includes(date),
        date,
        dates: OFFER_DATES,
        dailyFree: OFFER_DAILY_FREE,
        title: 'New Year Offer',
        message: '1-3 January roz 2 free video — pehli 2 patch par credits nahi kat-te.',
    };
}

function hashDeviceId(deviceId) {
    const raw = String(deviceId || '').trim();
    if (!raw || raw.length > 128) return '';
    return crypto.createHash('sha256').update(raw).digest('hex');
}

// Aaj kitni offer-free patch user kar chuka (purani tareekh = 0).
function offerUsedToday(user, now = new Date()) {
    if (!user || user.newYearOfferDate !== pktDateString(now)) return 0;
    const n = Number(user.newYearOfferUsed);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// Backend setting parh kar haalat — har consumer (promo status,
// credit grant, banner/admin status) yehi istemal kare taake toggle
// ka asar har jagah pahunche. DB na mile to default ON (order).
async function loadOfferState(now = new Date()) {
    try {
        const AppConfig = require('../models/AppConfig');
        const conf = await AppConfig.findOne({ key: 'global_config' })
            .select('promoCampaign.newYearOfferEnabled').lean();
        return offerState(now, conf?.promoCampaign?.newYearOfferEnabled !== false);
    } catch (_) {
        return offerState(now, true);
    }
}

module.exports = { OFFER_DATES, OFFER_DAILY_FREE, pktDateString, offerState, loadOfferState, hashDeviceId, offerUsedToday };

'use strict';
// DECEMBER SPECIAL (2026-12-10) — promo campaign + admin notification.
// Public status (guest popup), authenticated daily claim, admin
// control (campaign on/off, texts, daily credits, New Year switch,
// notification bar). Username hamesha token se, body se kabhi nahi.
const AppConfig = require('../models/AppConfig');
const User = require('../models/User');
const { connectToDatabase, isDbConnected } = require('../config/db');
const {
    pktDateString, campaignState, loadCampaign, expirePromoCredits, claimDailyPromo,
} = require('../services/promoService');

function publicNotification(n) {
    if (!n || n.enabled !== true || (!n.title && !n.message)) return null;
    return {
        title: String(n.title || ''), message: String(n.message || ''),
        kind: n.kind || 'info',
        display: ['banner', 'popup', 'both'].includes(n.display) ? n.display : 'banner',
        linkUrl: /^https:\/\//.test(String(n.linkUrl || '')) ? String(n.linkUrl) : '',
        linkLabel: String(n.linkLabel || ''),
        template: String(n.template || 'custom'),
        updatedAt: n.updatedAt || null,
    };
}

async function getPromoStatus(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    try {
        const { campaign, notification } = await loadCampaign();
        const state = campaignState(campaign);
        const out = {
            success: true,
            campaign: {
                active: state.active, title: state.title, message: state.message,
                dailyCredits: state.dailyCredits,
            },
            notification: publicNotification(notification),
            claimedToday: false,
            credits: null,
            expiresAt: null,
            // NEW YEAR OFFER (2026-12-31): banner server haalat se.
            newYearOffer: require('../services/newYearOffer').offerState(new Date(), campaign.newYearOfferEnabled !== false),
        };
        const username = req.user?.username;
        if (username) {
            await expirePromoCredits(username);
            const u = await User.findOne({ username })
                .select('credits promoClaimDate promoExpiresAt').lean();
            if (u) {
                const full = await User.findOne({ username }).select('newYearOfferDate newYearOfferUsed').lean();
                out.newYearOffer = {
                    ...out.newYearOffer,
                    usedToday: require('../services/newYearOffer').offerUsedToday(full),
                    remainingToday: out.newYearOffer.active
                        ? Math.max(0, 2 - require('../services/newYearOffer').offerUsedToday(full)) : 0,
                };
                out.claimedToday = u.promoClaimDate === pktDateString();
                out.credits = u.credits;
                out.expiresAt = u.promoExpiresAt || null;
            }
        }
        return res.json(out);
    } catch (e) {
        console.error('[promo] status failed:', e.message);
        return res.status(500).json({ success: false, error: 'Promo status unavailable.' });
    }
}

async function claimPromo(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    try {
        const result = await claimDailyPromo(req.user.username, new Date(), req.body?.deviceId);
        if (!result.ok) {
            const status = (result.code === 'ALREADY_CLAIMED' || result.code === 'DEVICE_ALREADY_CLAIMED') ? 409
                : result.code === 'USER_NOT_FOUND' ? 404 : 403;
            return res.status(status).json({
                success: false, code: result.code,
                error: (result.code === 'ALREADY_CLAIMED' || result.code === 'DEVICE_ALREADY_CLAIMED')
                    ? 'Free credits already claimed today. Come back tomorrow.'
                    : 'This offer is not active right now.',
                credits: result.credits ?? null,
                expiresAt: result.expiresAt ?? null,
            });
        }
        return res.json({
            success: true, granted: result.granted, credits: result.credits,
            expiresAt: result.expiresAt,
            message: `${result.granted} free credits added. They expire in 24 hours.`,
        });
    } catch (e) {
        console.error('[promo] claim failed:', e.message);
        return res.status(500).json({ success: false, error: 'Claim failed. Please try again.' });
    }
}

// ---- Admin control (requireAdminAuth ke peeche) ----

async function getAdminPromo(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    const { campaign, notification } = await loadCampaign();
    return res.json({ success: true, promoCampaign: campaign, appNotification: notification });
}

const cleanText = (v, max) => String(v ?? '').slice(0, max);

async function updateAdminPromo(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    try {
        const body = req.body || {};
        const set = {};
        const c = body.promoCampaign;
        if (c && typeof c === 'object') {
            if (c.enabled !== undefined) set['promoCampaign.enabled'] = c.enabled === true;
            if (c.title !== undefined) set['promoCampaign.title'] = cleanText(c.title, 80);
            if (c.message !== undefined) set['promoCampaign.message'] = cleanText(c.message, 200);
            if (c.dailyCredits !== undefined) {
                const n = Math.floor(Number(c.dailyCredits));
                if (!Number.isFinite(n) || n < 0 || n > 10) {
                    return res.status(400).json({ success: false, error: 'dailyCredits must be 0-10.' });
                }
                set['promoCampaign.dailyCredits'] = n;
            }
            for (const k of ['startsAt', 'endsAt']) {
                if (c[k] !== undefined) {
                    if (c[k] === null || c[k] === '') set[`promoCampaign.${k}`] = null;
                    else if (!Number.isNaN(Date.parse(c[k]))) set[`promoCampaign.${k}`] = new Date(c[k]);
                    else return res.status(400).json({ success: false, error: `${k} must be a valid date or null.` });
                }
            }
            if (c.newYearEnabled !== undefined) set['promoCampaign.newYearEnabled'] = c.newYearEnabled === true;
            if (c.newYearOfferEnabled !== undefined) set['promoCampaign.newYearOfferEnabled'] = c.newYearOfferEnabled === true;
            if (c.newYearTitle !== undefined) set['promoCampaign.newYearTitle'] = cleanText(c.newYearTitle, 80);
            if (c.newYearMessage !== undefined) set['promoCampaign.newYearMessage'] = cleanText(c.newYearMessage, 200);
        }
        const n = body.appNotification;
        if (n && typeof n === 'object') {
            if (n.enabled !== undefined) set['appNotification.enabled'] = n.enabled === true;
            if (n.title !== undefined) set['appNotification.title'] = cleanText(n.title, 80);
            if (n.message !== undefined) set['appNotification.message'] = cleanText(n.message, 200);
            if (n.kind !== undefined) {
                if (!['info', 'sale', 'promo', 'event'].includes(n.kind)) {
                    return res.status(400).json({ success: false, error: 'kind must be info, sale, promo or event.' });
                }
                set['appNotification.kind'] = n.kind;
            }
            if (n.display !== undefined) {
                if (!['banner', 'popup', 'both'].includes(n.display)) {
                    return res.status(400).json({ success: false, error: 'display must be banner, popup or both.' });
                }
                set['appNotification.display'] = n.display;
            }
            if (n.linkUrl !== undefined) {
                const u = cleanText(n.linkUrl, 500).trim();
                if (u && !/^https:\/\/[^\s]+$/.test(u)) {
                    return res.status(400).json({ success: false, error: 'linkUrl must be an https link or empty.' });
                }
                set['appNotification.linkUrl'] = u;
            }
            if (n.linkLabel !== undefined) set['appNotification.linkLabel'] = cleanText(n.linkLabel, 40);
            if (n.template !== undefined) set['appNotification.template'] = cleanText(n.template, 40);
            set['appNotification.updatedAt'] = new Date();
        }
        if (Object.keys(set).length === 0) {
            return res.status(400).json({ success: false, error: 'Nothing to update.' });
        }
        await AppConfig.findOneAndUpdate(
            { key: 'global_config' }, { $set: set }, { upsert: true, new: true },
        );
        const fresh = await loadCampaign();
        return res.json({ success: true, promoCampaign: fresh.campaign, appNotification: fresh.notification });
    } catch (e) {
        console.error('[promo] admin update failed:', e.message);
        return res.status(500).json({ success: false, error: 'Update failed.' });
    }
}

module.exports = { getPromoStatus, claimPromo, getAdminPromo, updateAdminPromo };

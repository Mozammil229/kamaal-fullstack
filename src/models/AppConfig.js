const mongoose = require('mongoose');
const { LATEST_VERSION_NAME } = require('../config/appVersion');

const AppConfigSchema = new mongoose.Schema({
    key: { type: String, default: 'global_config', unique: true },
    maintenance: {
        enabled: { type: Boolean, default: false },
        message: { type: String, default: 'Kammal App is currently under system maintenance. Please try again soon.' },
        upgradeTitle: { type: String, default: 'System Upgrade in Progress' },
        countdownEnd: { type: Date, default: null },
        allowAdmins: { type: Boolean, default: true }
    },
    minAppVersion: { type: String, default: '1.0.0' },
    latestAppVersion: { type: String, default: LATEST_VERSION_NAME }, // P2 M1 single source
    updateUrl: { type: String, default: '' },
    updateNotes: { type: String, default: 'Performance improvements and bug fixes.' },
    forceUpdate: { type: Boolean, default: false },
    featureFlags: {
        voiceAgent: { type: Boolean, default: true },
        enhancer4k: { type: Boolean, default: true },
        communityChat: { type: Boolean, default: true },
        paymentUpload: { type: Boolean, default: true },
        referralSystem: { type: Boolean, default: true },
        geminiChat: { type: Boolean, default: true },
        videoPatching: { type: Boolean, default: true },
        // VOXPILOT PHASE 2 (v58): Live voice master switch, Live tool
        // graft switch, and Always-On (background listening) permission.
        liveVoice: { type: Boolean, default: true },
        liveTools: { type: Boolean, default: true },
        liveAlwaysOn: { type: Boolean, default: true }
    },
    whiteLabel: {
        appName: { type: String, default: 'Kammal App' },
        primaryColor: { type: String, default: '#38BDF8' },
        logoUrl: { type: String, default: '' },
        announcementBanner: { type: String, default: '' },
        supportContact: { type: String, default: '' }
    },
    defaultSignupCredits: { type: Number, default: 2 },
    onlineTool: {
        enabled: { type: Boolean, default: true },
        minCredits: { type: Number, default: 12 },
        theme: { type: String, default: 'neon-dark' },
        customPath: { type: String, default: 'online-tool' }
    },
    systemPrompt: { type: String, default: 'You are Kammal AI, a world-class video optimization, MP4 atom manipulation, and social viral algorithm specialist. Main Kamaal Application ka AI assistant hoon. Kamaal Application ke developer aur creator Mozammil hain.' },
    // VOXPILOT PHASE 2 (v58): admin-editable extra instructions locked into
    // Live voice sessions at token-mint time (appended to systemPrompt).
    // v59: default carries the flash answer-style rule (admin-editable);
    // keep in sync with DEFAULT_LIVE_INSTRUCTIONS in liveTokenService.js.
    liveInstructions: { type: String, default: 'Jawab hamesha 1 se 6 short lines mein do, dostana aur seedha — bina soche hue dikhaye, bina lambi tafseel ke.' },
    currentModel: { type: String, default: 'gemini-3.6-flash' },
    // Glass engine default (2026-12-06): admin-editable default glass
    // engine for clients. Free users always get Simple (enforced
    // client-side); Pro engines need Pro.
    defaultGlassEngine: { type: String, default: 'liquid', enum: ['simple', 'bilal', 'liquid', 'vaso', 'mix'] },
    // v91 (BugHunter DB P1-12): the live-verified reward is 5+5. Default was
    // 10 and nothing ever read it; referralController now reads this value.
    // R1 (2026-12-05): SUPERSEDED by the split rates below (new-user bonus /
    // referrer reward / multiplier). Kept for admin back-compat; no longer read.
    referralReward: { type: Number, default: 5 },
    // R1 (2026-12-05) — referral economy, admin-editable. Rewards land in the
    // PROMOTIONAL (non-transferable) balance. Effective referrer reward =
    // floor(referralReferrerReward * referralMultiplier).
    referralNewUserBonus: { type: Number, default: 5 },
    referralReferrerReward: { type: Number, default: 5 },
    referralMultiplier: { type: Number, default: 1 },
    // Fraud threshold: max rewarded referrals per referrer per UTC day.
    referralMaxPerDayPerReferrer: { type: Number, default: 20 },
    // R2 (2026-12-05) — credit transfer limits, admin-editable. Only the
    // transferable (purchased) balance can move; promo credits never transfer.
    transferMaxPerTx: { type: Number, default: 50 },
    transferDailyCap: { type: Number, default: 100 },
    // GOLDEN-100 G2 (2026-12-05) — WhatsApp message templates, admin-
    // editable (panel form). Empty string = built-in default in
    // src/services/whatsappService.js. Placeholders: {username}
    // {credits} {amount} {otp}. Texts only — no secrets ever live here.
    // Admin method control (2026-12-08): Kammal Methods on/off +
    // default for the PWA. Internal ids only; display names are
    // "Kammal Method N" / "Kammal iOS Method N" (src/patch/pwaMethods.js).
    patchMethods: {
        disabledIds: { type: [String], default: [] },
        defaultId: { type: String, default: null }
    },
    // DECEMBER SPECIAL (2026-12-10) — admin-controlled promo campaign +
    // in-app notification bar. Campaign: popup on open, daily free
    // credits (expire 24h), default window 1-27 December (service
    // computes the current year's window when startsAt/endsAt null).
    // New Year campaign stays OFF until admin turns it on.
    // REWARDS (2026-12-24 user order "admin ma bi yi cheez dalo"):
    // spin / daily check-in / daily tasks / offers — sab admin panel se
    // control. Credits promo (non-transferable) balance mein jate hain.
    rewards: {
        enabled: { type: Boolean, default: true },
        spinEnabled: { type: Boolean, default: true },
        spinsPerDay: { type: Number, default: 1 },
        spinPrizes: {
            type: [{
                credits: { type: Number, default: 0 },
                weight: { type: Number, default: 1 },
                label: { type: String, default: '' },
                _id: false,
            }],
            default: [
                { credits: 0, weight: 40, label: 'Better luck tomorrow' },
                { credits: 1, weight: 30, label: '+1 credit' },
                { credits: 2, weight: 18, label: '+2 credits' },
                { credits: 3, weight: 9, label: '+3 credits' },
                { credits: 5, weight: 3, label: '+5 credits' },
            ],
        },
        checkinEnabled: { type: Boolean, default: true },
        checkinRewards: { type: [Number], default: [1, 1, 1, 2, 1, 1, 3] },
        dailyCap: { type: Number, default: 10 },
        tasks: {
            type: [{
                id: { type: String, default: '' },
                title: { type: String, default: '' },
                description: { type: String, default: '' },
                rewardCredits: { type: Number, default: 1 },
                enabled: { type: Boolean, default: true },
                _id: false,
            }],
            default: [
                { id: 'daily-visit', title: 'Daily Visit', description: 'Open Kamaal today', rewardCredits: 1, enabled: true },
                { id: 'share-app', title: 'Share Kamaal', description: 'Share Kamaal with a friend today', rewardCredits: 1, enabled: true },
            ],
        },
        offers: {
            type: [{
                id: { type: String, default: '' },
                title: { type: String, default: '' },
                description: { type: String, default: '' },
                badge: { type: String, default: '' },
                enabled: { type: Boolean, default: true },
                _id: false,
            }],
            default: [
                { id: 'december-special', title: 'December Special', description: 'Claim 2 free credits every day until 27 December.', badge: 'Live', enabled: true },
            ],
        },
    },
    promoCampaign: {
        enabled: { type: Boolean, default: true },
        title: { type: String, default: 'December Special' },
        message: { type: String, default: 'Patch 2 videos FREE every day until 27 December.' },
        dailyCredits: { type: Number, default: 2 },
        startsAt: { type: Date, default: null },
        endsAt: { type: Date, default: null },
        newYearEnabled: { type: Boolean, default: false },
        newYearTitle: { type: String, default: 'New Year Special' },
        newYearMessage: { type: String, default: 'Patch 2 videos FREE every day this New Year.' }
    },
    // Admin notification bar inside the app (sale / promo / new day).
    appNotification: {
        enabled: { type: Boolean, default: false },
        title: { type: String, default: '' },
        message: { type: String, default: '' },
        kind: { type: String, default: 'info', enum: ['info', 'sale', 'promo', 'event'] },
        // Admin templates (2026-12-10): banner / popup / both + optional link.
        display: { type: String, default: 'banner', enum: ['banner', 'popup', 'both'] },
        linkUrl: { type: String, default: '' },
        linkLabel: { type: String, default: '' },
        template: { type: String, default: 'custom' },
        updatedAt: { type: Date, default: null }
    },
    whatsappTemplates: {
        otp: { type: String, default: '' },
        welcome: { type: String, default: '' },
        payment_approved: { type: String, default: '' },
        payment_rejected: { type: String, default: '' },
        referral_reward: { type: String, default: '' },
        credits_received: { type: String, default: '' }
    }
});

module.exports = mongoose.models.AppConfig || mongoose.model('AppConfig', AppConfigSchema);

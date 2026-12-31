const AppConfig = require('../models/AppConfig');
const { LATEST_VERSION_CODE, LATEST_VERSION_NAME, isValidVersionName } = require('../config/appVersion');
const { serverError } = require('../utils/serverError');
const { connectToDatabase, isDbConnected } = require('../config/db');

// In-memory fallback config when MongoDB is offline
let localConfig = {
    key: 'global_config',
    maintenance: {
        enabled: false,
        message: 'Kammal App is currently under system maintenance. Please try again soon.',
        upgradeTitle: 'System Upgrade in Progress',
        countdownEnd: null,
        allowAdmins: true
    },
    minAppVersion: '1.0.0',
    latestAppVersion: LATEST_VERSION_NAME, // P2 M1: single source (config/appVersion.js)
    updateUrl: '',
    updateNotes: 'Performance improvements and bug fixes.',
    forceUpdate: false,
    featureFlags: {
        voiceAgent: true,
        enhancer4k: true,
        communityChat: true,
        paymentUpload: true,
        referralSystem: true,
        geminiChat: true,
        videoPatching: true,
        // VOXPILOT PHASE 2 (v58) parity with the AppConfig schema.
        liveVoice: true,
        liveTools: true,
        liveAlwaysOn: true
    },
    whiteLabel: {
        appName: 'Kammal App',
        primaryColor: '#38BDF8',
        logoUrl: '',
        announcementBanner: '',
        supportContact: ''
    },
    defaultSignupCredits: 2,
    onlineTool: {
        enabled: true,
        minCredits: 12,
        theme: 'neon-dark',
        customPath: 'online-tool'
    },
    systemPrompt: 'You are Kammal AI, a world-class video optimization specialist. Main Kamaal Application ka AI assistant hoon. Kamaal Application ke developer aur creator Mozammil hain.',
    // v59: default Live custom instructions = flash answer-style rule
    // (admin-editable in panel; keep in sync with DEFAULT_LIVE_INSTRUCTIONS
    // in liveTokenService.js). The locked LIVE_ANSWER_STYLE block enforces
    // the same rule even when this field is empty.
    liveInstructions: 'Jawab hamesha 1 se 6 short lines mein do, dostana aur seedha — bina soche hue dikhaye, bina lambi tafseel ke.',
    // v91 (BugHunter DB P2-23): the retired gemini-2.5-flash was the default.
    currentModel: 'gemini-3.5-flash-lite',
    // Glass engine default (2026-12-06): mirror of AppConfig schema
    // default; admin-editable via updateConfig.
    defaultGlassEngine: 'liquid',
    referralReward: 5,
    // R1/R2 (2026-12-05): referral split rates + transfer limits (mirror of
    // AppConfig schema defaults; admin-editable via updateConfig).
    referralNewUserBonus: 5,
    referralReferrerReward: 5,
    referralMultiplier: 1,
    referralMaxPerDayPerReferrer: 20,
    transferMaxPerTx: 50,
    transferDailyCap: 100,
    patchMethods: { disabledIds: [], defaultId: null }
};

async function getActiveConfig() {
    await connectToDatabase();
    if (isDbConnected()) {
        // v91 (BugHunter DB P1-9): atomic upsert — the old findOne + create
        // raced on cold starts (two invocations -> E11000 on the unique key).
        let conf = await AppConfig.findOneAndUpdate(
            { key: 'global_config' },
            { $setOnInsert: localConfig },
            { upsert: true, new: true }
        );
        // GEMINI QEEMAT (Mozammil faisla 2026-12-31): 1 Jan 2027 se
        // gemini-3.6-flash double hai, default gemini-3.5-flash-lite
        // kar do. Stored admin setting aik hi bar badli jati hai —
        // nishan lag jaye to admin baad mein jo model chahay rakh
        // sakta hai, migration dobara nahi chalegi.
        if (conf && conf.currentModel === 'gemini-3.6-flash' && !conf.modelLiteMigrated20261231) {
            const migrated = await AppConfig.findOneAndUpdate(
                { key: 'global_config', currentModel: 'gemini-3.6-flash', modelLiteMigrated20261231: { $ne: true } },
                { $set: { currentModel: 'gemini-3.5-flash-lite', modelLiteMigrated20261231: true } },
                { new: true }
            );
            if (migrated) conf = migrated;
        }
        return conf;
    }
    return localConfig;
}

// App Remote Config Endpoint (/api/app/config, /api/app-config, /api/app/status)
async function getAppConfig(req, res) {
    try {
        const conf = await getActiveConfig();
        return res.json({
            success: true,
            maintenance: conf.maintenance,
            minAppVersion: conf.minAppVersion,
            latestAppVersion: LATEST_VERSION_NAME, // single source; stale DB value (3.5.044) must not override shipped version
            forceUpdate: conf.forceUpdate,
            updateUrl: conf.updateUrl,
            updateNotes: conf.updateNotes,
            featureFlags: conf.featureFlags,
            whiteLabel: conf.whiteLabel,
            // SECURITY (2026-12-10): this endpoint is PUBLIC (no auth).
            // onlineTool.customPath is the gated tool page's obscured
            // path — publishing it defeated the obscurity (the token
            // gate still held). Only the client-needed fields go out;
            // the full object is on GET /api/admin/config.
            onlineTool: {
                enabled: conf.onlineTool?.enabled !== false,
                minCredits: conf.onlineTool?.minCredits ?? 12,
                theme: conf.onlineTool?.theme || 'neon-dark'
            },
            // Glass engine default (2026-12-06): clients read the
            // admin-set default; legacy docs without the field get
            // the schema default.
            defaultGlassEngine: conf.defaultGlassEngine || 'liquid',
            // SECURITY (2026-12-10): whatsappTemplates REMOVED from the
            // public response (admin panel form now loads them from
            // GET /api/admin/config). Template texts are operator
            // content, not public config.
            // SECURITY (2026-12-10): patchMethods internal ids REMOVED —
            // they leak the secret method names the Kammal display
            // names exist to hide (e.g. a disabled/default id in this
            // unauthenticated response). Clients get display names
            // only; authorize-patch still enforces disabled methods
            // server-side. Full ids: GET /api/admin/config.
            patchMethods: (() => {
                const { methodDisplayName } = require('../patch/pwaMethods');
                const pm = conf.patchMethods || {};
                return {
                    // Legacy ids canonical darjay ka naam dete hain;
                    // duplicate naam (legacy + naya dono stored) aik bar.
                    disabledNames: [...new Set((Array.isArray(pm.disabledIds) ? pm.disabledIds : [])
                        .map((id) => methodDisplayName(id)))],
                    defaultName: pm.defaultId ? methodDisplayName(pm.defaultId) : null
                };
            })(),
            serverTime: Date.now()
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// App Version Check (GET /api/app/version) — the in-app updater compares
// the installed versionCode against this payload. Contract (Android
// AppVersionResponse, parsed as the BARE body — no success envelope):
// { versionCode, versionName, downloadUrl, forceUpdate, message }.
// P2 M1: version constants live in config/appVersion.js (single source).
// A valid admin-set DB latestAppVersion overrides the name; the code
// stays the shipped constant so update comparison never goes backwards.

async function getAppVersion(req, res) {
    try {
        const conf = await getActiveConfig();
        return res.json({
            versionCode: LATEST_VERSION_CODE,
            versionName: LATEST_VERSION_NAME, // single source (deploy 2026-12-15: DB held stale 3.5.044)
            downloadUrl: conf?.updateUrl || '',
            forceUpdate: !!conf?.forceUpdate,
            message: conf?.updateNotes || ''
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// Health Check (/api/health)
// 4A (M-P2-11): honest HTTP status — the body already reported DB state, but
// the status was always 200. Now 503 when the DB is down (same body shape,
// so existing clients parsing the body keep working).
// 2026-12-07 (health-connect fix): health ACTIVELY ensures the connection
// instead of snapshotting readyState. Every other controller awaits
// connectToDatabase() before touching the DB; getHealth was the one
// exception — it only read isDbConnected(). On a cold start the
// fire-and-forget connect in api/index.js is still in flight when the
// first probe lands, so health reported DEGRADED/503 on a healthy
// backend (live-verified 2026-12-07: first probe DEGRADED, warm probes
// OK, and /api/app/config — which awaits the connect — served real DB
// data, proving Atlas + env are fine). connectToDatabase() is a no-op
// when already connected, shares the in-flight attempt when connecting,
// and retries after a failed attempt, so this costs nothing on warm
// instances and is honest on cold ones. A genuinely-down DB still
// answers 503 after the bounded serverSelectionTimeoutMS attempt.
async function getHealth(req, res) {
    await connectToDatabase();
    const connected = isDbConnected();
    return res.status(connected ? 200 : 503).json({
        status: connected ? 'OK' : 'DEGRADED',
        version: '2.0.0',
        database: connected ? 'Connected (MongoDB Atlas)' : 'Disconnected / Standby',
        // 4D (W2, §6.4 item 2): additive PWA field only — body shape and
        // status behaviour otherwise unchanged. cookieAuth is true: W1's
        // cookie auth is mounted in this tree (src/routes/pwaAuthRoutes.js,
        // /api/pwa/auth; tests/4d-pwa-auth.test.js 12/12).
        pwa: { version: '4d.1', cookieAuth: true },
        timestamp: Date.now()
    });
}

// GEO / LANGUAGE (2026-12-09 user order): IP se region check karke
// app ki language auto-detect ho. Vercel edge headers se sirf
// country/region milta hai — IP address na store hota hai, na log,
// na response mein aata hai. Koi paid key nahi, koi tracking nahi.
function getGeo(req, res) {
    const h = req.headers || {};
    const clean = (v) => {
        const s = String(v || '').trim().toUpperCase();
        return /^[A-Z0-9-]{1,10}$/.test(s) ? s : null;
    };
    return res.json({
        success: true,
        country: clean(h['x-vercel-ip-country'] || h['cf-ipcountry']),
        region: clean(h['x-vercel-ip-country-region'])
    });
}

module.exports = {
    getActiveConfig,
    getAppConfig,
    getAppVersion,
    getHealth,
    getGeo
};

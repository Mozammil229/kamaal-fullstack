'use strict';
// BUGHUNTER H5 (2026-12-31): maintenance freeze + feature flags ka
// asal server gate. Pehle freeze sirf login/register/chat par tha —
// logged-in user freeze ke doran patch/payment par kharcha kar sakta
// tha, aur videoPatching/paymentUpload/referralSystem flags dead
// the (admin band kare, server phir bhi chalata tha). Ab ye helper
// aik jagah se config parhta hai (10s cache taake har request par DB
// na mare; toggle zyada se zyada 10s mein asar karta hai).
let cached = null;
let cachedAt = 0;
const CACHE_MS = 10 * 1000;

async function gateConfig() {
    const now = Date.now();
    if (cached && now - cachedAt < CACHE_MS) return cached;
    try {
        const { getActiveConfig } = require('../controllers/configController');
        cached = await getActiveConfig();
        cachedAt = now;
        return cached;
    } catch (_) {
        return cached; // DB blip: purani config, warna null = gate khula (handler khud 503 dega)
    }
}

function maintenanceBlock(conf) {
    if (conf && conf.maintenance && conf.maintenance.enabled) {
        return conf.maintenance.message || 'Kammal App is currently under system maintenance. Please try again soon.';
    }
    return null;
}
function flagOff(conf, flag) {
    return !!(conf && conf.featureFlags && conf.featureFlags[flag] === false);
}

// Express middleware: maintenance freeze (sab kharcha walay raste).
function requireNotMaintenance() {
    return async (req, res, next) => {
        const conf = await gateConfig();
        const msg = maintenanceBlock(conf);
        if (msg) return res.status(503).json({ success: false, error: msg, code: 'MAINTENANCE' });
        return next();
    };
}
// Express middleware: feature flag OFF ho to 403 (saada message).
function requireFeature(flag, label) {
    return async (req, res, next) => {
        const conf = await gateConfig();
        if (flagOff(conf, flag)) {
            return res.status(403).json({ success: false, error: `${label} abhi band hai. Thodi der baad try karein.`, code: 'FEATURE_OFF' });
        }
        return next();
    };
}
module.exports = { gateConfig, maintenanceBlock, flagOff, requireNotMaintenance, requireFeature, _resetGateCache: () => { cached = null; cachedAt = 0; } };

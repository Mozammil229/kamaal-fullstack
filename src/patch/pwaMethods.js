'use strict';

/**
 * PWA Kammal Methods — display catalog + file-size rule (2026-12-08,
 * user order: patcher secrets must not leak; every method is named
 * "Kammal Method N", iOS methods "Kammal iOS Method N").
 *
 * Internal ids stay stable (stored history / API compat); every
 * user-facing surface must show the Kammal display name only.
 *
 * 100 MB rule: free users patch files up to and including 100 MB;
 * a larger file needs a premium / Pro subscription. Credit deducts
 * on BOTH (1 per successful patch, failed free — unchanged).
 */

const FREE_FILE_LIMIT_BYTES = 100 * 1024 * 1024;
// Bari file (2026-12-09): Premium par 930 MB class streaming se
// chalti hai (frontend skeleton jugar, RAM bounded) — cap 2 GB.
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;

const PWA_METHODS = Object.freeze([
    Object.freeze({ id: 'patchZeroMethod', name: 'Kammal iOS Method 1', group: 'ios', premium: true }),
    Object.freeze({ id: 'patchWtmUnknownDuration', name: 'Kammal Method 1', group: 'standard' }),
    Object.freeze({ id: 'patchEditingEnhancerFps', name: 'Kammal Method 2', group: 'standard' }),
    Object.freeze({ id: 'patchCompressbaseRepaired', name: 'Kammal Method 3', group: 'standard' }),
    Object.freeze({ id: 'patchEnhanced', name: 'Kammal Method 4', group: 'standard', premium: true }),
    Object.freeze({ id: 'patchKrypton', name: 'Kammal Method 5', group: 'standard', premium: true }),
    Object.freeze({ id: 'patchLodTikV7', name: 'Kammal Method 6', group: 'standard', premium: true })
]);

const KNOWN_IDS = new Set(PWA_METHODS.map((m) => m.id));

// Premium-locked methods (2026-12-10 user order): lock server par hai,
// frontend sirf dikhawa nahi — DevTools/custom code se methodId badal
// kar bhi Free/Trial authorize nahi ho sakta. Frontend alias ids
// (kammal-method-4 waghera) bhi yahin map hote hain.
const PREMIUM_METHOD_IDS = new Set([
    ...PWA_METHODS.filter((m) => m.premium).map((m) => m.id),
    'kammal-method-4', 'kammal-method-5', 'kammal-method-6',
    'kammal-ios-method-1', 'method4', 'method5', 'method6', 'pro'
]);
function isPremiumMethod(id) {
    return PREMIUM_METHOD_IDS.has(String(id || '').trim());
}

// Every methodId a real client may send: internal ids + the frontend
// alias ids. Anything else is unknown and authorize-patch rejects it
// (2026-12-24) instead of silently treating it as a free method.
const KNOWN_METHOD_IDS = new Set([
    ...KNOWN_IDS,
    'kammal-method-1', 'kammal-method-2', 'kammal-method-3',
    'kammal-method-4', 'kammal-method-5', 'kammal-method-6',
    'kammal-ios-method-1',
    'method1', 'method2', 'method3', 'method4', 'method5', 'method6', 'pro'
]);
function isKnownMethod(id) {
    return KNOWN_METHOD_IDS.has(String(id || '').trim());
}

function methodDisplayName(id) {
    const found = PWA_METHODS.find((m) => m.id === id);
    return found ? found.name : 'Kammal Method';
}

/** 'ok' | 'needs-pro' | 'too-large' — exactly 100 MB is free-allowed. */
function fileSizeVerdict(sizeBytes, isPro) {
    const size = Number(sizeBytes);
    // Fail closed (2026-12-09): size na bhejna/ghalat bhejna premium
    // gate bypass nahi kar sakta — asal client hamesha size bhejta hai.
    if (!Number.isFinite(size) || size < 0) return isPro ? 'ok' : 'needs-pro';
    if (size > MAX_FILE_BYTES) return 'too-large';
    if (size > FREE_FILE_LIMIT_BYTES && !isPro) return 'needs-pro';
    return 'ok';
}

/**
 * Validate an admin patchMethods payload. Returns { value } with the
 * cleaned { disabledIds, defaultId } or { error } — never a partial.
 */
function normalizePatchMethods(input) {
    if (!input || typeof input !== 'object') {
        return { error: 'patchMethods must be an object.' };
    }
    const rawDisabled = Array.isArray(input.disabledIds) ? input.disabledIds : [];
    const disabledIds = [...new Set(rawDisabled.filter((id) => KNOWN_IDS.has(id)))];
    if (disabledIds.length >= PWA_METHODS.length) {
        return { error: 'Saare methods off nahi ho sakte — kam az kam ek ON rakho.' };
    }
    let defaultId = null;
    if (input.defaultId !== undefined && input.defaultId !== null && input.defaultId !== '') {
        if (!KNOWN_IDS.has(input.defaultId)) {
            return { error: 'defaultId is not a known Kammal Method.' };
        }
        if (disabledIds.includes(input.defaultId)) {
            return { error: 'Default method off nahi ho sakta.' };
        }
        defaultId = input.defaultId;
    }
    return { value: { disabledIds, defaultId } };
}

module.exports = {
    FREE_FILE_LIMIT_BYTES,
    MAX_FILE_BYTES,
    PWA_METHODS,
    methodDisplayName,
    isPremiumMethod,
    isKnownMethod,
    KNOWN_METHOD_IDS,
    PREMIUM_METHOD_IDS,
    fileSizeVerdict,
    normalizePatchMethods
};

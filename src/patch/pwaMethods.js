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
// Bari file cap (2026-12-25 user order): Premium/Pro max 1 GB,
// Free 100 MB waisa hi. Frontend guard bhi 1 GB (300 MB-1 GB RAM
// warning, block nahi).
const MAX_FILE_BYTES = 1 * 1024 * 1024 * 1024;

// 2026-12-24 user order: Haze-style audio method (Method 5) sab ton
// TOP + DEFAULT + FREE hai; baaki saare methods (iOS sameet) PREMIUM.
const PWA_METHODS = Object.freeze([
    Object.freeze({ id: 'patchKrypton', name: 'Kammal Method 5 · 720p', group: 'standard', quality: '720p', creditCost: 1 }),
    Object.freeze({ id: 'patchWtmUnknownDuration', name: 'Kammal Method 1 · 1080p', group: 'standard', premium: true, quality: '1080p', creditCost: 1 }),
    Object.freeze({ id: 'patchEditingEnhancerFps', name: 'Kammal Method 2 · 1080p', group: 'standard', premium: true, quality: '1080p', creditCost: 1 }),
    Object.freeze({ id: 'patchCompressbaseRepaired', name: 'Kammal Method 3 · 4K', group: 'standard', premium: true, quality: '4K', creditCost: 1 }),
    Object.freeze({ id: 'patchEnhanced', name: 'Kammal Method 4 · 4K', group: 'standard', premium: true, quality: '4K', creditCost: 1 }),
    Object.freeze({ id: 'patchLodTikV7', name: 'Kammal Method 6 · 4K', group: 'standard', premium: true, quality: '4K', creditCost: 1 }),
    // 2026-12-26 user order: Method 7 combo (mvhd sentinel + real audio
    // clone + encoder tag) — premium, Method 5 free/default waisa hi.
    Object.freeze({ id: 'patchCombo7', name: 'Kammal Method 7 · 4K+ Ultra Dolby Vision', group: 'standard', premium: true, quality: '4K+ Ultra Dolby Vision', creditCost: 2 }),
    Object.freeze({ id: 'patchZeroMethod', name: 'Kammal iOS Method 1 · 4K', group: 'ios', premium: true, quality: '4K', creditCost: 1 }),
    // 2026-12-28 user order: bina-encode audio chaal (bk19 sabit
    // 11.41 Mbps) sab se neeche Free darjay mein; Method 5 free bhi
    // waisa hi. Encode nahi hota, sirf audio-tail chaal + tag.
    Object.freeze({ id: 'patchNoEncode', name: 'Kammal Method 8 · Free Fast', group: 'standard', quality: 'Original Quality', creditCost: 1 })
]);

const KNOWN_IDS = new Set(PWA_METHODS.map((m) => m.id));

// Frontend alias ids -> internal id (single source of truth).
// 'pro' is the Android recipe id: premium, but not a toggleable PWA
// catalog method, so it canonicalizes to itself.
const METHOD_ALIASES = Object.freeze({
    'kammal-ios-method-1': 'patchZeroMethod',
    'kammal-method-1': 'patchWtmUnknownDuration',
    'method1': 'patchWtmUnknownDuration',
    'kammal-method-2': 'patchEditingEnhancerFps',
    'method2': 'patchEditingEnhancerFps',
    'kammal-method-3': 'patchCompressbaseRepaired',
    'method3': 'patchCompressbaseRepaired',
    'kammal-method-4': 'patchEnhanced',
    'method4': 'patchEnhanced',
    'kammal-method-5': 'patchKrypton',
    'method5': 'patchKrypton',
    'kammal-method-6': 'patchLodTikV7',
    'method6': 'patchLodTikV7',
    'kammal-method-7': 'patchCombo7',
    'method7': 'patchCombo7',
    'kammal-method-8': 'patchNoEncode',
    'method8': 'patchNoEncode'
});

/**
 * Trim + alias -> internal canonical id, or null when unknown.
 * Disabled/premium checks MUST run on this, never the raw string:
 * an OFF method sent as ' kammal-method-1 ' bypassed the raw-string
 * disabled check (2026-12-24 BugHunter MEDIUM).
 */
function canonicalMethodId(id) {
    const raw = String(id || '').trim();
    if (!raw) return null;
    if (KNOWN_IDS.has(raw) || raw === 'pro') return raw;
    return METHOD_ALIASES[raw] || null;
}

// Premium-locked methods (2026-12-10 user order): lock server par hai,
// frontend sirf dikhawa nahi — DevTools/custom code se methodId badal
// kar bhi Free/Trial authorize nahi ho sakta.
const PREMIUM_INTERNAL_IDS = new Set(PWA_METHODS.filter((m) => m.premium).map((m) => m.id));
const PREMIUM_METHOD_IDS = new Set([
    ...PREMIUM_INTERNAL_IDS,
    ...Object.keys(METHOD_ALIASES).filter((a) => PREMIUM_INTERNAL_IDS.has(METHOD_ALIASES[a])),
    'pro'
]);
function isPremiumMethod(id) {
    const canonical = canonicalMethodId(id);
    return canonical === 'pro' || PREMIUM_INTERNAL_IDS.has(canonical);
}

// Every methodId a real client may send: internal ids + the frontend
// alias ids. Anything else is unknown and authorize-patch rejects it
// (2026-12-24) instead of silently treating it as a free method.
const KNOWN_METHOD_IDS = new Set([...KNOWN_IDS, ...Object.keys(METHOD_ALIASES), 'pro']);
function isKnownMethod(id) {
    return canonicalMethodId(id) !== null;
}

// Quality darjay (2026-12-28 user order): 720p -> 1080p -> 4K ->
// 4K+ Ultra Dolby Vision (sab se upar, Premium, 2 credits, Trial se
// nahi — premium gate upar wala hi hai). Baqi sab 1 credit.
function methodCreditCost(id) {
    const found = PWA_METHODS.find((m) => m.id === canonicalMethodId(id));
    return found && Number(found.creditCost) > 0 ? Number(found.creditCost) : 1;
}
function methodQuality(id) {
    const found = PWA_METHODS.find((m) => m.id === canonicalMethodId(id));
    return found ? (found.quality || '') : '';
}

function methodDisplayName(id) {
    const found = PWA_METHODS.find((m) => m.id === canonicalMethodId(id));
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
    methodCreditCost,
    methodQuality,
    canonicalMethodId,
    isPremiumMethod,
    isKnownMethod,
    KNOWN_METHOD_IDS,
    PREMIUM_METHOD_IDS,
    fileSizeVerdict,
    normalizePatchMethods
};

'use strict';
/**
 * 2026-12-08: PWA Kammal Methods catalog, 100 MB file rule, admin
 * method-control validation. Pure module — no DB needed.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
    FREE_FILE_LIMIT_BYTES,
    MAX_FILE_BYTES,
    PWA_METHODS,
    methodDisplayName,
    canonicalMethodId,
    isPremiumMethod,
    isKnownMethod,
    fileSizeVerdict,
    normalizePatchMethods,
    methodCreditCost,
    methodQuality
} = require('../src/patch/pwaMethods');

const MB = 1024 * 1024;

test('every method display name is Kammal Method N / Kammal iOS Method N', () => {
    for (const m of PWA_METHODS) {
        assert.match(m.name, /^Kammal (iOS )?Method \d+ · /);
    }
    assert.equal(methodDisplayName('patchKrypton'), 'Kammal Method 5 · Fast 720p');
    // Legacy iOS id naye 4K darjay par map hota hai (2026-12-29).
    assert.equal(methodDisplayName('patchZeroMethod'), 'Kammal Method 4 · 4K 60fps');
    assert.equal(methodDisplayName('unknown'), 'Kammal Method');
});

test('100 MB rule: exactly 100 MB free-allowed, larger needs Pro', () => {
    assert.equal(fileSizeVerdict(50 * MB, false), 'ok');
    assert.equal(fileSizeVerdict(FREE_FILE_LIMIT_BYTES, false), 'ok');
    assert.equal(fileSizeVerdict(FREE_FILE_LIMIT_BYTES + 1, false), 'needs-pro');
    assert.equal(fileSizeVerdict(120 * MB, true), 'ok');
    assert.equal(fileSizeVerdict(MAX_FILE_BYTES, true), 'ok');
    assert.equal(fileSizeVerdict(MAX_FILE_BYTES + 1, true), 'too-large');
    assert.equal(fileSizeVerdict(undefined, false), 'needs-pro'); // fail closed 2026-12-09
});

test('canonicalMethodId trims and maps every alias to its internal id', () => {
    assert.equal(canonicalMethodId('patchKrypton'), 'patchKrypton');
    // Legacy ids (2026-12-29): catalog se bahar, naye darjay par map.
    assert.equal(canonicalMethodId(' kammal-method-1 '), 'patchEditingEnhancerFps');
    assert.equal(canonicalMethodId('method1'), 'patchEditingEnhancerFps');
    assert.equal(canonicalMethodId('patchWtmUnknownDuration'), 'patchEditingEnhancerFps');
    assert.equal(canonicalMethodId(' kammal-ios-method-1'), 'patchEnhanced');
    assert.equal(canonicalMethodId('patchZeroMethod'), 'patchEnhanced');
    assert.equal(canonicalMethodId('method6 '), 'patchEnhanced');
    assert.equal(canonicalMethodId('patchLodTikV7'), 'patchEnhanced');
    assert.equal(canonicalMethodId('kammal-method-8'), 'patchKrypton');
    assert.equal(canonicalMethodId('patchNoEncode'), 'patchKrypton');
    assert.equal(canonicalMethodId('pro'), 'pro');
    assert.equal(canonicalMethodId('madeUpMethod'), null);
    assert.equal(canonicalMethodId(''), null);
    assert.equal(canonicalMethodId(undefined), null);
    // Premium/known/display all resolve through the canonical id.
    assert.equal(isPremiumMethod(' kammal-method-5 '), false); // top/default free (2026-12-24)
    assert.equal(isPremiumMethod('method1'), true);
    // Method 7 combo (2026-12-26): premium, alias + display resolve.
    assert.equal(canonicalMethodId('kammal-method-7'), 'patchCombo7');
    assert.equal(canonicalMethodId('method7'), 'patchCombo7');
    assert.equal(isPremiumMethod('kammal-method-7'), true);
    assert.equal(isKnownMethod('method7'), true);
    assert.equal(methodDisplayName('kammal-method-7'), 'Kammal Method 7 · Premium');
    assert.equal(isKnownMethod(' method3 '), true);
    assert.equal(isKnownMethod('nope'), false);
    assert.equal(methodDisplayName('kammal-method-5'), 'Kammal Method 5 · Fast 720p');
});

test('admin method control validation', () => {
    assert.deepEqual(
        // Legacy disabled/default canonical darjay par ajate hain.
        normalizePatchMethods({ disabledIds: ['patchKrypton', 'bogus', 'patchLodTikV7'], defaultId: 'patchWtmUnknownDuration' }).value,
        { disabledIds: ['patchKrypton', 'patchEnhanced'], defaultId: 'patchEditingEnhancerFps' }
    );
    assert.ok(normalizePatchMethods({ disabledIds: PWA_METHODS.map((m) => m.id) }).error);
    assert.ok(normalizePatchMethods({ disabledIds: ['patchKrypton'], defaultId: 'patchKrypton' }).error);
    assert.ok(normalizePatchMethods({ defaultId: 'bogus' }).error);
    assert.ok(normalizePatchMethods(null).error);
    assert.deepEqual(normalizePatchMethods({}).value, { disabledIds: [], defaultId: null });
});

test('5 quality darjay (2026-12-29): Fast 720p FREE 1, 1080p 2, 2K 3, 4K 5, Premium 6', () => {
    assert.equal(PWA_METHODS.length, 5, 'catalog mein sirf 5 darjay');
    assert.deepEqual(PWA_METHODS.map((m) => [m.id, m.quality, m.creditCost, !!m.premium]), [
        ['patchKrypton', 'Fast 720p', 1, false],
        ['patchEditingEnhancerFps', '1080p 60fps', 2, true],
        ['patchCompressbaseRepaired', '2K 60fps', 3, true],
        ['patchEnhanced', '4K 60fps', 5, true],
        ['patchCombo7', 'Premium', 6, true]
    ]);
    assert.equal(methodQuality('kammal-method-5'), 'Fast 720p');
    assert.equal(methodQuality('kammal-method-2'), '1080p 60fps');
    assert.equal(methodQuality('kammal-method-3'), '2K 60fps');
    assert.equal(methodQuality('kammal-method-4'), '4K 60fps');
    assert.equal(methodQuality('kammal-method-7'), 'Premium');
    assert.equal(methodCreditCost('kammal-method-5'), 1);
    assert.equal(methodCreditCost('kammal-method-2'), 2);
    assert.equal(methodCreditCost('kammal-method-3'), 3);
    assert.equal(methodCreditCost('kammal-method-4'), 5);
    assert.equal(methodCreditCost('kammal-method-7'), 6);
    assert.equal(methodCreditCost(' patchCombo7 '), 6);
    // Legacy map credits bhi naye darjay ke.
    assert.equal(methodCreditCost('kammal-method-1'), 2);
    assert.equal(methodCreditCost('kammal-method-6'), 5);
    assert.equal(methodCreditCost('kammal-ios-method-1'), 5);
    assert.equal(methodCreditCost('kammal-method-8'), 1);
    // Android 'pro' recipe pehle jaisa; unknown ka cost authorize par
    // reject hota hai, yahan sirf safe default 1 hai.
    assert.equal(methodCreditCost('pro'), 1);
    assert.equal(methodCreditCost('unknown'), 1);
    assert.equal(isPremiumMethod('kammal-method-7'), true);
    assert.equal(isPremiumMethod('kammal-method-5'), false);
    assert.equal(isPremiumMethod('kammal-method-8'), false, 'legacy Method 8 ab Fast free darja hai');
});

test('legacy Method 8 ab Fast 720p free darja hai, catalog mein alag nahi', () => {
    assert.equal(canonicalMethodId('kammal-method-8'), 'patchKrypton');
    assert.equal(canonicalMethodId('method8'), 'patchKrypton');
    assert.equal(isPremiumMethod('kammal-method-8'), false);
    assert.equal(methodCreditCost('kammal-method-8'), 1);
    assert.ok(!PWA_METHODS.some((m) => m.id === 'patchNoEncode'));
    assert.equal(PWA_METHODS[0].id, 'patchKrypton', 'Fast 720p free pehla darja');
});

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
    assert.equal(methodDisplayName('patchKrypton'), 'Kammal Method 5 · 720p');
    assert.equal(methodDisplayName('patchZeroMethod'), 'Kammal iOS Method 1 · 4K');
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
    assert.equal(canonicalMethodId(' kammal-method-1 '), 'patchWtmUnknownDuration');
    assert.equal(canonicalMethodId('method1'), 'patchWtmUnknownDuration');
    assert.equal(canonicalMethodId(' kammal-ios-method-1'), 'patchZeroMethod');
    assert.equal(canonicalMethodId('method6 '), 'patchLodTikV7');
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
    assert.equal(methodDisplayName('kammal-method-7'), 'Kammal Method 7 · 4K+ Ultra Dolby Vision');
    assert.equal(isKnownMethod(' method3 '), true);
    assert.equal(isKnownMethod('nope'), false);
    assert.equal(methodDisplayName('kammal-method-5'), 'Kammal Method 5 · 720p');
});

test('admin method control validation', () => {
    assert.deepEqual(
        normalizePatchMethods({ disabledIds: ['patchKrypton', 'bogus'], defaultId: 'patchWtmUnknownDuration' }).value,
        { disabledIds: ['patchKrypton'], defaultId: 'patchWtmUnknownDuration' }
    );
    assert.ok(normalizePatchMethods({ disabledIds: PWA_METHODS.map((m) => m.id) }).error);
    assert.ok(normalizePatchMethods({ disabledIds: ['patchKrypton'], defaultId: 'patchKrypton' }).error);
    assert.ok(normalizePatchMethods({ defaultId: 'bogus' }).error);
    assert.ok(normalizePatchMethods(null).error);
    assert.deepEqual(normalizePatchMethods({}).value, { disabledIds: [], defaultId: null });
});

test('quality darjay: 720p -> 1080p -> 4K -> 4K+ Ultra (2 credits, premium)', () => {
    assert.equal(methodQuality('kammal-method-5'), '720p');
    assert.equal(methodQuality('kammal-method-1'), '1080p');
    assert.equal(methodQuality('kammal-method-2'), '1080p');
    assert.equal(methodQuality('kammal-method-3'), '4K');
    assert.equal(methodQuality('kammal-method-4'), '4K');
    assert.equal(methodQuality('kammal-method-6'), '4K');
    assert.equal(methodQuality('kammal-ios-method-1'), '4K');
    assert.equal(methodQuality('kammal-method-7'), '4K+ Ultra Dolby Vision');
    assert.equal(methodCreditCost('kammal-method-7'), 2);
    assert.equal(methodCreditCost(' patchCombo7 '), 2);
    for (const id of ['kammal-method-5','kammal-method-1','kammal-method-2','kammal-method-3','kammal-method-4','kammal-method-6','kammal-ios-method-1','pro','unknown','']) {
        assert.equal(methodCreditCost(id), 1, id);
    }
    assert.equal(isPremiumMethod('kammal-method-7'), true);
});

test('Method 8 Free Fast (bina encode): sab se neeche, free, 1 credit', () => {
    assert.equal(canonicalMethodId('kammal-method-8'), 'patchNoEncode');
    assert.equal(canonicalMethodId('method8'), 'patchNoEncode');
    assert.equal(isPremiumMethod('kammal-method-8'), false);
    assert.equal(methodCreditCost('kammal-method-8'), 1);
    assert.equal(PWA_METHODS[PWA_METHODS.length - 1].id, 'patchNoEncode');
    assert.equal(PWA_METHODS[0].id, 'patchKrypton', 'Method 5 free top/default waisa hi');
});

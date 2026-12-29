'use strict';
/** 2026-12-10 user order: Free != Trial, lock wali cheezein sirf
 * Premium members ko, server par enforce — DevTools/custom code se
 * methodId badal kar bhi Premium method na khule. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isPremiumMethod, fileSizeVerdict } = require('../src/patch/pwaMethods');
const { effectivePremium, premiumLabel } = require('../src/services/premiumService');
const { mapPlanToEnum } = require('../src/services/planService');

const MB = 1024 * 1024;

test('premium methods locked: internal + frontend alias ids', () => {
    for (const id of ['patchEnhanced','patchLodTikV7','patchZeroMethod','patchWtmUnknownDuration',
        'patchEditingEnhancerFps','patchCompressbaseRepaired',
        'kammal-method-1','kammal-method-2','kammal-method-3',
        'kammal-method-4','kammal-method-6','kammal-ios-method-1','pro']) {
        assert.equal(isPremiumMethod(id), true, id);
    }
    // 2026-12-29: sirf Fast 720p (Method 5) free hai; legacy Method 8
    // usi darjay par map hai, baqi legacy ids premium darjon par.
    for (const id of ['smart-auto','kammal-method-5','patchKrypton','method5',
        'kammal-method-8','patchNoEncode','',undefined,null]) {
        assert.equal(isPremiumMethod(id), false, String(id));
    }
});

test('free vs trial farq: dono premium nahi, label alag', () => {
    const free = { proPlan: 'none', isPro: false };
    const trial = { proPlan: 'trial', isPro: true }; // flag jo bhi ho
    assert.equal(effectivePremium(free), false);
    assert.equal(effectivePremium(trial), false);
    assert.equal(premiumLabel(free), 'Free');
    assert.equal(premiumLabel(trial), 'Trial');
    assert.equal(mapPlanToEnum('free'), 'none');
    assert.equal(mapPlanToEnum(''), 'none');
    assert.equal(mapPlanToEnum('trial'), 'trial');
});

test('bari file: free aur trial dono rok, premium ok', () => {
    assert.equal(fileSizeVerdict(101 * MB, effectivePremium({ proPlan: 'none' })), 'needs-pro');
    assert.equal(fileSizeVerdict(101 * MB, effectivePremium({ proPlan: 'trial', isPro: true })), 'needs-pro');
    assert.equal(fileSizeVerdict(101 * MB, effectivePremium({ proPlan: 'monthly' })), 'ok');
    assert.equal(fileSizeVerdict(100 * MB, false), 'ok');
});

'use strict';
/**
 * 2026-12-09 security fix — Trial = Premium NAHI.
 * User report: admin ne user ko trial par kiya, PWA trial dikha raha
 * tha, lekin 930 MB video patch ho gayi; premium kaam credits/status
 * dekh kar ho rahe thay. Root cause: proPlan='trial' ke saath
 * isPro=true reh jata tha aur har gate sirf isPro dekhta tha.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { effectivePremium, premiumLabel } = require('../src/services/premiumService');
const { fileSizeVerdict } = require('../src/patch/pwaMethods');

const MB = 1024 * 1024;

test('trial user premium nahi — isPro=true ho tab bhi nahi', () => {
    assert.equal(effectivePremium({ isPro: true, proPlan: 'trial', credits: 9999 }), false);
    assert.equal(effectivePremium({ isPro: false, proPlan: 'trial', credits: 9999 }), false);
    assert.equal(premiumLabel({ isPro: true, proPlan: 'trial' }), 'Trial');
});

test('credits honay se premium haq nahi milta', () => {
    assert.equal(effectivePremium({ isPro: false, proPlan: 'none', credits: 100000 }), false);
    assert.equal(effectivePremium({ isPro: false, proPlan: 'trial', credits: 100000 }), false);
});

test('paid subscription premium hai; expiry guzar jaye to nahi', () => {
    assert.equal(effectivePremium({ isPro: true, proPlan: 'monthly' }), true);
    assert.equal(effectivePremium({ isPro: false, proPlan: 'yearly' }), true);
    assert.equal(effectivePremium({ isPro: true, proPlan: 'lifetime', planExpiryDate: new Date(Date.now() - 1000) }), true);
    assert.equal(effectivePremium({ isPro: true, proPlan: 'monthly', planExpiryDate: new Date(Date.now() - 1000) }), false);
    assert.equal(effectivePremium({ isPro: true, proPlan: 'none' }), true); // explicit admin grant
    assert.equal(effectivePremium(null), false);
});

test('bari file verdict: trial 930MB needs-pro, premium ok, free 50MB ok', () => {
    const trial = effectivePremium({ isPro: true, proPlan: 'trial', credits: 5000 });
    assert.equal(fileSizeVerdict(930 * MB, trial), 'needs-pro');
    const premium = effectivePremium({ isPro: true, proPlan: 'monthly' });
    assert.equal(fileSizeVerdict(930 * MB, premium), 'ok');
    assert.equal(fileSizeVerdict(50 * MB, false), 'ok');
    assert.equal(fileSizeVerdict(100 * MB, false), 'ok');
    assert.equal(fileSizeVerdict(100 * MB + 1, false), 'needs-pro');
});

test('size na bhejna premium gate bypass nahi karta (fail closed)', () => {
    assert.equal(fileSizeVerdict(undefined, false), 'needs-pro');
    assert.equal(fileSizeVerdict('bogus', false), 'needs-pro');
    assert.equal(fileSizeVerdict(-5, false), 'needs-pro');
    assert.equal(fileSizeVerdict(undefined, true), 'ok');
});

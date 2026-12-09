'use strict';
/**
 * 2026-12-09 expiry fix — paid grant par purani expiry date saaf
 * nahi hoti thi: expired user dobara Premium khareede/grant mile to
 * planExpiryDate purani guzri date par rehta aur effectivePremium
 * band kar deta; monthly plan par expiry set hi nahi hoti thi,
 * hamesha chalta rehta. planGrantFields ek hi sach hai — admin
 * updateUser, payment approve aur voucher teeno yahin se guzarte
 * hain: monthly = ab se 30 din, yearly = 365 din, lifetime =
 * expiry null, trial/none = premium band.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { effectivePremium, planGrantFields } = require('../src/services/premiumService');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

test('expired user ko monthly grant mile to premium mile, expiry aage jaye', () => {
    const expired = {
        isPro: true,
        proPlan: 'monthly',
        planExpiryDate: new Date(NOW - 5 * DAY),
        credits: 500
    };
    assert.equal(effectivePremium(expired, NOW), false); // pehle band tha
    const granted = { ...expired, ...planGrantFields('monthly', NOW) };
    assert.equal(effectivePremium(granted, NOW), true);
    assert.ok(granted.planExpiryDate.getTime() > NOW);
});

test('monthly grant par expiry ~30 din, yearly par ~365 din', () => {
    const monthly = planGrantFields('monthly', NOW);
    assert.equal(monthly.isPro, true);
    assert.equal(monthly.proPlan, 'monthly');
    assert.equal(monthly.planExpiryDate.getTime() - NOW, 30 * DAY);
    assert.equal(effectivePremium(monthly, NOW + 29 * DAY), true);
    assert.equal(effectivePremium(monthly, NOW + 31 * DAY), false);

    const yearly = planGrantFields('yearly', NOW);
    assert.equal(yearly.planExpiryDate.getTime() - NOW, 365 * DAY);
    assert.equal(effectivePremium(yearly, NOW + 364 * DAY), true);
    assert.equal(effectivePremium(yearly, NOW + 366 * DAY), false);
});

test('lifetime grant par expiry null, hamesha premium', () => {
    const lifetime = planGrantFields('lifetime', NOW);
    assert.equal(lifetime.isPro, true);
    assert.equal(lifetime.planExpiryDate, null);
    assert.equal(lifetime.planExpiry, 'Lifetime');
    assert.equal(effectivePremium(lifetime, NOW + 10 * 365 * DAY), true);
});

test('trial/none grant par premium nahi, purani expiry saaf', () => {
    for (const plan of ['trial', 'none']) {
        const fields = planGrantFields(plan, NOW);
        assert.equal(fields.isPro, false);
        assert.equal(fields.planExpiryDate, null);
        assert.equal(fields.planExpiry, '');
        assert.equal(effectivePremium({ ...fields, credits: 99999 }, NOW), false);
    }
});

'use strict';
// REWARDS (2026-12-24): pure-logic + route-wiring tests (DB nahi chahiye).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const rewards = require('../src/services/rewardsService');

test('pickPrize weighted boundaries', () => {
    const prizes = [
        { credits: 0, weight: 40, label: 'none' },
        { credits: 5, weight: 60, label: 'five' },
    ];
    assert.strictEqual(rewards.pickPrize(prizes, () => 0).credits, 0);
    assert.strictEqual(rewards.pickPrize(prizes, () => 0.39).credits, 0);
    assert.strictEqual(rewards.pickPrize(prizes, () => 0.41).credits, 5);
    assert.strictEqual(rewards.pickPrize(prizes, () => 0.999).credits, 5);
    assert.strictEqual(rewards.pickPrize([], () => 0.5).credits, 0);
});

test('computeStreak lagatar din', () => {
    const today = '2026-12-24';
    assert.strictEqual(rewards.computeStreak([], today), 0);
    assert.strictEqual(rewards.computeStreak(['2026-12-24'], today), 1);
    assert.strictEqual(rewards.computeStreak(
        ['2026-12-24', '2026-12-23', '2026-12-22'], today), 3);
    assert.strictEqual(rewards.computeStreak(
        ['2026-12-23', '2026-12-22'], today), 2);
    assert.strictEqual(rewards.computeStreak(
        ['2026-12-24', '2026-12-22'], today), 1);
    assert.strictEqual(rewards.prevDateKey('2026-01-01'), '2025-12-31');
});

test('normalizeConfig defaults + clamps', () => {
    const cfg = rewards.normalizeConfig(null);
    assert.strictEqual(cfg.enabled, true);
    assert.strictEqual(cfg.spinsPerDay, 1);
    assert.strictEqual(cfg.checkinRewards.length, 7);
    assert.ok(cfg.tasks.length >= 1 && cfg.offers.length >= 1);
    const clamped = rewards.normalizeConfig({ spinsPerDay: 99, dailyCap: 9999, checkinRewards: [1] });
    assert.strictEqual(clamped.spinsPerDay, 10);
    assert.strictEqual(clamped.dailyCap, 100);
    assert.strictEqual(clamped.checkinRewards.length, 7);
});

test('routes wired: user JWT + admin auth wall ke peeche', () => {
    const credit = fs.readFileSync(path.join(__dirname, '../src/routes/creditRoutes.js'), 'utf8');
    for (const route of ['/rewards/overview', '/rewards/history', '/rewards/spin', '/rewards/checkin', '/rewards/tasks/:id/claim']) {
        assert.ok(credit.includes(route), `missing ${route}`);
    }
    assert.ok(/rewards\/spin', authenticateUser/.test(credit));
    const admin = fs.readFileSync(path.join(__dirname, '../src/routes/adminRoutes.js'), 'utf8');
    const wall = admin.indexOf('router.use(requireAdminAuth)');
    assert.ok(wall !== -1 && admin.indexOf("router.get('/rewards'") > wall);
    assert.ok(admin.indexOf("router.post('/rewards/update'") > wall);
});

test('claim unique index double-claim guard', () => {
    const model = fs.readFileSync(path.join(__dirname, '../src/models/RewardClaim.js'), 'utf8');
    assert.ok(model.includes('unique: true'));
    assert.ok(model.includes('username: 1, type: 1, taskId: 1, dateKey: 1'));
});

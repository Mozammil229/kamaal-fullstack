// R1/R2 (2026-12-05) — referral economy + credit transfer suite.
// Real Express app + real Mongoose against mongodb-memory-server (same
// pattern as stage-b-idor.test.js).
//
// R1: split admin-configurable rewards (new user +5 promo, referrer +5
// promo by default), GET /api/referral/me analytics, register applies
// ?ref= attribution, one reward per referred user ever, self-referral
// blocked, invalid code = no reward but registration succeeds, daily cap.
// R2: POST /api/credits/transfer — purchased balance only (promo never
// moves), per-tx + daily caps, atomic ledger rows both sides, promo-first
// spend on patch deducts, hold/commit semantics untouched.
//
// Run: `node --test tests/referral-transfer.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'test-jwt-secret-referral-transfer';
process.env.ADMIN_JWT_SECRET = 'test-admin-secret-referral-transfer';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const realFetch = globalThis.fetch;

describe('R1 referral + R2 transfer', () => {
    let mongod, server, base, User, Transaction, Referral, AppConfig;
    let tokenA, codeA;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        require('../src/config/env').MONGODB_URI = mongod.getUri();
        require('../src/config/env').ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;
        const app = require('../src/app');
        User = require('../src/models/User');
        Transaction = require('../src/models/Transaction');
        Referral = require('../src/models/Referral');
        AppConfig = require('../src/models/AppConfig');
        await require('../src/config/db').connectToDatabase();
        await User.collection.createIndex({ username: 1 }, { unique: true });
        await Referral.collection.createIndex({ referredKamalId: 1 }, { unique: true });
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;

        const regA = await call('POST', '/api/auth/register', null, { username: 'ref_a', password: 'password123', email: 'a@ref.example.com' });
        assert.equal(regA.status, 200, JSON.stringify(regA.json));
        tokenA = regA.json.token;
        codeA = regA.json.user.referralCode;
        assert.match(codeA, /^KML-[0-9A-F]{6}$/);
        // Signup credits are purchased/transferable (promo = 0).
        assert.equal(regA.json.user.credits, 2);
    });

    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function call(method, path, token, body) {
        const resp = await realFetch(`${base}${path}`, {
            method,
            headers: {
                'content-type': 'application/json',
                ...(token ? { authorization: `Bearer ${token}` } : {})
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: resp.status, json: await resp.json().catch(() => ({})) };
    }

    async function balances(username) {
        const u = await User.findOne({ username }).select('credits promoCredits').lean();
        return { credits: u.credits, promo: u.promoCredits || 0, transferable: u.credits - (u.promoCredits || 0) };
    }

    // ------------------------------------------------------------- R1 ---

    it('R1: register with ref grants +5 promo to new user, +5 promo to referrer', async () => {
        const regB = await call('POST', '/api/auth/register', null, {
            username: 'ref_b', password: 'password123', email: 'b@ref.example.com', ref: codeA
        });
        assert.equal(regB.status, 200, JSON.stringify(regB.json));
        assert.equal(regB.json.referralApplied, true);
        const b = await balances('ref_b');
        assert.equal(b.credits, 7); // 2 signup + 5 referral bonus
        assert.equal(b.promo, 5);
        assert.equal(b.transferable, 2);
        const a = await balances('ref_a');
        assert.equal(a.credits, 7); // 2 signup + 5 referrer reward
        assert.equal(a.promo, 5);
        // Ledger rows on both sides.
        const txA = await Transaction.find({ username: 'ref_a', type: 'referral_bonus' }).lean();
        const txB = await Transaction.find({ username: 'ref_b', type: 'referral_bonus' }).lean();
        assert.equal(txA.length, 1);
        assert.equal(txA[0].creditsChange, 5);
        assert.equal(txB.length, 1);
        assert.equal(txB[0].creditsChange, 5);
    });

    it('R1: one reward per referred user ever (second apply -> 409, no double grant)', async () => {
        const regB2token = (await call('POST', '/api/auth/login', null, { username: 'ref_b', password: 'password123' })).json.token;
        const again = await call('POST', '/api/referral/apply', regB2token, { code: codeA });
        assert.equal(again.status, 409, JSON.stringify(again.json));
        const b = await balances('ref_b');
        assert.equal(b.credits, 7);
    });

    it('R1: self-referral blocked', async () => {
        const self = await call('POST', '/api/referral/apply', tokenA, { code: codeA });
        assert.equal(self.status, 400, JSON.stringify(self.json));
    });

    it('R1: invalid code -> registration still succeeds, no reward', async () => {
        const regC = await call('POST', '/api/auth/register', null, {
            username: 'ref_c', password: 'password123', email: 'c@ref.example.com', referralCode: 'KML-XXXXXX'
        });
        assert.equal(regC.status, 200, JSON.stringify(regC.json));
        assert.equal(regC.json.referralApplied, false);
        const c = await balances('ref_c');
        assert.equal(c.credits, 2);
        assert.equal(c.promo, 0);
    });

    it('R1: GET /api/referral/me returns code, link, stats, history', async () => {
        const me = await call('GET', '/api/referral/me', tokenA);
        assert.equal(me.status, 200, JSON.stringify(me.json));
        assert.equal(me.json.code, codeA);
        assert.equal(me.json.link, `https://kamaal-patcher-antigravity.vercel.app/?ref=${codeA}`);
        assert.equal(me.json.referredCount, 1);
        assert.equal(me.json.successfulReferrals, 1);
        assert.equal(me.json.creditsEarned, 5);
        assert.equal(me.json.pendingRewards, 0);
        assert.equal(me.json.newUserBonus, 5);
        assert.equal(me.json.referrerReward, 5);
        assert.equal(me.json.history.length, 1);
        assert.equal(me.json.history[0].referredUsername, 'ref_b');
        assert.equal(me.json.history[0].credits, 5);
    });

    it('R1: GET /api/referral/me requires auth', async () => {
        const me = await call('GET', '/api/referral/me', null);
        assert.equal(me.status, 401);
    });

    it('R1: admin-configurable rates + multiplier apply to new grants', async () => {
        await AppConfig.findOneAndUpdate(
            { key: 'global_config' },
            { $set: { referralNewUserBonus: 3, referralReferrerReward: 5, referralMultiplier: 2 } },
            { upsert: true }
        );
        const regD = await call('POST', '/api/auth/register', null, {
            username: 'ref_d', password: 'password123', email: 'd@ref.example.com', ref: codeA
        });
        assert.equal(regD.json.referralApplied, true);
        const d = await balances('ref_d');
        assert.equal(d.promo, 3);
        const a = await balances('ref_a');
        assert.equal(a.promo, 5 + 10); // floor(5 * 2) = 10
        // Restore defaults for later tests.
        await AppConfig.findOneAndUpdate(
            { key: 'global_config' },
            { $set: { referralNewUserBonus: 5, referralReferrerReward: 5, referralMultiplier: 1 } }
        );
    });

    it('R1: daily cap per referrer blocks further rewards (registration still succeeds)', async () => {
        await AppConfig.findOneAndUpdate(
            { key: 'global_config' },
            { $set: { referralMaxPerDayPerReferrer: 2 } }
        );
        // ref_a already has 2 rewarded referrals today (ref_b, ref_d).
        const regE = await call('POST', '/api/auth/register', null, {
            username: 'ref_e', password: 'password123', email: 'e@ref.example.com', ref: codeA
        });
        assert.equal(regE.status, 200);
        assert.equal(regE.json.referralApplied, false);
        const e = await balances('ref_e');
        assert.equal(e.promo, 0);
        await AppConfig.findOneAndUpdate(
            { key: 'global_config' },
            { $set: { referralMaxPerDayPerReferrer: 20 } }
        );
    });

    it('R1: resolve code -> username only', async () => {
        const r = await call('GET', `/api/referral/resolve?code=${codeA}`, tokenA);
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.equal(r.json.username, 'ref_a');
        const bad = await call('GET', '/api/referral/resolve?code=KML-ZZZZZZ', tokenA);
        assert.equal(bad.status, 404);
    });

    // ------------------------------------------------------------- R2 ---

    it('R2: transfer moves purchased credits, ledger rows both sides', async () => {
        // ref_a: credits 17 (2 signup + 5 + 10 promo), promo 15 -> transferable 2.
        // Give ref_a purchased credits first.
        await User.updateOne({ username: 'ref_a' }, { $inc: { credits: 10 } });
        const before = await balances('ref_a');
        assert.equal(before.transferable, 12);
        const t = await call('POST', '/api/credits/transfer', tokenA, { toUsername: 'ref_b', amount: 5 });
        assert.equal(t.status, 200, JSON.stringify(t.json));
        assert.equal(t.json.sent, 5);
        const a = await balances('ref_a');
        const b = await balances('ref_b');
        assert.equal(a.credits, before.credits - 5);
        assert.equal(a.promo, before.promo); // promo subset untouched by transfer
        assert.equal(b.credits, 12); // 7 + 5
        assert.equal(b.promo, 5); // received credits are purchased/transferable
        const out = await Transaction.find({ username: 'ref_a', type: 'transfer_out' }).lean();
        const inn = await Transaction.find({ username: 'ref_b', type: 'transfer_in' }).lean();
        assert.equal(out.length, 1);
        assert.equal(out[0].creditsChange, -5);
        assert.equal(inn.length, 1);
        assert.equal(inn[0].creditsChange, 5);
    });

    it('R2: promo credits cannot be transferred (402 beyond transferable)', async () => {
        // ref_b: credits 12, promo 5 -> transferable 7. Try 8.
        const tokenB = (await call('POST', '/api/auth/login', null, { username: 'ref_b', password: 'password123' })).json.token;
        const t = await call('POST', '/api/credits/transfer', tokenB, { toUsername: 'ref_a', amount: 8 });
        assert.equal(t.status, 402, JSON.stringify(t.json));
        assert.equal(t.json.transferableCredits, 7);
    });

    it('R2: self-transfer 400, unknown receiver 404, bad amount 400', async () => {
        const self = await call('POST', '/api/credits/transfer', tokenA, { toUsername: 'ref_a', amount: 1 });
        assert.equal(self.status, 400);
        const ghost = await call('POST', '/api/credits/transfer', tokenA, { toUsername: 'no_such_user_xyz', amount: 1 });
        assert.equal(ghost.status, 404);
        const zero = await call('POST', '/api/credits/transfer', tokenA, { toUsername: 'ref_b', amount: 0 });
        assert.equal(zero.status, 400);
        const frac = await call('POST', '/api/credits/transfer', tokenA, { toUsername: 'ref_b', amount: 1.5 });
        assert.equal(frac.status, 400);
    });

    it('R2: per-transaction cap enforced (admin-configurable)', async () => {
        await AppConfig.findOneAndUpdate({ key: 'global_config' }, { $set: { transferMaxPerTx: 3 } });
        const t = await call('POST', '/api/credits/transfer', tokenA, { toUsername: 'ref_b', amount: 4 });
        assert.equal(t.status, 400, JSON.stringify(t.json));
        await AppConfig.findOneAndUpdate({ key: 'global_config' }, { $set: { transferMaxPerTx: 50 } });
    });

    it('R2: daily cap enforced (admin-configurable)', async () => {
        // ref_a already sent 5 today. Cap at 6 -> sending 2 more must fail.
        await AppConfig.findOneAndUpdate({ key: 'global_config' }, { $set: { transferDailyCap: 6 } });
        const t = await call('POST', '/api/credits/transfer', tokenA, { toUsername: 'ref_b', amount: 2 });
        assert.equal(t.status, 429, JSON.stringify(t.json));
        await AppConfig.findOneAndUpdate({ key: 'global_config' }, { $set: { transferDailyCap: 100 } });
    });

    it('R2: promo-first spend — patch deduct shrinks promo before purchased', async () => {
        // ref_b: credits 12, promo 5. Deduct 1 -> promo 4, credits 11.
        const tokenB = (await call('POST', '/api/auth/login', null, { username: 'ref_b', password: 'password123' })).json.token;
        const d = await call('POST', '/api/deduct', tokenB, { amount: 1, reason: 'video patch' });
        assert.equal(d.status, 200, JSON.stringify(d.json));
        const b = await balances('ref_b');
        assert.equal(b.credits, 11);
        assert.equal(b.promo, 4);
    });

    it('R2: GET /api/credits exposes promo + transferable split', async () => {
        const c = await call('GET', '/api/credits', tokenA);
        assert.equal(c.status, 200, JSON.stringify(c.json));
        const a = await balances('ref_a');
        assert.equal(c.json.promoCredits, a.promo);
        assert.equal(c.json.transferableCredits, a.transferable);
    });

    it('R2: transfer requires auth', async () => {
        const t = await call('POST', '/api/credits/transfer', null, { toUsername: 'ref_b', amount: 1 });
        assert.equal(t.status, 401);
    });
});

// GOLDEN-100 Phase G1 (2026-12-05) — security hardening batch.
// Real Express app + real Mongoose against mongodb-memory-server (same
// pattern as referral-transfer.test.js).
//
// #39 timing oracle: missing-user logins run a dummy bcrypt compare so
//     response time does not reveal account existence (legacy login +
//     PWA cookie login; web login covered by unit shape below).
// #38 referral codes: new assignments are random (crypto.randomBytes),
//     same KML-XXXXXX format; pre-existing deterministic codes still
//     resolve via the stored code.
// #49 referral grant partial failure: if the second grant fails after
//     the first landed, the landed grant is compensated and the row
//     deleted, so a retry pays each side exactly once.
//
// Run: `node --test tests/golden100-g1.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'test-jwt-secret-golden100';
process.env.ADMIN_JWT_SECRET = 'test-admin-secret-golden100';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const realFetch = globalThis.fetch;

describe('GOLDEN-100 G1 hardening', () => {
    let mongod, server, base, User, Referral;
    let tokenA, codeA, userBId, tokenB;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        require('../src/config/env').MONGODB_URI = mongod.getUri();
        require('../src/config/env').ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;
        const app = require('../src/app');
        User = require('../src/models/User');
        Referral = require('../src/models/Referral');
        await require('../src/config/db').connectToDatabase();
        await User.collection.createIndex({ username: 1 }, { unique: true });
        await Referral.collection.createIndex({ referredKamalId: 1 }, { unique: true });
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;

        const regA = await call('POST', '/api/auth/register', null, { username: 'g1_a', password: 'password123', email: 'a@g1.example.com' });
        assert.equal(regA.status, 200, JSON.stringify(regA.json));
        tokenA = regA.json.token;
        codeA = regA.json.user.referralCode;

        const regB = await call('POST', '/api/auth/register', null, { username: 'g1_b', password: 'password123', email: 'b@g1.example.com' });
        assert.equal(regB.status, 200, JSON.stringify(regB.json));
        tokenB = regB.json.token;
        const bRow = await User.findOne({ username: 'g1_b' }).select('_id').lean();
        userBId = String(bRow._id);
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
        return { credits: u.credits, promo: u.promoCredits || 0 };
    }

    // ---- #39 timing oracle ----

    it('#39: dummyPasswordCompare runs a real bcrypt-cost compare', () => {
        const { dummyPasswordCompare } = require('../src/controllers/authController');
        assert.equal(typeof dummyPasswordCompare, 'function');
        const t0 = Date.now();
        dummyPasswordCompare('whatever-password');
        const elapsed = Date.now() - t0;
        // bcryptjs cost-10 compare is tens of ms even on fast hardware;
        // a no-op or string compare would finish in <1ms.
        assert.ok(elapsed >= 20, `dummy compare too fast (${elapsed}ms) — bcrypt did not run`);
    });

    it('#39: legacy login — missing user and wrong password both 401 generic', async () => {
        const missing = await call('POST', '/api/auth/login', null, { username: 'g1_nobody_here', password: 'password123' });
        assert.equal(missing.status, 401);
        const wrongPw = await call('POST', '/api/auth/login', null, { username: 'g1_a', password: 'wrong-password' });
        assert.equal(wrongPw.status, 401);
        assert.equal(missing.json.error, wrongPw.json.error);
    });

    it('#39: PWA login — missing user gets the same generic 401', async () => {
        const missing = await call('POST', '/api/pwa/auth/login', null, { username: 'g1_nobody_here', password: 'password123' });
        assert.equal(missing.status, 401);
        const wrongPw = await call('POST', '/api/pwa/auth/login', null, { username: 'g1_a', password: 'wrong-password' });
        assert.equal(wrongPw.status, 401);
        assert.equal(missing.json.error, wrongPw.json.error);
    });

    // ---- #38 random referral codes ----

    it('#38: generateReferralCode always matches KML-XXXXXX format', () => {
        const { generateReferralCode } = require('../src/controllers/referralController');
        for (let i = 0; i < 50; i += 1) {
            assert.match(generateReferralCode(), /^KML-[0-9A-F]{6}$/);
        }
    });

    it('#38: new registrations get random (non-derivable) codes', async () => {
        const { deriveReferralCode } = require('../src/controllers/referralController');
        assert.match(codeA, /^KML-[0-9A-F]{6}$/);
        // The old deterministic value for this username (register passes
        // displayId '' here) must NOT be what was assigned.
        assert.notEqual(codeA, deriveReferralCode('g1_a', ''));
        const regC = await call('POST', '/api/auth/register', null, { username: 'g1_c', password: 'password123', email: 'c@g1.example.com' });
        assert.equal(regC.status, 200, JSON.stringify(regC.json));
        assert.match(regC.json.user.referralCode, /^KML-[0-9A-F]{6}$/);
        assert.notEqual(regC.json.user.referralCode, codeA);
        assert.notEqual(regC.json.user.referralCode, deriveReferralCode('g1_c', ''));
    });

    it('#38: pre-existing deterministic code still resolves and pays out', async () => {
        const { deriveReferralCode } = require('../src/controllers/referralController');
        // Simulate a pre-#38 account: stored code = deterministic value.
        const oldCode = deriveReferralCode('g1_old', 'KAM-OLD-1');
        await User.create({
            username: 'g1_old', name: 'Old', email: 'old@g1.example.com', phone: '',
            passwordHash: 'x', token: '', deviceId: '', displayKamalId: 'KAM-OLD-1',
            credits: 2, referralCode: oldCode, status: 'active', tier: 'FREE', proPlan: 'trial', planExpiry: ''
        });
        const beforeOld = await balances('g1_old');
        const regD = await call('POST', '/api/auth/register', null, { username: 'g1_d', password: 'password123', email: 'd@g1.example.com', ref: oldCode });
        assert.equal(regD.status, 200, JSON.stringify(regD.json));
        const afterOld = await balances('g1_old');
        assert.equal(afterOld.credits, beforeOld.credits + 4);
        assert.equal(afterOld.promo, beforeOld.promo + 4);
        const dBal = await balances('g1_d');
        assert.equal(dBal.promo, 2);
    });

    // ---- #49 referral grant partial failure ----

    it('#49: second-grant failure compensates the first; retry pays once', async () => {
        const beforeA = await balances('g1_a');
        const beforeB = await balances('g1_b');

        const original = User.findOneAndUpdate;
        User.findOneAndUpdate = function patched(filter, ...rest) {
            if (filter && String(filter._id) === userBId) {
                return Promise.reject(new Error('simulated grant failure'));
            }
            return original.call(this, filter, ...rest);
        };
        let failed;
        try {
            failed = await call('POST', '/api/referral/apply', tokenB, { code: codeA });
        } finally {
            User.findOneAndUpdate = original;
        }
        assert.equal(failed.status, 500, JSON.stringify(failed.json));

        // Referrer grant landed then was compensated: balances unchanged.
        assert.deepEqual(await balances('g1_a'), beforeA);
        assert.deepEqual(await balances('g1_b'), beforeB);
        // Row deleted: the referral is retryable, not blocked forever.
        assert.equal(await Referral.countDocuments({ referredUsername: 'g1_b' }), 0);

        const retry = await call('POST', '/api/referral/apply', tokenB, { code: codeA });
        assert.equal(retry.status, 200, JSON.stringify(retry.json));
        const afterA = await balances('g1_a');
        const afterB = await balances('g1_b');
        assert.equal(afterA.credits, beforeA.credits + 4);
        assert.equal(afterA.promo, beforeA.promo + 4);
        assert.equal(afterB.credits, beforeB.credits + 2);
        assert.equal(afterB.promo, beforeB.promo + 2);
    });
});

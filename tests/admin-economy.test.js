// Admin economy overviews + F-2/F-4 fixes (2026-12-05).
// Real Express app + real Mongoose against mongodb-memory-server
// (same pattern as referral-transfer.test.js).
//
// Covers:
// - GET /api/admin/referral/overview (totals, top referrers, recent)
// - GET /api/admin/transfers/overview (totals, recent with parsed receiver)
// - Both endpoints reject missing/wrong admin auth (401).
// - F-4: POST /api/admin/config/update enforces upper bounds (400) and
//   accepts 0; transferMaxPerTx=0 disables transfers (403 kill-switch).
// - F-2: concurrent transfers cannot exceed the purchased subset — the
//   atomic $expr guard in modifyCredits lets exactly one of two racing
//   transfers through and the promo subset is untouched.
//
// Run: `node --test tests/admin-economy.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'test-jwt-secret-admin-economy';
process.env.ADMIN_JWT_SECRET = 'test-admin-secret-admin-economy';
process.env.ADMIN_PASS = 'test-admin-pass-economy';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const ADMIN = process.env.ADMIN_PASS;
const realFetch = globalThis.fetch;

describe('admin economy overviews + F-2/F-4', () => {
    let mongod, server, base, User, Transaction, Referral, AppConfig;
    let tokenSender, tokenReceiver;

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

        const regS = await call('POST', '/api/auth/register', null, { username: 'eco_sender', password: 'password123', email: 's@eco.example.com' });
        assert.equal(regS.status, 200, JSON.stringify(regS.json));
        tokenSender = regS.json.token;
        const regR = await call('POST', '/api/auth/register', null, { username: 'eco_receiver', password: 'password123', email: 'r@eco.example.com' });
        assert.equal(regR.status, 200, JSON.stringify(regR.json));
        tokenReceiver = regR.json.token;

        // Sender: 10 total credits, 8 promo → transferable subset = 2.
        await User.updateOne({ username: 'eco_sender' }, { $set: { credits: 10, promoCredits: 8 } });
        await User.updateOne({ username: 'eco_receiver' }, { $set: { credits: 0, promoCredits: 0 } });

        // Seed referral rows: eco_sender referred 2 users (4+2 each).
        const senderDoc = await User.findOne({ username: 'eco_sender' }).select('_id').lean();
        const receiverDoc = await User.findOne({ username: 'eco_receiver' }).select('_id').lean();
        await Referral.create([
            { code: 'KML-AAAAAA', referrerUserId: senderDoc._id, referrerUsername: 'eco_sender', referredUserId: receiverDoc._id, referredUsername: 'eco_new1', referredKamalId: 'eco-kid-1', status: 'applied', creditsAwarded: 6, referrerCredits: 4, referredCredits: 2 },
            { code: 'KML-AAAAAA', referrerUserId: senderDoc._id, referrerUsername: 'eco_sender', referredUserId: receiverDoc._id, referredUsername: 'eco_new2', referredKamalId: 'eco-kid-2', status: 'applied', creditsAwarded: 6, referrerCredits: 4, referredCredits: 2 },
            { code: 'KML-BBBBBB', referrerUserId: receiverDoc._id, referrerUsername: 'eco_receiver', referredUserId: senderDoc._id, referredUsername: 'eco_new3', referredKamalId: 'eco-kid-3', status: 'applied', creditsAwarded: 6, referrerCredits: 4, referredCredits: 2 }
        ]);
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

    it('referral overview requires admin auth', async () => {
        const noAuth = await call('GET', '/api/admin/referral/overview', null);
        assert.equal(noAuth.status, 401);
        const userAuth = await call('GET', '/api/admin/referral/overview', tokenSender);
        assert.equal(userAuth.status, 401);
    });

    it('referral overview returns totals, top referrers, recent', async () => {
        const r = await call('GET', '/api/admin/referral/overview', ADMIN);
        assert.equal(r.status, 200, JSON.stringify(r.json));
        const o = r.json.overview;
        assert.equal(o.totalReferrals, 3);
        assert.equal(o.newUserCreditsGranted, 6);
        assert.equal(o.referrerCreditsGranted, 12);
        assert.equal(o.totalCreditsGranted, 18);
        assert.equal(o.topReferrers[0].username, 'eco_sender');
        assert.equal(o.topReferrers[0].referrals, 2);
        assert.equal(o.topReferrers[0].creditsEarned, 8);
        assert.equal(o.recent.length, 3);
    });

    it('transfers overview starts empty and requires admin auth', async () => {
        const noAuth = await call('GET', '/api/admin/transfers/overview', null);
        assert.equal(noAuth.status, 401);
        const r = await call('GET', '/api/admin/transfers/overview', ADMIN);
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.equal(r.json.overview.totalTransfers, 0);
        assert.equal(r.json.overview.totalTransferred, 0);
    });

    it('F-2: concurrent transfers cannot exceed the purchased subset', async () => {
        // Transferable = 10 - 8 promo = 2. Two racing sends of 2: one wins.
        const [a, b] = await Promise.all([
            call('POST', '/api/credits/transfer', tokenSender, { toUsername: 'eco_receiver', amount: 2 }),
            call('POST', '/api/credits/transfer', tokenSender, { toUsername: 'eco_receiver', amount: 2 })
        ]);
        const statuses = [a.status, b.status].sort();
        assert.deepEqual(statuses, [200, 402], `expected one 200 one 402, got ${JSON.stringify([a.json, b.json])}`);
        const sender = await User.findOne({ username: 'eco_sender' }).select('credits promoCredits').lean();
        assert.equal(sender.credits, 8);
        assert.equal(sender.promoCredits, 8); // promo subset untouched
        const receiver = await User.findOne({ username: 'eco_receiver' }).select('credits').lean();
        assert.equal(receiver.credits, 2);
    });

    it('transfers overview reflects the completed transfer', async () => {
        const r = await call('GET', '/api/admin/transfers/overview', ADMIN);
        assert.equal(r.status, 200);
        assert.equal(r.json.overview.totalTransfers, 1);
        assert.equal(r.json.overview.totalTransferred, 2);
        assert.equal(r.json.overview.recent[0].fromUsername, 'eco_sender');
        assert.equal(r.json.overview.recent[0].toUsername, 'eco_receiver');
        assert.equal(r.json.overview.recent[0].amount, 2);
    });

    it('F-4: config update rejects out-of-bound economy values', async () => {
        const bad = await call('POST', '/api/admin/config/update', ADMIN, { referralNewUserBonus: 1001 });
        assert.equal(bad.status, 400);
        const badMult = await call('POST', '/api/admin/config/update', ADMIN, { referralMultiplier: 11 });
        assert.equal(badMult.status, 400);
        const badNeg = await call('POST', '/api/admin/config/update', ADMIN, { transferDailyCap: -5 });
        assert.equal(badNeg.status, 400);
    });

    it('F-4: transferMaxPerTx=0 disables transfers (kill-switch), restoring re-enables', async () => {
        const off = await call('POST', '/api/admin/config/update', ADMIN, { transferMaxPerTx: 0 });
        assert.equal(off.status, 200, JSON.stringify(off.json));
        // Give the sender fresh purchased credits so only the kill-switch blocks.
        await User.updateOne({ username: 'eco_sender' }, { $set: { credits: 20, promoCredits: 0 } });
        const blocked = await call('POST', '/api/credits/transfer', tokenSender, { toUsername: 'eco_receiver', amount: 1 });
        assert.equal(blocked.status, 403, JSON.stringify(blocked.json));
        const on = await call('POST', '/api/admin/config/update', ADMIN, { transferMaxPerTx: 50 });
        assert.equal(on.status, 200);
        const ok = await call('POST', '/api/credits/transfer', tokenSender, { toUsername: 'eco_receiver', amount: 1 });
        assert.equal(ok.status, 200, JSON.stringify(ok.json));
    });
});

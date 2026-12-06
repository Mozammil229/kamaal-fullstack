// ZD-AD-01 (2026-12-06, Zero-Defect audit Phase 1) — admin payment
// Approve must grant the proof's OWN package, re-derived server-side.
// Before this fix the panel hardcoded 1000 credits + MONTHLY for every
// proof. Now: the server derives the grant from PLAN_PACKAGES via the
// proof's requestedPlan; a client-sent creditsToAdd/setPlan that
// disagrees is rejected 400 with NOTHING granted and the proof left
// pending. Credits rule untouched (grant = package credits, once).
//
// Covered: CREDITS_10 approve without creditsToAdd -> +10, plan
// unchanged, no isPro; CREDITS_100 approve with wrong creditsToAdd
// (1000) -> 400, still pending, balance unchanged; LIFETIME approve
// -> lifetime plan + package credits; PRO approve with setPlan
// LIFETIME -> 400 mismatch.
//
// Run: `node --test tests/zd-ad01-approve-grant.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'zd-ad01-test-jwt-secret-0123456789abcdef';
process.env.ADMIN_JWT_SECRET = 'zd-ad01-test-admin-secret-0123456789abcde';
process.env.ADMIN_PASS = 'zd-ad01-test-admin-pass';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const realFetch = globalThis.fetch;

describe('ZD-AD-01 approve grants the proof package (server re-derive)', () => {
    let mongod, server, base, User, PaymentProof;
    let seq = 0;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        const env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;
        const app = require('../src/app');
        User = require('../src/models/User');
        PaymentProof = require('../src/models/PaymentProof');
        await require('../src/config/db').connectToDatabase();
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function adminCall(method, path, body) {
        const jwt = require('jsonwebtoken');
        const token = jwt.sign({ sub: 'admin', role: 'admin' }, process.env.ADMIN_JWT_SECRET, { expiresIn: '1h' });
        const resp = await realFetch(`${base}${path}`, {
            method,
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: resp.status, json: await resp.json().catch(() => ({})) };
    }

    async function makeUser(credits = 5) {
        seq += 1;
        const username = `zdad01_user_${seq}`;
        const { hashPassword, generateToken } = require('../src/controllers/authController');
        const user = await User.create({
            username, name: username, email: `${username}@zd.example.com`,
            phone: '', passwordHash: hashPassword('password123'), token: generateToken(username),
            deviceId: '', displayKamalId: '', credits, referralCode: `KML-A${seq}`,
            status: 'active', tier: 'FREE', proPlan: 'trial', planExpiry: ''
        });
        return { user, username };
    }

    async function makeProof(username, requestedPlan, requestedCredits, amount) {
        seq += 1;
        return PaymentProof.create({
            username, method: 'easypaisa', amount, transactionId: `ZDAD01-TX-${seq}`,
            requestedPlan, requestedCredits, status: 'pending'
        });
    }

    it('CREDITS_10 approve (no creditsToAdd) grants exactly +10, plan unchanged', async () => {
        const { username } = await makeUser(5);
        const proof = await makeProof(username, 'CREDITS_10', 10, 200);
        const res = await adminCall('POST', '/api/admin/payments/review', { proofId: String(proof._id), approve: true });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        const user = await User.findOne({ username }).lean();
        assert.equal(user.credits, 15);
        assert.equal(user.proPlan, 'trial', 'credits-only package must not change plan');
        assert.ok(!user.isPro, 'credits-only package must not set isPro');
    });

    it('wrong creditsToAdd (old hardcoded 1000) is rejected 400, proof stays pending, no grant', async () => {
        const { username } = await makeUser(5);
        const proof = await makeProof(username, 'CREDITS_100', 100, 1000);
        const res = await adminCall('POST', '/api/admin/payments/review', {
            proofId: String(proof._id), approve: true, creditsToAdd: 1000, setPlan: 'MONTHLY'
        });
        assert.equal(res.status, 400, JSON.stringify(res.json));
        assert.match(res.json.error, /Grant mismatch/);
        const after = await PaymentProof.findById(proof._id).lean();
        assert.equal(after.status, 'pending');
        const user = await User.findOne({ username }).lean();
        assert.equal(user.credits, 5, 'nothing may be granted on mismatch');
    });

    it('LIFETIME approve grants lifetime plan + package credits (no 1000)', async () => {
        const { username } = await makeUser(5);
        const proof = await makeProof(username, 'LIFETIME', 9999999, 4000);
        const res = await adminCall('POST', '/api/admin/payments/review', {
            proofId: String(proof._id), approve: true, creditsToAdd: 9999999, setPlan: 'LIFETIME'
        });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        const user = await User.findOne({ username }).lean();
        assert.equal(user.proPlan, 'lifetime');
        assert.equal(user.credits, 5 + 9999999);
        assert.ok(user.isPro);
    });

    it('PRO proof with setPlan LIFETIME is a mismatch (400, no grant)', async () => {
        const { username } = await makeUser(5);
        const proof = await makeProof(username, 'PRO', 500, 500);
        const res = await adminCall('POST', '/api/admin/payments/review', {
            proofId: String(proof._id), approve: true, creditsToAdd: 500, setPlan: 'LIFETIME'
        });
        assert.equal(res.status, 400, JSON.stringify(res.json));
        const user = await User.findOne({ username }).lean();
        assert.equal(user.credits, 5);
        assert.equal(user.proPlan, 'trial');
    });
});

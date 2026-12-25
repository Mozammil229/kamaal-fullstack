'use strict';

// GET /api/payment/my-proofs (2026-12-25, user screenshot bug): the PWA
// Wallet > Activity > Payments tab called this route, but it did not
// exist on the backend — public users saw the raw
// "Route '/api/payment/my-proofs' not found." error and Payments (0)
// even with an approved proof. The route must: require login (401
// without a verified user), return ONLY the caller's own proofs
// (username from the JWT, never query/body), newest first, in the
// frontend bundle's shape, and never leak screenshot bytes/URL.
//
// Run: `node --test tests/payment-my-proofs.test.js`

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = 'test-jwt-secret-my-proofs';
process.env.ADMIN_JWT_SECRET = 'test-admin-secret-my-proofs';
process.env.NODE_ENV = 'test';

function mockRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
}

describe('GET /api/payment/my-proofs', () => {
    let mongod, getMyPaymentProofs, PaymentProof;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        const env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        ({ getMyPaymentProofs } = require('../src/controllers/creditController'));
        PaymentProof = require('../src/models/PaymentProof');
        await require('../src/config/db').connectToDatabase();
        await PaymentProof.init();
    });

    after(async () => {
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    beforeEach(async () => {
        await PaymentProof.deleteMany({});
    });

    function call(user, query = {}) {
        const res = mockRes();
        const req = { user, query, body: {} };
        return getMyPaymentProofs(req, res).then(() => res);
    }

    it('login baghair 401', async () => {
        const res = await call(undefined);
        assert.equal(res.statusCode, 401);
        assert.equal(res.body.success, false);
    });

    it('apni approved proof frontend shape mein milti hai', async () => {
        await PaymentProof.create({
            username: 'oldworldlogic229',
            method: 'easypaisa',
            transactionId: '122334566789',
            amount: 1000,
            requestedPlan: 'CREDITS_100',
            requestedCredits: 100,
            status: 'approved',
            screenshotData: 'data:image/jpeg;base64,SECRETBYTES',
            screenshotUrl: 'https://example.com/secret.jpg'
        });
        const res = await call({ username: 'oldworldlogic229' });
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assert.equal(res.body.proofs.length, 1);
        const p = res.body.proofs[0];
        assert.equal(p.method, 'easypaisa');
        assert.equal(p.transactionId, '122334566789');
        assert.equal(p.amount, 1000);
        assert.equal(p.requestedPlan, 'CREDITS_100');
        assert.equal(p.status, 'approved');
        assert.ok(p.id);
        assert.ok(p.createdAt);
        // Screenshot PII kabhi wapas nahi.
        assert.equal(p.screenshotData, undefined);
        assert.equal(p.screenshotUrl, undefined);
        assert.ok(!JSON.stringify(res.body).includes('SECRETBYTES'));
    });

    it('doosre user ki proofs kabhi nahi milti, query se bhi nahi', async () => {
        await PaymentProof.create({
            username: 'jalarkhichi',
            method: 'jazzcash',
            transactionId: '59264017642',
            amount: 1000,
            requestedPlan: 'CREDITS_100',
            status: 'pending'
        });
        const res = await call({ username: 'oldworldlogic229' }, { username: 'jalarkhichi' });
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body.proofs, []);
    });

    it('newest first tartib', async () => {
        await PaymentProof.create({
            username: 'ali', method: 'jazzcash', transactionId: '11111111111',
            amount: 200, requestedPlan: 'CREDITS_10', status: 'approved',
            createdAt: new Date('2026-12-20T00:00:00Z')
        });
        await PaymentProof.create({
            username: 'ali', method: 'easypaisa', transactionId: '22222222222',
            amount: 1000, requestedPlan: 'CREDITS_100', status: 'pending',
            createdAt: new Date('2026-12-25T00:00:00Z')
        });
        const res = await call({ username: 'ali' });
        assert.equal(res.body.proofs.length, 2);
        assert.equal(res.body.proofs[0].transactionId, '22222222222');
        assert.equal(res.body.proofs[1].transactionId, '11111111111');
    });
});

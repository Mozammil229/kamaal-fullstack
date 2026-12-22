'use strict';

// Duplicate payment-proof reuse protection (2026-12-22, user order
// "lgao bi kammal pr" — hack idea #2): one payment must not earn
// credits twice. The same TID submitted again — by any account, in
// any trivial formatting (spaces/hyphens) — is rejected 409 while an
// existing proof is pending or approved. A REJECTED proof may be
// resubmitted (legit payer correcting a bad screenshot): the same
// record returns to pending instead of a second document, so the
// unique transactionId index stays the race backstop.
//
// Run: `node --test tests/payment-duplicate-tid.test.js`

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = 'test-only-dummy-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'test-only-dummy-admin-jwt-secret';
process.env.NODE_ENV = 'test';

function mockRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
}

describe('duplicate payment-proof TID protection', () => {
    let mongod, submitPaymentProof, normalizeTransactionId, PaymentProof;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        const env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        ({ submitPaymentProof, normalizeTransactionId } = require('../src/controllers/creditController'));
        PaymentProof = require('../src/models/PaymentProof');
        await require('../src/config/db').connectToDatabase();
        await PaymentProof.init(); // unique transactionId index built
    });

    after(async () => {
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    beforeEach(async () => {
        await PaymentProof.deleteMany({});
    });

    function submit(username, transactionId) {
        const res = mockRes();
        const req = {
            user: { username },
            body: { method: 'jazzcash', transactionId, amount: 1000, requestedPlan: 'CREDITS_100' }
        };
        return submitPaymentProof(req, res).then(() => res);
    }

    it('normalizes spaces and hyphens out of a TID', () => {
        assert.equal(normalizeTransactionId(' 12345 678-901 '), '12345678901');
        assert.equal(normalizeTransactionId('12345678901'), '12345678901');
        assert.equal(normalizeTransactionId(null), '');
    });

    it('blocks the same TID from a second account (pending)', async () => {
        const first = await submit('alice', '11111111111');
        assert.equal(first.statusCode, 200);
        assert.equal(first.body.success, true);

        const second = await submit('bob', '11111111111');
        assert.equal(second.statusCode, 409);
        assert.equal(second.body.success, false);
        assert.match(second.body.error, /already submitted/i);
        assert.equal(await PaymentProof.countDocuments({}), 1);
    });

    it('blocks a formatting variant of the same TID (spaces/hyphens)', async () => {
        const first = await submit('alice', '22222222222');
        assert.equal(first.statusCode, 200);

        const variant = await submit('bob', '22222 222-222');
        assert.equal(variant.statusCode, 409);
        assert.equal(await PaymentProof.countDocuments({}), 1);
    });

    it('blocks a TID whose existing proof is already approved', async () => {
        await PaymentProof.create({
            username: 'alice', method: 'jazzcash', transactionId: '33333333333',
            amount: 1000, requestedPlan: 'CREDITS_100', requestedCredits: 100,
            status: 'approved'
        });
        const res = await submit('bob', '33333333333');
        assert.equal(res.statusCode, 409);
        assert.equal(res.body.status, 'approved');
    });

    it('allows a different TID', async () => {
        assert.equal((await submit('alice', '44444444444')).statusCode, 200);
        assert.equal((await submit('bob', '55555555555')).statusCode, 200);
        assert.equal(await PaymentProof.countDocuments({}), 2);
    });

    it('allows resubmission after rejection, reusing the same record', async () => {
        const rejected = await PaymentProof.create({
            username: 'alice', method: 'jazzcash', transactionId: '66666666666',
            amount: 1000, requestedPlan: 'CREDITS_100', requestedCredits: 100,
            status: 'rejected', adminNote: 'Screenshot unclear.'
        });
        const res = await submit('alice', '66666 666666');
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assert.equal(await PaymentProof.countDocuments({}), 1);
        const doc = await PaymentProof.findById(rejected._id);
        assert.equal(doc.status, 'pending');
        assert.equal(doc.username, 'alice');
    });

    it('two simultaneous submits of one TID: exactly one passes', async () => {
        const [a, b] = await Promise.all([
            submit('alice', '77777777777'),
            submit('bob', '77777777777')
        ]);
        const codes = [a.statusCode, b.statusCode].sort();
        assert.deepEqual(codes, [200, 409]);
        assert.equal(await PaymentProof.countDocuments({}), 1);
    });
});

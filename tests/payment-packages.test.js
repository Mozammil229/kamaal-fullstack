'use strict';

// OWNER PACKAGES (2026-12-04) — server plan table with prices:
// 10 credits = Rs 200, 100 credits = Rs 1000, Unlimited lifetime = Rs 4000.
// Priced packages enforce amount === price BEFORE any DB work (400);
// legacy PRO/VIP + MONTHLY/YEARLY are rejected on submit (2026-12-24
// price-bypass close); they stay in the table for old-proof approve only.
// 'nayapay' is an accepted method. GET /api/plans serves the same table.
// No MongoDB needed: bad input fails before DB, good input reaches the
// 503 DB-offline guard (no MONGODB_URI in this test process).
//
// Run: `node --test tests/payment-packages.test.js`

process.env.JWT_SECRET = 'test-only-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'test-only-admin-secret';
delete process.env.MONGODB_URI;

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
    submitPaymentProof,
    getPlans,
    PLAN_PACKAGES,
    PLAN_CREDITS,
    PAYMENT_METHODS
} = require('../src/controllers/creditController');

function mockRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
}

function mockReq(body) {
    return { user: { username: 'testuser' }, body };
}

const VALID_TID = '12345678901';

describe('PLAN_PACKAGES (owner prices)', () => {
    it('10 credits = Rs 200', () => {
        assert.deepEqual(PLAN_PACKAGES.CREDITS_10, { credits: 10, price: 200 });
    });
    it('100 credits = Rs 1000', () => {
        assert.deepEqual(PLAN_PACKAGES.CREDITS_100, { credits: 100, price: 1000 });
    });
    it('Unlimited lifetime = Rs 4000 (9999999 credits)', () => {
        assert.deepEqual(PLAN_PACKAGES.LIFETIME, { credits: 9999999, price: 4000 });
    });
    it('legacy PRO/VIP stay credits-only and unpriced', () => {
        assert.deepEqual(PLAN_PACKAGES.PRO, { credits: 500, price: null });
        assert.deepEqual(PLAN_PACKAGES.VIP, { credits: 5000, price: null });
    });
    it('PLAN_CREDITS mirrors the table credits', () => {
        assert.equal(PLAN_CREDITS.CREDITS_10, 10);
        assert.equal(PLAN_CREDITS.CREDITS_100, 100);
        assert.equal(PLAN_CREDITS.LIFETIME, 9999999);
        assert.equal(PLAN_CREDITS.PRO, 500);
        assert.equal(PLAN_CREDITS.VIP, 5000);
    });
    it('nayapay is an accepted payment method', () => {
        assert.ok(PAYMENT_METHODS.includes('nayapay'));
        assert.ok(PAYMENT_METHODS.includes('easypaisa'));
    });
});

describe('getPlans (GET /api/plans)', () => {
    it('serves exactly the 3 owner packages with prices', () => {
        const res = mockRes();
        getPlans({}, res);
        assert.equal(res.body.success, true);
        assert.deepEqual(
            res.body.packages.map((p) => [p.id, p.credits, p.price]),
            [
                ['CREDITS_10', 10, 200],
                ['CREDITS_100', 100, 1000],
                ['LIFETIME', 9999999, 4000]
            ]
        );
        assert.ok(res.body.paymentMethods.includes('nayapay'));
    });
});

describe('isCreditsOnlyPackage (admin approve must not over-grant)', () => {
    const { isCreditsOnlyPackage } = require('../src/services/planService');
    it('credit bundles are credits-only', () => {
        assert.equal(isCreditsOnlyPackage('CREDITS_10'), true);
        assert.equal(isCreditsOnlyPackage('CREDITS_100'), true);
        assert.equal(isCreditsOnlyPackage('credits_10'), true);
    });
    it('plan vocabulary is NOT credits-only', () => {
        assert.equal(isCreditsOnlyPackage('PRO'), false);
        assert.equal(isCreditsOnlyPackage('VIP'), false);
        assert.equal(isCreditsOnlyPackage('LIFETIME'), false);
        assert.equal(isCreditsOnlyPackage(''), false);
        assert.equal(isCreditsOnlyPackage(undefined), false);
    });
});

describe('submitPaymentProof price enforcement (pre-DB)', () => {
    it('rejects wrong amount for CREDITS_10 with 400', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({
            method: 'easypaisa', transactionId: VALID_TID, amount: 150, requestedPlan: 'CREDITS_10'
        }), res);
        assert.equal(res.statusCode, 400);
        assert.match(res.body.error, /Rs 200/);
    });

    it('rejects wrong amount for LIFETIME with 400', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({
            method: 'nayapay', transactionId: VALID_TID, amount: 1000, requestedPlan: 'LIFETIME'
        }), res);
        assert.equal(res.statusCode, 400);
        assert.match(res.body.error, /Rs 4000/);
    });

    it('accepts exact price for CREDITS_100 (reaches 503 DB guard)', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({
            method: 'easypaisa', transactionId: VALID_TID, amount: 1000, requestedPlan: 'CREDITS_100'
        }), res);
        assert.equal(res.statusCode, 503);
    });

    it('accepts string amount "200" for CREDITS_10 (reaches 503 DB guard)', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({
            method: 'easypaisa', transactionId: VALID_TID, amount: '200', requestedPlan: 'CREDITS_10'
        }), res);
        assert.equal(res.statusCode, 503);
    });

    it('accepts nayapay method (reaches 503 DB guard)', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({
            method: 'nayapay', transactionId: VALID_TID, amount: 200, requestedPlan: 'CREDITS_10'
        }), res);
        assert.equal(res.statusCode, 503);
    });

    it('rejects unknown method with 400', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({
            method: 'card', transactionId: VALID_TID, amount: 200, requestedPlan: 'CREDITS_10'
        }), res);
        assert.equal(res.statusCode, 400);
    });

    it('legacy PRO is rejected (unpriced price-bypass close)', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({
            method: 'jazzcash', transactionId: VALID_TID, amount: 777, requestedPlan: 'PRO'
        }), res);
        assert.equal(res.statusCode, 400);
    });

    it('legacy VIP is rejected (unpriced price-bypass close)', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({
            method: 'jazzcash', transactionId: VALID_TID, amount: 777, requestedPlan: 'VIP'
        }), res);
        assert.equal(res.statusCode, 400);
    });

    it('rejects unknown requestedPlan with 400 (fail closed, pre-DB)', async () => {
        // Unknown vocabulary used to sail through and map to 'monthly'
        // Premium at admin-approve time via mapPlanToEnum's default.
        const res = mockRes();
        await submitPaymentProof(mockReq({
            method: 'jazzcash', transactionId: VALID_TID, amount: 500, requestedPlan: 'FOO'
        }), res);
        assert.equal(res.statusCode, 400);
        assert.match(res.body.error, /Unknown package/);
    });

    it('rejects MONTHLY/YEARLY enum vocabulary (no locked price)', async () => {
        for (const requestedPlan of ['monthly', 'MONTHLY', 'yearly', 'YEARLY', 'trial', 'none', '']) {
            const res = mockRes();
            await submitPaymentProof(mockReq({
                method: 'jazzcash', transactionId: VALID_TID, amount: 500, requestedPlan
            }), res);
            assert.equal(res.statusCode, 400, requestedPlan);
        }
    });
});

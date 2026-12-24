'use strict';

// FG-9 (R-FG9-05) — TID validation: digits-only, exactly 11 or 12.
// Client gate (sheet + AuthViewModel + VercelApiClient) and server gate
// (creditController.submitPaymentProof -> 400) enforce the same rule.
// No MongoDB needed: invalid TIDs fail BEFORE any DB work, and a valid
// TID with no MONGODB_URI configured reaches the 503 DB-offline guard.
//
// Run: `node --test tests/credit-tid-validation.test.js`

// Same dummy-secret pattern as tests/4a-regressions.test.js — these are
// test-only placeholders, never real secrets.
process.env.JWT_SECRET = 'test-only-dummy-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'test-only-dummy-admin-jwt-secret';
delete process.env.MONGODB_URI;

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { isValidTransactionId, submitPaymentProof } = require('../src/controllers/creditController');

function mockRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
}

function mockReq({ transactionId, username = 'testuser' } = {}) {
    return {
        user: username ? { username } : undefined,
        body: { method: 'jazzcash', transactionId, amount: 200, requestedPlan: 'CREDITS_10', screenshotUrl: '' }
    };
}

describe('isValidTransactionId (pure rule)', () => {
    it('accepts exactly 11 digits', () => {
        assert.equal(isValidTransactionId('12345678901'), true);
        assert.equal(isValidTransactionId('00000000000'), true);
    });

    it('accepts exactly 12 digits', () => {
        assert.equal(isValidTransactionId('123456789012'), true);
    });

    it('rejects 10 digits (boundary below)', () => {
        assert.equal(isValidTransactionId('1234567890'), false);
    });

    it('rejects 13 digits (boundary above)', () => {
        assert.equal(isValidTransactionId('1234567890123'), false);
    });

    it('rejects empty / missing TID', () => {
        assert.equal(isValidTransactionId(''), false);
        assert.equal(isValidTransactionId('   '), false);
        assert.equal(isValidTransactionId(null), false);
        assert.equal(isValidTransactionId(undefined), false);
    });

    it('rejects non-digits (letters, symbols)', () => {
        assert.equal(isValidTransactionId('1234567890a'), false);
        assert.equal(isValidTransactionId('12345678901a'), false);
        assert.equal(isValidTransactionId('TID123456789'), false);
    });

    it('accepts spaces/hyphens as formatting (normalised before the duplicate check)', () => {
        // DUPLICATE-TID (2026-12-22): "12345 678901" IS "12345678901" —
        // accepted here, then blocked as a duplicate if already used.
        assert.equal(isValidTransactionId('12345 678901'), true);
        assert.equal(isValidTransactionId('12345-678901'), true);
    });

    it('trims surrounding whitespace before checking', () => {
        assert.equal(isValidTransactionId('  12345678901  '), true);
    });
});

describe('submitPaymentProof (HTTP behaviour, no DB)', () => {
    it('returns 400 for a 10-digit TID', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({ transactionId: '1234567890' }), res);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.success, false);
        assert.match(res.body.error, /11 or 12 digits/);
    });

    it('returns 400 for a 13-digit TID', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({ transactionId: '1234567890123' }), res);
        assert.equal(res.statusCode, 400);
    });

    it('returns 400 for a non-digit TID', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({ transactionId: '1234567890a' }), res);
        assert.equal(res.statusCode, 400);
    });

    it('returns 400 for an empty TID', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({ transactionId: '' }), res);
        assert.equal(res.statusCode, 400);
    });

    it('returns 401 before the TID check when unauthenticated', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({ transactionId: 'bad', username: null }), res);
        assert.equal(res.statusCode, 401);
    });

    it('passes a valid 11-digit TID through validation to the DB guard (503, DB offline)', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({ transactionId: '12345678901' }), res);
        assert.equal(res.statusCode, 503);
        assert.equal(res.body.error, 'Database offline.');
    });

    it('passes a valid 12-digit TID through validation to the DB guard (503, DB offline)', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({ transactionId: '123456789012' }), res);
        assert.equal(res.statusCode, 503);
    });
});

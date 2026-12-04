'use strict';

// PAYMENT SCREENSHOT (2026-12-04) — buy sheet may attach a compressed
// payment screenshot (base64 data URL) to a payment proof. The server
// validates type + size BEFORE any DB work (400), stores it on the
// proof, and never returns image bytes from the admin list (dedicated
// admin-only endpoint instead). No MongoDB needed here: bad input
// fails before DB, good input reaches the 503 DB-offline guard (no
// MONGODB_URI in this test process) — same pattern as
// payment-packages.test.js.
//
// Run: `node --test tests/payment-screenshot.test.js`

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || 'test-admin-secret';
delete process.env.MONGODB_URI;

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
    submitPaymentProof,
    validateScreenshotData,
    SCREENSHOT_MAX_CHARS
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
const TINY_JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgo=';
const TINY_WEBP = 'data:image/webp;base64,UklGRg==';

const baseBody = {
    method: 'easypaisa',
    transactionId: VALID_TID,
    amount: 200,
    requestedPlan: 'CREDITS_10'
};

describe('validateScreenshotData (pure)', () => {
    it('treats missing/empty as no screenshot (manual TID-only proof)', () => {
        assert.deepEqual(validateScreenshotData(undefined), { ok: true, value: '' });
        assert.deepEqual(validateScreenshotData(null), { ok: true, value: '' });
        assert.deepEqual(validateScreenshotData(''), { ok: true, value: '' });
    });

    it('accepts jpeg/png/webp data URLs', () => {
        for (const v of [TINY_JPEG, TINY_PNG, TINY_WEBP]) {
            assert.deepEqual(validateScreenshotData(v), { ok: true, value: v });
        }
    });

    it('rejects non-image and malformed values', () => {
        assert.equal(validateScreenshotData('https://example.com/x.jpg').ok, false);
        assert.equal(validateScreenshotData('data:text/html;base64,PHNjcmlwdD4=').ok, false);
        assert.equal(validateScreenshotData('data:image/gif;base64,R0lGOD').ok, false);
        assert.equal(validateScreenshotData('data:image/jpeg;base64,!!!').ok, false);
        assert.equal(validateScreenshotData(12345).ok, false);
    });

    it('rejects oversize screenshots', () => {
        const big = 'data:image/jpeg;base64,' + 'A'.repeat(SCREENSHOT_MAX_CHARS);
        assert.equal(validateScreenshotData(big).ok, false);
    });
});

describe('submitPaymentProof screenshot gate (pre-DB)', () => {
    it('400s a malformed screenshot before any DB work', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({ ...baseBody, screenshotData: 'not-an-image' }), res);
        assert.equal(res.statusCode, 400);
        assert.match(res.body.error, /JPEG, PNG or WebP/);
    });

    it('400s an oversize screenshot before any DB work', async () => {
        const res = mockRes();
        const big = 'data:image/jpeg;base64,' + 'A'.repeat(SCREENSHOT_MAX_CHARS);
        await submitPaymentProof(mockReq({ ...baseBody, screenshotData: big }), res);
        assert.equal(res.statusCode, 400);
        assert.match(res.body.error, /too large/);
    });

    it('lets a valid screenshot through to the DB guard (503 offline here)', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({ ...baseBody, screenshotData: TINY_JPEG }), res);
        assert.equal(res.statusCode, 503);
    });

    it('still accepts proofs with no screenshot (fallback path)', async () => {
        const res = mockRes();
        await submitPaymentProof(mockReq({ ...baseBody }), res);
        assert.equal(res.statusCode, 503);
    });
});

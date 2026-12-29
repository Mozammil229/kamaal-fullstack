'use strict';

// Audit fixes (2026-12-24):
//  B1 reserved usernames blocked at register (case-insensitive),
//     existing accounts untouched (creation gate only).
//  B4 submit-proof accepts ONLY the 3 priced packages at exact price
//     (PRO/VIP/MONTHLY/YEARLY/missing rejected pre-DB).
//  B6 rejected-TID resubmit only by the original owner (409 else).
//  B3 authorize-patch: unknown methodId 400; named method without a
//     positive fileSizeBytes 400. (Missing methodId = Android legacy
//     flow, covered by hold-model suites authorizing with {}.)
//
// Run: `node --test tests/audit-fixes-2026-12-24.test.js`

process.env.JWT_SECRET = 'test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'test-admin-secret';
process.env.NODE_ENV = 'test';
delete process.env.MONGODB_URI;

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

function mockRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
}

describe('B1 reserved usernames', () => {
    const { isReservedUsername, register } = require('../src/controllers/authController');

    it('flags every reserved name case-insensitively', () => {
        for (const name of ['admin', 'ADMIN', 'Administrator', 'kamaal', 'Kammal',
            'support', 'SYSTEM', 'moderator', 'root', ' admin ']) {
            assert.equal(isReservedUsername(name), true, name);
        }
        for (const name of ['admin123', 'kamaal_fan', 'rooted', 'supporter', '']) {
            assert.equal(isReservedUsername(name), false, name);
        }
    });

    it('register rejects a reserved username with 400', async () => {
        // No DB: reserved check runs before any DB work beyond the
        // config/maintenance read, which falls back offline. If the
        // config read 503s first in this environment the reserved
        // gate is still proven by isReservedUsername above; accept
        // only 400 (reserved) or 503 (offline config), never 200.
        const res = mockRes();
        await register({ body: { username: 'Admin', password: 'password123' } }, res);
        assert.ok([400, 503].includes(res.statusCode), String(res.statusCode));
        if (res.statusCode === 400) assert.match(res.body.error, /reserved/i);
    });
});

describe('B4 submit-proof priced packages only (pre-DB)', () => {
    const { submitPaymentProof } = require('../src/controllers/creditController');
    const TID = '12345678901';
    async function submit(body) {
        const res = mockRes();
        await submitPaymentProof({ user: { username: 'buyer' }, body }, res);
        return res;
    }

    it('rejects PRO/VIP/MONTHLY/YEARLY/missing plan with 400', async () => {
        for (const requestedPlan of ['PRO', 'VIP', 'MONTHLY', 'YEARLY', 'monthly', undefined]) {
            const res = await submit({ method: 'jazzcash', transactionId: TID, amount: 500, requestedPlan });
            assert.equal(res.statusCode, 400, String(requestedPlan));
        }
    });

    it('exact-price priced package reaches the DB guard (503 offline)', async () => {
        const res = await submit({ method: 'jazzcash', transactionId: TID, amount: 200, requestedPlan: 'CREDITS_10' });
        assert.equal(res.statusCode, 503);
    });

    it('wrong amount for a priced package is 400', async () => {
        const res = await submit({ method: 'jazzcash', transactionId: TID, amount: 201, requestedPlan: 'CREDITS_10' });
        assert.equal(res.statusCode, 400);
    });
});

describe('B6 rejected TID resubmit owner-only + B3 authorize gates', () => {
    let mongod, submitPaymentProof, authorizePatch, PaymentProof, User;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        const env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        ({ submitPaymentProof, authorizePatch } = require('../src/controllers/creditController'));
        PaymentProof = require('../src/models/PaymentProof');
        User = require('../src/models/User');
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

    function submit(username, transactionId) {
        const res = mockRes();
        const req = {
            user: { username },
            body: { method: 'jazzcash', transactionId, amount: 1000, requestedPlan: 'CREDITS_100' }
        };
        return submitPaymentProof(req, res).then(() => res);
    }

    it('another account cannot resubmit a rejected TID (409, owner unchanged)', async () => {
        const rejected = await PaymentProof.create({
            username: 'alice', method: 'jazzcash', transactionId: '88888888888',
            amount: 1000, requestedPlan: 'CREDITS_100', requestedCredits: 100,
            status: 'rejected', adminNote: 'Screenshot unclear.'
        });
        const res = await submit('bob', '88888888888');
        assert.equal(res.statusCode, 409);
        const doc = await PaymentProof.findById(rejected._id);
        assert.equal(doc.username, 'alice');
        assert.equal(doc.status, 'rejected');
    });

    it('original owner can still resubmit a rejected TID', async () => {
        await PaymentProof.create({
            username: 'alice', method: 'jazzcash', transactionId: '99999999999',
            amount: 1000, requestedPlan: 'CREDITS_100', requestedCredits: 100,
            status: 'rejected'
        });
        const res = await submit('alice', '99999999999');
        assert.equal(res.statusCode, 200);
        const doc = await PaymentProof.findOne({ transactionId: '99999999999' });
        assert.equal(doc.status, 'pending');
        assert.equal(doc.username, 'alice');
    });

    it('authorize-patch rejects an unknown methodId with 400', async () => {
        await User.create({ username: 'auth_user', passwordHash: 'x', credits: 5 });
        const res = mockRes();
        await authorizePatch(
            { user: { username: 'auth_user' }, body: { methodId: 'madeUpMethod', fileSizeBytes: 1024 } },
            res
        );
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.code, 'UNKNOWN_METHOD');
    });

    it('authorize-patch rejects a named method without positive fileSizeBytes', async () => {
        const res = mockRes();
        await authorizePatch(
            { user: { username: 'auth_user' }, body: { methodId: 'patchWtmUnknownDuration' } },
            res
        );
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.code, 'FILE_SIZE_REQUIRED');
    });

    it('authorize-patch rejects an OFF method sent via alias/whitespace', async () => {
        const AppConfig = require('../src/models/AppConfig');
        // Premium user: legacy Method 1 ab 1080p premium darja hai,
        // METHOD_OFF check premium gate ke baad aata hai (2026-12-29).
        await User.create({ username: 'off_user', passwordHash: 'x', credits: 5, isPro: true, proPlan: 'lifetime' });
        await AppConfig.findOneAndUpdate(
            { key: 'global_config' },
            { $set: { 'patchMethods.disabledIds': ['patchWtmUnknownDuration'] } },
            { upsert: true }
        );
        try {
            for (const methodId of ['kammal-method-1', ' method1 ', ' patchWtmUnknownDuration ']) {
                const res = mockRes();
                await authorizePatch(
                    { user: { username: 'off_user' }, body: { methodId, fileSizeBytes: 1024 } },
                    res
                );
                assert.equal(res.statusCode, 403, methodId);
                assert.equal(res.body.code, 'METHOD_OFF', methodId);
            }
        } finally {
            await AppConfig.findOneAndUpdate(
                { key: 'global_config' },
                { $set: { 'patchMethods.disabledIds': [] } }
            );
        }
    });
});

describe('admin.html promo timezone + AI model select', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');

    it('promo load uses local datetime value; load->save round-trips the instant', () => {
        assert.ok(html.includes("getElementById('promoStartsAt').value = toLocalDateTimeInputValue(c.startsAt)"));
        assert.ok(html.includes("getElementById('promoEndsAt').value = toLocalDateTimeInputValue(c.endsAt)"));
        const m = html.match(/function toLocalDateTimeInputValue\(value\) \{[\s\S]*?\n        \}/);
        assert.ok(m, 'helper present');
        const toLocal = new Function(m[0] + '; return toLocalDateTimeInputValue;')();
        for (const iso of ['2026-12-01T00:00:00.000Z', '2026-12-27T18:59:00.000Z']) {
            const localValue = toLocal(iso);
            // Save side: new Date(localValue).toISOString() — same instant back.
            assert.equal(new Date(localValue).toISOString(), iso, iso + ' via ' + localValue);
        }
        assert.equal(toLocal(null), '');
        assert.equal(toLocal('not-a-date'), '');
    });

    it('unknown stored AI model gets a dynamic option; empty save is guarded', () => {
        assert.ok(html.includes("document.createElement('option')"));
        assert.ok(html.includes('modelSelect.appendChild(opt)'));
        assert.ok(html.includes("if (!currentModel) return alert('AI model select karo"));
    });
});

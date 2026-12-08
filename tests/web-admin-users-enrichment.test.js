// ADMIN USERS ENRICHMENT (2026-12-06) — credits/plan/usage/payments
// fields on the merged Site Admin user list (GET /api/web/admin/users).
//
// User order 2026-12-06 ~3:04 PM PKT: the WEB USERS list must show per
// user — credits balance, Pro/Premium/Yearly subscription status,
// usage (patches), payments (who paid, how much, when, pending), and
// app vs web clearly. Enrichment is read-only: credits logic and
// hold/commit are untouched; PaymentProof screenshot bytes never
// leave through the list (select excludes them + summary has no
// image fields).
//
// Run: `node --test tests/web-admin-users-enrichment.test.js`
// (plain node:test, stub models, no Mongo — same pattern as
// tests/web-admin-users-merge.test.js).

'use strict';

// Env FIRST — src/config/env.js throws at load when these are unset.
process.env.JWT_SECRET = 'web-admin-enrich-test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'web-admin-enrich-test-admin-secret';
process.env.WEB_JWT_SECRET = 'web-admin-enrich-test-web-secret';
delete process.env.MONGODB_URI;

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
    createWebAuthHandlers,
    toSafeAppUser,
    toSafeWebUser,
    planLabelFor,
    planExpiredFor,
    summarizePayments
} = require('../src/controllers/webAuthController');

// --- Stubs ------------------------------------------------------------------

function fakeQuery(value) {
    const p = Promise.resolve(value);
    p.select = () => fakeQuery(value);
    p.sort = () => fakeQuery(
        Array.isArray(value)
            ? [...value].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            : value
    );
    p.lean = () => Promise.resolve(value);
    return p;
}

function makeStubModel(seed = []) {
    const rows = [...seed];
    return {
        _rows: rows,
        find() { return fakeQuery([...rows]); },
        async findByIdAndUpdate(id, update) {
            const doc = rows.find((r) => String(r._id) === String(id));
            if (!doc) return null;
            Object.assign(doc, update);
            return doc;
        },
        async findByIdAndDelete(id) {
            const idx = rows.findIndex((r) => String(r._id) === String(id));
            if (idx === -1) return null;
            return rows.splice(idx, 1)[0];
        }
    };
}

function makeProofStub(seed = []) {
    const rows = [...seed];
    const stub = {
        _rows: rows,
        _lastFind: null,
        _lastSelect: null,
        find(filter) {
            stub._lastFind = filter;
            const names = filter && filter.username && filter.username.$in;
            const matched = names ? rows.filter((r) => names.includes(r.username)) : [...rows];
            const q = fakeQuery(matched);
            const origSelect = q.select;
            q.select = (sel) => { stub._lastSelect = sel; return origSelect(sel); };
            return q;
        }
    };
    return stub;
}

const onlineDb = { connect: async () => {}, isConnected: () => true };

function makeWebUser(email, createdAt) {
    return {
        _id: new mongoose.Types.ObjectId().toString(),
        email,
        passwordHash: 'web-hash-must-never-leak',
        status: 'active',
        lastLoginAt: null,
        createdAt,
        updatedAt: createdAt
    };
}

function makeAppUser(username, overrides = {}) {
    return {
        _id: new mongoose.Types.ObjectId().toString(),
        username,
        name: username,
        email: '',
        passwordHash: 'app-hash-must-never-leak',
        token: 'app-token-must-never-leak',
        customGeminiKey: 'app-key-must-never-leak',
        status: 'active',
        lastActiveAt: null,
        createdAt: new Date('2026-12-01T10:00:00Z'),
        registeredVia: '',
        credits: 0,
        promoCredits: 0,
        creditsEarned: 0,
        isPro: false,
        proPlan: 'trial',
        planExpiry: '',
        planExpiryDate: null,
        role: 'user',
        stats: { videosPatched: 0, videosEnhanced4K: 0, totalBandwidthBytes: 0 },
        ...overrides
    };
}

function makeReq() { return { body: {}, params: {}, query: {}, headers: {} }; }
function makeRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; }
    };
}

const T1 = new Date('2026-12-01T10:00:00Z');
const T2 = new Date('2026-12-02T10:00:00Z');
const T3 = new Date('2026-12-03T10:00:00Z');
const T4 = new Date('2026-12-04T10:00:00Z');
const FUTURE = new Date('2027-12-31T00:00:00Z');
const PAST = new Date('2025-01-01T00:00:00Z');

// --- planLabelFor / planExpiredFor ------------------------------------------

describe('planLabelFor / planExpiredFor', () => {
    it('labels follow the real model vocabulary', () => {
        assert.equal(planLabelFor({ proPlan: 'lifetime', isPro: true }), 'Lifetime');
        assert.equal(planLabelFor({ proPlan: 'yearly', isPro: true }), 'Yearly');
        assert.equal(planLabelFor({ proPlan: 'monthly', isPro: true }), 'Monthly');
        assert.equal(planLabelFor({ proPlan: 'trial', isPro: true }), 'Trial');
        assert.equal(planLabelFor({ proPlan: 'none', isPro: true }), 'Pro');
        assert.equal(planLabelFor({ proPlan: 'trial', isPro: false }), 'Trial'); // 2026-12-09: trial wazeh dikhe, premium kabhi nahi
        assert.equal(planLabelFor({ proPlan: 'none', isPro: false, role: 'vip' }), 'VIP');
        assert.equal(planLabelFor({}), 'Free');
        assert.equal(planLabelFor(null), 'Free');
    });

    it('expired only when a non-lifetime planExpiryDate is in the past', () => {
        assert.equal(planExpiredFor({ proPlan: 'monthly', planExpiryDate: PAST }), true);
        assert.equal(planExpiredFor({ proPlan: 'monthly', planExpiryDate: FUTURE }), false);
        assert.equal(planExpiredFor({ proPlan: 'lifetime', planExpiryDate: PAST }), false);
        assert.equal(planExpiredFor({ proPlan: 'monthly', planExpiryDate: null }), false);
        assert.equal(planExpiredFor(null), false);
    });
});

// --- summarizePayments -------------------------------------------------------

describe('summarizePayments', () => {
    it('aggregates per username: approved total, counts, newest = lastPayment', () => {
        const proofs = [
            { username: 'jalarkhichi', amount: 1000, method: 'jazzcash', status: 'pending', requestedPlan: 'CREDITS_100', createdAt: T4 },
            { username: 'jalarkhichi', amount: 400, method: 'easypaisa', status: 'approved', requestedPlan: 'LIFETIME', createdAt: T2 },
            { username: 'jalarkhichi', amount: 999, method: 'bank', status: 'rejected', requestedPlan: 'PRO', createdAt: T1 },
            { username: 'bilalbhatti', amount: 200, method: 'nayapay', status: 'approved', requestedPlan: 'CREDITS_10', createdAt: T3 }
        ];
        const byUser = summarizePayments(proofs);
        assert.equal(byUser.jalarkhichi.totalPaid, 400); // approved only
        assert.equal(byUser.jalarkhichi.approvedCount, 1);
        assert.equal(byUser.jalarkhichi.pendingCount, 1);
        assert.equal(byUser.jalarkhichi.rejectedCount, 1);
        assert.equal(byUser.jalarkhichi.lastPayment.amount, 1000);
        assert.equal(byUser.jalarkhichi.lastPayment.method, 'jazzcash');
        assert.equal(byUser.jalarkhichi.lastPayment.status, 'pending');
        assert.equal(byUser.jalarkhichi.lastPayment.requestedPlan, 'CREDITS_100');
        assert.equal(byUser.bilalbhatti.totalPaid, 200);
        // No image fields anywhere in the summary shape.
        const flat = JSON.stringify(byUser);
        assert.equal(flat.includes('screenshot'), false);
    });

    it('empty/undefined input -> empty map; missing username skipped', () => {
        assert.deepEqual(summarizePayments([]), {});
        assert.deepEqual(summarizePayments(undefined), {});
        assert.deepEqual(summarizePayments([{ amount: 5, status: 'approved' }]), {});
    });
});

// --- Mappers -----------------------------------------------------------------

describe('enriched mappers', () => {
    it('toSafeAppUser: credits/plan/usage copied, defaults safe, no secrets', () => {
        const u = toSafeAppUser(makeAppUser('prouser', {
            credits: 42, promoCredits: 7, creditsEarned: 120,
            isPro: true, proPlan: 'yearly', planExpiry: '2027-12-31',
            planExpiryDate: FUTURE, role: 'user',
            stats: { videosPatched: 13, videosEnhanced4K: 2 }
        }));
        assert.equal(u.credits, 42);
        assert.equal(u.promoCredits, 7);
        assert.equal(u.creditsEarned, 120);
        assert.equal(u.isPro, true);
        assert.equal(u.proPlan, 'yearly');
        assert.equal(u.planLabel, 'Yearly');
        assert.equal(u.planExpiryDate, FUTURE);
        assert.equal(u.planExpired, false);
        assert.equal(u.videosPatched, 13);
        assert.equal(u.videosEnhanced4K, 2);
        assert.equal(u.payments, null);
        assert.equal(u.passwordHash, undefined);
        assert.equal(u.token, undefined);
        assert.equal(u.customGeminiKey, undefined);
    });

    it('toSafeAppUser: legacy row without new fields -> 0/Free defaults', () => {
        const legacy = makeAppUser('legacy');
        delete legacy.credits; delete legacy.promoCredits; delete legacy.stats;
        delete legacy.isPro; delete legacy.proPlan;
        const u = toSafeAppUser(legacy);
        assert.equal(u.credits, 0);
        assert.equal(u.promoCredits, 0);
        assert.equal(u.videosPatched, 0);
        assert.equal(u.planLabel, 'Free');
        assert.equal(u.proPlan, 'none');
    });

    it('toSafeWebUser: enrichment keys present as null (no fake numbers)', () => {
        const u = toSafeWebUser(makeWebUser('site@kamaal.test', T2));
        assert.equal(u.source, 'web');
        assert.equal(u.credits, null);
        assert.equal(u.planLabel, null);
        assert.equal(u.videosPatched, null);
        assert.equal(u.payments, null);
        assert.equal(u.passwordHash, undefined);
    });
});

// --- listWebUsers with payments ----------------------------------------------

describe('listWebUsers payments enrichment', () => {
    let webModel, appModel, proofModel, h;
    beforeEach(() => {
        webModel = makeStubModel([makeWebUser('site@kamaal.test', T2)]);
        appModel = makeStubModel([
            makeAppUser('jalarkhichi', { createdAt: T3, credits: 0 }),
            makeAppUser('bilalbhatti', { createdAt: T1, credits: 9999999, isPro: true, proPlan: 'lifetime' })
        ]);
        proofModel = makeProofStub([
            { username: 'jalarkhichi', amount: 1000, method: 'jazzcash', status: 'pending', requestedPlan: 'CREDITS_100', createdAt: T4, screenshotData: 'data:image/jpeg;base64,SECRET' },
            { username: 'jalarkhichi', amount: 400, method: 'easypaisa', status: 'pending', requestedPlan: 'LIFETIME', createdAt: T2 },
            { username: 'someoneelse', amount: 5000, method: 'bank', status: 'approved', requestedPlan: 'PRO', createdAt: T3 }
        ]);
        h = createWebAuthHandlers({ WebUserModel: webModel, AppUserModel: appModel, PaymentProofModel: proofModel, db: onlineDb });
    });

    it('attaches per-user payments; query is username-scoped and excludes screenshots', async () => {
        const res = makeRes();
        await h.listWebUsers(makeReq(), res);
        assert.equal(res.statusCode, 200);
        const jala = res.body.users.find((u) => u.username === 'jalarkhichi');
        assert.equal(jala.payments.pendingCount, 2);
        assert.equal(jala.payments.totalPaid, 0);
        assert.equal(jala.payments.lastPayment.amount, 1000);
        const bilal = res.body.users.find((u) => u.username === 'bilalbhatti');
        assert.equal(bilal.payments, null); // no proofs -> stays null
        assert.equal(bilal.planLabel, 'Lifetime');
        // Other users' proofs never leak into the list.
        assert.equal(JSON.stringify(res.body).includes('someoneelse'), false);
        assert.equal(JSON.stringify(res.body).includes('SECRET'), false);
        // Query shape: $in over listed usernames + screenshot exclusion.
        assert.deepEqual(proofModel._lastFind.username.$in.sort(), ['bilalbhatti', 'jalarkhichi']);
        assert.equal(proofModel._lastSelect.includes('-screenshotData'), true);
    });

    it('payments model failure degrades to payments:null, list still 200', async () => {
        const broken = { find() { throw new Error('boom'); } };
        const h2 = createWebAuthHandlers({ WebUserModel: webModel, AppUserModel: appModel, PaymentProofModel: broken, db: onlineDb });
        const res = makeRes();
        await h2.listWebUsers(makeReq(), res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.count, 3);
        for (const u of res.body.users) assert.equal(u.payments, null);
    });

    it('PaymentProofModel null -> no query, payments null everywhere', async () => {
        const h3 = createWebAuthHandlers({ WebUserModel: webModel, AppUserModel: appModel, PaymentProofModel: null, db: onlineDb });
        const res = makeRes();
        await h3.listWebUsers(makeReq(), res);
        assert.equal(res.statusCode, 200);
        for (const u of res.body.users) assert.equal(u.payments, null);
    });
});

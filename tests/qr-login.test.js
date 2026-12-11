'use strict';
/**
 * QR LOGIN (2026-12-11) — create -> approve (phone) -> status poll
 * issues a session exactly once; wrong secret / expired / double-use
 * all refuse. Stub models, no DB.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

// env.js refuses to load without these (same dummy values other tests use).
process.env.JWT_SECRET = 'test-jwt-secret-for-qr-tests';
process.env.ADMIN_JWT_SECRET = 'test-admin-secret-for-qr-tests';

const { createQrLoginHandlers } = require('../src/controllers/qrLoginController');

function makeQrModel() {
    const rows = [];
    return {
        rows,
        async create(doc) { const r = { ...doc }; rows.push(r); return r; },
        async findOne(q) { return rows.find((r) => Object.entries(q).every(([k, v]) => r[k] === v)) || null; },
        async findOneAndUpdate(q, update) {
            const r = rows.find((x) => Object.entries(q).every(([k, v]) => x[k] === v));
            if (!r) return null;
            Object.assign(r, update.$set || {});
            return r;
        }
    };
}

function res() {
    const r = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    return r;
}

const USER = { _id: 'user-1', username: 'mozammil229', status: 'active', name: 'Mozammil', credits: 5 };
const UserModel = {
    async findById(id) { return id === USER._id ? USER : null; },
    async findOne(q) { return q.username === USER.username ? USER : null; }
};

function handlers(issueSession) {
    return createQrLoginHandlers({
        QrLoginSession: makeQrModel(),
        UserModel,
        db: { connect: async () => {}, isConnected: () => true },
        issueSession: issueSession || (async () => {})
    });
}

describe('QR login', () => {
    it('create -> approve -> status issues a session once', async () => {
        let issued = 0;
        const h = handlers(async () => { issued++; });
        const c = res();
        await h.create({}, c);
        assert.equal(c.statusCode, 200);
        assert.ok(c.body.qrId);
        assert.ok(c.body.loginUrl.includes(c.body.qrId));
        const secret = c.body.loginUrl.split('.').pop();
        assert.equal(secret.length, 64);

        // Phone approves with the secret.
        const a = res();
        await h.approve({ params: { qrId: c.body.qrId }, body: { secret }, user: { username: 'mozammil229' } }, a);
        assert.equal(a.statusCode, 200);
        assert.equal(a.body.success, true);

        // Browser poll: session issued, second poll says consumed.
        const s1 = res();
        await h.status({ params: { qrId: c.body.qrId } }, s1);
        assert.equal(s1.body.status, 'approved');
        assert.equal(s1.body.user.username, 'mozammil229');
        const s2 = res();
        await h.status({ params: { qrId: c.body.qrId } }, s2);
        assert.equal(s2.body.status, 'consumed');
        assert.equal(issued, 1); // session issued exactly once
    });

    it('wrong secret is refused on approve', async () => {
        const h = handlers();
        const c = res();
        await h.create({}, c);
        const a = res();
        await h.approve({ params: { qrId: c.body.qrId }, body: { secret: '00'.repeat(32) }, user: { username: 'mozammil229' } }, a);
        assert.equal(a.statusCode, 403);
    });

    it('expired QR is refused', async () => {
        const qr = makeQrModel();
        const h = createQrLoginHandlers({
            QrLoginSession: qr, UserModel,
            db: { connect: async () => {}, isConnected: () => true },
            issueSession: async () => {}
        });
        const c = res();
        await h.create({}, c);
        qr.rows[0].expiresAt = new Date(Date.now() - 1000);
        const a = res();
        const secret = c.body.loginUrl.split('.').pop();
        await h.approve({ params: { qrId: c.body.qrId }, body: { secret }, user: { username: 'mozammil229' } }, a);
        assert.equal(a.statusCode, 410);
        const s = res();
        await h.status({ params: { qrId: c.body.qrId } }, s);
        assert.equal(s.body.status, 'expired');
    });

    it('unknown QR id returns invalid', async () => {
        const h = handlers();
        const s = res();
        await h.status({ params: { qrId: 'nope' } }, s);
        assert.equal(s.statusCode, 404);
        assert.equal(s.body.status, 'invalid');
    });

    // QR FIX (2026-12-12): POST /pwa/auth/qr/create must pass the
    // csrfGuard even when the browser holds a STALE kamaal_access
    // cookie and sends no CSRF header (qrCreate sends none) — else
    // the QR image never appears and the screen shows "Session
    // expired. Please login again." (403 CSRF_INVALID).
    it('csrfGuard lets qr/create through with a stale access cookie and no CSRF header', async () => {
        const { csrfGuard } = require('../src/middleware/csrfGuard');
        let nextCalled = false;
        const req = {
            method: 'POST',
            path: '/pwa/auth/qr/create',
            headers: { cookie: 'kamaal_access=stale-expired-token' }
        };
        const r = res();
        csrfGuard(req, r, () => { nextCalled = true; });
        assert.equal(nextCalled, true);
        assert.equal(r.statusCode, 200);
    });
});

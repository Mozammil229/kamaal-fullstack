'use strict';
/** ADMIN POWER dead controls fix (2026-12-31, Fatima phase):
 * 1) New Year patch-offer toggle asal: OFF par 1-3 Jan bhi band,
 *    ON/default par active. December daily-credits wala purana
 *    newYearEnabled alag rehta hai (takrao nahi).
 * 2) Device reset par refresh session family + linked device +
 *    stored Android JWT revoke.
 * 3) admin.html stale labels/models/glass select saaf, ai-cost card.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = 'admin-power-test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'admin-power-test-admin-secret';
process.env.ADMIN_PASS = 'admin-power-test-admin-pass';
process.env.NODE_ENV = 'test';
process.env.ENGINE_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');

const offer = require('../src/services/newYearOffer');
const JAN1 = new Date('2027-01-01T12:00:00+05:00');

describe('new year toggle (pure)', () => {
    it('default/ON par 1 Jan active, OFF par band', () => {
        assert.equal(offer.offerState(JAN1).active, true);
        assert.equal(offer.offerState(JAN1, true).active, true);
        const off = offer.offerState(JAN1, false);
        assert.equal(off.active, false);
        assert.equal(off.enabled, false);
        assert.equal(offer.offerState(new Date('2026-12-31T12:00:00+05:00'), true).active, false);
    });
    it('admin.html stale cheezain saaf, ai-cost card maujood', () => {
        const h = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
        assert.ok(!h.includes('id="defaultGlassEngine"'), 'glass select gaya');
        assert.ok(!h.includes('1 credit per successful patch'), 'purana label gaya');
        assert.ok(h.includes('Fast 720p = 1 credit') && h.includes('Premium = 6 credits'));
        assert.ok(!h.includes('stays off until you turn it on'));
        assert.ok(!h.includes('value="gemini-2.5-flash"'));
        assert.ok(!h.includes('value="gemini-2.0-flash"'));
        assert.ok(!h.includes('value="gemini-1.5-pro"'));
        assert.ok(h.includes('value="gemini-3.5-flash-lite"'));
        assert.ok(h.includes('/api/admin/ai-cost') && h.includes('fetchAiCost'));
        assert.ok(h.includes('newYearOfferEnabled'));
    });
});

describe('admin power (in-memory mongo + express)', () => {
    let mongod, server, base, User, RefreshToken, Device, adminToken;
    const realFetch = globalThis.fetch;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        const env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        env.ENGINE_ENCRYPTION_KEY = process.env.ENGINE_ENCRYPTION_KEY;
        const app = require('../src/app');
        User = require('../src/models/User');
        RefreshToken = require('../src/models/RefreshToken');
        Device = require('../src/models/Device');
        await require('../src/config/db').connectToDatabase();
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;
        const login = await call('POST', '/api/admin/login', {
            username: 'admin', password: process.env.ADMIN_PASS,
        });
        assert.equal(login.status, 200);
        adminToken = login.json.token;
    });
    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        await require('mongoose').disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function call(method, p, body, { admin = false } = {}) {
        const headers = { 'content-type': 'application/json' };
        if (admin) headers['x-admin-key'] = adminToken;
        const resp = await realFetch(`${base}${p}`, {
            method, headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        let json = null;
        try { json = await resp.json(); } catch (_) {}
        return { status: resp.status, json };
    }

    it('toggle OFF save ho to loadOfferState + promo status band, ON par wapas', async () => {
        // Default: koi setting nahi = ON
        assert.equal((await offer.loadOfferState(JAN1)).active, true);
        let r = await call('POST', '/api/admin/promo/update',
            { promoCampaign: { newYearOfferEnabled: false } }, { admin: true });
        assert.equal(r.status, 200);
        assert.equal(r.json.promoCampaign.newYearOfferEnabled, false);
        assert.equal((await offer.loadOfferState(JAN1)).active, false);
        const st = await call('GET', '/api/promo/status');
        assert.equal(st.status, 200);
        assert.equal(st.json.newYearOffer.enabled, false);
        assert.equal(st.json.newYearOffer.active, false);
        r = await call('POST', '/api/admin/promo/update',
            { promoCampaign: { newYearOfferEnabled: true } }, { admin: true });
        assert.equal(r.status, 200);
        assert.equal((await offer.loadOfferState(JAN1)).active, true);
    });

    it('device reset refresh family + linked device + token revoke karta hai', async () => {
        const u = await User.create({
            username: 'reset-user', passwordHash: 'x'.repeat(20),
            credits: 10, deviceId: 'old-device', token: 'old-android-jwt',
        });
        await RefreshToken.create({
            tokenHash: 'hash-reset-1', userId: u._id, familyId: 'fam-1',
            deviceHash: 'devhash1', expiresAt: new Date(Date.now() + 86400000),
        });
        await RefreshToken.create({
            tokenHash: 'hash-reset-2', userId: u._id, familyId: 'fam-2',
            deviceHash: 'devhash2', expiresAt: new Date(Date.now() + 86400000),
        });
        await Device.create({
            deviceHash: 'devhash1', userId: u._id, sessionFamilyId: 'fam-1', revokedAt: null,
        });
        const r = await call('POST', '/api/admin/user/update',
            { username: 'reset-user', resetDevice: true }, { admin: true });
        assert.equal(r.status, 200);
        assert.equal(r.json.sessionsRevoked, 2);
        const fresh = await User.findById(u._id).lean();
        assert.equal(fresh.deviceId, '');
        assert.equal(fresh.token || '', '');
        const rows = await RefreshToken.find({ userId: u._id }).lean();
        assert.ok(rows.every((x) => x.revokedAt), 'saari refresh families revoked');
        const dev = await Device.findOne({ deviceHash: 'devhash1' }).lean();
        assert.equal(dev.sessionFamilyId, '');
        assert.ok(dev.revokedAt);
    });

    it('ai-cost endpoint shape panel ke liye asal hai', async () => {
        const r = await call('GET', '/api/admin/ai-cost', undefined, { admin: true });
        assert.equal(r.status, 200);
        assert.equal(r.json.success, true);
        assert.equal(typeof r.json.totalTokens, 'number');
        assert.equal(typeof r.json.totalEstimatedCostUsd, 'number');
        assert.ok(Array.isArray(r.json.users));
        const noAuth = await call('GET', '/api/admin/ai-cost');
        assert.equal(noAuth.status, 401);
    });
});

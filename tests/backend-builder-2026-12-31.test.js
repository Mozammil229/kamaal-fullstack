'use strict';
/** BACKEND BUILDER (2026-12-31): BH-02 hold TTL 45 minute + expired
 * hold recovery, BH-11 New Year aik malik, BH-21 admin status jagah,
 * F1 fileSize-if-sent gate, F10 pwa login Origin (login CSRF).
 * Asal Express + in-memory Mongo. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'backend-builder-test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'backend-builder-test-admin-secret';
process.env.ADMIN_PASS = 'backend-builder-admin-pass';
process.env.NODE_ENV = 'test';
process.env.GEMINI_API_KEY = 'test-gemini-key-1234567890';
process.env.ENGINE_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
delete process.env.CORS_ALLOW_TESTING_ORIGINS;

describe('pure: New Year aik malik (BH-11) + admin jagah (BH-21)', () => {
    it('purana newYearEnabled true ho tab bhi daily-credits claim 1-2 Jan band', () => {
        const promo = require('../src/services/promoService');
        // 12:00 PKT = 07:00Z
        assert.equal(promo.campaignState({ newYearEnabled: true }, new Date('2027-01-01T07:00:00Z')).active, false);
        assert.equal(promo.campaignState({ newYearEnabled: true }, new Date('2027-01-02T07:00:00Z')).active, false);
        assert.equal(promo.campaignState({ newYearEnabled: true }, new Date('2026-12-28T07:00:00Z')).active, false);
        assert.equal(promo.campaignState({ newYearEnabled: true }, new Date('2026-12-31T07:00:00Z')).active, false);
        // December window waisi ki waisi: 27 Dec active, title December.
        const dec27 = promo.campaignState({ newYearEnabled: true }, new Date('2026-12-27T07:00:00Z'));
        assert.equal(dec27.active, true);
        assert.equal(dec27.title, 'December Special');
    });
    it('naya offer 1-3 Jan roz 2 free, default ON, OFF par band, 4 Jan band', () => {
        const { offerState } = require('../src/services/newYearOffer');
        for (const d of ['2027-01-01', '2027-01-02', '2027-01-03']) {
            const s = offerState(new Date(`${d}T07:00:00Z`));
            assert.equal(s.active, true, d);
            assert.equal(s.enabled, true, d);
            assert.equal(s.dailyFree, 2, d);
        }
        assert.equal(offerState(new Date('2027-01-01T07:00:00Z'), false).active, false);
        assert.equal(offerState(new Date('2027-01-04T07:00:00Z')).active, false);
        assert.equal(offerState(new Date('2026-12-31T07:00:00Z')).active, false);
    });
    it('admin.html: New Year status promo form mein, AI form mein nahi; glass dead comment', () => {
        const h = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
        const statusIdx = h.indexOf('id="newYearOfferStatus"');
        assert.ok(statusIdx > h.indexOf('id="promoForm"'), 'status promo form ke baad');
        assert.ok(statusIdx < h.indexOf('id="whatsappTemplatesForm"'), 'status promo card ke andar');
        assert.ok(statusIdx < h.indexOf('id="aiConfigForm"'), 'status AI form se pehle/alag');
        assert.equal(h.split('id="newYearOfferStatus"').length - 1, 1, 'status sirf aik jagah');
        assert.ok(h.includes('defaultGlassEngine') && h.includes('DEAD'), 'glass dead comment maujood');
        assert.ok(!h.includes('id="defaultGlassEngine"'), 'glass control panel mein nahi (field remove bhi nahi)');
    });
});

describe('integration (in-memory mongo + express)', () => {
    let mongod, server, base, User, PatchAuthorization;
    const realFetch = globalThis.fetch;
    const { hashPassword, generateToken } = require('../src/controllers/authController');

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        const env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        env.ENGINE_ENCRYPTION_KEY = process.env.ENGINE_ENCRYPTION_KEY;
        const app = require('../src/app');
        User = require('../src/models/User');
        PatchAuthorization = require('../src/models/PatchAuthorization');
        await require('../src/config/db').connectToDatabase();
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;
    });
    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        await require('mongoose').disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function call(method, p, body, { token, headers = {} } = {}) {
        const resp = await realFetch(`${base}${p}`, {
            method,
            headers: {
                'content-type': 'application/json',
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...headers
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        let json = null;
        try { json = await resp.json(); } catch (_) {}
        return { status: resp.status, json };
    }
    async function makeUser(username, extra = {}) {
        const u = await User.create({
            username, passwordHash: hashPassword('password123'),
            credits: 10, status: 'active', proPlan: 'trial', ...extra
        });
        return { user: u, token: generateToken(username, u.tokenVersion) };
    }
    async function expireHold(authToken, minutesAgo) {
        await PatchAuthorization.updateOne(
            { token: authToken },
            { $set: { expiresAt: new Date(Date.now() - minutesAgo * 60000) } });
    }
    async function creditsOf(username) {
        const u = await User.findOne({ username }).lean();
        return u.credits;
    }

    it('BH-02: patch hold TTL ~45 minute, live hold ~10 minute', async () => {
        const { token } = await makeUser('bb_ttl', { credits: 5 });
        const before = Date.now();
        const a = await call('POST', '/api/authorize-patch', { requestId: 'bb-ttl-1' }, { token });
        assert.equal(a.status, 200, JSON.stringify(a.json));
        const row = await PatchAuthorization.findOne({ token: a.json.authToken }).lean();
        const ttlMin = (new Date(row.expiresAt).getTime() - before) / 60000;
        assert.ok(ttlMin > 44 && ttlMin < 46, `patch TTL ${ttlMin} minute`);
        const live = await call('POST', '/api/live/authorize-call', { requestId: 'bb-ttl-live' }, { token });
        assert.equal(live.status, 200, JSON.stringify(live.json));
        const liveRow = await PatchAuthorization.findOne({ token: live.json.authToken }).lean();
        const liveTtlMin = (new Date(liveRow.expiresAt).getTime() - before) / 60000;
        assert.ok(liveTtlMin > 9 && liveTtlMin < 11, `live TTL ${liveTtlMin} minute`);
    });

    it('BH-02 recovery: expired hold + wahi requestId confirm kamyab, sirf aik katauti', async () => {
        const { token } = await makeUser('bb_rec', { credits: 3 });
        const a = await call('POST', '/api/authorize-patch', { requestId: 'bb-rec-1' }, { token });
        assert.equal(a.status, 200, JSON.stringify(a.json));
        await expireHold(a.json.authToken, 5);
        const c = await call('POST', '/api/confirm-patch',
            { authToken: a.json.authToken, requestId: 'bb-rec-1' }, { token });
        assert.equal(c.status, 200, JSON.stringify(c.json));
        assert.equal(c.json.confirmed, true);
        assert.equal(c.json.recovered, true);
        assert.equal(await creditsOf('bb_rec'), 2, 'sirf 1 credit kata');
        const again = await call('POST', '/api/confirm-patch',
            { authToken: a.json.authToken, requestId: 'bb-rec-1' }, { token });
        assert.equal(again.status, 200, JSON.stringify(again.json));
        assert.equal(again.json.alreadyConfirmed, true);
        assert.equal(await creditsOf('bb_rec'), 2, 'dobara katauti nahi');
    });

    it('BH-02 recovery band raste: requestId gayab/ghalat/grace khatam = 410, paisa nahi katta', async () => {
        const { token } = await makeUser('bb_rec_no', { credits: 3 });
        const a = await call('POST', '/api/authorize-patch', { requestId: 'bb-no-1' }, { token });
        await expireHold(a.json.authToken, 5);
        const noId = await call('POST', '/api/confirm-patch', { authToken: a.json.authToken }, { token });
        assert.equal(noId.status, 410, JSON.stringify(noId.json));
        const wrong = await call('POST', '/api/confirm-patch',
            { authToken: a.json.authToken, requestId: 'bb-no-ghalat' }, { token });
        assert.equal(wrong.status, 410, JSON.stringify(wrong.json));
        await expireHold(a.json.authToken, 61);
        const late = await call('POST', '/api/confirm-patch',
            { authToken: a.json.authToken, requestId: 'bb-no-1' }, { token });
        assert.equal(late.status, 410, JSON.stringify(late.json));
        assert.equal(await creditsOf('bb_rec_no'), 3, 'koi katauti nahi');
    });

    it('BH-02 recovery: doosray live hold ka credit nahi chhinta (402), wo hold confirm hota hai', async () => {
        const { token } = await makeUser('bb_rec_hold', { credits: 1 });
        const a = await call('POST', '/api/authorize-patch', { requestId: 'bb-hold-a' }, { token });
        assert.equal(a.status, 200, JSON.stringify(a.json));
        await expireHold(a.json.authToken, 5);
        const b = await call('POST', '/api/authorize-patch', { requestId: 'bb-hold-b' }, { token });
        assert.equal(b.status, 200, JSON.stringify(b.json));
        const c = await call('POST', '/api/confirm-patch',
            { authToken: a.json.authToken, requestId: 'bb-hold-a' }, { token });
        assert.equal(c.status, 402, JSON.stringify(c.json));
        assert.equal(await creditsOf('bb_rec_hold'), 1, 'recovery ne paisa nahi kata');
        const cb = await call('POST', '/api/confirm-patch', { authToken: b.json.authToken }, { token });
        assert.equal(cb.status, 200, JSON.stringify(cb.json));
        assert.equal(await creditsOf('bb_rec_hold'), 0);
    });

    it('BH-02 recovery: parallel double confirm par bhi sirf aik katauti', async () => {
        const { token } = await makeUser('bb_rec_par', { credits: 3 });
        const a = await call('POST', '/api/authorize-patch', { requestId: 'bb-par-1' }, { token });
        await expireHold(a.json.authToken, 5);
        const [c1, c2] = await Promise.all([
            call('POST', '/api/confirm-patch', { authToken: a.json.authToken, requestId: 'bb-par-1' }, { token }),
            call('POST', '/api/confirm-patch', { authToken: a.json.authToken, requestId: 'bb-par-1' }, { token })
        ]);
        assert.ok([c1.status, c2.status].includes(200), `${c1.status}/${c2.status}`);
        assert.equal(await creditsOf('bb_rec_par'), 2, 'parallel par bhi sirf 1 kata');
    });

    it('BH-02 recovery: legacy row (paidAt field hi nahi) recovery nahi, 410', async () => {
        const { token } = await makeUser('bb_legacy', { credits: 3 });
        // Purana authorize-deduct model: credit authorize par kat chuka
        // ho sakta tha — aisi row par dobara katauti double-charge hoti.
        await PatchAuthorization.create({
            token: 'bb-legacy-token', username: 'bb_legacy', requestId: 'bb-legacy-1',
            purpose: 'patch', used: false, creditCost: 1,
            expiresAt: new Date(Date.now() - 5 * 60000)
        });
        const c = await call('POST', '/api/confirm-patch',
            { authToken: 'bb-legacy-token', requestId: 'bb-legacy-1' }, { token });
        assert.equal(c.status, 410, JSON.stringify(c.json));
        assert.equal(await creditsOf('bb_legacy'), 3);
    });

    it('F1: methodId gayab + fileSize bheja to size gate lagega; Android {requestId} waisa hi', async () => {
        const { token } = await makeUser('bb_f1', { credits: 5 });
        const big = await call('POST', '/api/authorize-patch',
            { requestId: 'bb-f1-big', fileSizeBytes: 200 * 1024 * 1024 }, { token });
        assert.equal(big.status, 403, JSON.stringify(big.json));
        assert.equal(big.json.code, 'NEEDS_PRO');
        const huge = await call('POST', '/api/authorize-patch',
            { requestId: 'bb-f1-huge', fileSizeBytes: 2 * 1024 * 1024 * 1024 }, { token });
        assert.equal(huge.status, 413, JSON.stringify(huge.json));
        assert.equal(huge.json.code, 'TOO_LARGE');
        const android = await call('POST', '/api/authorize-patch', { requestId: 'bb-f1-android' }, { token });
        assert.equal(android.status, 200, JSON.stringify(android.json));
        const small = await call('POST', '/api/authorize-patch',
            { requestId: 'bb-f1-small', fileSizeBytes: 1024 }, { token });
        assert.equal(small.status, 200, JSON.stringify(small.json));
    });

    it('F10: pwa login ajnabi Origin production mein 403, groups.id chalta hai', async () => {
        await makeUser('bb_login', { credits: 5 });
        const prev = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            const foreign = await call('POST', '/api/pwa/auth/login',
                { username: 'bb_login', password: 'password123' },
                { headers: { origin: 'https://evil.example.com' } });
            assert.equal(foreign.status, 403, JSON.stringify(foreign.json));
            const legit = await call('POST', '/api/pwa/auth/login',
                { username: 'bb_login', password: 'password123' },
                { headers: { origin: 'https://kammal.groups.id' } });
            assert.equal(legit.status, 200, JSON.stringify(legit.json));
            const noOrigin = await call('POST', '/api/pwa/auth/login',
                { username: 'bb_login', password: 'password123' });
            assert.equal(noOrigin.status, 200, JSON.stringify(noOrigin.json));
        } finally {
            process.env.NODE_ENV = prev;
        }
    });
});

'use strict';
/** FATIMA FIX PHASE (2026-12-31): specialist findings H1/H3/H4/H5/H7,
 * M1/M2/M3/M4/M5/M6, L1, referral M1, admin look.
 * Live mint ka Google call stub hai (fetch intercept), baqi asal
 * Express + in-memory Mongo. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'fatima-fix-test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'fatima-fix-test-admin-secret';
process.env.ADMIN_PASS = 'fatima-fix-admin-pass';
process.env.NODE_ENV = 'test';
process.env.GEMINI_API_KEY = 'test-gemini-key-1234567890';
process.env.ENGINE_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
delete process.env.CORS_ALLOW_TESTING_ORIGINS;

describe('pure helpers', () => {
    it('evictBuckets flood par asal bucket nahi urata (L1)', () => {
        const { evictBuckets } = require('../src/middleware/rateLimit');
        const m = new Map();
        m.set('victim', { start: Date.now(), count: 9 });
        for (let i = 0; i < 6000; i++) m.set('flood' + i, { start: Date.now(), count: 1 });
        evictBuckets(m, { windowMs: 60000, keepKey: 'flood5999' });
        assert.equal(m.size, 5000);
        assert.equal(m.get('victim').count, 9);
    });
    it('clientIp raw x-forwarded-for spoof nahi manta (M3)', () => {
        const { clientIp } = require('../src/utils/clientIp');
        const req = { headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' }, ip: '9.9.9.9', socket: {} };
        assert.equal(clientIp(req), '9.9.9.9');
        const req2 = { headers: { 'x-real-ip': '8.8.8.8', 'x-forwarded-for': '1.2.3.4' }, ip: '9.9.9.9' };
        assert.equal(clientIp(req2), '8.8.8.8');
    });
    it('CORS origins sirf groups.id + admin, testing default band (M4)', () => {
        const { allowedOrigins, isAllowedOrigin } = require('../src/utils/allowedOrigins');
        assert.ok(isAllowedOrigin('https://kammal.groups.id'));
        assert.ok(isAllowedOrigin('https://kamaal-fullstack-ten.vercel.app'));
        assert.equal(isAllowedOrigin('https://mozammil229.github.io'), false);
        assert.equal(isAllowedOrigin('https://kamaal-patcher-antigravity.vercel.app'), false);
        assert.ok(allowedOrigins().length >= 2);
    });
    it('referral link default groups.id (M4)', () => {
        const { referralLink } = require('../src/controllers/referralController');
        assert.ok(referralLink('KML-ABC123').startsWith('https://kammal.groups.id/'));
    });
    it('toSafeUser mein token nahi (M2)', () => {
        const { toSafeUser } = require('../src/controllers/authController');
        const safe = toSafeUser({ _id: 'x', username: 'u', token: 'secret-token', credits: 5 });
        assert.equal(safe.token, undefined);
    });
    it('admin.html look: dvh, safe-area, 16px/44px, self-host, aria (Phase4)', () => {
        const h = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
        assert.ok(h.includes('100dvh') && h.includes('viewport-fit=cover'));
        assert.ok(h.includes('env(safe-area-inset-bottom)'));
        assert.ok(h.includes('font-size: 16px !important'));
        assert.ok(h.includes(':focus-visible'));
        assert.ok(h.includes('/css/font-awesome.min.css') && h.includes('/css/admin-fonts.css'));
        assert.ok(!h.includes('cdnjs.cloudflare.com') && !h.includes('fonts.googleapis.com'));
        assert.ok(h.includes('role="dialog"') && h.includes('aria-modal="true"'));
        assert.ok(fs.existsSync(path.join(__dirname, '..', 'public', 'fonts', 'fa-solid-900.woff2')));
        assert.ok(fs.existsSync(path.join(__dirname, '..', 'public', 'css', 'admin-fonts.css')));
    });
});

describe('integration (in-memory mongo + express)', () => {
    let mongod, server, base, User, AppConfig, PatchAuthorization, Transaction;
    let adminToken;
    const realFetch = globalThis.fetch;
    const { hashPassword, generateToken } = require('../src/controllers/authController');

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        const env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        env.ENGINE_ENCRYPTION_KEY = process.env.ENGINE_ENCRYPTION_KEY;
        // Google Live mint stub — sirf auth_tokens wala call.
        globalThis.fetch = async (url, opts) => {
            if (String(url).includes('generativelanguage.googleapis.com')) {
                return { ok: true, status: 200, json: async () => ({ name: 'auth_tokens/test-token' }) };
            }
            return realFetch(url, opts);
        };
        const app = require('../src/app');
        User = require('../src/models/User');
        AppConfig = require('../src/models/AppConfig');
        PatchAuthorization = require('../src/models/PatchAuthorization');
        Transaction = require('../src/models/Transaction');
        await require('../src/config/db').connectToDatabase();
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;
        const login = await call('POST', '/api/admin/login', { username: 'admin', password: process.env.ADMIN_PASS });
        assert.equal(login.status, 200, JSON.stringify(login.json));
        adminToken = login.json.token;
    });
    after(async () => {
        globalThis.fetch = realFetch;
        if (server) await new Promise((r) => server.close(r));
        await require('mongoose').disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function call(method, p, body, { token, admin = false, headers = {} } = {}) {
        const resp = await realFetch(`${base}${p}`, {
            method,
            headers: {
                'content-type': 'application/json',
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...(admin ? { 'x-admin-key': adminToken } : {}),
                ...headers
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        let json = null;
        try { json = await resp.json(); } catch (_) {}
        return { status: resp.status, json, headers: resp.headers, setCookies: resp.headers.getSetCookie ? resp.headers.getSetCookie() : [] };
    }
    async function makeUser(username, extra = {}) {
        const u = await User.create({
            username, passwordHash: hashPassword('password123'),
            credits: 10, status: 'active', proPlan: 'trial', ...extra
        });
        return { user: u, token: generateToken(username, u.tokenVersion) };
    }
    async function setConfig(patch) {
        await require('../src/controllers/configController').getActiveConfig();
        await AppConfig.updateOne({ key: 'global_config' }, { $set: patch });
        require('../src/middleware/featureGate')._resetGateCache();
    }

    it('H7+M2: register cookie session deta hai, user object mein token nahi, /api/me saaf', async () => {
        const r = await call('POST', '/api/auth/register', { username: 'fatima_new', password: 'password123' });
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.ok(r.json.token, 'top-level token barqarar');
        assert.equal(r.json.user.token, undefined);
        const names = r.setCookies.map((c) => c.split('=')[0]);
        assert.ok(names.includes('kamaal_access') && names.includes('kamaal_refresh') && names.includes('kamaal_csrf'),
            `register cookies: ${names.join(',')}`);
        const me = await call('GET', '/api/me', undefined, { token: r.json.token });
        assert.equal(me.status, 200);
        assert.equal(me.json.user.token, undefined);
    });

    it('M1: admin set-password ke baad purana token mar jata hai, naya login chalta hai', async () => {
        const { user, token } = await makeUser('fatima_tv');
        const ok = await call('GET', '/api/me', undefined, { token });
        assert.equal(ok.status, 200);
        const sp = await call('POST', `/api/admin/users/${user._id}/set-password`,
            { newPassword: 'newpassword123', source: 'app' }, { admin: true });
        assert.equal(sp.status, 200, JSON.stringify(sp.json));
        const dead = await call('GET', '/api/me', undefined, { token });
        assert.equal(dead.status, 401);
        const login = await call('POST', '/api/login', { username: 'fatima_tv', password: 'newpassword123' });
        assert.equal(login.status, 200, JSON.stringify(login.json));
        const me2 = await call('GET', '/api/me', undefined, { token: login.json.token });
        assert.equal(me2.status, 200);
    });

    it('M1: logout-everywhere purane bearer ko bhi marta hai', async () => {
        const { token } = await makeUser('fatima_out');
        const out = await call('POST', '/api/pwa/auth/logout-everywhere', {}, { token });
        assert.equal(out.status, 200, JSON.stringify(out.json));
        const dead = await call('GET', '/api/me', undefined, { token });
        assert.equal(dead.status, 401);
    });

    it('H1: 0-credit mint 402, auto-hold mint 1 credit kata, roz hadd par doosra mint 429', async () => {
        const broke = await makeUser('fatima_broke', { credits: 0 });
        const no = await call('POST', '/api/live/token', {}, { token: broke.token });
        assert.equal(no.status, 402, JSON.stringify(no.json));

        const { token } = await makeUser('fatima_live', { credits: 5 });
        const mint = await call('POST', '/api/live/token', {}, { token });
        assert.equal(mint.status, 200, JSON.stringify(mint.json));
        assert.ok(mint.json.token);
        const u = await User.findOne({ username: 'fatima_live' }).lean();
        assert.equal(u.credits, 4, 'auto-hold confirm se 1 kata');
        assert.equal(u.liveMintsToday, 1);
        // Window ke andar doosra mint = reconnect (wahi call, credit nahi).
        const second = await call('POST', '/api/live/token', {}, { token });
        assert.equal(second.status, 200, JSON.stringify(second.json));
        // Window guzar jaye to roz hadd: naya mint 429, credit nahi kata.
        await PatchAuthorization.updateMany(
            { username: 'fatima_live' },
            { $set: { liveMintClaimAt: new Date(Date.now() - 11 * 60000) } });
        const third = await call('POST', '/api/live/token', {}, { token });
        assert.equal(third.status, 429, JSON.stringify(third.json));
        const u2 = await User.findOne({ username: 'fatima_live' }).lean();
        assert.equal(u2.credits, 4, 'hadd par credit nahi kata');
    });

    it('H1: authorize hold claim, authToken se doosra mint 409, confirm ke baad reconnect mint jaiz', async () => {
        const { token } = await makeUser('fatima_hold', { credits: 5, proPlan: 'lifetime', isPro: true });
        const auth = await call('POST', '/api/live/authorize-call', { requestId: 'live-hold-1' }, { token });
        assert.equal(auth.status, 200, JSON.stringify(auth.json));
        const mint = await call('POST', '/api/live/token', { authToken: auth.json.authToken }, { token });
        assert.equal(mint.status, 200, JSON.stringify(mint.json));
        const again = await call('POST', '/api/live/token', { authToken: auth.json.authToken }, { token });
        assert.equal(again.status, 409, 'aik hold se doosra mint confirm se pehle fail');
        const confirm = await call('POST', '/api/live/confirm-call', { authToken: auth.json.authToken }, { token });
        assert.equal(confirm.status, 200, JSON.stringify(confirm.json));
        const reconnect = await call('POST', '/api/live/token', {}, { token });
        assert.equal(reconnect.status, 200, JSON.stringify(reconnect.json));
        const u = await User.findOne({ username: 'fatima_hold' }).lean();
        assert.equal(u.credits, 4, 'sirf aik credit kata, reconnect muft wahi call');
    });

    it('H3: sasta hold Premium par requestId reuse 409; PWA origin method lazmi; Android baghair method ok', async () => {
        const { token } = await makeUser('fatima_h3', { credits: 20, proPlan: 'lifetime', isPro: true });
        const cheap = await call('POST', '/api/authorize-patch',
            { requestId: 'h3-1', methodId: 'patchKrypton', fileSizeBytes: 1000 }, { token });
        assert.equal(cheap.status, 200, JSON.stringify(cheap.json));
        const reuse = await call('POST', '/api/authorize-patch',
            { requestId: 'h3-1', methodId: 'patchCombo7', fileSizeBytes: 1000 }, { token });
        assert.equal(reuse.status, 409, JSON.stringify(reuse.json));
        const pwa = await call('POST', '/api/authorize-patch', { requestId: 'h3-2' },
            { token, headers: { origin: 'https://kammal.groups.id' } });
        assert.equal(pwa.status, 400);
        assert.equal(pwa.json.code, 'METHOD_REQUIRED');
        const android = await call('POST', '/api/authorize-patch', { requestId: 'h3-3' }, { token });
        assert.equal(android.status, 200, JSON.stringify(android.json));
    });

    it('H4: support {text} qabool, deviceId baghair bhi', async () => {
        const { token } = await makeUser('fatima_sup');
        const r = await call('POST', '/api/support/send', { text: 'Assalamualaikum, madad chahiye' }, { token });
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.equal(r.json.message, 'Assalamualaikum, madad chahiye');
        const r2 = await call('POST', '/api/messages', { text: 'doosra message' }, { token });
        assert.equal(r2.status, 200, JSON.stringify(r2.json));
    });

    it('H5: maintenance freeze authorize/confirm/payment band; flags asal gate', async () => {
        const { token } = await makeUser('fatima_h5', { credits: 20 });
        const auth = await call('POST', '/api/authorize-patch', { requestId: 'h5-1' }, { token });
        assert.equal(auth.status, 200);
        await setConfig({ 'maintenance.enabled': true, 'maintenance.message': 'Freeze test' });
        try {
            const a = await call('POST', '/api/authorize-patch', { requestId: 'h5-2' }, { token });
            assert.equal(a.status, 503, JSON.stringify(a.json));
            const c = await call('POST', '/api/confirm-patch', { authToken: auth.json.authToken }, { token });
            assert.equal(c.status, 503, JSON.stringify(c.json));
            const pay = await call('POST', '/api/payment/submit-proof',
                { method: 'easypaisa', transactionId: '12345678901', amount: 200, requestedPlan: 'CREDITS_10' }, { token });
            assert.equal(pay.status, 503, JSON.stringify(pay.json));
        } finally {
            await setConfig({ 'maintenance.enabled': false });
        }
        await setConfig({ 'featureFlags.videoPatching': false, 'featureFlags.paymentUpload': false, 'featureFlags.referralSystem': false });
        try {
            const a = await call('POST', '/api/authorize-patch', { requestId: 'h5-3' }, { token });
            assert.equal(a.status, 403, JSON.stringify(a.json));
            const pay = await call('POST', '/api/payment/submit-proof',
                { method: 'easypaisa', transactionId: '12345678902', amount: 200, requestedPlan: 'CREDITS_10' }, { token });
            assert.equal(pay.status, 403, JSON.stringify(pay.json));
        } finally {
            await setConfig({ 'featureFlags.videoPatching': true, 'featureFlags.paymentUpload': true, 'featureFlags.referralSystem': true });
        }
    });

    it('M5: admin credits negative/fractional 400; zyada deduct par ledger delta asal', async () => {
        const { user } = await makeUser('fatima_m5', { credits: 3 });
        const neg = await call('POST', '/api/admin/user/update',
            { username: 'fatima_m5', credits: -5, creditAction: 'add' }, { admin: true });
        assert.equal(neg.status, 400, JSON.stringify(neg.json));
        const frac = await call('POST', '/api/admin/user/update',
            { username: 'fatima_m5', credits: 1.5, creditAction: 'add' }, { admin: true });
        assert.equal(frac.status, 400);
        const ded = await call('POST', '/api/admin/user/update',
            { username: 'fatima_m5', credits: 10, creditAction: 'deduct' }, { admin: true });
        assert.equal(ded.status, 200, JSON.stringify(ded.json));
        const u = await User.findOne({ username: 'fatima_m5' }).lean();
        assert.equal(u.credits, 0);
        const tx = await Transaction.findOne({ username: 'fatima_m5', type: 'admin_deduct' }).lean();
        assert.equal(tx.creditsChange, -3, 'ledger delta asal kata hua');
        assert.ok(user);
    });

    it('Referral M1: purana account apply 403, banned referrer grant band, device header farming band', async () => {
        const referrer = await makeUser('fatima_ref', { referralCode: 'KML-REF001', credits: 0 });
        const old = await makeUser('fatima_old', { createdAt: new Date(Date.now() - 30 * 86400000) });
        const rOld = await call('POST', '/api/referral/apply', { code: 'KML-REF001' }, { token: old.token });
        assert.equal(rOld.status, 403, JSON.stringify(rOld.json));

        await User.updateOne({ username: 'fatima_ref' }, { $set: { status: 'banned' } });
        const fresh = await makeUser('fatima_fresh');
        const rBanned = await call('POST', '/api/referral/apply', { code: 'KML-REF001' }, { token: fresh.token });
        assert.equal(rBanned.status, 403, JSON.stringify(rBanned.json));
        await User.updateOne({ username: 'fatima_ref' }, { $set: { status: 'active' } });
        assert.ok(referrer);

        // Device header: pehla register referral le, doosra wahi device = nahi.
        const h = { 'x-kamaal-device-id': 'fatima-device-1' };
        const reg1 = await call('POST', '/api/auth/register',
            { username: 'fatima_dev1', password: 'password123', referralCode: 'KML-REF001' }, { headers: h });
        assert.equal(reg1.status, 200, JSON.stringify(reg1.json));
        assert.equal(reg1.json.referralApplied, true);
        const reg2 = await call('POST', '/api/auth/register',
            { username: 'fatima_dev2', password: 'password123', referralCode: 'KML-REF001' }, { headers: h });
        assert.equal(reg2.status, 200, JSON.stringify(reg2.json));
        assert.equal(reg2.json.referralApplied, false, 'wahi device doosri bar referral nahi');
    });

    it('M4 CORS: github.io ko ACAO nahi, groups.id ko hai', async () => {
        const bad = await call('GET', '/', undefined, { headers: { origin: 'https://mozammil229.github.io' } });
        assert.equal(bad.headers.get('access-control-allow-origin'), null);
        const good = await call('GET', '/', undefined, { headers: { origin: 'https://kammal.groups.id' } });
        assert.equal(good.headers.get('access-control-allow-origin'), 'https://kammal.groups.id');
    });

    it('M6 engine: Premium method hold par Trial user ko key nahi', async () => {
        const { token } = await makeUser('fatima_eng', { credits: 20, proPlan: 'trial' });
        await PatchAuthorization.create({
            token: 'eng-hold-1', username: 'fatima_eng', purpose: 'patch',
            methodId: 'patchCombo7', creditCost: 6, used: false,
            expiresAt: new Date(Date.now() + 600000)
        });
        const r = await call('GET', '/api/engine/key?authToken=eng-hold-1', undefined, { token });
        assert.equal(r.status, 403, JSON.stringify(r.json));
        assert.equal(r.json.code, 'NEEDS_PRO');
    });
});

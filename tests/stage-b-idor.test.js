// STAGE B (2026-12-05) — access-control / IDOR suite + auth-migration
// checks. Real Express app + real Mongoose against mongodb-memory-server
// (same pattern as antigravity-profile-engine.test.js). TWO isolated
// accounts (idor_a / idor_b) prove user B can never read, spend, confirm,
// release, rebind or fetch user A's payments, credits, devices,
// transactions or screenshots. Also covers the Stage B additions:
//   - POST /api/pwa/auth/exchange (legacy Bearer -> cookie session,
//     legacy token revoked, pwa-access token refused)
//   - POST /api/auth/google also sets the PWA cookie session (additive;
//     the legacy {token, user} body is unchanged)
//   - device rebind-hijack guard (bound device keeps its owner)
//   - /api/register alias rate limit + legacy per-identifier login limit
// Credits hold/commit/release semantics and the exact-price payment
// check are asserted UNCHANGED (hold moves nothing, confirm deducts
// exactly 1, wrong price -> 400).
//
// Run: `node --test tests/stage-b-idor.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'stage-b-test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'stage-b-test-admin-secret';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const GOOGLE_CLIENT_ID = '645791023875-imbubgfcfks5i1dbaodd0rd0er7ts8i8.apps.googleusercontent.com';
const TINY_JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

// Google tokeninfo stub (same pattern as antigravity-google-login.test.js)
const realFetch = globalThis.fetch;
let tokeninfoPayload = null;
globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://oauth2.googleapis.com/tokeninfo')) {
        if (!tokeninfoPayload) return new Response('{"error":"invalid_token"}', { status: 400 });
        return new Response(JSON.stringify(tokeninfoPayload), {
            status: 200,
            headers: { 'content-type': 'application/json' }
        });
    }
    return realFetch(url, opts);
};

describe('Stage B IDOR + auth migration', () => {
    let mongod, server, base, User, Transaction, Device, PaymentProof;
    let tokenA, tokenB, tokenC, userA, userB, adminToken;
    let proofIdA;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        require('../src/config/env').MONGODB_URI = mongod.getUri();
        require('../src/config/env').ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;
        const app = require('../src/app');
        User = require('../src/models/User');
        Transaction = require('../src/models/Transaction');
        Device = require('../src/models/Device');
        PaymentProof = require('../src/models/PaymentProof');
        await require('../src/config/db').connectToDatabase();
        await User.collection.createIndex({ username: 1 }, { unique: true });
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;

        const regA = await call('POST', '/api/auth/register', null, { username: 'idor_a', password: 'password123', email: 'a@idor.example.com' });
        assert.equal(regA.status, 200, JSON.stringify(regA.json));
        tokenA = regA.json.token; userA = regA.json.user;
        const regB = await call('POST', '/api/auth/register', null, { username: 'idor_b', password: 'password123', email: 'b@idor.example.com' });
        assert.equal(regB.status, 200, JSON.stringify(regB.json));
        tokenB = regB.json.token; userB = regB.json.user;
        const regC = await call('POST', '/api/auth/register', null, { username: 'idor_c', password: 'password123', email: 'c@idor.example.com' });
        assert.equal(regC.status, 200, JSON.stringify(regC.json));
        tokenC = regC.json.token;

        // Known balances: A=5, B=3.
        await User.updateOne({ username: 'idor_a' }, { $set: { credits: 5 } });
        await User.updateOne({ username: 'idor_b' }, { $set: { credits: 3 } });

        await Transaction.create([
            { username: 'idor_a', type: 'usage_deduct', creditsChange: -1, newBalance: 4, description: 'Patch A', adminUser: 'Admin A' },
            { username: 'idor_b', type: 'usage_deduct', creditsChange: -1, newBalance: 2, description: 'Patch B', adminUser: 'Admin B' }
        ]);
        await Device.create([
            { deviceHash: 'a'.repeat(64), displayId: 'KML-AAAA', userId: userA.id, model: 'Pixel 8', appVersion: '1.0.0' },
            { deviceHash: 'b'.repeat(64), displayId: 'KML-BBBB', userId: userB.id, model: 'Galaxy S24', appVersion: '1.0.0' }
        ]);

        adminToken = jwt.sign(
            { sub: 'admin', role: 'admin', iss: 'kammal-auth', jti: crypto.randomBytes(16).toString('hex') },
            process.env.ADMIN_JWT_SECRET,
            { expiresIn: '1h' }
        );
    });

    after(async () => {
        globalThis.fetch = realFetch;
        if (server) await new Promise((r) => server.close(r));
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function call(method, path, token, body, extraHeaders) {
        const resp = await realFetch(`${base}${path}`, {
            method,
            headers: {
                'content-type': 'application/json',
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...(extraHeaders || {})
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return {
            status: resp.status,
            json: await resp.json().catch(() => ({})),
            setCookies: typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : []
        };
    }

    function cookieHeader(setCookies) {
        return setCookies.map((c) => c.split(';')[0]).join('; ');
    }

    async function balance(username) {
        const u = await User.findOne({ username }).select('credits').lean();
        return u.credits;
    }

    it('credits: B reads only B balance; anonymous is 401', async () => {
        const b = await call('GET', '/api/credits', tokenB);
        assert.equal(b.status, 200);
        assert.equal(b.json.credits, 3);
        const anon = await call('GET', '/api/credits', null);
        assert.equal(anon.status, 401);
    });

    it('credits: B cannot confirm or release A hold (404); A confirm deducts exactly 1, repeat is free', async () => {
        const auth = await call('POST', '/api/authorize-patch', tokenA, {});
        assert.equal(auth.status, 200, JSON.stringify(auth.json));
        assert.equal(await balance('idor_a'), 5, 'hold must not move credits');
        const authToken = auth.json.authToken;
        assert.ok(authToken);

        const bConfirm = await call('POST', '/api/confirm-patch', tokenB, { authToken });
        assert.equal(bConfirm.status, 404);
        const bRelease = await call('POST', '/api/release-patch', tokenB, { authToken });
        assert.equal(bRelease.status, 404);
        assert.equal(await balance('idor_a'), 5);
        assert.equal(await balance('idor_b'), 3);

        const aConfirm = await call('POST', '/api/confirm-patch', tokenA, { authToken });
        assert.equal(aConfirm.status, 200, JSON.stringify(aConfirm.json));
        assert.equal(await balance('idor_a'), 4, 'confirm deducts exactly 1');
        const again = await call('POST', '/api/confirm-patch', tokenA, { authToken });
        assert.equal(again.status, 200);
        assert.equal(again.json.alreadyConfirmed, true);
        assert.equal(await balance('idor_a'), 4, 'repeat confirm deducts nothing');
    });

    it('credits: B cannot release A live hold; A release frees it with no deduction', async () => {
        const auth = await call('POST', '/api/authorize-patch', tokenA, {});
        assert.equal(auth.status, 200);
        const bRelease = await call('POST', '/api/release-patch', tokenB, { authToken: auth.json.authToken });
        assert.equal(bRelease.status, 404);
        const aRelease = await call('POST', '/api/release-patch', tokenA, { authToken: auth.json.authToken });
        assert.equal(aRelease.status, 200);
        assert.equal(await balance('idor_a'), 4);
    });

    it('credits: deduct ignores body username — B deducts B only', async () => {
        const d = await call('POST', '/api/credits/deduct', tokenB, { amount: 1, reason: 'test', username: 'idor_a' });
        assert.equal(d.status, 200, JSON.stringify(d.json));
        assert.equal(await balance('idor_b'), 2);
        assert.equal(await balance('idor_a'), 4);
    });

    it('transactions: B sees only own rows even with ?username=idor_a', async () => {
        const t = await call('GET', '/api/my/transactions?username=idor_a', tokenB);
        assert.equal(t.status, 200);
        assert.ok(t.json.transactions.every((r) => r.description !== 'Patch A'));
        assert.ok(t.json.transactions.some((r) => r.description === 'Patch B'));
        assert.ok(!JSON.stringify(t.json).includes('Admin A'), 'adminUser internals never leak');
    });

    it('devices: B sees only own devices, deviceHash never returned', async () => {
        const d = await call('GET', '/api/my/devices', tokenB);
        assert.equal(d.status, 200);
        assert.equal(d.json.devices.length, 1);
        assert.equal(d.json.devices[0].displayId, 'KML-BBBB');
        assert.ok(!JSON.stringify(d.json).includes('b'.repeat(64)));
    });

    it('devices: B cannot rebind A device (Stage B hijack guard)', async () => {
        const r = await call('POST', '/api/device/register', tokenB, {
            deviceHash: 'a'.repeat(64), displayId: 'KML-EVIL', model: 'Evil', appVersion: '9.9'
        });
        assert.equal(r.status, 200);
        assert.equal(r.json.displayId, 'KML-AAAA', 'bound device displayId must not be overwritten by another user');
        const row = await Device.findOne({ deviceHash: 'a'.repeat(64) }).lean();
        assert.equal(String(row.userId), String(userA.id), 'binding must stay with A');
    });

    it('profile: B PATCH with body username=idor_a changes only B', async () => {
        const before = await User.findOne({ username: 'idor_a' }).select('name').lean();
        const p = await call('PATCH', '/api/me/profile', tokenB, { name: 'Bee Renamed', username: 'idor_a' });
        assert.equal(p.status, 200, JSON.stringify(p.json));
        assert.equal(p.json.user.username, 'idor_b');
        const after = await User.findOne({ username: 'idor_a' }).select('name').lean();
        assert.equal(after.name, before.name);
        const anon = await call('PATCH', '/api/me/profile', null, { name: 'X' });
        assert.equal(anon.status, 401);
    });

    it('payments: exact-price check intact; proof owned by submitter; screenshot admin-only', async () => {
        const wrongPrice = await call('POST', '/api/payment/submit-proof', tokenA, {
            method: 'jazzcash', transactionId: '12345678901', amount: 999, requestedPlan: 'CREDITS_10', screenshotData: TINY_JPEG
        });
        assert.equal(wrongPrice.status, 400, 'wrong package price must be rejected');

        const ok = await call('POST', '/api/payment/submit-proof', tokenA, {
            method: 'jazzcash', transactionId: '12345678901', amount: 200, requestedPlan: 'CREDITS_10', screenshotData: TINY_JPEG
        });
        assert.equal(ok.status, 200, JSON.stringify(ok.json));
        proofIdA = ok.json.proofId;
        const row = await PaymentProof.findById(proofIdA).lean();
        assert.equal(row.username, 'idor_a');

        const bShot = await call('GET', `/api/admin/payments/${proofIdA}/screenshot`, tokenB);
        assert.equal(bShot.status, 401, 'user token must never fetch a payment screenshot');
        const anonShot = await call('GET', `/api/admin/payments/${proofIdA}/screenshot`, null);
        assert.equal(anonShot.status, 401);
        const adminShot = await call('GET', `/api/admin/payments/${proofIdA}/screenshot`, adminToken);
        assert.equal(adminShot.status, 200);
        assert.equal(adminShot.json.screenshotData, TINY_JPEG);
    });

    it('admin routes: user token rejected everywhere; crash list admin-only', async () => {
        for (const path of ['/api/admin/users', '/api/admin/transactions', '/api/admin/payments/list', '/api/admin/crash-reports']) {
            const r = await call('GET', path, tokenB);
            assert.equal(r.status, 401, `${path} must reject a user token`);
        }
        const crashAnon = await call('POST', '/api/crash-reports', null, { stackTrace: 'boom' });
        assert.equal(crashAnon.status, 401);
        const crashOk = await call('POST', '/api/crash-reports', tokenB, { stackTrace: 'boom at test' });
        assert.equal(crashOk.status, 201);
    });

    it('engine key: anonymous 401, authenticated 200', async () => {
        const anon = await call('GET', '/api/engine/key', null);
        assert.equal(anon.status, 401);
        // SECURITY M6: hold baghair 403, valid hold ke saath 200.
        const noHold = await call('GET', '/api/engine/key', tokenB);
        assert.equal(noHold.status, 403);
        const auth = await call('POST', '/api/authorize-patch', tokenB, { requestId: 'idor-engine-1' });
        assert.equal(auth.status, 200, JSON.stringify(auth.json));
        const ok = await call('GET', `/api/engine/key?authToken=${encodeURIComponent(auth.json.authToken)}`, tokenB);
        assert.equal(ok.status, 200);
        assert.equal(ok.json.key, TEST_KEY_B64);
    });

    it('exchange: legacy Bearer -> cookie session, legacy token revoked, cookie works', async () => {
        const ex = await call('POST', '/api/pwa/auth/exchange', tokenC, {});
        assert.equal(ex.status, 200, JSON.stringify(ex.json));
        assert.equal(ex.json.user.username, 'idor_c');
        assert.equal(ex.json.token, undefined, 'no token value in body');
        const names = ex.setCookies.map((c) => c.split('=')[0]);
        assert.ok(names.includes('kamaal_access') && names.includes('kamaal_refresh') && names.includes('kamaal_csrf'),
            `expected all 3 session cookies, got ${names.join(',')}`);
        const accessCookie = ex.setCookies.find((c) => c.startsWith('kamaal_access='));
        assert.ok(/httponly/i.test(accessCookie), 'access cookie must be httpOnly');

        const deadBearer = await call('GET', '/api/me', tokenC);
        assert.equal(deadBearer.status, 401, 'legacy token must be revoked by exchange');

        const viaCookie = await call('GET', '/api/me', null, undefined, { cookie: cookieHeader(ex.setCookies) });
        assert.equal(viaCookie.status, 200, JSON.stringify(viaCookie.json));
        assert.equal(viaCookie.json.user.username, 'idor_c');

        // A pwa-access token must never mint a fresh refresh family.
        const accessValue = accessCookie.split(';')[0].split('=').slice(1).join('=');
        const reExchange = await call('POST', '/api/pwa/auth/exchange', decodeURIComponent(accessValue), {});
        assert.equal(reExchange.status, 401);

        const anon = await call('POST', '/api/pwa/auth/exchange', null, {});
        assert.equal(anon.status, 401);
    });

    it('google login: legacy body unchanged AND PWA cookies set (additive)', async () => {
        tokeninfoPayload = {
            aud: GOOGLE_CLIENT_ID,
            iss: 'https://accounts.google.com',
            exp: String(Math.floor(Date.now() / 1000) + 3600),
            email: 'stageb.google@example.com',
            email_verified: 'true',
            name: 'Stage B Google'
        };
        try {
            const g = await call('POST', '/api/auth/google', null, { idToken: 'stub-token' });
            assert.equal(g.status, 200, JSON.stringify(g.json));
            assert.ok(g.json.token, 'legacy token still returned for Android compat');
            assert.ok(g.json.user && g.json.user.username);
            const names = g.setCookies.map((c) => c.split('=')[0]);
            assert.ok(names.includes('kamaal_access') && names.includes('kamaal_refresh'),
                `google login must set PWA cookies, got ${names.join(',')}`);
            const viaCookie = await call('GET', '/api/me', null, undefined, { cookie: cookieHeader(g.setCookies) });
            assert.equal(viaCookie.status, 200);
            assert.equal(viaCookie.json.user.username, g.json.user.username);
        } finally {
            tokeninfoPayload = null;
        }
    });

    it('rate limits: legacy login per-identifier bucket trips at 5/min', async () => {
        let tripped = null;
        for (let i = 0; i < 8; i++) {
            const r = await call('POST', '/api/auth/login', null, { username: 'victim_user', password: 'wrong-password' });
            if (r.status === 429) { tripped = r; break; }
            assert.equal(r.status, 401);
        }
        assert.ok(tripped, 'expected a 429 within 8 attempts');
        assert.ok(/for this account/.test(tripped.json.error || ''), `expected per-account message, got: ${tripped.json.error}`);
    });

    it('rate limits: /api/register alias is throttled (Stage B gap)', async () => {
        let saw429 = false;
        for (let i = 0; i < 6; i++) {
            const r = await call('POST', '/api/register', null, { username: 'idor_a', password: 'password123' });
            if (r.status === 429) { saw429 = true; break; }
        }
        assert.ok(saw429, 'expected /api/register alias to 429 within 6 attempts');
    });
});

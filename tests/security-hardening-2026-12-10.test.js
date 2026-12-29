// SECURITY HARDENING (2026-12-10) — credit race / admin fail-closed /
// rate-limit bucket reset / public-config leak.
//
// NOTE (2026-12-24, 2026-12-29 darjay): authorize bodies use the FREE
// Fast 720p method (patchKrypton, 1 credit) — premium darjay trial
// user ko 403 kar dete hain, race se pehle hi.
// Real Mongoose + in-memory Mongo (stub harness cannot prove atomic
// findOneAndUpdate guard semantics). ADMIN_PASS is deliberately UNSET
// for this whole file: admin login + direct-key auth must fail closed.
//
// Run: `node --test tests/security-hardening-2026-12-10.test.js`

'use strict';

process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef0123456789';
process.env.ADMIN_JWT_SECRET = 'test-admin-jwt-secret-0123456789abcdef';
delete process.env.MONGODB_URI;
delete process.env.ADMIN_PASS;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

let mongod;
let creditController;
let configController;
let adminController;
let authMw;

function mockRes() {
    return {
        statusCode: 200,
        body: null,
        headers: {},
        status(c) { this.statusCode = c; return this; },
        setHeader(k, v) { this.headers[k] = v; },
        json(b) { this.body = b; return this; }
    };
}

async function rawUser(username) {
    return mongoose.connection.collection('users').findOne({ username });
}

before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    require('../src/models/User');
    require('../src/models/PatchAuthorization');
    require('../src/models/Transaction');
    require('../src/models/AppConfig');
    creditController = require('../src/controllers/creditController');
    configController = require('../src/controllers/configController');
    adminController = require('../src/controllers/adminController');
    authMw = require('../src/middleware/auth');
});

after(async () => {
    await mongoose.disconnect();
    await mongod.stop();
});

// --- 1. HIGH credit race -------------------------------------------------
// One credit, two concurrent spends: authorize-patch (hold) vs deduct.
// Exactly one may win; both winning = patch confirm later 402s after
// the patch already ran locally = free patch.
test('race: authorize vs deduct for the last credit — exactly one wins', async () => {
    const User = require('../src/models/User');
    for (let i = 0; i < 10; i++) {
        const username = `race_user_${i}`;
        await User.create({ username, passwordHash: 'x', credits: 1, status: 'active' });
        const authRes = mockRes();
        const deductRes = mockRes();
        await Promise.all([
            creditController.authorizePatch(
                { user: { username }, body: { fileSizeBytes: 1000, methodId: 'patchKrypton' } }, authRes),
            creditController.deductCredit(
                { user: { username }, body: { amount: 1, reason: 'video patch' } }, deductRes)
        ]);
        const authWon = authRes.statusCode === 200 && authRes.body.authorized === true;
        const deductWon = deductRes.statusCode === 200 && deductRes.body.success === true;
        assert.ok(!(authWon && deductWon),
            `round ${i}: BOTH authorize and deduct won the last credit (auth=${authRes.statusCode} deduct=${deductRes.statusCode})`);
        assert.ok(authWon || deductWon, `round ${i}: neither won (auth=${authRes.statusCode} deduct=${deductRes.statusCode})`);
        const doc = await rawUser(username);
        assert.ok(doc.credits >= 0, `round ${i}: balance went negative`);
        if (authWon) {
            // The held credit must still be there to confirm against.
            assert.equal(doc.credits, 1, `round ${i}: hold minted but credit already spent`);
            const confirmRes = mockRes();
            await creditController.confirmPatch(
                { user: { username }, body: { authToken: authRes.body.authToken } }, confirmRes);
            assert.equal(confirmRes.statusCode, 200, `round ${i}: confirm of winning hold must succeed`);
            assert.equal((await rawUser(username)).credits, 0);
        }
    }
});

test('race: two concurrent authorizes for the last credit — exactly one hold', async () => {
    const User = require('../src/models/User');
    await User.create({ username: 'race_auth2', passwordHash: 'x', credits: 1, status: 'active' });
    const r1 = mockRes(); const r2 = mockRes();
    const body = { fileSizeBytes: 1000, methodId: 'patchKrypton' };
    await Promise.all([
        creditController.authorizePatch({ user: { username: 'race_auth2' }, body }, r1),
        creditController.authorizePatch({ user: { username: 'race_auth2' }, body }, r2)
    ]);
    const wins = [r1, r2].filter((r) => r.statusCode === 200 && r.body.authorized).length;
    assert.equal(wins, 1);
});

test('race: two concurrent confirms of one token deduct exactly once', async () => {
    const User = require('../src/models/User');
    await User.create({ username: 'race_confirm', passwordHash: 'x', credits: 3, status: 'active' });
    const authRes = mockRes();
    await creditController.authorizePatch(
        { user: { username: 'race_confirm' }, body: { fileSizeBytes: 1000, methodId: 'patchKrypton' } }, authRes);
    assert.equal(authRes.statusCode, 200);
    const c1 = mockRes(); const c2 = mockRes();
    await Promise.all([
        creditController.confirmPatch({ user: { username: 'race_confirm' }, body: { authToken: authRes.body.authToken } }, c1),
        creditController.confirmPatch({ user: { username: 'race_confirm' }, body: { authToken: authRes.body.authToken } }, c2)
    ]);
    assert.equal((await rawUser('race_confirm')).credits, 2, 'exactly one deduction');
});

test('held credit cannot be spent by deduct or transfer (sequential)', async () => {
    const User = require('../src/models/User');
    await User.create({ username: 'hold_owner', passwordHash: 'x', credits: 1, status: 'active' });
    await User.create({ username: 'hold_receiver', passwordHash: 'x', credits: 0, status: 'active' });
    const authRes = mockRes();
    await creditController.authorizePatch(
        { user: { username: 'hold_owner' }, body: { fileSizeBytes: 1000, methodId: 'patchKrypton' } }, authRes);
    assert.equal(authRes.statusCode, 200);
    const d = mockRes();
    await creditController.deductCredit({ user: { username: 'hold_owner' }, body: { amount: 1 } }, d);
    assert.equal(d.statusCode, 402);
    const t = mockRes();
    await creditController.transferCredits(
        { user: { username: 'hold_owner' }, body: { toUsername: 'hold_receiver', amount: 1 } }, t);
    assert.equal(t.statusCode, 402);
    assert.equal((await rawUser('hold_owner')).credits, 1);
});

test('happy paths intact: deduct and transfer still work with the guard', async () => {
    const User = require('../src/models/User');
    await User.create({ username: 'happy_sender', passwordHash: 'x', credits: 5, promoCredits: 1, status: 'active' });
    await User.create({ username: 'happy_receiver', passwordHash: 'x', credits: 0, status: 'active' });
    const t = mockRes();
    await creditController.transferCredits(
        { user: { username: 'happy_sender' }, body: { toUsername: 'happy_receiver', amount: 2 } }, t);
    assert.equal(t.statusCode, 200, JSON.stringify(t.body));
    assert.equal((await rawUser('happy_sender')).credits, 3);
    assert.equal((await rawUser('happy_receiver')).credits, 2);
    const d = mockRes();
    await creditController.deductCredit({ user: { username: 'happy_sender' }, body: { amount: 1 } }, d);
    assert.equal(d.statusCode, 200, JSON.stringify(d.body));
    assert.equal((await rawUser('happy_sender')).credits, 2);
});

// --- 2. HIGH admin defaults: fail-closed without ADMIN_PASS --------------
test('admin login fails closed when ADMIN_PASS is unset', async () => {
    for (const password of ['admin', 'ADmin', 'password', 'x'.repeat(32)]) {
        const res = mockRes();
        res.setHeader = () => {};
        await adminController.adminLogin({ body: { username: 'admin', password }, headers: {} }, res);
        assert.equal(res.statusCode, 401, `password guess must not log in (got ${res.statusCode})`);
    }
});

test('requireAdminAuth rejects direct-key guesses when ADMIN_PASS is unset', async () => {
    for (const token of ['admin', 'ADmin', 'x'.repeat(32)]) {
        const res = mockRes();
        let nextCalled = false;
        await authMw.requireAdminAuth(
            { headers: { 'x-admin-key': token } }, res, () => { nextCalled = true; });
        assert.equal(nextCalled, false);
        assert.equal(res.statusCode, 401);
    }
});

// --- 3. MEDIUM rate limits ----------------------------------------------
test('rateLimit bucket flood does not reset an existing bucket', async () => {
    const { rateLimit } = require('../src/middleware/rateLimit');
    const limited = rateLimit({ windowMs: 60 * 1000, max: 2, message: 'slow down' });
    const call = (username) => new Promise((resolve) => {
        const res = mockRes();
        const origJson = res.json.bind(res);
        res.json = (b) => { origJson(b); resolve(res.statusCode); return res; };
        limited({ user: { username }, ip: '127.0.0.1' }, res, () => resolve(200));
    });
    assert.equal(await call('victim'), 200);
    assert.equal(await call('victim'), 200);
    assert.equal(await call('victim'), 429);
    // Flood with distinct keys past the old clear() threshold.
    for (let i = 0; i < 5100; i++) await call(`flood_${i}`);
    assert.equal(await call('victim'), 429, 'victim bucket must survive the flood (no clear-all reset)');
});

test('web login has a per-identifier limiter (distributed guessing bound)', async () => {
    const webRoutes = require('../src/routes/webRoutes');
    assert.equal(typeof webRoutes.webLoginUserRateLimit, 'function',
        'webRoutes must export a per-identifier login limiter');
    const call = (ip) => new Promise((resolve) => {
        const res = mockRes();
        const origJson = res.json.bind(res);
        res.json = (b) => { origJson(b); resolve(res.statusCode); return res; };
        webRoutes.webLoginUserRateLimit(
            { body: { username: 'target_user' }, ip, headers: {} }, res, () => resolve(200));
    });
    for (let i = 0; i < 5; i++) assert.equal(await call(`10.0.0.${i}`), 200);
    assert.equal(await call('10.0.0.99'), 429, '6th attempt on same account from a NEW ip must 429');
});

test('admin login has a per-username limiter', async () => {
    const adminRoutes = require('../src/routes/adminRoutes');
    assert.equal(typeof adminRoutes.adminLoginUserRateLimit, 'function',
        'adminRoutes must export a per-username login limiter');
    const call = (ip) => new Promise((resolve) => {
        const res = mockRes();
        const origJson = res.json.bind(res);
        res.json = (b) => { origJson(b); resolve(res.statusCode); return res; };
        adminRoutes.adminLoginUserRateLimit(
            { body: { username: 'admin' }, ip, headers: {} }, res, () => resolve(200));
    });
    for (let i = 0; i < 10; i++) assert.equal(await call(`10.1.0.${i}`), 200);
    assert.equal(await call('10.1.0.99'), 429);
});

// --- 4. MEDIUM public config leak ----------------------------------------
test('public app config exposes no internal method ids / tool path / templates', async () => {
    const AppConfig = require('../src/models/AppConfig');
    await AppConfig.findOneAndUpdate(
        { key: 'global_config' },
        {
            $set: {
                patchMethods: { disabledIds: ['patchKrypton'], defaultId: 'patchLodTikV7' },
                'onlineTool.customPath': 'secret-tool-path-xyz',
                'whatsappTemplates.otp': 'template-body-xyz {otp}'
            }
        },
        { upsert: true, new: true }
    );
    const res = mockRes();
    await configController.getAppConfig({}, res);
    assert.equal(res.statusCode, 200);
    const text = JSON.stringify(res.body);
    for (const leak of ['patchKrypton', 'patchLodTikV7', 'secret-tool-path-xyz', 'template-body-xyz']) {
        assert.ok(!text.includes(leak), `public config must not contain ${leak}`);
    }
    // Clients still learn WHICH methods are off / default — by display name.
    assert.deepEqual(res.body.patchMethods.disabledNames, ['Kammal Method 5 · Fast 720p']);
    // Legacy default id (patchLodTikV7) naye 4K darjay ka naam deta hai.
    assert.equal(res.body.patchMethods.defaultName, 'Kammal Method 4 · 4K 60fps');
});

// --- 5. LOW legacy plaintext fallback ------------------------------------
test('plaintext-stored password no longer logs in; bcrypt + sha256 migration intact', async () => {
    const bcrypt = require('bcryptjs');
    const crypto = require('crypto');
    const { verifyPassword } = require('../src/controllers/authController');
    assert.equal(verifyPassword('plainpw', { passwordHash: 'plainpw' }).ok, false,
        'stored plaintext must not authenticate');
    assert.equal(verifyPassword('plainpw', { passwordHash: '', password: 'plainpw' }).ok, false,
        'legacy password field must not authenticate');
    const sha = crypto.createHash('sha256').update('oldpw').digest('hex');
    assert.deepEqual(verifyPassword('oldpw', { passwordHash: sha }), { ok: true, migrate: true });
    assert.equal(verifyPassword('newpw', { passwordHash: bcrypt.hashSync('newpw', 10) }).ok, true);
});

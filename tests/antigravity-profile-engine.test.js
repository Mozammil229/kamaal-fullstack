// PROFILE ARCHITECTURE (2026-12-02) — new user-facing endpoints:
//   GET   /api/engine/key       (encrypted patch-engine key, JWT only)
//   PATCH /api/me/profile       (name/email edit, own account only)
//   GET   /api/my/transactions  (own credit ledger, safe fields only)
//   GET   /api/my/devices       (own bound devices, no deviceHash)
//
// Real Express app + real Mongoose against mongodb-memory-server, same
// pattern as antigravity-google-login.test.js. Two real registered
// users prove own-data scoping (user B never sees user A's rows).
//
// Run: `node --test tests/antigravity-profile-engine.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'test-jwt-secret-profile-engine';
process.env.ADMIN_JWT_SECRET = 'test-admin-jwt-secret-profile-engine';
process.env.NODE_ENV = 'test';

const TEST_KEY_BYTES = crypto.randomBytes(32);
const TEST_KEY_B64 = TEST_KEY_BYTES.toString('base64');
const TEST_KEY_ID = crypto.createHash('sha256').update(TEST_KEY_BYTES).digest('hex').slice(0, 8);
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

describe('Profile + engine endpoints', () => {
    let mongod, server, base, User, Transaction, Device;
    let tokenA, tokenB, userA;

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
        await require('../src/config/db').connectToDatabase();
        await User.collection.createIndex({ username: 1 }, { unique: true });
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;

        const regA = await call('POST', '/api/auth/register', null, { username: 'profile_a', password: 'password123', email: 'a@example.com' });
        assert.equal(regA.status, 200, JSON.stringify(regA.json));
        tokenA = regA.json.token;
        userA = regA.json.user;
        const regB = await call('POST', '/api/auth/register', null, { username: 'profile_b', password: 'password123', email: 'b@example.com' });
        assert.equal(regB.status, 200, JSON.stringify(regB.json));
        tokenB = regB.json.token;

        await Transaction.create([
            { username: 'profile_a', type: 'usage_deduct', creditsChange: -1, newBalance: 4, description: 'Patch A', adminUser: 'Secret Admin A' },
            { username: 'profile_a', type: 'voucher_redeem', creditsChange: 10, newBalance: 14, description: 'Voucher A', adminUser: 'Secret Admin A' },
            { username: 'profile_b', type: 'usage_deduct', creditsChange: -1, newBalance: 1, description: 'Patch B', adminUser: 'Secret Admin B' }
        ]);
        const userB = await User.findOne({ username: 'profile_b' });
        await Device.create([
            { deviceHash: 'hash-aaa-111', displayId: 'KML-AAAA-1111-AA', userId: userA.id, model: 'Pixel 8', appVersion: '1.0.0' },
            { deviceHash: 'hash-bbb-222', displayId: 'KML-BBBB-2222-BB', userId: userB._id, model: 'Galaxy S24', appVersion: '1.0.0' }
        ]);
    });

    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function call(method, path, token, body) {
        const resp = await fetch(`${base}${path}`, {
            method,
            headers: {
                'content-type': 'application/json',
                ...(token ? { authorization: `Bearer ${token}` } : {})
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {})
        });
        return { status: resp.status, headers: resp.headers, json: await resp.json().catch(() => ({})) };
    }

    // ------------------------------------------------------------ engine key

    it('engine key: anonymous request is 401', async () => {
        const { status } = await call('GET', '/api/engine/key', null);
        assert.equal(status, 401);
    });

    it('engine key: authenticated request returns the 32-byte key + keyId, no-store', async () => {
        // SECURITY M6 (2026-12-31): key sirf valid patch hold par —
        // pehle authorize, phir hold token ke saath key.
        const noHold = await call('GET', '/api/engine/key', tokenA);
        assert.equal(noHold.status, 403);
        const auth = await call('POST', '/api/authorize-patch', tokenA, { requestId: 'engine-key-test-1' });
        assert.equal(auth.status, 200, JSON.stringify(auth.json));
        const { status, headers, json } = await call('GET', `/api/engine/key?authToken=${encodeURIComponent(auth.json.authToken)}`, tokenA);
        assert.equal(status, 200, JSON.stringify(json));
        assert.equal(json.success, true);
        assert.equal(Buffer.from(json.key, 'base64').length, 32);
        assert.equal(json.key, TEST_KEY_B64);
        assert.equal(json.keyId, TEST_KEY_ID);
        assert.match(headers.get('cache-control') || '', /no-store/);
    });

    it('engine key: fails closed (503) when the key is unconfigured', async () => {
        const env = require('../src/config/env');
        const saved = env.ENGINE_ENCRYPTION_KEY;
        env.ENGINE_ENCRYPTION_KEY = '';
        try {
            const auth = await call('POST', '/api/authorize-patch', tokenA, { requestId: 'engine-key-test-2' });
            const { status, json } = await call('GET', `/api/engine/key?authToken=${encodeURIComponent(auth.json.authToken)}`, tokenA);
            assert.equal(status, 503);
            assert.equal(json.key, undefined);
        } finally {
            env.ENGINE_ENCRYPTION_KEY = saved;
        }
    });

    // ------------------------------------------------------------ edit profile

    it('profile edit: anonymous request is 401', async () => {
        const { status } = await call('PATCH', '/api/me/profile', null, { name: 'Nope' });
        assert.equal(status, 401);
    });

    it('profile edit: name update lands and shows on /api/me', async () => {
        const { status, json } = await call('PATCH', '/api/me/profile', tokenA, { name: '  Profile A  ' });
        assert.equal(status, 200, JSON.stringify(json));
        assert.equal(json.user.name, 'Profile A');
        const me = await call('GET', '/api/me', tokenA);
        assert.equal(me.json.user.name, 'Profile A');
        assert.equal(me.json.user.googleLinked, false);
    });

    it('profile edit: invalid email is 400, empty body is 400', async () => {
        const bad = await call('PATCH', '/api/me/profile', tokenA, { email: 'not-an-email' });
        assert.equal(bad.status, 400);
        const empty = await call('PATCH', '/api/me/profile', tokenA, {});
        assert.equal(empty.status, 400);
    });

    it('profile edit: another user\'s email is 409', async () => {
        const { status } = await call('PATCH', '/api/me/profile', tokenA, { email: 'B@EXAMPLE.COM' });
        assert.equal(status, 409);
    });

    it('profile edit: username cannot be changed through this endpoint', async () => {
        const { status, json } = await call('PATCH', '/api/me/profile', tokenA, { username: 'hijacked', name: 'Still A' });
        assert.equal(status, 200);
        assert.equal(json.user.username, 'profile_a');
    });

    // ------------------------------------------------------------ transactions

    it('transactions: only own rows, safe fields only (no adminUser)', async () => {
        const { status, json } = await call('GET', '/api/my/transactions', tokenA);
        assert.equal(status, 200, JSON.stringify(json));
        assert.equal(json.total, 2);
        assert.equal(json.transactions.length, 2);
        for (const t of json.transactions) {
            assert.equal(t.adminUser, undefined);
            assert.equal(t.username, undefined);
        }
        const descriptions = json.transactions.map((t) => t.description);
        assert.ok(descriptions.includes('Patch A'));
        assert.ok(!descriptions.includes('Patch B'));
    });

    it('transactions: anonymous request is 401', async () => {
        const { status } = await call('GET', '/api/my/transactions', null);
        assert.equal(status, 401);
    });

    // ------------------------------------------------------------ devices

    it('devices: only own devices, deviceHash never returned', async () => {
        const { status, json } = await call('GET', '/api/my/devices', tokenA);
        assert.equal(status, 200, JSON.stringify(json));
        assert.equal(json.devices.length, 1);
        assert.equal(json.devices[0].displayId, 'KML-AAAA-1111-AA');
        assert.equal(json.devices[0].deviceHash, undefined);
    });

    it('devices: anonymous request is 401', async () => {
        const { status } = await call('GET', '/api/my/devices', null);
        assert.equal(status, 401);
    });
});

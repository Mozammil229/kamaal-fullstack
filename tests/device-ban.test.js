// DEVICE BAN (2026-12-26) — device fingerprint registry + ban system.
//
// Covered: guest fingerprint record hota hai (summary fields ke saath);
// login fingerprint par username record hota hai (verified JWT se);
// admin list/ban/unban sirf admin auth ke saath; banned device ka
// fingerprint/register/login (auth + PWA)/authorize-patch 403 saada
// message ke saath rukta hai aur credit hold nahi banta; bina
// X-Kamaal-Device header purana user chalta hai; ghair-ban device
// chalta hai; unban ke baad wahi device phir chalta hai.
//
// Real Express app + real Mongoose against mongodb-memory-server
// (same pattern as admin-set-password.test.js).
//
// Run: `node --test tests/device-ban.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = 'device-ban-test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'device-ban-test-admin-secret';
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASS = 'device-ban-test-admin-pass';
process.env.NODE_ENV = 'test';

const BAN_MESSAGE = 'Ye device block hai. Support se rabta karein.';
const HASH_BANNED = 'a'.repeat(64);
const HASH_CLEAN = 'b'.repeat(64);
const USERNAME = 'banuser1';
const PASSWORD = 'correct-password-1';

describe('DEVICE BAN', () => {
    let mongod, server, base, User, DeviceBan;
    let adminToken, userToken;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        const env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        const app = require('../src/app');
        User = require('../src/models/User');
        DeviceBan = require('../src/models/DeviceBan');
        await require('../src/config/db').connectToDatabase();
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;

        const { hashPassword, generateToken } = require('../src/controllers/authController');
        userToken = generateToken(USERNAME);
        await User.create({
            username: USERNAME, name: USERNAME,
            email: `${USERNAME}@deviceban.example.com`,
            phone: '+923001245678',
            passwordHash: hashPassword(PASSWORD), token: userToken,
            deviceId: '', displayKamalId: '', credits: 5,
            referralCode: 'KML-DBAN01', status: 'active',
            tier: 'FREE', proPlan: 'trial', planExpiry: ''
        });

        const login = await call('POST', '/api/admin/login', {
            body: { username: 'admin', password: process.env.ADMIN_PASS }
        });
        assert.equal(login.status, 200);
        adminToken = login.json.token;
        assert.ok(adminToken);
    });

    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function call(method, path, { body, admin = false, token = null, device = null } = {}) {
        const headers = { 'content-type': 'application/json' };
        if (admin) headers['x-admin-key'] = adminToken;
        if (token) headers['authorization'] = `Bearer ${token}`;
        if (device) headers['x-kamaal-device'] = device;
        const resp = await fetch(`${base}${path}`, {
            method, headers,
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: resp.status, json: await resp.json().catch(() => ({})) };
    }

    it('guest fingerprint record hota hai, summary ke saath, 200', async () => {
        const r = await call('POST', '/api/security/fingerprint', {
            body: {
                deviceHash: HASH_BANNED, deviceToken: 'tok-123',
                screen: '1080x2400', cores: 8, ram: '8',
                timezone: 'Asia/Karachi', platform: 'Android'
            }
        });
        assert.equal(r.status, 200);
        assert.deepEqual(r.json, { success: true });
        const row = await DeviceBan.findOne({ deviceHash: HASH_BANNED }).lean();
        assert.ok(row);
        assert.equal(row.deviceToken, 'tok-123');
        assert.equal(row.screen, '1080x2400');
        assert.equal(row.cores, 8);
        assert.equal(row.ram, '8');
        assert.equal(row.timezone, 'Asia/Karachi');
        assert.equal(row.platform, 'Android');
        assert.equal(row.banned, false);
        assert.deepEqual(row.usernames, []);
        assert.ok(row.firstSeen && row.lastSeen);
    });

    it('login fingerprint par username verified JWT se record hota hai', async () => {
        const r = await call('POST', '/api/security/fingerprint', {
            token: userToken,
            body: { deviceHash: HASH_BANNED, username: 'jhoota-naam' }
        });
        assert.equal(r.status, 200);
        const row = await DeviceBan.findOne({ deviceHash: HASH_BANNED }).lean();
        assert.deepEqual(row.usernames, [USERNAME]);
    });

    it('admin list: bina admin auth 401, admin ke saath device dikhta hai, token nahi', async () => {
        const noAuth = await call('GET', '/api/admin/devices');
        assert.equal(noAuth.status, 401);
        const r = await call('GET', '/api/admin/devices', { admin: true });
        assert.equal(r.status, 200);
        const dev = r.json.devices.find((d) => d.deviceHash === HASH_BANNED);
        assert.ok(dev);
        assert.equal(dev.deviceHashShort, HASH_BANNED.slice(0, 12));
        assert.deepEqual(dev.usernames, [USERNAME]);
        assert.equal(dev.banned, false);
        assert.ok(dev.lastSeen);
        assert.equal(dev.deviceToken, undefined);
    });

    it('admin ban: bina auth 401, admin se banned=true + reason + bannedAt', async () => {
        const noAuth = await call('POST', `/api/admin/devices/${HASH_BANNED}/ban`, {
            body: { reason: 'abuse' }
        });
        assert.equal(noAuth.status, 401);
        const r = await call('POST', `/api/admin/devices/${HASH_BANNED}/ban`, {
            admin: true, body: { reason: 'bar bar naye account' }
        });
        assert.equal(r.status, 200);
        assert.equal(r.json.device.banned, true);
        assert.equal(r.json.device.banReason, 'bar bar naye account');
        assert.ok(r.json.device.bannedAt);
    });

    it('banned device: fingerprint 403 exact saada message', async () => {
        const r = await call('POST', '/api/security/fingerprint', {
            body: { deviceHash: HASH_BANNED }
        });
        assert.equal(r.status, 403);
        assert.equal(r.json.success, false);
        assert.equal(r.json.banned, true);
        assert.equal(r.json.message, BAN_MESSAGE);
    });

    it('banned device: register + auth login + PWA login 403, account nahi banta', async () => {
        const reg = await call('POST', '/api/auth/register', {
            device: HASH_BANNED,
            body: { username: 'banreg1', password: 'password-123' }
        });
        assert.equal(reg.status, 403);
        assert.equal(reg.json.banned, true);
        assert.equal(reg.json.message, BAN_MESSAGE);
        assert.equal(await User.findOne({ username: 'banreg1' }).lean(), null);

        const login = await call('POST', '/api/auth/login', {
            device: HASH_BANNED,
            body: { username: USERNAME, password: PASSWORD }
        });
        assert.equal(login.status, 403);
        assert.equal(login.json.message, BAN_MESSAGE);

        const pwa = await call('POST', '/api/pwa/auth/login', {
            device: HASH_BANNED,
            body: { username: USERNAME, password: PASSWORD }
        });
        assert.equal(pwa.status, 403);
        assert.equal(pwa.json.message, BAN_MESSAGE);
    });

    it('banned device: authorize-patch 403, credit hold nahi banta', async () => {
        const before = await User.findOne({ username: USERNAME }).select('credits holdSeq').lean();
        const r = await call('POST', '/api/authorize-patch', {
            token: userToken, device: HASH_BANNED,
            body: { fileSizeBytes: 1024 }
        });
        assert.equal(r.status, 403);
        assert.equal(r.json.banned, true);
        assert.equal(r.json.message, BAN_MESSAGE);
        const afterRow = await User.findOne({ username: USERNAME }).select('credits holdSeq').lean();
        assert.equal(afterRow.credits, before.credits);
        assert.equal(afterRow.holdSeq || 0, before.holdSeq || 0);
    });

    it('bina header purana user: login + authorize-patch chalta hai', async () => {
        const login = await call('POST', '/api/auth/login', {
            body: { username: USERNAME, password: PASSWORD }
        });
        assert.equal(login.status, 200);
        assert.equal(login.json.success, true);

        const auth = await call('POST', '/api/authorize-patch', {
            token: userToken, body: { fileSizeBytes: 1024 }
        });
        assert.equal(auth.status, 200);
        assert.equal(auth.json.success, true);
        assert.ok(auth.json.authToken);
    });

    it('ghair-ban device: fingerprint + login + authorize-patch chalta hai', async () => {
        const fp = await call('POST', '/api/security/fingerprint', {
            body: { deviceHash: HASH_CLEAN, platform: 'Windows' }
        });
        assert.equal(fp.status, 200);

        const login = await call('POST', '/api/auth/login', {
            device: HASH_CLEAN,
            body: { username: USERNAME, password: PASSWORD }
        });
        assert.equal(login.status, 200);

        const auth = await call('POST', '/api/authorize-patch', {
            token: userToken, device: HASH_CLEAN,
            body: { fileSizeBytes: 1024 }
        });
        assert.equal(auth.status, 200);
        assert.ok(auth.json.authToken);
    });

    it('unban ke baad wahi device: fingerprint + login phir chalta hai', async () => {
        const noAuth = await call('POST', `/api/admin/devices/${HASH_BANNED}/unban`, { body: {} });
        assert.equal(noAuth.status, 401);

        const r = await call('POST', `/api/admin/devices/${HASH_BANNED}/unban`, {
            admin: true, body: {}
        });
        assert.equal(r.status, 200);
        assert.equal(r.json.device.banned, false);
        assert.equal(r.json.device.banReason, '');
        assert.equal(r.json.device.bannedAt, null);

        const fp = await call('POST', '/api/security/fingerprint', {
            body: { deviceHash: HASH_BANNED }
        });
        assert.equal(fp.status, 200);

        const login = await call('POST', '/api/auth/login', {
            device: HASH_BANNED,
            body: { username: USERNAME, password: PASSWORD }
        });
        assert.equal(login.status, 200);
        assert.equal(login.json.success, true);
    });
});

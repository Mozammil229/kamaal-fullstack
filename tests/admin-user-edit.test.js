// ADMIN USER EDIT (2026-12-06) — per-user Edit button/modal in the admin
// panel (user order: "user edit ka button nai dya tum ny wan pr").
//
// Backend surface under test:
//  - POST /api/admin/user/update now accepts `name` (display name) for
//    app users, validated before the document is touched.
//  - PATCH /api/web/admin/users/:id now accepts `name` alone or with
//    `disabled` (web rows gain a `name` field; app rows set User.name).
//    Old panel calls ({disabled, source}) behave exactly as before; a
//    name-only edit never flips status.
//  - List payloads (toSafeWebUser/toSafeAppUser) carry `name` so the
//    modal can prefill.
//
// Covered: 401 without admin auth; name set on app user via updateUser;
// invalid name -> 400 + no write; name-only PATCH on web user keeps
// status; disabled-only PATCH still works (regression); name+disabled
// together; name on app row via PATCH; empty body -> 400; credits/plan
// edit through updateUser still works (regression for the modal path).
//
// Real Express app + real Mongoose against mongodb-memory-server
// (same pattern as admin-set-password.test.js).
//
// Run: `node --test tests/admin-user-edit.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'admin-edit-test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'admin-edit-test-admin-secret';
process.env.ADMIN_PASS = 'admin-edit-test-admin-pass';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const realFetch = globalThis.fetch;

describe('ADMIN USER EDIT', () => {
    let mongod, server, base, User, WebUser;
    let adminToken;
    let seq = 0;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        const env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;
        const app = require('../src/app');
        User = require('../src/models/User');
        WebUser = require('../src/models/WebUser');
        await require('../src/config/db').connectToDatabase();
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;

        const login = await call('POST', '/api/admin/login', {
            username: 'admin', password: process.env.ADMIN_PASS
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

    async function call(method, path, body, { admin = false } = {}) {
        const headers = { 'content-type': 'application/json' };
        if (admin) headers['x-admin-key'] = adminToken;
        const resp = await realFetch(`${base}${path}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        let json = null;
        try { json = await resp.json(); } catch (_) {}
        return { status: resp.status, json };
    }

    async function makeAppUser(extra = {}) {
        seq += 1;
        return User.create({
            username: `edituser${seq}`,
            passwordHash: 'x'.repeat(20),
            credits: 50,
            ...extra
        });
    }

    async function makeWebUser(extra = {}) {
        seq += 1;
        return WebUser.create({
            email: `editweb${seq}@example.com`,
            passwordHash: 'x'.repeat(20),
            ...extra
        });
    }

    it('401 without admin auth on both edit paths', async () => {
        const u = await makeAppUser();
        const r1 = await call('POST', '/api/admin/user/update', { username: u.username, name: 'Nope' });
        assert.equal(r1.status, 401);
        const r2 = await call('PATCH', `/api/web/admin/users/${u._id}`, { name: 'Nope', source: 'app' });
        assert.equal(r2.status, 401);
    });

    it('updateUser sets name on an app user', async () => {
        const u = await makeAppUser();
        const r = await call('POST', '/api/admin/user/update', { username: u.username, name: '  Ali Raza  ' }, { admin: true });
        assert.equal(r.status, 200);
        const fresh = await User.findById(u._id).lean();
        assert.equal(fresh.name, 'Ali Raza');
    });

    it('updateUser rejects an over-long name with 400 and writes nothing', async () => {
        const u = await makeAppUser({ name: 'Original' });
        const r = await call('POST', '/api/admin/user/update', { username: u.username, name: 'x'.repeat(101), credits: 999 }, { admin: true });
        assert.equal(r.status, 400);
        const fresh = await User.findById(u._id).lean();
        assert.equal(fresh.name, 'Original');
        assert.equal(fresh.credits, 50);
    });

    it('updateUser credits + plan edit still works (modal regression)', async () => {
        const u = await makeAppUser();
        const r = await call('POST', '/api/admin/user/update', {
            username: u.username, credits: 25, creditAction: 'add',
            isPro: true, proPlan: 'yearly', planExpiryDate: '2027-01-01T00:00:00.000Z'
        }, { admin: true });
        assert.equal(r.status, 200);
        const fresh = await User.findById(u._id).lean();
        assert.equal(fresh.credits, 75);
        assert.equal(fresh.isPro, true);
        assert.equal(fresh.proPlan, 'yearly');
    });

    it('name-only PATCH on a web user sets name and keeps status', async () => {
        const w = await makeWebUser();
        const r = await call('PATCH', `/api/web/admin/users/${w._id}`, { name: 'Web Name', source: 'web' }, { admin: true });
        assert.equal(r.status, 200);
        assert.equal(r.json.user.name, 'Web Name');
        const fresh = await WebUser.findById(w._id).lean();
        assert.equal(fresh.name, 'Web Name');
        assert.equal(fresh.status, 'active');
    });

    it('disabled-only PATCH still works exactly as before (regression)', async () => {
        const w = await makeWebUser({ name: 'Keep Me' });
        const r = await call('PATCH', `/api/web/admin/users/${w._id}`, { disabled: true, source: 'web' }, { admin: true });
        assert.equal(r.status, 200);
        const fresh = await WebUser.findById(w._id).lean();
        assert.equal(fresh.status, 'disabled');
        assert.equal(fresh.name, 'Keep Me');
    });

    it('name + disabled together on an app row via PATCH', async () => {
        const u = await makeAppUser();
        const r = await call('PATCH', `/api/web/admin/users/${u._id}`, { name: 'App Name', disabled: true, source: 'app' }, { admin: true });
        assert.equal(r.status, 200);
        const fresh = await User.findById(u._id).lean();
        assert.equal(fresh.name, 'App Name');
        assert.equal(fresh.status, 'banned');
    });

    it('PATCH with neither field -> 400; invalid name -> 400', async () => {
        const w = await makeWebUser();
        const r1 = await call('PATCH', `/api/web/admin/users/${w._id}`, { source: 'web' }, { admin: true });
        assert.equal(r1.status, 400);
        const r2 = await call('PATCH', `/api/web/admin/users/${w._id}`, { name: 42, source: 'web' }, { admin: true });
        assert.equal(r2.status, 400);
    });

    it('list payload carries name for both sources', async () => {
        const u = await makeAppUser({ name: 'Listed App' });
        const w = await makeWebUser({ name: 'Listed Web' });
        const r = await call('GET', '/api/web/admin/users', undefined, { admin: true });
        assert.equal(r.status, 200);
        const appRow = r.json.users.find((x) => x.id === String(u._id));
        const webRow = r.json.users.find((x) => x.id === String(w._id));
        assert.equal(appRow.name, 'Listed App');
        assert.equal(webRow.name, 'Listed Web');
    });
});

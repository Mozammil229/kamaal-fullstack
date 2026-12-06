// ADMIN SET PASSWORD (2026-12-06) — admin sets a user's password from
// the panel (user order: WhatsApp-OTP reset retired from the app; the
// locked-out user talks to the admin on WhatsApp, admin sets the new
// password here). POST /api/admin/users/:id/set-password {newPassword,
// source} behind requireAdminAuth.
//
// Covered: 401 without admin auth; bcrypt hash stored (never
// plaintext, never in the response); ALL sessions revoked for app
// users (refresh rows + stored Android JWT + RevokedToken) and web
// users (passwordChangedAt kills pre-change web JWTs); audit row with
// admin identity + target + no password material; <8 chars -> 400;
// invalid source -> 400; missing source falls back web-first then app;
// unknown id -> 404; invalid id -> 400; new password actually logs in.
//
// Real Express app + real Mongoose against mongodb-memory-server
// (same pattern as golden100-g2.test.js).
//
// Run: `node --test tests/admin-set-password.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

process.env.JWT_SECRET = 'admin-setpw-test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'admin-setpw-test-admin-secret';
process.env.ADMIN_PASS = 'admin-setpw-test-admin-pass';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const realFetch = globalThis.fetch;
const OLD_PW = 'old-password-1';
const NEW_PW = 'new-password-9';

describe('ADMIN SET PASSWORD', () => {
    let mongod, server, base, User, WebUser, RefreshToken, RevokedToken, AdminAudit;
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
        RefreshToken = require('../src/models/RefreshToken');
        RevokedToken = require('../src/models/RevokedToken');
        AdminAudit = require('../src/models/AdminAudit');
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

    async function call(method, path, body, { admin = false, token = null } = {}) {
        const headers = { 'content-type': 'application/json' };
        if (admin) headers['x-admin-key'] = adminToken;
        if (token) headers['authorization'] = `Bearer ${token}`;
        const resp = await realFetch(`${base}${path}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: resp.status, json: await resp.json().catch(() => ({})) };
    }

    async function makeAppUser() {
        seq += 1;
        const username = `setpw_user_${seq}`;
        const { hashPassword, generateToken } = require('../src/controllers/authController');
        const androidJwt = generateToken(username);
        const user = await User.create({
            username, name: username, email: `${username}@setpw.example.com`,
            phone: `+92300124${String(5600 + seq)}`,
            passwordHash: hashPassword(OLD_PW), token: androidJwt,
            deviceId: '', displayKamalId: '', credits: 2, referralCode: `KML-SP${seq}`,
            status: 'active', tier: 'FREE', proPlan: 'trial', planExpiry: ''
        });
        // Two live PWA refresh rows (one family).
        const familyId = crypto.randomUUID();
        for (let i = 0; i < 2; i += 1) {
            await RefreshToken.create({
                tokenHash: crypto.createHash('sha256').update(`rt-${seq}-${i}`).digest('hex'),
                userId: user._id,
                familyId,
                expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000)
            });
        }
        return { user, username, androidJwt };
    }

    async function makeWebUser() {
        seq += 1;
        const email = `setpw_web_${seq}@setpw.example.com`;
        const { hashPassword } = require('../src/controllers/authController');
        const user = await WebUser.create({ email, passwordHash: hashPassword(OLD_PW) });
        return { user, email };
    }

    function setPassword(id, body, opts = {}) {
        return call('POST', `/api/admin/users/${id}/set-password`, body, { admin: true, ...opts });
    }

    // ---- auth wall ----

    it('401 without admin auth (no header, garbage header)', async () => {
        const { user } = await makeAppUser();
        const noAuth = await call('POST', `/api/admin/users/${user._id}/set-password`, {
            newPassword: NEW_PW, source: 'app'
        });
        assert.equal(noAuth.status, 401);
        const garbage = await realFetch(`${base}/api/admin/users/${user._id}/set-password`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-admin-key': 'not-the-admin-token' },
            body: JSON.stringify({ newPassword: NEW_PW, source: 'app' })
        });
        assert.equal(garbage.status, 401);
        // Password untouched.
        const doc = await User.findById(user._id).select('+passwordHash');
        assert.ok(bcrypt.compareSync(OLD_PW, doc.passwordHash));
    });

    // ---- app user happy path ----

    it('app user: hash stored (not plaintext), all sessions revoked, audit written, new password logs in', async () => {
        const { user, username, androidJwt } = await makeAppUser();
        const res = await setPassword(user._id, { newPassword: NEW_PW, source: 'app' });
        assert.equal(res.status, 200);
        assert.equal(res.json.success, true);
        assert.equal(res.json.source, 'app');
        // Response carries no password material.
        assert.ok(!JSON.stringify(res.json).includes(NEW_PW));

        const doc = await User.findById(user._id).select('+passwordHash');
        assert.notEqual(doc.passwordHash, NEW_PW);
        assert.ok(bcrypt.compareSync(NEW_PW, doc.passwordHash));
        assert.ok(!bcrypt.compareSync(OLD_PW, doc.passwordHash));
        assert.equal(doc.token, '');

        // Every refresh row revoked.
        const rows = await RefreshToken.find({ userId: user._id });
        assert.equal(rows.length, 2);
        for (const row of rows) assert.ok(row.revokedAt, 'refresh row must be revoked');

        // Stored Android JWT pushed to the revocation list (stored as
        // its SHA-256 hash, same as middleware/auth hashToken).
        const tokenHash = crypto.createHash('sha256').update(androidJwt.trim()).digest('hex');
        const revoked = await RevokedToken.findOne({ tokenHash });
        assert.ok(revoked, 'old Android JWT must be in RevokedToken');
        assert.equal(revoked.reason, 'admin_set_password');

        // Audit row: admin + target + time, NO password material.
        const audit = await AdminAudit.findOne({ action: 'admin_set_password', audience: username });
        assert.ok(audit, 'audit row must exist');
        assert.equal(audit.adminId, 'admin');
        assert.ok(audit.createdAt > 0);
        const auditJson = JSON.stringify(audit.toObject());
        assert.ok(!auditJson.includes(NEW_PW));
        assert.ok(!auditJson.includes(doc.passwordHash));

        // Old password rejected, new password accepted at real login.
        const oldLogin = await call('POST', '/api/auth/login', { username, password: OLD_PW });
        assert.equal(oldLogin.status, 401);
        const newLogin = await call('POST', '/api/auth/login', { username, password: NEW_PW });
        assert.equal(newLogin.status, 200);
    });

    // ---- web user happy path ----

    it('web user: hash stored, passwordChangedAt stamped, pre-change web JWT rejected, new password logs in', async () => {
        const { user, email } = await makeWebUser();
        const { signWebToken } = require('../src/controllers/webAuthController');
        const oldWebJwt = signWebToken(user);
        // Sanity: old token works before the change.
        const beforeMe = await call('GET', '/api/web/me', undefined, { token: oldWebJwt });
        assert.equal(beforeMe.status, 200);

        // iat is second-granular; make sure the change lands in a later
        // second than the token issue so the comparison is unambiguous.
        await new Promise((r) => setTimeout(r, 1100));

        const res = await setPassword(user._id, { newPassword: NEW_PW, source: 'web' });
        assert.equal(res.status, 200);
        assert.equal(res.json.source, 'web');
        assert.ok(!JSON.stringify(res.json).includes(NEW_PW));

        const doc = await WebUser.findById(user._id).select('+passwordHash');
        assert.notEqual(doc.passwordHash, NEW_PW);
        assert.ok(bcrypt.compareSync(NEW_PW, doc.passwordHash));
        assert.ok(doc.passwordChangedAt, 'passwordChangedAt must be stamped');

        // Pre-change JWT is dead; fresh login with the new password works.
        const afterMe = await call('GET', '/api/web/me', undefined, { token: oldWebJwt });
        assert.equal(afterMe.status, 401);
        const webLogin = await call('POST', '/api/web/login', { email, password: NEW_PW });
        assert.equal(webLogin.status, 200);
        const freshMe = await call('GET', '/api/web/me', undefined, { token: webLogin.json.token });
        assert.equal(freshMe.status, 200);

        const audit = await AdminAudit.findOne({ action: 'admin_set_password', audience: email });
        assert.ok(audit, 'audit row must exist for web user');
        assert.equal(audit.adminId, 'admin');
    });

    // ---- validation ----

    it('policy: password shorter than 8 chars -> 400, nothing changed', async () => {
        const { user } = await makeAppUser();
        const res = await setPassword(user._id, { newPassword: 'short7!', source: 'app' });
        assert.equal(res.status, 400);
        const doc = await User.findById(user._id).select('+passwordHash');
        assert.ok(bcrypt.compareSync(OLD_PW, doc.passwordHash));
        const rows = await RefreshToken.find({ userId: user._id });
        for (const row of rows) assert.equal(row.revokedAt, null);
    });

    it('invalid source -> 400; missing source falls back web-first then app', async () => {
        const { user: appUser } = await makeAppUser();
        const bad = await setPassword(appUser._id, { newPassword: NEW_PW, source: 'banana' });
        assert.equal(bad.status, 400);

        // Missing source: app row found via fallback.
        const fallbackApp = await setPassword(appUser._id, { newPassword: NEW_PW });
        assert.equal(fallbackApp.status, 200);
        assert.equal(fallbackApp.json.source, 'app');

        // Missing source: web row found first.
        const { user: webUser } = await makeWebUser();
        const fallbackWeb = await setPassword(webUser._id, { newPassword: NEW_PW });
        assert.equal(fallbackWeb.status, 200);
        assert.equal(fallbackWeb.json.source, 'web');
    });

    it('unknown id in named source -> 404; malformed id -> 400; missing password -> 400', async () => {
        const mongoose = require('mongoose');
        const ghost = new mongoose.Types.ObjectId().toString();
        const missing = await setPassword(ghost, { newPassword: NEW_PW, source: 'app' });
        assert.equal(missing.status, 404);
        const malformed = await setPassword('not-an-object-id', { newPassword: NEW_PW, source: 'app' });
        assert.equal(malformed.status, 400);
        const { user } = await makeAppUser();
        const noPw = await setPassword(user._id, { source: 'app' });
        assert.equal(noPw.status, 400);
    });

    it('source picks the row\'s own model: app id with source=web -> 404 (no cross-collection write)', async () => {
        const { user } = await makeAppUser();
        const res = await setPassword(user._id, { newPassword: NEW_PW, source: 'web' });
        assert.equal(res.status, 404);
        const doc = await User.findById(user._id).select('+passwordHash');
        assert.ok(bcrypt.compareSync(OLD_PW, doc.passwordHash));
    });
});

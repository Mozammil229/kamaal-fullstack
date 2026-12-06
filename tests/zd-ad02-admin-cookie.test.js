// ZD-AD-02 (2026-12-06, Zero-Defect audit Phase 1) — admin panel must
// be cookie-only: the JWT lives in the httpOnly `kamaal_admin` cookie,
// never in localStorage (where one stored-XSS = full token theft).
// The cookie Path moved /api/admin -> /api so the panel's
// /api/web/admin/* calls authenticate too.
//
// Covered: login sets kamaal_admin with Path=/api + HttpOnly;
// cookie-only GET /api/web/admin/users -> 200; no auth -> 401;
// admin.html source stores no token (no kammal_admin_token setItem,
// no adminAuthToken variable) and escapes the app-users table
// (no raw ${u.username} interpolation).
//
// Run: `node --test tests/zd-ad02-admin-cookie.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = 'zd-ad02-test-jwt-secret-0123456789abcdef';
process.env.ADMIN_JWT_SECRET = 'zd-ad02-test-admin-secret-0123456789abcde';
process.env.ADMIN_PASS = 'zd-ad02-test-admin-pass';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const realFetch = globalThis.fetch;

describe('ZD-AD-02 cookie-only admin auth', () => {
    let mongod, server, base;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        const env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;
        const app = require('../src/app');
        await require('../src/config/db').connectToDatabase();
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    it('login sets httpOnly kamaal_admin cookie with Path=/api; cookie-only web-admin call works', async () => {
        const login = await realFetch(`${base}/api/admin/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'zd-ad02-test-admin-pass' })
        });
        assert.equal(login.status, 200);
        const setCookies = login.headers.getSetCookie ? login.headers.getSetCookie() : [login.headers.get('set-cookie') || ''];
        const adminCookie = setCookies.find((c) => c.startsWith('kamaal_admin='));
        assert.ok(adminCookie, 'kamaal_admin cookie must be set');
        assert.match(adminCookie, /Path=\/api(;|$)/, 'cookie Path must be /api');
        assert.match(adminCookie, /HttpOnly/i, 'cookie must be HttpOnly');
        const cookiePair = adminCookie.split(';')[0];

        // Cookie-only (NO Authorization header) against /api/web/admin/*.
        const res = await realFetch(`${base}/api/web/admin/users`, { headers: { cookie: cookiePair } });
        assert.equal(res.status, 200, 'cookie-only web-admin list must work');

        const anon = await realFetch(`${base}/api/web/admin/users`);
        assert.equal(anon.status, 401, 'no auth must stay 401');
    });

    it('admin.html stores no token and escapes the app-users table', () => {
        const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
        assert.ok(!html.includes("localStorage.setItem('kammal_admin_token'"), 'panel must not store the admin token');
        assert.ok(!html.includes('adminAuthToken'), 'panel must not keep a token variable');
        assert.ok(!html.includes('@${u.username}'), 'app-users table must not interpolate raw username');
        assert.ok(!html.includes("reviewPayment('${p._id}', true, 1000, 'MONTHLY')"), 'hardcoded 1000/MONTHLY approve must be gone');
    });
});

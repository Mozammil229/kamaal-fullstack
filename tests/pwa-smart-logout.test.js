// Smart logout (2026-12-12) — refresh har 401 ki wajah errorCode se
// bataye taake frontend sirf asal session-khatam par logout kare:
// SESSION_EXPIRED (30-din cap / row expiry), SESSION_REVOKED
// (password change / account band / token reuse), SESSION_MISSING
// (cookie hi nahi). Network/DB fail (503) par koi code nahi —
// frontend tab logout NAHI karta.
//
// Run: `node --test tests/pwa-smart-logout.test.js` — same stub pattern
// as tests/4d-pwa-auth.test.js (in-memory models, real HTTP).

'use strict';

const stubs = require('./4d-pwa-stubs');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const app = require('../src/app');

const PASSWORD = 'correct-password';
let server;
let base;

before(async () => {
    server = app.listen(0);
    await new Promise((resolve) => server.on('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    await new Promise((resolve) => server.close(resolve));
});

function storeCookies(jar, res) {
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
        const pair = c.split(';')[0];
        const idx = pair.indexOf('=');
        const name = pair.slice(0, idx).trim();
        const val = pair.slice(idx + 1);
        if (val === '') delete jar[name];
        else jar[name] = val;
    }
}

function jarHeader(jar) {
    return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

async function call(method, path, { jar = null, body = undefined } = {}) {
    const h = {};
    if (jar && Object.keys(jar).length > 0) h.Cookie = jarHeader(jar);
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(`${base}${path}`, {
        method,
        headers: h,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* non-JSON body */ }
    storeCookies(jar || {}, res);
    return { status: res.status, json, text };
}

async function pwaLogin(username) {
    const jar = {};
    const res = await call('POST', '/api/pwa/auth/login', { jar, body: { username, password: PASSWORD } });
    assert.equal(res.status, 200, `login ${username} should succeed: ${res.text}`);
    return jar;
}

function sha256Hex(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function rowForRefreshToken(value) {
    return stubs.refreshRows.find((r) => r.tokenHash === sha256Hex(value)) || null;
}

describe('smart logout — refresh error codes', () => {
    it('no refresh cookie -> 401 SESSION_MISSING', async () => {
        const res = await call('POST', '/api/pwa/auth/refresh', { jar: {} });
        assert.equal(res.status, 401, `expected 401, got ${res.status}: ${res.text}`);
        assert.equal(res.json?.errorCode, 'SESSION_MISSING');
    });

    it('refresh after 30-day cap -> 401 SESSION_EXPIRED', async () => {
        const jar = await pwaLogin('pwauser');
        const row = rowForRefreshToken(jar.kamaal_refresh);
        assert.ok(row, 'refresh row exists');
        const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
        for (const r of stubs.refreshRows.filter((x) => x.familyId === row.familyId)) {
            r.familyExpiresAt = past;
        }
        const res = await call('POST', '/api/pwa/auth/refresh', { jar });
        assert.equal(res.status, 401, `expected 401, got ${res.status}: ${res.text}`);
        assert.equal(res.json?.errorCode, 'SESSION_EXPIRED');
    });

    it('expired refresh row -> 401 SESSION_EXPIRED', async () => {
        const jar = await pwaLogin('pwauser2');
        const row = rowForRefreshToken(jar.kamaal_refresh);
        assert.ok(row, 'refresh row exists');
        row.expiresAt = new Date(Date.now() - 1000);
        const res = await call('POST', '/api/pwa/auth/refresh', { jar });
        assert.equal(res.status, 401, `expected 401, got ${res.status}: ${res.text}`);
        assert.equal(res.json?.errorCode, 'SESSION_EXPIRED');
    });

    it('reuse of an already-rotated token -> 401 SESSION_REVOKED + family revoked', async () => {
        const jar = await pwaLogin('pwauser3');
        const oldValue = jar.kamaal_refresh;
        const row = rowForRefreshToken(oldValue);
        assert.ok(row, 'refresh row exists');
        const r1 = await call('POST', '/api/pwa/auth/refresh', { jar });
        assert.equal(r1.status, 200, `first refresh ok: ${r1.text}`);
        // Present the OLD (already rotated) token again — reuse.
        const reuseJar = { kamaal_refresh: oldValue };
        const res = await call('POST', '/api/pwa/auth/refresh', { jar: reuseJar });
        assert.equal(res.status, 401, `expected 401, got ${res.status}: ${res.text}`);
        assert.equal(res.json?.errorCode, 'SESSION_REVOKED');
        const family = stubs.refreshRows.filter((x) => x.familyId === row.familyId);
        assert.ok(family.every((x) => x.revokedAt), 'whole family revoked after reuse');
    });

    it('banned account -> 401 SESSION_REVOKED', async () => {
        const jar = await pwaLogin('pwauser4');
        const user = stubs.users.find((u) => u.username === 'pwauser4');
        assert.ok(user, 'stub user exists');
        user.status = 'banned';
        try {
            const res = await call('POST', '/api/pwa/auth/refresh', { jar });
            assert.equal(res.status, 401, `expected 401, got ${res.status}: ${res.text}`);
            assert.equal(res.json?.errorCode, 'SESSION_REVOKED');
        } finally {
            user.status = 'active';
        }
    });

    it('live session refresh still succeeds with no errorCode', async () => {
        const jar = await pwaLogin('pwauser');
        const res = await call('POST', '/api/pwa/auth/refresh', { jar });
        assert.equal(res.status, 200, `expected 200, got ${res.status}: ${res.text}`);
        assert.equal(res.json?.errorCode, undefined);
        assert.equal(res.json?.success, true);
    });
});

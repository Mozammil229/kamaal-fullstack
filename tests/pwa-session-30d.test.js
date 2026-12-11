// 30-day session cap (2026-12-11) — fixed family expiry from login.
//
// Contract: login ke baad session 30 din tak chale (silent refresh se
// app khulte hi seedha home khule), aur 30 din poore hote hi refresh
// 401 de aur poori family revoke ho — logout, dobara login lazmi.
// Rotation (har refresh par naya token) family cap ko kabhi aage nahi
// badhata — pehle har refresh naya +30d row banata tha, is liye active
// user kabhi logout hi nahi hota tha.
//
// Run: `node --test tests/pwa-session-30d.test.js` — same stub pattern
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

describe('30-day session cap (fixed family expiry)', () => {
    it('login sets a family cap 30 days out', async () => {
        const jar = await pwaLogin('pwauser');
        const row = rowForRefreshToken(jar.kamaal_refresh);
        assert.ok(row, 'refresh row exists');
        assert.ok(row.familyExpiresAt, 'familyExpiresAt set at login');
        const capMs = new Date(row.familyExpiresAt).getTime() - Date.now();
        // 30 days, give or take the seconds the test took.
        assert.ok(capMs > 29 * 24 * 60 * 60 * 1000, `cap ~30d out, got ${capMs}ms`);
        assert.ok(capMs <= 30 * 24 * 60 * 60 * 1000, `cap not beyond 30d, got ${capMs}ms`);
        assert.equal(new Date(row.expiresAt).getTime(), new Date(row.familyExpiresAt).getTime());
    });

    it('rotation never extends the family cap', async () => {
        const jar = await pwaLogin('pwauser2');
        const first = rowForRefreshToken(jar.kamaal_refresh);
        const cap = new Date(first.familyExpiresAt).getTime();
        const r1 = await call('POST', '/api/pwa/auth/refresh', { jar });
        assert.equal(r1.status, 200, `first refresh ok: ${r1.text}`);
        const second = rowForRefreshToken(jar.kamaal_refresh);
        assert.ok(second, 'rotated row exists');
        assert.equal(new Date(second.familyExpiresAt).getTime(), cap, 'cap unchanged by rotation');
        assert.ok(new Date(second.expiresAt).getTime() <= cap, 'new expiry capped at family end');
        const r2 = await call('POST', '/api/pwa/auth/refresh', { jar });
        assert.equal(r2.status, 200, `second refresh ok: ${r2.text}`);
        const third = rowForRefreshToken(jar.kamaal_refresh);
        assert.equal(new Date(third.familyExpiresAt).getTime(), cap, 'cap still unchanged after 2nd rotation');
    });

    it('refresh after the 30-day cap -> 401 and whole family revoked', async () => {
        const jar = await pwaLogin('pwauser3');
        const row = rowForRefreshToken(jar.kamaal_refresh);
        assert.ok(row, 'refresh row exists');
        // Simulate 31 days passing: cap in the past, row expiry still
        // in the future — only the family cap may trigger the 401.
        const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
        for (const r of stubs.refreshRows.filter((x) => x.familyId === row.familyId)) {
            r.familyExpiresAt = past;
        }
        const res = await call('POST', '/api/pwa/auth/refresh', { jar });
        assert.equal(res.status, 401, `expired family refresh -> 401, got ${res.status}: ${res.text}`);
        const family = stubs.refreshRows.filter((x) => x.familyId === row.familyId);
        assert.ok(family.length > 0, 'family rows present');
        assert.ok(family.every((x) => x.revokedAt), 'whole family revoked after cap expiry');
    });
});

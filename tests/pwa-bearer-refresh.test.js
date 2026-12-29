'use strict';

// 2026-12-25 iPhone Safari session fix: cookie-blocked browsers (Safari
// ITP, cross-site groups.id -> vercel.app) use tokenMode:'bearer' —
// access+refresh pair in the body, refresh presented via header, same
// rotation/reuse rules. 2026-12-29: har login/refresh par 30d bearer
// `token` body mein milta hai (localStorage session); access+refresh
// pair sirf tokenMode:'bearer' par.

const stubs = require('./4d-pwa-stubs');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const app = require('../src/app');
const PASSWORD = 'correct-password';
let server; let base;

before(async () => {
    server = app.listen(0);
    await new Promise((r) => server.on('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

async function call(method, path, { headers = {}, body } = {}) {
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(`${base}${path}`, {
        method, headers: h,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* non-JSON */ }
    return { status: res.status, json, text, setCookies: res.headers.getSetCookie() };
}

describe('PWA bearer backup session (Safari ITP)', () => {
    it('default login: 30d bearer token in body, no access/refresh pair', async () => {
        const res = await call('POST', '/api/pwa/auth/login', {
            body: { username: 'pwauser', password: PASSWORD }
        });
        assert.equal(res.status, 200);
        assert.equal(typeof res.json.token, 'string');
        assert.equal(res.json.accessToken, undefined);
        assert.equal(res.json.refreshToken, undefined);
        // Bearer token cookie ke baghair /api/me par chalta hai.
        const me = await call('GET', '/api/me', {
            headers: { Authorization: `Bearer ${res.json.token}` }
        });
        assert.equal(me.status, 200);
        assert.equal(me.json.user.autoDownload, false, 'autoDownload default false');
        // Refresh cookie kam az kam 90 din.
        const refreshCookie = res.setCookies.find((c) => c.startsWith('kamaal_refresh='));
        const maxAge = Number((refreshCookie.match(/Max-Age=(\d+)/i) || [])[1]);
        assert.ok(maxAge >= 90 * 24 * 60 * 60, `refresh Max-Age ${maxAge}`);
    });

    it('tokenMode bearer login returns pair; access works as Bearer; refresh via header rotates', async () => {
        const login = await call('POST', '/api/pwa/auth/login', {
            body: { username: 'pwauser2', password: PASSWORD, tokenMode: 'bearer' }
        });
        assert.equal(login.status, 200);
        assert.ok(login.json.accessToken, 'accessToken in body');
        assert.ok(login.json.refreshToken, 'refreshToken in body');
        // Cookies still set for cookie-capable browsers.
        assert.ok(login.setCookies.some((c) => c.startsWith('kamaal_refresh=')));

        const me = await call('GET', '/api/me', {
            headers: { Authorization: `Bearer ${login.json.accessToken}` }
        });
        assert.equal(me.status, 200);

        // Refresh with NO cookie at all — header only (Safari case).
        const ref = await call('POST', '/api/pwa/auth/refresh', {
            headers: { 'X-Kamaal-Refresh-Token': login.json.refreshToken },
            body: { tokenMode: 'bearer' }
        });
        assert.equal(ref.status, 200);
        assert.equal(typeof ref.json.token, 'string', 'refresh par naya 30d bearer token');
        assert.ok(ref.json.accessToken);
        assert.ok(ref.json.refreshToken);
        assert.notEqual(ref.json.refreshToken, login.json.refreshToken);

        // GRACE WINDOW (2026-12-26 race fix): immediate old-token reuse
        // (second tab) gets a fresh token, family NOT revoked.
        const reuse = await call('POST', '/api/pwa/auth/refresh', {
            headers: { 'X-Kamaal-Refresh-Token': login.json.refreshToken },
            body: { tokenMode: 'bearer' }
        });
        assert.equal(reuse.status, 200, 'grace window mints fresh token');
        assert.ok(reuse.json.refreshToken);
        const afterReuse = await call('POST', '/api/pwa/auth/refresh', {
            headers: { 'X-Kamaal-Refresh-Token': ref.json.refreshToken },
            body: { tokenMode: 'bearer' }
        });
        assert.equal(afterReuse.status, 200, 'family alive after grace reuse');
    });

    it('bearer mutating POST with session cookie riding along skips CSRF (no 403)', async () => {
        const login = await call('POST', '/api/pwa/auth/login', {
            body: { username: 'pwauser3', password: PASSWORD, tokenMode: 'bearer' }
        });
        assert.equal(login.status, 200);
        const accessCookie = login.setCookies.find((c) => c.startsWith('kamaal_access=')).split(';')[0];
        const res = await call('POST', '/api/pwa/auth/logout', {
            headers: {
                Authorization: `Bearer ${login.json.accessToken}`,
                'X-Kamaal-Refresh-Token': login.json.refreshToken,
                Cookie: accessCookie
            },
            body: {}
        });
        assert.equal(res.status, 200);
        // Logout revoked the refresh family too.
        const ref = await call('POST', '/api/pwa/auth/refresh', {
            headers: { 'X-Kamaal-Refresh-Token': login.json.refreshToken },
            body: { tokenMode: 'bearer' }
        });
        assert.equal(ref.status, 401);
    });
});

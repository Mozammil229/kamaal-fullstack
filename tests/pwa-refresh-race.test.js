'use strict';
// 2026-12-26 session refresh race fix: two tabs refreshing together must
// NOT log the real user out (30s grace window). Reuse older than grace
// still revokes the whole family.
const stubs = require('./4d-pwa-stubs');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const app = require('../src/app');
const PASSWORD = 'correct-password';
let server; let base;
before(async () => {
    server = app.listen(0);
    await new Promise((r) => server.on('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });
async function call(path, body, headers = {}) {
    const res = await fetch(`${base}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body)
    });
    return { status: res.status, json: await res.json().catch(() => null) };
}
const refresh = (tok) => call('/api/pwa/auth/refresh', { tokenMode: 'bearer' }, { 'X-Kamaal-Refresh-Token': tok });

describe('PWA refresh race (grace window)', () => {
    it('two tabs same token concurrently: both 200, both new tokens work', async () => {
        const login = await call('/api/pwa/auth/login', { username: 'pwauser', password: PASSWORD, tokenMode: 'bearer' });
        assert.equal(login.status, 200);
        const [a, b] = await Promise.all([refresh(login.json.refreshToken), refresh(login.json.refreshToken)]);
        assert.equal(a.status, 200);
        assert.equal(b.status, 200);
        assert.ok(a.json.refreshToken && b.json.refreshToken);
        assert.equal((await refresh(a.json.refreshToken)).status, 200);
        assert.equal((await refresh(b.json.refreshToken)).status, 200);
    });

    it('reuse older than grace: 401 and family revoked', async () => {
        const login = await call('/api/pwa/auth/login', { username: 'pwauser2', password: PASSWORD, tokenMode: 'bearer' });
        const ref = await refresh(login.json.refreshToken);
        assert.equal(ref.status, 200);
        // Age the rotated row past the 30s grace window.
        const oldHash = crypto.createHash('sha256').update(login.json.refreshToken).digest('hex');
        const row = stubs.refreshRows.find((r) => r.tokenHash === oldHash);
        assert.ok(row && row.replacedByHash);
        row.revokedAt = new Date(Date.now() - 60 * 1000);
        assert.equal((await refresh(login.json.refreshToken)).status, 401);
        assert.equal((await refresh(ref.json.refreshToken)).status, 401, 'family revoked');
    });
});

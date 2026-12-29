'use strict';

// 2026-12-29 user order:
//  (a) Session save: PWA login par 30d bearer `token` body mein mile
//      (frontend audit: bina token callback localStorage bearer hata
//      deta tha; cross-site cookie block par session toot jata tha),
//      refresh cookie kam az kam 90 din rotating.
//  (b) Auto-download setting server-side: user.autoDownload default
//      false, PATCH /api/web/me/settings se save, me par wapas true.

const stubs = require('./4d-pwa-stubs');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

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

function cookieHeader(setCookies) {
    return setCookies.map((c) => c.split(';')[0]).join('; ');
}
function cookieValue(setCookies, name) {
    const found = setCookies.find((c) => c.startsWith(`${name}=`));
    return found ? found.split(';')[0].slice(name.length + 1) : null;
}

describe('session save + autoDownload (2026-12-29)', () => {
    it('login: token + user.autoDownload=false; me default false; settings true save; me true', async () => {
        const login = await call('POST', '/api/pwa/auth/login', {
            body: { username: 'pwauser', password: PASSWORD }
        });
        assert.equal(login.status, 200, login.text);
        assert.equal(typeof login.json.token, 'string');
        assert.equal(login.json.user.autoDownload, false);
        assert.equal(login.json.user.token, undefined, 'user object mein token nahi');
        const decoded = jwt.verify(login.json.token, process.env.JWT_SECRET);
        assert.ok(decoded.exp * 1000 - Date.now() > 29 * 24 * 60 * 60 * 1000);
        // Stored Android token overwrite nahi hua.
        const row = stubs.users.find((u) => u.username === 'pwauser');
        assert.equal(row.token, 'android-stored-30d-token');

        const auth = { Authorization: `Bearer ${login.json.token}` };
        const me1 = await call('GET', '/api/me', { headers: auth });
        assert.equal(me1.status, 200, me1.text);
        assert.equal(me1.json.user.autoDownload, false);

        const saved = await call('PATCH', '/api/web/me/settings', {
            headers: auth, body: { autoDownload: true }
        });
        assert.equal(saved.status, 200, saved.text);
        assert.equal(saved.json.success, true);
        assert.equal(saved.json.autoDownload, true);
        assert.equal(saved.json.settings.autoDownload, true);
        assert.equal(saved.json.user.autoDownload, true);
        assert.equal(saved.json.user.token, undefined);

        const me2 = await call('GET', '/api/me', { headers: auth });
        assert.equal(me2.status, 200, me2.text);
        assert.equal(me2.json.user.autoDownload, true, 'dobara me par true');

        // Wapas false bhi save hota hai.
        const off = await call('PATCH', '/api/web/me/settings', {
            headers: auth, body: { autoDownload: false }
        });
        assert.equal(off.status, 200, off.text);
        assert.equal(off.json.autoDownload, false);
    });

    it('settings validation: non-boolean 400, bina auth 401', async () => {
        const login = await call('POST', '/api/pwa/auth/login', {
            body: { username: 'pwauser2', password: PASSWORD }
        });
        const auth = { Authorization: `Bearer ${login.json.token}` };
        for (const body of [{ autoDownload: 'yes' }, { autoDownload: 1 }, {}, { autoDownload: null }]) {
            const r = await call('PATCH', '/api/web/me/settings', { headers: auth, body });
            assert.equal(r.status, 400, JSON.stringify(body));
        }
        const noAuth = await call('PATCH', '/api/web/me/settings', { body: { autoDownload: true } });
        assert.equal(noAuth.status, 401);
    });

    it('cookie mode: CSRF header lazmi, sahi header par save hota hai', async () => {
        const login = await call('POST', '/api/pwa/auth/login', {
            body: { username: 'pwauser3', password: PASSWORD }
        });
        assert.equal(login.status, 200, login.text);
        const cookies = cookieHeader(login.setCookies);
        const csrf = cookieValue(login.setCookies, 'kamaal_csrf');
        assert.ok(csrf);
        const blocked = await call('PATCH', '/api/web/me/settings', {
            headers: { Cookie: cookies }, body: { autoDownload: true }
        });
        assert.equal(blocked.status, 403, 'cookie mode bina CSRF 403');
        const ok = await call('PATCH', '/api/web/me/settings', {
            headers: { Cookie: cookies, 'X-CSRF-Token': csrf },
            body: { autoDownload: true }
        });
        assert.equal(ok.status, 200, ok.text);
        assert.equal(ok.json.autoDownload, true);
        const me = await call('GET', '/api/me', { headers: { Cookie: cookies } });
        assert.equal(me.status, 200, me.text);
        assert.equal(me.json.user.autoDownload, true);
    });

    it('admin catalog: 5 darjay quality+credits, legacy config canonical', async () => {
        const AppConfig = require('../src/models/AppConfig');
        const origFindOne = AppConfig.findOne;
        AppConfig.findOne = () => ({
            lean: async () => ({
                patchMethods: { disabledIds: ['patchLodTikV7', 'kammal-method-8'], defaultId: 'patchWtmUnknownDuration' }
            })
        });
        try {
            const adminToken = jwt.sign(
                { sub: 'admin', role: 'admin' }, process.env.ADMIN_JWT_SECRET, { expiresIn: '1h' }
            );
            const r = await call('GET', '/api/admin/config', {
                headers: { Authorization: `Bearer ${adminToken}` }
            });
            assert.equal(r.status, 200, r.text);
            assert.deepEqual(
                r.json.patchMethodCatalog.map((m) => [m.quality, m.creditCost, m.premium]),
                [
                    ['Fast 720p', 1, false],
                    ['1080p 60fps', 2, true],
                    ['2K 60fps', 3, true],
                    ['4K 60fps', 5, true],
                    ['Premium', 6, true]
                ]
            );
            assert.deepEqual(r.json.patchMethods.disabledIds, ['patchEnhanced', 'patchKrypton']);
            assert.equal(r.json.patchMethods.defaultId, 'patchEditingEnhancerFps');
        } finally {
            AppConfig.findOne = origFindOne;
        }
    });

    it('refresh: cookie 90+ din, jawab mein naya bearer token, rotation barqarar', async () => {
        const login = await call('POST', '/api/pwa/auth/login', {
            body: { username: 'pwauser4', password: PASSWORD, tokenMode: 'bearer' }
        });
        assert.equal(login.status, 200, login.text);
        const refreshCookie = login.setCookies.find((c) => c.startsWith('kamaal_refresh='));
        const maxAge = Number((refreshCookie.match(/Max-Age=(\d+)/i) || [])[1]);
        assert.ok(maxAge >= 90 * 24 * 60 * 60, `refresh Max-Age ${maxAge} >= 90 din`);
        const row = stubs.refreshRows[stubs.refreshRows.length - 1];
        assert.ok(new Date(row.expiresAt).getTime() - Date.now() > 89 * 24 * 60 * 60 * 1000,
            'refresh row expiry 90 din ke qareeb');

        const ref = await call('POST', '/api/pwa/auth/refresh', {
            headers: { 'X-Kamaal-Refresh-Token': login.json.refreshToken },
            body: { tokenMode: 'bearer' }
        });
        assert.equal(ref.status, 200, ref.text);
        assert.equal(typeof ref.json.token, 'string');
        assert.notEqual(ref.json.refreshToken, login.json.refreshToken, 'refresh rotate hua');
        const me = await call('GET', '/api/me', {
            headers: { Authorization: `Bearer ${ref.json.token}` }
        });
        assert.equal(me.status, 200);
    });
});

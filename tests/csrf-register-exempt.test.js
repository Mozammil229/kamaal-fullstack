'use strict';
// 2026-12-24: stale access cookie + register must not 403 CSRF_INVALID
// (kammal.groups.id screenshot "Security token expired"). Mutating
// authenticated routes must still be guarded.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { csrfGuard } = require('../src/middleware/csrfGuard');

function run(method, path, cookie) {
    let status = null; let nexted = false;
    const req = { method, path, headers: cookie ? { cookie } : {} };
    const res = { status(c) { status = c; return { json() {} }; } };
    csrfGuard(req, res, () => { nexted = true; });
    return { status, nexted };
}

describe('csrfGuard register exemption', () => {
    it('register with stale access cookie passes', () => {
        for (const p of ['/auth/register', '/register', '/web/register']) {
            const r = run('POST', p, 'kamaal_access=stale');
            assert.equal(r.nexted, true, p);
            assert.equal(r.status, null, p);
        }
    });
    it('mutating authenticated route still blocked without token', () => {
        const r = run('POST', '/credits/hold', 'kamaal_access=stale');
        assert.equal(r.nexted, false);
        assert.equal(r.status, 403);
    });
});

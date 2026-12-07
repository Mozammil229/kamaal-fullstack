// ADMIN SITE USERS RENDER (2026-12-07) — regression test for the Site
// Admin "Loading web users..." / "Connection error: q is not a function"
// defect.
//
// Root cause: renderWebUsers() declared a LOCAL `const q` string (the
// search-box text) which shadowed the GLOBAL q(s) JS-string escaper
// (ZD-AD-02, admin.html). The row buttons call q(u.id) / q(source), so
// rows.map threw TypeError: q is not a function; loadWebUsers()'s catch
// surfaced it as "Connection error: q is not a function" and the tbody
// kept its initial "Loading web users..." row forever. App Admin was
// unaffected (renderUsersTable never declares a local q).
//
// Fix: the search text is `query` in renderWebUsers() and
// visibleWebUserRows(); q() calls resolve to the global escaper again.
//
// Covered (no DB, no network — the inline <script> runs in a vm with
// DOM stubs, then renderWebUsers() is driven with 2 sample rows):
//  - renders 2 rows with Edit/Delete/Set-password/Disable buttons and
//    properly quoted ids (no throw, no "Loading web users..." left);
//  - search filter narrows to 1 row; visibleWebUserRows() agrees;
//  - no `const q =` shadowing remains anywhere in admin.html.
//
// Run: `node --test tests/admin-site-users-render.test.js`

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function makeEl() {
    return {
        value: '', innerText: '', innerHTML: '', textContent: '',
        checked: false, disabled: false, style: {}, dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        addEventListener() {}, removeEventListener() {},
        appendChild() {}, setAttribute() {}, focus() {}, click() {},
        querySelector() { return null; }, querySelectorAll() { return []; },
    };
}

function runPanel() {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m, 'admin.html must contain one inline <script>');
    const els = {};
    const documentStub = {
        getElementById(id) { if (!els[id]) els[id] = makeEl(); return els[id]; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        createElement() { return makeEl(); },
        addEventListener() {},
        body: makeEl(),
        documentElement: makeEl(),
    };
    const result = {};
    const sandbox = {
        console,
        document: documentStub,
        window: { addEventListener() {}, location: { reload() {}, href: '' } },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        location: { reload() {}, href: '' },
        fetch: async () => ({ status: 200, json: async () => ({ success: true, users: [] }) }),
        navigator: {},
        setTimeout, clearTimeout, setInterval, clearInterval,
        __result: result,
    };
    sandbox.window.document = documentStub;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const driver = `
;(function(){
  try {
    allWebUsersData = [
      {id:'web1', source:'web', email:'a@test.com', username:'alice', name:'Alice', status:'active', credits:null, planLabel:'Free', videosPatched:null, payments:null, createdAt:'2026-12-01T00:00:00.000Z', lastLoginAt:null},
      {id:'app1', source:'app', email:'b@test.com', username:'bilal', name:'Bilal', status:'active', credits:25, promoCredits:5, planLabel:'Pro', planExpiryDate:'2027-01-01T00:00:00.000Z', videosPatched:10, videosEnhanced4K:2, payments:{totalPaid:1000,approvedCount:1,pendingCount:1,rejectedCount:0,lastPayment:{amount:1000,method:'JazzCash',status:'pending',createdAt:'2026-12-06T00:00:00.000Z'}}, createdAt:'2026-12-01T00:00:00.000Z', lastLoginAt:'2026-12-06T00:00:00.000Z'}
    ];
    renderWebUsers();
    __result.body = document.getElementById('webUsersTableBody').innerHTML;
    __result.count = document.getElementById('webUsersCount').innerText;
    document.getElementById('webUserSearchInput').value = 'bilal';
    renderWebUsers();
    __result.filteredBody = document.getElementById('webUsersTableBody').innerHTML;
    __result.filteredCount = document.getElementById('webUsersCount').innerText;
    __result.visible = visibleWebUserRows().length;
    __result.ok = true;
  } catch (e) {
    __result.ok = false;
    __result.error = e && e.message;
  }
})();
`;
    vm.runInContext(m[1] + driver, sandbox, { timeout: 10000 });
    return { result, html };
}

describe('ADMIN SITE USERS RENDER (q-shadowing regression)', () => {
    it('renderWebUsers renders rows with live buttons instead of throwing', () => {
        const { result } = runPanel();
        assert.equal(result.ok, true, 'renderWebUsers must not throw (was: ' + result.error + ')');
        assert.equal((result.body.match(/<tr>/g) || []).length, 2, '2 sample rows render');
        assert.equal(result.count, '2 of 2 users');
        assert.ok(!result.body.includes('Loading web users'), 'loading placeholder replaced');
        assert.ok(result.body.includes('openWebUserEdit(&quot;web1&quot;'), 'web row Edit quotes id via q()');
        assert.ok(result.body.includes('openWebUserEdit(&quot;app1&quot;'), 'app row Edit quotes id via q()');
        assert.ok(result.body.includes('deleteWebUser('), 'Delete button present');
        assert.ok(result.body.includes('setWebUserDisabled('), 'Disable button present');
        assert.ok(result.body.includes('Rs 1,000 paid'), 'payments enrichment cell renders');
    });

    it('search filter + visibleWebUserRows use the renamed query variable', () => {
        const { result } = runPanel();
        assert.equal(result.ok, true, 'renderWebUsers must not throw (was: ' + result.error + ')');
        assert.equal((result.filteredBody.match(/<tr>/g) || []).length, 1, 'search "bilal" narrows to 1 row');
        assert.equal(result.filteredCount, '1 of 2 users');
        assert.equal(result.visible, 1, 'visibleWebUserRows agrees with the filter');
    });

    it('no local q shadowing remains anywhere in admin.html', () => {
        const { html } = runPanel();
        assert.ok(!/^\s*(const|let|var)\s+q\s*=/m.test(html), 'no local `q` variable may shadow the global q() escaper');
        assert.ok(html.includes('function q(s)'), 'global q(s) escaper still defined');
    });
});

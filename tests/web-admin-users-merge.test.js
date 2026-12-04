// ADMIN WEB-USERS FIX (2026-12-04) — merged admin user list tests.
//
// Bug: the admin panel "PATCHER SITE — WEB USERS" showed "0 of 0" while
// PWA users existed, because listWebUsers read ONLY the WebUser
// collection while the Antigravity PWA registers into the app User
// collection (authController). Fix: admin list/update/delete merge both
// collections with a source tag ('web'|'app'); actions hit the row's own
// model. Also covers registeredViaFromReq (x-kamaal-client header).
//
// Run: `node --test tests/web-admin-users-merge.test.js` (plain node:test,
// stub models, no Mongo — same pattern as tests/web-auth.test.js).

'use strict';

// Env FIRST — src/config/env.js throws at load when these are unset.
process.env.JWT_SECRET = 'web-admin-merge-test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'web-admin-merge-test-admin-secret';
process.env.WEB_JWT_SECRET = 'web-admin-merge-test-web-secret';
delete process.env.MONGODB_URI;

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { createWebAuthHandlers, toSafeAppUser } = require('../src/controllers/webAuthController');
const { registeredViaFromReq } = require('../src/controllers/authController');

// --- Stubs ------------------------------------------------------------------

function fakeQuery(value) {
    const p = Promise.resolve(value);
    p.select = () => Promise.resolve(value);
    p.sort = () => Promise.resolve(
        Array.isArray(value)
            ? [...value].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            : value
    );
    p.lean = () => Promise.resolve(value);
    return p;
}

function makeStubModel(seed = []) {
    const rows = [...seed];
    return {
        _rows: rows,
        find() { return fakeQuery([...rows]); },
        async findByIdAndUpdate(id, update) {
            const doc = rows.find((r) => String(r._id) === String(id));
            if (!doc) return null;
            Object.assign(doc, update);
            return doc;
        },
        async findByIdAndDelete(id) {
            const idx = rows.findIndex((r) => String(r._id) === String(id));
            if (idx === -1) return null;
            return rows.splice(idx, 1)[0];
        }
    };
}

const onlineDb = { connect: async () => {}, isConnected: () => true };

function makeWebUser(email, createdAt) {
    return {
        _id: new mongoose.Types.ObjectId().toString(),
        email,
        passwordHash: 'web-hash-must-never-leak',
        status: 'active',
        lastLoginAt: null,
        createdAt,
        updatedAt: createdAt
    };
}

function makeAppUser(username, { email = '', status = 'active', createdAt, lastActiveAt = null, registeredVia = '' } = {}) {
    return {
        _id: new mongoose.Types.ObjectId().toString(),
        username,
        name: username,
        email,
        passwordHash: 'app-hash-must-never-leak',
        token: 'app-token-must-never-leak',
        customGeminiKey: 'app-key-must-never-leak',
        status,
        lastActiveAt,
        createdAt,
        registeredVia
    };
}

function makeReq({ body, params, query } = {}) {
    return { body: body || {}, params: params || {}, query: query || {}, headers: {} };
}

function makeRes() {
    const res = {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; }
    };
    return res;
}

const T1 = new Date('2026-12-01T10:00:00Z');
const T2 = new Date('2026-12-02T10:00:00Z');
const T3 = new Date('2026-12-03T10:00:00Z');
const T4 = new Date('2026-12-04T10:00:00Z');

// --- Merged list ------------------------------------------------------------

describe('admin web-users merged list', () => {
    let webModel, appModel, h;
    beforeEach(() => {
        webModel = makeStubModel([makeWebUser('site@kamaal.test', T2)]);
        appModel = makeStubModel([
            makeAppUser('jalarkhichi', { email: 'jala@kamaal.test', createdAt: T3, lastActiveAt: T4, registeredVia: 'web' }),
            makeAppUser('banneduser', { status: 'banned', createdAt: T1 })
        ]);
        h = createWebAuthHandlers({ WebUserModel: webModel, AppUserModel: appModel, db: onlineDb });
    });

    it('list: merges both collections, newest first, source-tagged, no secrets', async () => {
        const res = makeRes();
        await h.listWebUsers(makeReq(), res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.count, 3);
        // Newest first across BOTH collections: T3 app, T2 web, T1 app.
        assert.deepEqual(res.body.users.map((u) => u.source), ['app', 'web', 'app']);
        assert.equal(res.body.users[0].username, 'jalarkhichi');
        assert.equal(res.body.users[0].email, 'jala@kamaal.test');
        assert.equal(res.body.users[0].registeredVia, 'web');
        assert.equal(res.body.users[0].lastLoginAt, T4); // lastActiveAt mapped
        assert.equal(res.body.users[1].email, 'site@kamaal.test');
        assert.equal(res.body.users[1].username, null);
        // App 'banned' maps to the panel's 'disabled'; email '' stays ''.
        assert.equal(res.body.users[2].status, 'disabled');
        assert.equal(res.body.users[2].email, '');
        // No secret material in ANY row.
        for (const u of res.body.users) {
            assert.equal(u.passwordHash, undefined);
            assert.equal(u.token, undefined);
            assert.equal(u.customGeminiKey, undefined);
        }
    });

    it('list: AppUserModel null -> web rows only (legacy behavior)', async () => {
        const hWebOnly = createWebAuthHandlers({ WebUserModel: webModel, AppUserModel: null, db: onlineDb });
        const res = makeRes();
        await hWebOnly.listWebUsers(makeReq(), res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.count, 1);
        assert.equal(res.body.users[0].source, 'web');
    });

    it('toSafeAppUser: null-safe, banned->disabled, active stays active', () => {
        assert.equal(toSafeAppUser(null), null);
        assert.equal(toSafeAppUser(makeAppUser('x', { status: 'banned', createdAt: T1 })).status, 'disabled');
        assert.equal(toSafeAppUser(makeAppUser('x', { createdAt: T1 })).status, 'active');
    });
});

// --- Update / delete routing -------------------------------------------------

describe('admin web-users update/delete routing', () => {
    let webModel, appModel, h, webId, appId;
    beforeEach(() => {
        webModel = makeStubModel([makeWebUser('site@kamaal.test', T2)]);
        appModel = makeStubModel([makeAppUser('jalarkhichi', { createdAt: T3 })]);
        webId = webModel._rows[0]._id;
        appId = appModel._rows[0]._id;
        h = createWebAuthHandlers({ WebUserModel: webModel, AppUserModel: appModel, db: onlineDb });
    });

    it('update source=app: bans the User row only, response uses panel vocabulary', async () => {
        const res = makeRes();
        await h.updateWebUser(makeReq({ params: { id: appId }, body: { disabled: true, source: 'app' } }), res);
        assert.equal(res.statusCode, 200);
        assert.equal(appModel._rows[0].status, 'banned');
        assert.equal(webModel._rows[0].status, 'active');
        assert.equal(res.body.user.status, 'disabled');
        assert.equal(res.body.user.source, 'app');

        const res2 = makeRes();
        await h.updateWebUser(makeReq({ params: { id: appId }, body: { disabled: false, source: 'app' } }), res2);
        assert.equal(appModel._rows[0].status, 'active');
        assert.equal(res2.body.user.status, 'active');
    });

    it('update source=web: disables the WebUser row only', async () => {
        const res = makeRes();
        await h.updateWebUser(makeReq({ params: { id: webId }, body: { disabled: true, source: 'web' } }), res);
        assert.equal(res.statusCode, 200);
        assert.equal(webModel._rows[0].status, 'disabled');
        assert.equal(appModel._rows[0].status, 'active');
        assert.equal(res.body.user.source, 'web');
    });

    it('update without source: falls through web -> app (old cached panel)', async () => {
        const res = makeRes();
        await h.updateWebUser(makeReq({ params: { id: appId }, body: { disabled: true } }), res);
        assert.equal(res.statusCode, 200);
        assert.equal(appModel._rows[0].status, 'banned');
        assert.equal(res.body.user.source, 'app');
    });

    it('update/delete: invalid source -> 400; unknown id in named source -> 404', async () => {
        const bad = makeRes();
        await h.updateWebUser(makeReq({ params: { id: appId }, body: { disabled: true, source: 'banana' } }), bad);
        assert.equal(bad.statusCode, 400);

        const ghost = new mongoose.Types.ObjectId().toString();
        const missing = makeRes();
        await h.updateWebUser(makeReq({ params: { id: ghost }, body: { disabled: true, source: 'app' } }), missing);
        assert.equal(missing.statusCode, 404);

        const badDel = makeRes();
        await h.deleteWebUser(makeReq({ params: { id: appId }, query: { source: 'banana' } }), badDel);
        assert.equal(badDel.statusCode, 400);
        assert.equal(appModel._rows.length, 1);
    });

    it('delete source=app: removes the User row only; source=web: WebUser only', async () => {
        const res = makeRes();
        await h.deleteWebUser(makeReq({ params: { id: appId }, query: { source: 'app' } }), res);
        assert.equal(res.statusCode, 200);
        assert.equal(appModel._rows.length, 0);
        assert.equal(webModel._rows.length, 1);

        const res2 = makeRes();
        await h.deleteWebUser(makeReq({ params: { id: webId }, query: { source: 'web' } }), res2);
        assert.equal(res2.statusCode, 200);
        assert.equal(webModel._rows.length, 0);
    });

    it('delete without source: web first, then app (old cached panel)', async () => {
        const res = makeRes();
        await h.deleteWebUser(makeReq({ params: { id: appId } }), res);
        assert.equal(res.statusCode, 200);
        assert.equal(appModel._rows.length, 0);
        assert.equal(webModel._rows.length, 1);
    });
});

// --- registeredVia marker ----------------------------------------------------

describe('registeredViaFromReq', () => {
    it('allowlisted header values pass (case-insensitive); everything else is empty', () => {
        const req = (v) => ({ headers: v === undefined ? {} : { 'x-kamaal-client': v } });
        assert.equal(registeredViaFromReq(req('web')), 'web');
        assert.equal(registeredViaFromReq(req('Android')), 'android');
        assert.equal(registeredViaFromReq(req(' ios ')), 'ios');
        assert.equal(registeredViaFromReq(req('banana')), '');
        assert.equal(registeredViaFromReq(req('')), '');
        assert.equal(registeredViaFromReq(req(undefined)), '');
        assert.equal(registeredViaFromReq({}), '');
        assert.equal(registeredViaFromReq(null), '');
    });
});

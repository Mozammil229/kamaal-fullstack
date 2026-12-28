// P-1b (D-12c, HOLD MODEL) — hold / commit / release / expiry tests.
//
// Boots the REAL app over HTTP with the shared 4D in-memory stubs
// (tests/4d-pwa-stubs.js: stubbed db + User + Transaction) plus in-memory
// PatchAuthorization + PatchRecipe stubs installed here before the app
// loads — the same require.cache pattern as tests/p1-confirm-patch.test.js.
// Test users are cloned from the stub store per test (fresh username =
// fresh rate-limit bucket + exact starting credits), so tests are
// independent of each other and of the P-1 file's balances.
//
// The stub has no TTL sweeper, so an expired row stays readable —
// exactly what the expiry tests need (in production the TTL deletes the
// row, which presents the same way: the hold no longer counts).
//
// Run: `node --test tests/p1b-hold-model.test.js`

'use strict';

require('./4d-pwa-stubs');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { users, txRows } = require('./4d-pwa-stubs');

// --- in-memory PatchAuthorization stub --------------------------------------
// Same contract as the P-1 stub, plus countDocuments (live-hold count)
// and findOneAndDelete (release-patch). Matches the Mongoose contract
// closely enough that the controllers cannot tell it apart.
const authRows = [];

function matchesAuth(row, query) {
    for (const [key, val] of Object.entries(query)) {
        if (val && typeof val === 'object' && '$gt' in val) {
            if (!(row[key] > val.$gt)) return false;
            continue;
        }
        if (String(row[key]) !== String(val)) return false;
    }
    return true;
}

const stubPatchAuthorization = {
    _rows: authRows,
    async create(data) {
        const row = { ...data };
        authRows.push(row);
        return row;
    },
    async findOne(query) {
        return authRows.find((r) => matchesAuth(r, query)) || null;
    },
    async findOneAndUpdate(filter, update, options) {
        const row = authRows.find((r) => matchesAuth(r, filter));
        if (!row) return null;
        Object.assign(row, (update && update.$set) || {});
        return row;
    },
    async findOneAndDelete(filter) {
        const idx = authRows.findIndex((r) => matchesAuth(r, filter));
        if (idx === -1) return null;
        return authRows.splice(idx, 1)[0];
    },
    async countDocuments(query) {
        return authRows.filter((r) => matchesAuth(r, query)).length;
    }
};

// --- in-memory PatchRecipe stub (requestRecipe issues a row) ---------------
const recipeRows = [];
const stubPatchRecipe = {
    _rows: recipeRows,
    async create(data) {
        const row = { ...data, _id: new mongoose.Types.ObjectId().toString() };
        recipeRows.push(row);
        return row;
    },
    async findOne(query) {
        return recipeRows.find((r) => Object.entries(query).every(([k, v]) => String(r[k]) === String(v))) || null;
    },
    async findOneAndUpdate(filter, update) {
        const row = recipeRows.find((r) => Object.entries(filter).every(([k, v]) => String(r[k]) === String(v)));
        if (!row) return null;
        Object.assign(row, (update && update.$set) || {});
        return row;
    }
};

function installStub(relativePath, exportsObj) {
    const resolved = require.resolve(relativePath);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}

installStub('../src/models/PatchAuthorization', stubPatchAuthorization);
installStub('../src/models/PatchRecipe', stubPatchRecipe);
installStub('../src/models/AppConfig', { findOne: () => ({ lean: async () => null }) });

const app = require('../src/app');

let server;
let port;

function req(method, p, { headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
        r.on('error', reject);
        if (body) r.write(body);
        r.end();
    });
}

function authHeaders(username) {
    const token = jwt.sign({ username }, process.env.JWT_SECRET, { expiresIn: '1h' });
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
}

async function post(path, username, body) {
    const r = await req('POST', path, { headers: authHeaders(username), body: JSON.stringify(body) });
    let json = null;
    try { json = JSON.parse(r.body); } catch (_) { /* non-JSON body */ }
    return { ...r, json };
}

async function balance(username) {
    const r = await req('GET', '/api/credits', { headers: authHeaders(username) });
    assert.equal(r.status, 200, `GET /api/credits must be 200, got ${r.status}: ${r.body}`);
    return JSON.parse(r.body);
}

// Fresh stub user per test: exact starting credits, fresh rate-limit
// buckets, no shared balances with other tests.
function ensureUser(username, credits) {
    let u = users.find((x) => x.username === username);
    if (!u) {
        u = {
            ...users[0],
            _id: new mongoose.Types.ObjectId().toString(),
            username,
            name: `Q28 ${username}`,
            email: `${username}@kamaal.test`,
            phone: '',
            deviceId: ''
        };
        users.push(u);
    }
    u.credits = credits;
    u.creditsEarned = 0;
    u.holdSeq = 0;
    u.stats = { videosPatched: 0, videosEnhanced4K: 0, totalBandwidthBytes: 0 };
    return u;
}

function liveHolds(username) {
    const now = new Date();
    return authRows.filter((r) => r.username === username && !r.used && new Date(r.expiresAt) > now).length;
}

function findRow(token) {
    return authRows.find((r) => r.token === token);
}

before(async () => {
    server = app.listen(0);
    await new Promise((resolve) => server.on('listening', resolve));
    port = server.address().port;
});

after(async () => {
    await new Promise((resolve) => server.close(resolve));
});

const TOP = { methodId: 'kammal-method-7', fileSizeBytes: 10 * 1024 * 1024 };
function makePremium(u) { u.isPro = true; u.proPlan = 'lifetime'; u.planExpiry = 'Lifetime'; u.planExpiryDate = null; return u; }

test('Q28-TOP: premium top authorize holds 2, confirm deducts exactly 2', async () => {
    makePremium(ensureUser('q28-top', 5));
    const r = await post('/api/authorize-patch', 'q28-top', { ...TOP, requestId: 'q28-top-1' });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.creditCost, 2);
    assert.equal(r.json.quality, '4K+ Ultra Dolby Vision');
    assert.equal(r.json.creditsHeld, 2);
    assert.equal(r.json.creditsAvailable, 3);
    let b = await balance('q28-top');
    assert.equal(b.credits, 5, 'authorize deducts nothing');
    assert.equal(b.creditsHeld, 2);
    assert.equal(b.creditsAvailable, 3);
    const c = await post('/api/confirm-patch', 'q28-top', { authToken: r.json.authToken });
    assert.equal(c.status, 200, c.body);
    b = await balance('q28-top');
    assert.equal(b.credits, 3, 'confirm deducts exactly 2');
    const c2 = await post('/api/confirm-patch', 'q28-top', { authToken: r.json.authToken });
    assert.equal(c2.status, 200, c2.body);
    b = await balance('q28-top');
    assert.equal(b.credits, 3, 'repeat confirm deducts nothing more');
});

test('Q28-ONE-CREDIT: premium with 1 credit cannot authorize top (402), normal method still 1', async () => {
    makePremium(ensureUser('q28-one', 1));
    const r = await post('/api/authorize-patch', 'q28-one', { ...TOP, requestId: 'q28-one-1' });
    assert.equal(r.status, 402, r.body);
    const ok = await post('/api/authorize-patch', 'q28-one', { methodId: 'kammal-method-3', fileSizeBytes: 1024, requestId: 'q28-one-2' });
    assert.equal(ok.status, 200, ok.body);
    assert.equal(ok.json.creditCost, 1);
    assert.equal(ok.json.quality, '4K');
    const c = await post('/api/confirm-patch', 'q28-one', { authToken: ok.json.authToken });
    assert.equal(c.status, 200, c.body);
    const b = await balance('q28-one');
    assert.equal(b.credits, 0, 'normal method deducts exactly 1');
});

test('Q28-TRIAL: trial user top method 403 NEEDS_PRO, no hold minted', async () => {
    const u = ensureUser('q28-trial', 10);
    u.isPro = true; u.proPlan = 'trial';
    const before = authRows.length;
    const r = await post('/api/authorize-patch', 'q28-trial', { ...TOP, requestId: 'q28-trial-1' });
    assert.equal(r.status, 403, r.body);
    assert.equal(authRows.length, before);
});

test('Q28-HOLD-BLOCKS: 2 credits, top hold blocks second authorize', async () => {
    makePremium(ensureUser('q28-block', 2));
    const first = await post('/api/authorize-patch', 'q28-block', { ...TOP, requestId: 'q28-block-1' });
    assert.equal(first.status, 200, first.body);
    const second = await post('/api/authorize-patch', 'q28-block', { methodId: 'kammal-method-5', fileSizeBytes: 1024, requestId: 'q28-block-2' });
    assert.equal(second.status, 402, second.body);
});

test('M8-FREE: free user Method 8 authorize hold 1, confirm deducts exactly 1', async () => {
    const u = ensureUser('m8-free', 3);
    u.isPro = false; u.proPlan = 'free';
    const r = await post('/api/authorize-patch', 'm8-free', { methodId: 'kammal-method-8', fileSizeBytes: 1024, requestId: 'm8-free-1' });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.creditCost, 1);
    assert.equal(r.json.creditsHeld, 1);
    const c = await post('/api/confirm-patch', 'm8-free', { authToken: r.json.authToken });
    assert.equal(c.status, 200, c.body);
    const b = await balance('m8-free');
    assert.equal(b.credits, 2, 'Method 8 deducts exactly 1');
});

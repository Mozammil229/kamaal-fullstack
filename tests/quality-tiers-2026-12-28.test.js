// Quality darjay hold/commit tests — 2026-12-28 mein shuru, 2026-12-29
// user order par 5 darjon par update: Fast 720p FREE 1, 1080p 60fps 2,
// 2K 60fps 3, 4K 60fps 5, Premium 6 (sab se upar, Trial nahi).
// Legacy ids naye darjon par map hote hain; unknown reject hai.
//
// Boots the REAL app over HTTP with the shared 4D in-memory stubs
// plus in-memory PatchAuthorization + PatchRecipe stubs (same pattern
// as tests/p1-confirm-patch.test.js). Fresh username per test = fresh
// rate-limit bucket + exact starting credits.
//
// Run: `node --test tests/quality-tiers-2026-12-28.test.js`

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
function makeFree(u) { u.isPro = false; u.proPlan = 'none'; u.planExpiry = ''; u.planExpiryDate = null; return u; }
async function release(username, authToken) {
    const r = await post('/api/release-patch', username, { authToken });
    assert.equal(r.status, 200, r.body);
    return r;
}

test('Q29-TOP: premium top authorize holds 6, confirm deducts exactly 6', async () => {
    makePremium(ensureUser('q29-top', 10));
    const r = await post('/api/authorize-patch', 'q29-top', { ...TOP, requestId: 'q29-top-1' });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.creditCost, 6);
    assert.equal(r.json.quality, 'Premium');
    assert.equal(r.json.creditsHeld, 6);
    assert.equal(r.json.creditsAvailable, 4);
    let b = await balance('q29-top');
    assert.equal(b.credits, 10, 'authorize deducts nothing');
    assert.equal(b.creditsHeld, 6);
    assert.equal(b.creditsAvailable, 4);
    const c = await post('/api/confirm-patch', 'q29-top', { authToken: r.json.authToken });
    assert.equal(c.status, 200, c.body);
    b = await balance('q29-top');
    assert.equal(b.credits, 4, 'confirm deducts exactly 6');
    const c2 = await post('/api/confirm-patch', 'q29-top', { authToken: r.json.authToken });
    assert.equal(c2.status, 200, c2.body);
    b = await balance('q29-top');
    assert.equal(b.credits, 4, 'repeat confirm deducts nothing more');
});

test('Q29-TIERS: har darja sahi credits hold karta hai, release (Cancel) free hai', async () => {
    const tiers = [
        ['kammal-method-5', 1, 'Fast 720p', false],
        ['kammal-method-2', 2, '1080p 60fps', true],
        ['kammal-method-3', 3, '2K 60fps', true],
        ['kammal-method-4', 5, '4K 60fps', true],
        ['kammal-method-7', 6, 'Premium', true]
    ];
    for (const [methodId, cost, quality, premium] of tiers) {
        const username = `q29-tier-${cost}`;
        const u = ensureUser(username, 20);
        if (premium) makePremium(u); else makeFree(u);
        const r = await post('/api/authorize-patch', username, { methodId, fileSizeBytes: 1024, requestId: `${username}-1` });
        assert.equal(r.status, 200, `${methodId}: ${r.body}`);
        assert.equal(r.json.creditCost, cost, methodId);
        assert.equal(r.json.quality, quality, methodId);
        assert.equal(r.json.creditsHeld, cost, methodId);
        assert.equal(r.json.creditsAvailable, 20 - cost, methodId);
        await release(username, r.json.authToken);
        const b = await balance(username);
        assert.equal(b.credits, 20, `${methodId} release par credit nahi kata`);
        assert.equal(b.creditsHeld, 0, methodId);
        assert.equal(b.creditsAvailable, 20, methodId);
    }
});

test('Q29-INSUFFICIENT: 5 credits par top (6) clear 402, 4K darja (5) chal jata hai', async () => {
    makePremium(ensureUser('q29-five', 5));
    const r = await post('/api/authorize-patch', 'q29-five', { ...TOP, requestId: 'q29-five-1' });
    assert.equal(r.status, 402, r.body);
    assert.equal(r.json.code, 'INSUFFICIENT_CREDITS');
    assert.equal(r.json.creditCost, 6);
    assert.equal(r.json.creditsAvailable, 5);
    assert.match(r.json.error, /6 credits chahiye/);
    const ok = await post('/api/authorize-patch', 'q29-five', { methodId: 'kammal-method-4', fileSizeBytes: 1024, requestId: 'q29-five-2' });
    assert.equal(ok.status, 200, ok.body);
    assert.equal(ok.json.creditCost, 5);
    const c = await post('/api/confirm-patch', 'q29-five', { authToken: ok.json.authToken });
    assert.equal(c.status, 200, c.body);
    const b = await balance('q29-five');
    assert.equal(b.credits, 0, '4K darja exactly 5 deduct karta hai');
});

test('Q29-TRIAL: trial user top + premium darjay 403 NEEDS_PRO, no hold minted', async () => {
    const u = ensureUser('q29-trial', 20);
    u.isPro = true; u.proPlan = 'trial'; u.planExpiryDate = null;
    const before = authRows.length;
    for (const methodId of ['kammal-method-7', 'kammal-method-2']) {
        const r = await post('/api/authorize-patch', 'q29-trial', { methodId, fileSizeBytes: 1024, requestId: `q29-trial-${methodId}` });
        assert.equal(r.status, 403, r.body);
        assert.equal(r.json.code, 'NEEDS_PRO');
    }
    assert.equal(authRows.length, before);
    // Free darja trial par bhi chalta hai.
    const ok = await post('/api/authorize-patch', 'q29-trial', { methodId: 'kammal-method-5', fileSizeBytes: 1024, requestId: 'q29-trial-free' });
    assert.equal(ok.status, 200, ok.body);
    await release('q29-trial', ok.json.authToken);
});

test('Q29-HOLD-BLOCKS: 6 credits, top hold doosra authorize rokta hai; release ke baad free', async () => {
    makePremium(ensureUser('q29-block', 6));
    const first = await post('/api/authorize-patch', 'q29-block', { ...TOP, requestId: 'q29-block-1' });
    assert.equal(first.status, 200, first.body);
    const second = await post('/api/authorize-patch', 'q29-block', { methodId: 'kammal-method-5', fileSizeBytes: 1024, requestId: 'q29-block-2' });
    assert.equal(second.status, 402, second.body);
    await release('q29-block', first.json.authToken);
    const third = await post('/api/authorize-patch', 'q29-block', { methodId: 'kammal-method-5', fileSizeBytes: 1024, requestId: 'q29-block-3' });
    assert.equal(third.status, 200, third.body);
    await release('q29-block', third.json.authToken);
    const b = await balance('q29-block');
    assert.equal(b.credits, 6, 'Cancel/release par kuch nahi kata');
});

test('Q29-LEGACY: purane ids naye darjon par authorize hote hain, unknown reject', async () => {
    makePremium(ensureUser('q29-legacy', 20));
    const cases = [
        ['patchWtmUnknownDuration', 2, '1080p 60fps'],
        ['kammal-method-1', 2, '1080p 60fps'],
        ['patchLodTikV7', 5, '4K 60fps'],
        ['kammal-method-6', 5, '4K 60fps'],
        ['patchZeroMethod', 5, '4K 60fps'],
        ['kammal-ios-method-1', 5, '4K 60fps']
    ];
    for (const [methodId, cost, quality] of cases) {
        const r = await post('/api/authorize-patch', 'q29-legacy', { methodId, fileSizeBytes: 1024, requestId: `q29-legacy-${methodId}` });
        assert.equal(r.status, 200, `${methodId}: ${r.body}`);
        assert.equal(r.json.creditCost, cost, methodId);
        assert.equal(r.json.quality, quality, methodId);
        await release('q29-legacy', r.json.authToken);
    }
    const unknown = await post('/api/authorize-patch', 'q29-legacy', { methodId: 'madeUpMethod', fileSizeBytes: 1024, requestId: 'q29-legacy-unknown' });
    assert.equal(unknown.status, 400, unknown.body);
    assert.equal(unknown.json.code, 'UNKNOWN_METHOD');
});

test('Q29-LEGACY-FREE: free user legacy Method 8 = Fast 720p, hold 1, confirm 1', async () => {
    makeFree(ensureUser('q29-m8', 3));
    const r = await post('/api/authorize-patch', 'q29-m8', { methodId: 'kammal-method-8', fileSizeBytes: 1024, requestId: 'q29-m8-1' });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.creditCost, 1);
    assert.equal(r.json.quality, 'Fast 720p');
    assert.equal(r.json.creditsHeld, 1);
    const c = await post('/api/confirm-patch', 'q29-m8', { authToken: r.json.authToken });
    assert.equal(c.status, 200, c.body);
    const b = await balance('q29-m8');
    assert.equal(b.credits, 2);
});

// Recovery Phase 3 STEP 1 (A' flag-gated commit) — commitMode tests.
//
// Covers the B-P0-1/B-P0-2 money-path repair:
//   (a) authorize -> requestRecipe(commitMode:'confirm') -> balance UNCHANGED
//   (b) -> confirm -> exactly -1
//   (c) confirm twice -> still -1 total
//   (d) authorize -> recipe(confirm) -> release REFUSED 409 (2026-12-16
//       CRITICAL fix: recipe->patch->release was a free patch); hold
//       stays live and confirm deducts exactly 1
//   (e) second recipe on the same token (confirm mode) -> 400, no 2nd recipe
//   (f) legacy requestRecipe (no flag) -> still deducts at issue
//   (g) /api/deduct with a live hold exceeding available -> 402
//
// Same harness as tests/p1b-hold-model.test.js: REAL app over HTTP with
// the shared 4D in-memory stubs + in-memory PatchAuthorization/PatchRecipe
// stubs installed before the app loads. Fresh username per test = fresh
// rate-limit bucket + exact starting credits.
//
// Run: `node --test tests/p3-commit-mode.test.js`

'use strict';

require('./4d-pwa-stubs');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { users, txRows } = require('./4d-pwa-stubs');

// --- in-memory PatchAuthorization stub (same contract as p1b) ---------------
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

// --- in-memory PatchRecipe stub ---------------------------------------------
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

function ensureUser(username, credits) {
    let u = users.find((x) => x.username === username);
    if (!u) {
        u = {
            ...users[0],
            _id: new mongoose.Types.ObjectId().toString(),
            username,
            name: `P3 ${username}`,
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

function deviceKey() {
    const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    return publicKey.export({ type: 'spki', format: 'pem' });
}

async function authorize(username) {
    const r = await post('/api/authorize-patch', username, {});
    assert.equal(r.status, 200, `authorize must be 200, got ${r.status}: ${r.body}`);
    return r.json.authToken;
}

async function requestRecipe(username, authToken, commitMode) {
    const body = {
        method: 'normal',
        devicePubkeyPem: deviceKey(),
        deviceId: `${username}-device`,
        authToken
    };
    if (commitMode !== undefined) body.commitMode = commitMode;
    return post('/api/patch/request', username, body);
}

before(async () => {
    server = app.listen(0);
    await new Promise((resolve) => server.on('listening', resolve));
    port = server.address().port;
});

after(async () => {
    await new Promise((resolve) => server.close(resolve));
});

test('P3-A: authorize -> requestRecipe(commitMode confirm) -> balance UNCHANGED, hold still live, no ledger row', async () => {
    ensureUser('p3-a', 3);
    const token = await authorize('p3-a');
    const txBefore = txRows.length;
    const rec = await requestRecipe('p3-a', token, 'confirm');
    assert.equal(rec.status, 200, `confirm-mode recipe must be 200, got ${rec.status}: ${rec.body}`);
    assert.ok(rec.json.recipeId, 'recipe must be issued');
    const b = await balance('p3-a');
    assert.equal(b.credits, 3, 'confirm-mode recipe must NOT deduct');
    assert.equal(b.creditsHeld, 1, 'the hold must still be live after the recipe');
    assert.equal(b.creditsAvailable, 2, 'available = credits - live holds');
    assert.equal(txRows.length, txBefore, 'confirm-mode recipe must write NO ledger row');
    const row = findRow(token);
    assert.equal(row.used, false, 'row must stay unused until confirm');
    assert.equal(row.method, 'normal', 'the claim must record the recipe method');
});

test('P3-B: confirm after confirm-mode recipe deducts exactly 1', async () => {
    ensureUser('p3-b', 2);
    const token = await authorize('p3-b');
    const rec = await requestRecipe('p3-b', token, 'confirm');
    assert.equal(rec.status, 200);
    assert.equal((await balance('p3-b')).credits, 2, 'balance still 2 before confirm');
    const txBefore = txRows.length;
    const c = await post('/api/confirm-patch', 'p3-b', { authToken: token });
    assert.equal(c.status, 200, `confirm must be 200, got ${c.status}: ${c.body}`);
    assert.equal(c.json.confirmed, true);
    const b = await balance('p3-b');
    assert.equal(b.credits, 1, 'confirm must deduct exactly 1');
    assert.equal(b.creditsHeld, 0, 'no live hold left after confirm');
    const newTx = txRows.slice(txBefore);
    assert.equal(newTx.length, 1, 'confirm must write exactly one ledger row');
    assert.equal(newTx[0].creditsChange, -1);
});

test('P3-C: confirm twice -> still exactly -1 total', async () => {
    ensureUser('p3-c', 2);
    const token = await authorize('p3-c');
    const rec = await requestRecipe('p3-c', token, 'confirm');
    assert.equal(rec.status, 200);
    const first = await post('/api/confirm-patch', 'p3-c', { authToken: token });
    assert.equal(first.status, 200);
    assert.equal((await balance('p3-c')).credits, 1);
    const second = await post('/api/confirm-patch', 'p3-c', { authToken: token });
    assert.equal(second.status, 200, `repeat confirm must be 200, got ${second.status}`);
    assert.equal(second.json.alreadyConfirmed, true);
    assert.equal((await balance('p3-c')).credits, 1, 'repeat confirm must not deduct again');
});

test('P3-D: authorize -> recipe(confirm) -> release REFUSED 409, hold live, confirm deducts 1', async () => {
    ensureUser('p3-d', 2);
    const token = await authorize('p3-d');
    const rec = await requestRecipe('p3-d', token, 'confirm');
    assert.equal(rec.status, 200);
    const rel = await post('/api/release-patch', 'p3-d', { authToken: token });
    assert.equal(rel.status, 409, `release after recipe must be 409, got ${rel.status}: ${rel.body}`);
    assert.notEqual(rel.json.released, true);
    const b = await balance('p3-d');
    assert.equal(b.credits, 2, 'release refusal must move no money');
    assert.equal(b.creditsHeld, 1, 'hold must stay live after refused release');
    const c = await post('/api/confirm-patch', 'p3-d', { authToken: token });
    assert.equal(c.status, 200, `confirm must still work, got ${c.status}: ${c.body}`);
    assert.equal((await balance('p3-d')).credits, 1, 'confirm deducts exactly 1');
});

test('P3-E: second recipe on the same token (confirm mode) -> 400, no second recipe', async () => {
    ensureUser('p3-e', 3);
    const token = await authorize('p3-e');
    const first = await requestRecipe('p3-e', token, 'confirm');
    assert.equal(first.status, 200);
    const recipesBefore = recipeRows.length;
    const second = await requestRecipe('p3-e', token, 'confirm');
    assert.equal(second.status, 400, `second recipe must be 400, got ${second.status}: ${second.body}`);
    assert.match(second.json.error || '', /already issued/i, 'second recipe must say already issued');
    assert.ok(!second.json.recipeId, 'second recipe must not issue a recipeId');
    assert.equal(recipeRows.length, recipesBefore, 'no second PatchRecipe row may be created');
    assert.equal((await balance('p3-e')).credits, 3, 'no money may move on a refused second recipe');
    assert.equal(liveHolds('p3-e'), 1, 'the original hold must still be live');
});

test('P3-F: legacy requestRecipe (no flag) still deducts at issue (regression guard)', async () => {
    ensureUser('p3-f', 2);
    const token = await authorize('p3-f');
    const rec = await requestRecipe('p3-f', token, undefined);
    assert.equal(rec.status, 200, `legacy recipe must be 200, got ${rec.status}: ${rec.body}`);
    assert.ok(rec.json.recipeId, 'legacy recipe must be issued');
    const b = await balance('p3-f');
    assert.equal(b.credits, 1, 'legacy recipe must deduct exactly 1 at issue');
    assert.equal(b.creditsHeld, 0, 'legacy recipe consumes the hold');
    const c = await post('/api/confirm-patch', 'p3-f', { authToken: token });
    assert.equal(c.status, 200);
    assert.equal(c.json.alreadyConfirmed, true, 'confirm after legacy recipe is alreadyConfirmed');
    assert.equal((await balance('p3-f')).credits, 1, 'confirm after legacy recipe must not deduct again');
});

test('P3-G: /api/deduct with a live hold exceeding available -> 402; within available -> 200', async () => {
    ensureUser('p3-g', 2);
    const token = await authorize('p3-g');
    // credits 2, held 1 -> available 1. Deducting 2 must refuse.
    const over = await post('/api/deduct', 'p3-g', { amount: 2, reason: 'test over' });
    assert.equal(over.status, 402, `deduct above available must be 402, got ${over.status}: ${over.body}`);
    assert.equal((await balance('p3-g')).credits, 2, 'refused deduct must move no money');
    // Deducting the 1 available credit is fine; the hold stays live.
    const within = await post('/api/deduct', 'p3-g', { amount: 1, reason: 'test within' });
    assert.equal(within.status, 200, `deduct within available must be 200, got ${within.status}: ${within.body}`);
    assert.equal((await balance('p3-g')).credits, 1);
    assert.equal(liveHolds('p3-g'), 1, 'the patch hold must survive an unrelated deduct');
    // And the held credit still confirms cleanly afterwards.
    const c = await post('/api/confirm-patch', 'p3-g', { authToken: token });
    assert.equal(c.status, 200, `confirm of the held credit must still work, got ${c.status}: ${c.body}`);
    assert.equal((await balance('p3-g')).credits, 0);
});

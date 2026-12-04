// D1 (Myra-Merge, 2026-12-03) — server Live call credits: 1 credit per
// call, hold model (authorize holds, confirm commits, release frees),
// purpose-scoped against the patch flow.
//
// Boots the REAL app over HTTP with the shared 4D in-memory stubs plus
// an in-memory PatchAuthorization stub (same require.cache pattern as
// tests/p1b-hold-model.test.js). Fresh stub user per test (exact
// starting credits, fresh rate-limit buckets).
//
// Run: `node --test tests/d1-live-call-credits.test.js`

'use strict';

require('./4d-pwa-stubs');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { users, txRows } = require('./4d-pwa-stubs');

// --- in-memory PatchAuthorization stub (p1b contract) -----------------------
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

function installStub(relativePath, exportsObj) {
    const resolved = require.resolve(relativePath);
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}

installStub('../src/models/PatchAuthorization', stubPatchAuthorization);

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
            name: `D1 ${username}`,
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

test('D1-MOUNT: POST /api/live/authorize-call without auth is 401, never 404 (route is mounted)', async () => {
    const r = await req('POST', '/api/live/authorize-call', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
    });
    assert.equal(r.status, 401, `unauthed authorize-live must be 401, got ${r.status}`);
});

test('D1-HOLD: authorize-live holds 1, deducts NOTHING, row purpose=live_call, no ledger row', async () => {
    ensureUser('d1-hold', 5);
    const txBefore = txRows.length;
    const r = await post('/api/live/authorize-call', 'd1-hold', {});
    assert.equal(r.status, 200, `authorize-live must be 200, got ${r.status}: ${r.body}`);
    assert.equal(r.json.authorized, true);
    assert.equal(r.json.purpose, 'live_call');
    assert.ok(typeof r.json.authToken === 'string' && r.json.authToken.length > 10, 'authorize-live must mint a token');
    const b = await balance('d1-hold');
    assert.equal(b.credits, 5, 'authorize-live must NOT deduct — balance stays 5');
    assert.equal(b.creditsHeld, 1, 'one live hold must be reported');
    assert.equal(b.creditsAvailable, 4, 'available must be credits minus holds');
    assert.equal(liveHolds('d1-hold'), 1);
    assert.equal(txRows.length, txBefore, 'authorize-live must write NO ledger row (no money moved)');
    const row = findRow(r.json.authToken);
    assert.ok(row, 'auth row must exist in the store');
    assert.equal(row.purpose, 'live_call', 'row must carry purpose=live_call');
    assert.equal(row.used, false);
});

test('D1-CONFIRM: confirm-live deducts exactly 1; double-confirm is idempotent (alreadyConfirmed, no second deduct)', async () => {
    ensureUser('d1-confirm', 3);
    const auth = await post('/api/live/authorize-call', 'd1-confirm', {});
    assert.equal(auth.status, 200, `authorize-live must be 200, got ${auth.status}: ${auth.body}`);
    const token = auth.json.authToken;

    const c1 = await post('/api/live/confirm-call', 'd1-confirm', { authToken: token });
    assert.equal(c1.status, 200, `confirm-live must be 200, got ${c1.status}: ${c1.body}`);
    assert.equal(c1.json.confirmed, true);
    assert.equal(c1.json.credits, 2, 'confirm must deduct exactly 1 (3 -> 2)');
    let b = await balance('d1-confirm');
    assert.equal(b.credits, 2);
    assert.equal(b.creditsHeld, 0, 'a confirmed hold no longer counts as held');

    const c2 = await post('/api/live/confirm-call', 'd1-confirm', { authToken: token });
    assert.equal(c2.status, 200, `double-confirm must be 200, got ${c2.status}: ${c2.body}`);
    assert.equal(c2.json.alreadyConfirmed, true, 'second confirm must report alreadyConfirmed');
    b = await balance('d1-confirm');
    assert.equal(b.credits, 2, 'double-confirm must NOT deduct again');
});

test('D1-RELEASE: authorize -> release frees the hold, deducts nothing; repeat release 404; confirm after release 404', async () => {
    ensureUser('d1-release', 2);
    const auth = await post('/api/live/authorize-call', 'd1-release', {});
    assert.equal(auth.status, 200);
    const token = auth.json.authToken;
    assert.equal(liveHolds('d1-release'), 1);

    const rel = await post('/api/live/release-call', 'd1-release', { authToken: token });
    assert.equal(rel.status, 200, `release-live must be 200, got ${rel.status}: ${rel.body}`);
    assert.equal(rel.json.released, true);
    assert.equal(liveHolds('d1-release'), 0, 'release must free the hold');
    const b = await balance('d1-release');
    assert.equal(b.credits, 2, 'release must NOT deduct');
    assert.equal(b.creditsAvailable, 2, 'the credit must be spendable again');

    const rel2 = await post('/api/live/release-call', 'd1-release', { authToken: token });
    assert.equal(rel2.status, 404, `repeat release must be 404, got ${rel2.status}`);

    const conf = await post('/api/live/confirm-call', 'd1-release', { authToken: token });
    assert.equal(conf.status, 404, `confirm after release must be 404, got ${conf.status}`);
    const b2 = await balance('d1-release');
    assert.equal(b2.credits, 2, 'no path after release may deduct');
});

test('D1-RELEASE-AFTER-CONFIRM: releasing a confirmed call is 409 (credit already deducted)', async () => {
    ensureUser('d1-rac', 2);
    const auth = await post('/api/live/authorize-call', 'd1-rac', {});
    const token = auth.json.authToken;
    const conf = await post('/api/live/confirm-call', 'd1-rac', { authToken: token });
    assert.equal(conf.status, 200);
    const rel = await post('/api/live/release-call', 'd1-rac', { authToken: token });
    assert.equal(rel.status, 409, `release after confirm must be 409, got ${rel.status}: ${rel.body}`);
    const b = await balance('d1-rac');
    assert.equal(b.credits, 1, 'the confirmed deduction stands (2 -> 1)');
});

test('D1-INSUFFICIENT: authorize-live with 0 credits -> 402, no row minted', async () => {
    ensureUser('d1-zero', 0);
    const before = authRows.length;
    const r = await post('/api/live/authorize-call', 'd1-zero', {});
    assert.equal(r.status, 402, `0-credit authorize-live must be 402, got ${r.status}: ${r.body}`);
    assert.equal(r.json.authorized, false);
    assert.equal(authRows.length, before, 'a refused authorize-live must mint no row');
});

test('D1-CROSS-CONFIRM: a live token via confirm-patch is 404 + no deduct; a patch token via confirm-live is 404 + no deduct', async () => {
    ensureUser('d1-cross', 4);
    const liveAuth = await post('/api/live/authorize-call', 'd1-cross', {});
    assert.equal(liveAuth.status, 200);
    const liveToken = liveAuth.json.authToken;

    const wrongConfirm = await post('/api/confirm-patch', 'd1-cross', { authToken: liveToken });
    assert.equal(wrongConfirm.status, 404, `live token via confirm-patch must be 404, got ${wrongConfirm.status}: ${wrongConfirm.body}`);
    let b = await balance('d1-cross');
    assert.equal(b.credits, 4, 'cross-purpose confirm must NOT deduct');
    assert.equal(findRow(liveToken).used, false, 'the live hold must survive the cross-purpose attempt (flip rolled back)');
    assert.equal(liveHolds('d1-cross'), 1, 'the live hold must still be live');

    // The right endpoint still works afterwards.
    const rightConfirm = await post('/api/live/confirm-call', 'd1-cross', { authToken: liveToken });
    assert.equal(rightConfirm.status, 200, `confirm-live after cross attempt must be 200, got ${rightConfirm.status}: ${rightConfirm.body}`);
    b = await balance('d1-cross');
    assert.equal(b.credits, 3, 'confirm-live deducts exactly 1 (4 -> 3)');

    const patchAuth = await post('/api/authorize-patch', 'd1-cross', {});
    assert.equal(patchAuth.status, 200);
    const patchToken = patchAuth.json.authToken;
    const wrongLiveConfirm = await post('/api/live/confirm-call', 'd1-cross', { authToken: patchToken });
    assert.equal(wrongLiveConfirm.status, 404, `patch token via confirm-live must be 404, got ${wrongLiveConfirm.status}: ${wrongLiveConfirm.body}`);
    b = await balance('d1-cross');
    assert.equal(b.credits, 3, 'cross-purpose confirm-live must NOT deduct');
    assert.equal(findRow(patchToken).used, false, 'the patch hold must survive (flip rolled back)');

    const rightPatchConfirm = await post('/api/confirm-patch', 'd1-cross', { authToken: patchToken });
    assert.equal(rightPatchConfirm.status, 200, `confirm-patch after cross attempt must be 200, got ${rightPatchConfirm.status}: ${rightPatchConfirm.body}`);
    b = await balance('d1-cross');
    assert.equal(b.credits, 2, 'confirm-patch deducts exactly 1 (3 -> 2) — patch flow untouched');
});

test('D1-CROSS-RELEASE: a live token via release-patch is 404; a patch token via release-live is 404; holds survive', async () => {
    ensureUser('d1-xrel', 3);
    const liveAuth = await post('/api/live/authorize-call', 'd1-xrel', {});
    const liveToken = liveAuth.json.authToken;
    const patchAuth = await post('/api/authorize-patch', 'd1-xrel', {});
    const patchToken = patchAuth.json.authToken;
    assert.equal(liveHolds('d1-xrel'), 2, 'both holds must be live');

    const wrongRel1 = await post('/api/release-patch', 'd1-xrel', { authToken: liveToken });
    assert.equal(wrongRel1.status, 404, `live token via release-patch must be 404, got ${wrongRel1.status}`);
    const wrongRel2 = await post('/api/live/release-call', 'd1-xrel', { authToken: patchToken });
    assert.equal(wrongRel2.status, 404, `patch token via release-live must be 404, got ${wrongRel2.status}`);
    assert.equal(liveHolds('d1-xrel'), 2, 'cross-purpose releases must free nothing');
    const b = await balance('d1-xrel');
    assert.equal(b.credits, 3, 'no deduction anywhere');

    const okRel = await post('/api/live/release-call', 'd1-xrel', { authToken: liveToken });
    assert.equal(okRel.status, 200, 'the right release endpoint still works');
    assert.equal(liveHolds('d1-xrel'), 1);
});

test('D1-CROSS-HOLD: 1 credit — a patch hold blocks authorize-live (402); after patch release, authorize-live succeeds', async () => {
    ensureUser('d1-xhold', 1);
    const patchAuth = await post('/api/authorize-patch', 'd1-xhold', {});
    assert.equal(patchAuth.status, 200, `patch authorize must be 200, got ${patchAuth.status}: ${patchAuth.body}`);

    const blocked = await post('/api/live/authorize-call', 'd1-xhold', {});
    assert.equal(blocked.status, 402, `authorize-live against a patch-held last credit must be 402, got ${blocked.status}: ${blocked.body}`);
    assert.equal(liveHolds('d1-xhold'), 1, 'exactly one live hold (the patch one)');

    const rel = await post('/api/release-patch', 'd1-xhold', { authToken: patchAuth.json.authToken });
    assert.equal(rel.status, 200);
    const ok = await post('/api/live/authorize-call', 'd1-xhold', {});
    assert.equal(ok.status, 200, `authorize-live after patch release must be 200, got ${ok.status}: ${ok.body}`);
    assert.equal(liveHolds('d1-xhold'), 1);
});

test('D1-UNKNOWN: confirm-live / release-live with an unknown token are 404', async () => {
    ensureUser('d1-unknown', 2);
    const c = await post('/api/live/confirm-call', 'd1-unknown', { authToken: 'no-such-token-1234567890' });
    assert.equal(c.status, 404, `unknown confirm-live must be 404, got ${c.status}`);
    const r = await post('/api/live/release-call', 'd1-unknown', { authToken: 'no-such-token-1234567890' });
    assert.equal(r.status, 404, `unknown release-live must be 404, got ${r.status}`);
    const b = await balance('d1-unknown');
    assert.equal(b.credits, 2, 'unknown tokens move no money');
});

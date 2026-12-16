// Credits CRITICAL/HIGH fixes (2026-12-16):
//  1. release AFTER recipe issued must NOT free the hold (free-patch hole)
//  2. authorize race: parallel authorizes on 1 credit mint exactly 1 hold;
//     same requestId in parallel returns the SAME hold; live requestId stored
//  3. confirm: used=true is NOT proof of payment — unpaid stale claim
//     completes payment exactly once; fresh in-flight claim is 409, never
//     alreadyConfirmed; legacy used row (no paidAt field) stays idempotent
//  4. Pro expiry enforced at recipe gate (expired monthly -> 403, hold intact)
//  5. legacy deduct-then-recipe-fail refunds + token reusable;
//     confirm-mode recipe-fail rolls the claim back
//
// Harness: real app over HTTP + 4D stubs + operator-aware in-memory
// PatchAuthorization/PatchRecipe stubs (same contract as p3, plus
// $lt/$lte/$ne/$type/$exists/$or for the new filters).

'use strict';

require('./4d-pwa-stubs');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { users, txRows } = require('./4d-pwa-stubs');

const authRows = [];

function matchesAuth(row, query) {
    for (const [key, val] of Object.entries(query)) {
        if (key === '$or') {
            if (!val.some((clause) => matchesAuth(row, clause))) return false;
            continue;
        }
        if (val && typeof val === 'object' && !(val instanceof Date)) {
            if ('$exists' in val && (row[key] !== undefined) !== Boolean(val.$exists)) return false;
            if ('$type' in val) {
                const t = row[key] === null ? 'null' : typeof row[key];
                if (t !== val.$type) return false;
            }
            if ('$gt' in val && !(row[key] > val.$gt)) return false;
            if ('$gte' in val && !(row[key] >= val.$gte)) return false;
            if ('$lt' in val && !(row[key] < val.$lt)) return false;
            if ('$lte' in val && !(row[key] <= val.$lte)) return false;
            if ('$ne' in val && String(row[key]) === String(val.$ne)) return false;
            continue;
        }
        if (val === null) {
            if (row[key] !== null && row[key] !== undefined) return false;
            continue;
        }
        if (String(row[key]) !== String(val)) return false;
    }
    return true;
}

const stubPatchAuthorization = {
    _rows: authRows,
    async create(data) {
        // Simulate Mongo network latency: the pre-fix CAS bump did not hold
        // through count->mint, so a slow mint let a second authorize in.
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (data.requestId && authRows.some((r) => r.username === data.username && r.requestId === data.requestId)) {
            const e = new Error('E11000 duplicate key');
            e.code = 11000;
            throw e;
        }
        const row = { ...data };
        authRows.push(row);
        return row;
    },
    async findOne(query) {
        return authRows.find((r) => matchesAuth(r, query)) || null;
    },
    async findOneAndUpdate(filter, update) {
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

const recipeRows = [];
let failRecipeCreate = false;
const stubPatchRecipe = {
    _rows: recipeRows,
    async create(data) {
        if (failRecipeCreate) throw new Error('simulated PatchRecipe.create failure');
        const row = { ...data, _id: new mongoose.Types.ObjectId().toString() };
        recipeRows.push(row);
        return row;
    },
    async findOne(query) {
        return recipeRows.find((r) => matchesAuth(r, query)) || null;
    },
    async findOneAndUpdate(filter, update) {
        const row = recipeRows.find((r) => matchesAuth(r, filter));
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
    try { json = JSON.parse(r.body); } catch (_) { /* non-JSON */ }
    return { ...r, json };
}

async function balance(username) {
    const r = await req('GET', '/api/credits', { headers: authHeaders(username) });
    assert.equal(r.status, 200, `GET /api/credits 200, got ${r.status}: ${r.body}`);
    return JSON.parse(r.body);
}

function ensureUser(username, credits, extra = {}) {
    let u = users.find((x) => x.username === username);
    if (!u) {
        u = {
            ...users[0],
            _id: new mongoose.Types.ObjectId().toString(),
            username,
            name: `CCF ${username}`,
            email: `${username}@kamaal.test`,
            phone: '',
            deviceId: ''
        };
        users.push(u);
    }
    u.credits = credits;
    u.creditsEarned = 0;
    u.holdSeq = 0;
    u.holdLockUntil = null;
    u.holdLockId = '';
    u.isPro = false;
    u.proPlan = 'trial';
    u.planExpiry = '';
    u.planExpiryDate = null;
    u.status = 'active';
    u.stats = { videosPatched: 0, videosEnhanced4K: 0, totalBandwidthBytes: 0 };
    Object.assign(u, extra);
    return u;
}

function deviceKey() {
    const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    return publicKey.export({ type: 'spki', format: 'pem' });
}

async function authorize(username, body = {}) {
    // Merge (2026-12-16): deploy 100MB rule fails closed when the size
    // is missing — the real client always sends fileSizeBytes.
    const r = await post('/api/authorize-patch', username, { fileSizeBytes: 1024, ...body });
    assert.equal(r.status, 200, `authorize 200, got ${r.status}: ${r.body}`);
    return r.json.authToken;
}

async function requestRecipe(username, authToken, { method = 'normal', commitMode = 'confirm' } = {}) {
    const body = { method, devicePubkeyPem: deviceKey(), deviceId: `${username}-device`, authToken };
    if (commitMode != null) body.commitMode = commitMode;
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

// --- 1. release after recipe ------------------------------------------------

test('CCF-1: release AFTER recipe -> 409, hold stays live, confirm then deducts 1', async () => {
    ensureUser('ccf-rel', 2);
    const token = await authorize('ccf-rel');
    const rec = await requestRecipe('ccf-rel', token);
    assert.equal(rec.status, 200, `recipe 200, got ${rec.status}: ${rec.body}`);
    const rel = await post('/api/release-patch', 'ccf-rel', { authToken: token });
    assert.equal(rel.status, 409, `release after recipe must be 409, got ${rel.status}: ${rel.body}`);
    assert.notEqual(rel.json.released, true);
    const b = await balance('ccf-rel');
    assert.equal(b.credits, 2, 'no money moved yet');
    assert.equal(b.creditsHeld, 1, 'hold must survive the refused release');
    const c = await post('/api/confirm-patch', 'ccf-rel', { authToken: token });
    assert.equal(c.status, 200, `confirm 200, got ${c.status}: ${c.body}`);
    assert.equal((await balance('ccf-rel')).credits, 1, 'confirm deducts exactly 1');
});

test('CCF-1b: release BEFORE recipe still frees the hold (200)', async () => {
    ensureUser('ccf-rel2', 1);
    const token = await authorize('ccf-rel2');
    const rel = await post('/api/release-patch', 'ccf-rel2', { authToken: token });
    assert.equal(rel.status, 200, `pre-recipe release 200, got ${rel.status}: ${rel.body}`);
    assert.equal(rel.json.released, true);
    assert.equal((await balance('ccf-rel2')).creditsHeld, 0);
});

// --- 2. authorize race -------------------------------------------------------

test('CCF-2: 8 parallel authorizes on 1 credit -> exactly 1 hold, rest 402', async () => {
    ensureUser('ccf-race', 1);
    const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => post('/api/authorize-patch', 'ccf-race', { requestId: `race-${i}`, fileSizeBytes: 1024 }))
    );
    const ok = results.filter((r) => r.status === 200);
    const denied = results.filter((r) => r.status === 402);
    assert.equal(ok.length, 1, `exactly one authorize may win, got ${ok.length}: ${results.map((r) => r.status).join(',')}`);
    assert.equal(denied.length, 7, 'losers must be 402, not 500/503');
    assert.equal(authRows.filter((r) => r.username === 'ccf-race' && !r.used).length, 1, 'exactly one live hold row');
});

test('CCF-2b: parallel authorize with SAME requestId -> same token, one hold', async () => {
    ensureUser('ccf-idem', 1);
    const results = await Promise.all(
        Array.from({ length: 6 }, () => post('/api/authorize-patch', 'ccf-idem', { requestId: 'same-attempt', fileSizeBytes: 1024 }))
    );
    assert.ok(results.every((r) => r.status === 200), `all idempotent retries 200, got ${results.map((r) => r.status).join(',')}`);
    const tokens = new Set(results.map((r) => r.json.authToken));
    assert.equal(tokens.size, 1, 'same requestId must return the same token');
    assert.equal(authRows.filter((r) => r.username === 'ccf-idem').length, 1, 'one hold row only');
});

test('CCF-2c: live authorize stores requestId — repeat returns same hold', async () => {
    ensureUser('ccf-live', 2);
    const first = await post('/api/live/authorize-call', 'ccf-live', { requestId: 'live-attempt-1' });
    assert.equal(first.status, 200, `live authorize 200, got ${first.status}: ${first.body}`);
    const second = await post('/api/live/authorize-call', 'ccf-live', { requestId: 'live-attempt-1' });
    assert.equal(second.status, 200);
    assert.equal(second.json.authToken, first.json.authToken, 'live idempotent retry must return same token');
    assert.equal(authRows.filter((r) => r.username === 'ccf-live').length, 1, 'one live hold row only');
});

// --- 3. confirm: used != paid ------------------------------------------------

test('CCF-3: used + unpaid + stale claim -> confirm completes payment exactly once', async () => {
    ensureUser('ccf-unpaid', 2);
    authRows.push({
        token: 'ccf-unpaid-token', username: 'ccf-unpaid', method: 'normal',
        purpose: 'patch', requestId: null, used: true, paidAt: null,
        commitClaimAt: new Date(Date.now() - 5 * 60 * 1000),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000)
    });
    const txBefore = txRows.length;
    const c = await post('/api/confirm-patch', 'ccf-unpaid', { authToken: 'ccf-unpaid-token' });
    assert.equal(c.status, 200, `recovery confirm 200, got ${c.status}: ${c.body}`);
    assert.equal(c.json.confirmed, true);
    assert.equal((await balance('ccf-unpaid')).credits, 1, 'unpaid used hold must actually deduct');
    assert.equal(txRows.length, txBefore + 1, 'exactly one ledger row');
    const again = await post('/api/confirm-patch', 'ccf-unpaid', { authToken: 'ccf-unpaid-token' });
    assert.equal(again.status, 200);
    assert.equal(again.json.alreadyConfirmed, true, 'paid hold repeats as alreadyConfirmed');
    assert.equal((await balance('ccf-unpaid')).credits, 1, 'no second deduct');
});

test('CCF-3b: used + unpaid + FRESH claim (in-flight) -> 409, never alreadyConfirmed, no deduct', async () => {
    ensureUser('ccf-inflight', 2);
    authRows.push({
        token: 'ccf-inflight-token', username: 'ccf-inflight', method: 'normal',
        purpose: 'patch', requestId: null, used: true, paidAt: null,
        commitClaimAt: new Date(),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000)
    });
    const c = await post('/api/confirm-patch', 'ccf-inflight', { authToken: 'ccf-inflight-token' });
    assert.equal(c.status, 409, `in-flight confirm must be 409, got ${c.status}: ${c.body}`);
    assert.notEqual(c.json.alreadyConfirmed, true);
    assert.equal((await balance('ccf-inflight')).credits, 2, 'no deduct while claim is fresh');
});

test('CCF-3c: legacy used row (paidAt field absent) -> alreadyConfirmed, no deduct', async () => {
    ensureUser('ccf-legacy-used', 2);
    authRows.push({
        token: 'ccf-legacy-token', username: 'ccf-legacy-used', method: 'normal',
        purpose: 'patch', requestId: null, used: true,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000)
    });
    const c = await post('/api/confirm-patch', 'ccf-legacy-used', { authToken: 'ccf-legacy-token' });
    assert.equal(c.status, 200);
    assert.equal(c.json.alreadyConfirmed, true);
    assert.equal((await balance('ccf-legacy-used')).credits, 2, 'legacy paid row must not double-charge');
});

// --- 4. Pro expiry -----------------------------------------------------------

test('CCF-4: expired Pro (monthly, planExpiryDate past) -> pro recipe 403, hold intact', async () => {
    ensureUser('ccf-pro-exp', 3, {
        isPro: true, proPlan: 'monthly',
        planExpiryDate: new Date(Date.now() - 24 * 60 * 60 * 1000)
    });
    const token = await authorize('ccf-pro-exp');
    const rec = await requestRecipe('ccf-pro-exp', token, { method: 'pro' });
    assert.equal(rec.status, 403, `expired pro recipe must be 403, got ${rec.status}: ${rec.body}`);
    const b = await balance('ccf-pro-exp');
    assert.equal(b.credits, 3, 'no money moved');
    assert.equal(b.creditsHeld, 1, 'hold must not be consumed by refused recipe');
    assert.equal(b.isPro, false, 'credits endpoint must report effective (expired) Pro');
});

test('CCF-4b: active Pro (future expiry) and Lifetime Pro -> pro recipe 200', async () => {
    ensureUser('ccf-pro-ok', 3, {
        isPro: true, proPlan: 'monthly',
        planExpiryDate: new Date(Date.now() + 24 * 60 * 60 * 1000)
    });
    const t1 = await authorize('ccf-pro-ok');
    const r1 = await requestRecipe('ccf-pro-ok', t1, { method: 'pro' });
    assert.equal(r1.status, 200, `active pro recipe 200, got ${r1.status}: ${r1.body}`);

    ensureUser('ccf-pro-life', 3, { isPro: true, proPlan: 'lifetime', planExpiry: 'Lifetime' });
    const t2 = await authorize('ccf-pro-life');
    const r2 = await requestRecipe('ccf-pro-life', t2, { method: 'pro' });
    assert.equal(r2.status, 200, `lifetime pro recipe 200, got ${r2.status}: ${r2.body}`);
});

// --- 5. recipe failure after money/claim -------------------------------------

test('CCF-5: legacy recipe create fails AFTER deduct -> refund, token reusable, retry deducts 1', async () => {
    ensureUser('ccf-legfail', 2);
    const token = await authorize('ccf-legfail');
    failRecipeCreate = true;
    const bad = await requestRecipe('ccf-legfail', token, { commitMode: null });
    failRecipeCreate = false;
    assert.equal(bad.status, 500, `failed recipe must be 500, got ${bad.status}: ${bad.body}`);
    assert.equal((await balance('ccf-legfail')).credits, 2, 'deduct must be refunded when no recipe issued');
    const retry = await requestRecipe('ccf-legfail', token, { commitMode: null });
    assert.equal(retry.status, 200, `retry with same token 200, got ${retry.status}: ${retry.body}`);
    assert.equal((await balance('ccf-legfail')).credits, 1, 'successful retry deducts exactly 1 total');
});

test('CCF-5b: confirm-mode recipe create fails -> claim rolled back, retry issues recipe, no deduct', async () => {
    ensureUser('ccf-conf-fail', 2);
    const token = await authorize('ccf-conf-fail');
    failRecipeCreate = true;
    const bad = await requestRecipe('ccf-conf-fail', token);
    failRecipeCreate = false;
    assert.equal(bad.status, 500, `failed recipe must be 500, got ${bad.status}: ${bad.body}`);
    const retry = await requestRecipe('ccf-conf-fail', token);
    assert.equal(retry.status, 200, `retry recipe 200, got ${retry.status}: ${retry.body}`);
    const b = await balance('ccf-conf-fail');
    assert.equal(b.credits, 2, 'confirm-mode failure+retry must not deduct');
    assert.equal(b.creditsHeld, 1, 'hold still live for confirm');
});

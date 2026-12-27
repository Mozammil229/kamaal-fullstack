// VIDVIP Phase 4 (2026-12-27) — shared Kamaal account/credits export flow.
//
// User faislay under test: Free = 1 credit + watermark; Pro = 1 credit
// saaf; Trial = sirf aik bar 2 FREE watermark-free videos (credit nahi
// katega), teesra export credit + watermark. Cross-purpose tokens kabhi
// doosray endpoint se commit/release nahi hote. Confirm idempotent hai,
// release par kuch nahi kat-ta (na credit, na trial count).
//
// Boots the REAL app over HTTP with the shared 4D in-memory stubs plus
// an in-memory PatchAuthorization/PatchRecipe stub (same require.cache
// pattern as tests/d1-live-call-credits.test.js). Fresh stub user per
// test (exact starting credits, fresh rate-limit buckets). Real-Mongo
// atomicity of the trial count is proven separately in
// tests/vidvip-trial-atomic.test.js.
//
// Run: `node --test tests/vidvip-export.test.js`

'use strict';

require('./4d-pwa-stubs');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { users, txRows } = require('./4d-pwa-stubs');

// --- in-memory PatchAuthorization stub (operator-aware matcher) -------------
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

const recipeRows = [];
const stubPatchRecipe = {
    _rows: recipeRows,
    async create(data) {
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

function authHeaders(username, extra = {}) {
    const token = jwt.sign({ username }, process.env.JWT_SECRET, { expiresIn: '1h' });
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...extra };
}

async function post(path, username, body, extraHeaders) {
    const r = await req('POST', path, { headers: authHeaders(username, extraHeaders), body: JSON.stringify(body) });
    let json = null;
    try { json = JSON.parse(r.body); } catch (_) { /* non-JSON body */ }
    return { ...r, json };
}

async function get(path, username) {
    const r = await req('GET', path, { headers: authHeaders(username) });
    let json = null;
    try { json = JSON.parse(r.body); } catch (_) { /* non-JSON body */ }
    return { ...r, json };
}

async function membership(username) {
    const r = await get('/api/vidvip/membership', username);
    assert.equal(r.status, 200, `membership must be 200, got ${r.status}: ${r.body}`);
    return r.json;
}

// Fresh stub user per test: exact credits/plan/trial, fresh buckets.
function ensureUser(username, { credits = 5, proPlan = 'trial', isPro = false, planExpiryDate = null, vidvipTrialUsed = 0 } = {}) {
    let u = users.find((x) => x.username === username);
    if (!u) {
        u = {
            ...users[0],
            _id: new mongoose.Types.ObjectId().toString(),
            username,
            name: `Vidvip ${username}`,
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
    u.status = 'active';
    u.proPlan = proPlan;
    u.isPro = isPro;
    u.planExpiry = '';
    u.planExpiryDate = planExpiryDate;
    u.vidvipTrialUsed = vidvipTrialUsed;
    u.vidvipTrialClaimTags = [];
    u.stats = { videosPatched: 0, videosEnhanced4K: 0, vidvipExports: 0, totalBandwidthBytes: 0 };
    return u;
}

function vidvipTx(username) {
    return txRows.filter((t) => t.username === username && t.type === 'vidvip_export');
}

before(async () => {
    server = app.listen(0);
    await new Promise((resolve) => server.on('listening', resolve));
    port = server.address().port;
});

after(async () => {
    await new Promise((resolve) => server.close(resolve));
});

test('VIDVIP-MEMBERSHIP: shape exact hai, bina token 401', async () => {
    ensureUser('vv-member', { credits: 7 });
    const noAuth = await req('GET', '/api/vidvip/membership');
    assert.equal(noAuth.status, 401, `bina token membership 401 hona chahiye, got ${noAuth.status}`);

    const m = await membership('vv-member');
    assert.deepEqual(Object.keys(m).sort(), [
        'credits', 'creditsAvailable', 'creditsHeld', 'exportCreditCost', 'isPro',
        'plan', 'planLabel', 'serverNow', 'success', 'tag', 'trialFreeRemaining',
        'username', 'watermarkRequired'
    ].sort());
    assert.equal(m.success, true);
    assert.equal(m.username, 'vv-member');
    assert.equal(m.credits, 7);
    assert.equal(m.creditsHeld, 0);
    assert.equal(m.creditsAvailable, 7);
    assert.equal(m.plan, 'trial');
    assert.equal(m.planLabel, 'Trial');
    assert.equal(m.isPro, false);
    // Trial bacha hai -> agla export watermark-free.
    assert.equal(m.watermarkRequired, false);
    assert.equal(m.trialFreeRemaining, 2);
    assert.equal(m.exportCreditCost, 1);
    assert.equal(m.tag, 'Vidvip');
    assert.ok(!Number.isNaN(Date.parse(m.serverNow)), 'serverNow ISO date hona chahiye');
});

test('VIDVIP-TRIAL: 2 free video (credit nahi kata, watermark nahi), teesra credit + watermark', async () => {
    const u = ensureUser('vv-trial', { credits: 3 });

    for (const expectedRemaining of [1, 0]) {
        const auth = await post('/api/vidvip/authorize-export', 'vv-trial', { requestId: `vv-trial-${expectedRemaining}` });
        assert.equal(auth.status, 200, auth.body);
        assert.equal(auth.json.success, true);
        assert.equal(auth.json.authorized, true);
        assert.ok(auth.json.authToken);
        assert.equal(auth.json.trialFree, true);
        assert.equal(auth.json.watermarkRequired, false);
        assert.equal(auth.json.tag, 'Vidvip');
        assert.equal(auth.json.credits, 3);
        // Trial hold credit nahi rokta.
        assert.equal(auth.json.creditsAvailable, 3);

        const conf = await post('/api/vidvip/confirm-export', 'vv-trial', { authToken: auth.json.authToken });
        assert.equal(conf.status, 200, conf.body);
        assert.equal(conf.json.success, true);
        assert.equal(conf.json.confirmed, true);
        assert.equal(conf.json.credits, 3, 'trial confirm par credit nahi katna chahiye');
        assert.equal(conf.json.creditsAvailable, 3);
        assert.equal(conf.json.trialFreeRemaining, expectedRemaining);
    }
    assert.equal(u.vidvipTrialUsed, 2);
    assert.equal(u.credits, 3);
    assert.equal(u.stats.vidvipExports, 2);
    assert.equal(vidvipTx('vv-trial').length, 2);
    assert.ok(vidvipTx('vv-trial').every((t) => t.creditsChange === 0));

    // Teesra export: trial khatam -> 1 credit hold + watermark lazmi.
    const m = await membership('vv-trial');
    assert.equal(m.trialFreeRemaining, 0);
    assert.equal(m.watermarkRequired, true);

    const auth3 = await post('/api/vidvip/authorize-export', 'vv-trial', { requestId: 'vv-trial-3' });
    assert.equal(auth3.status, 200, auth3.body);
    assert.equal(auth3.json.trialFree, false);
    assert.equal(auth3.json.watermarkRequired, true);
    assert.equal(auth3.json.trialFreeRemaining, 0);
    assert.equal(auth3.json.creditsAvailable, 2, 'teesra export 1 credit hold karega');

    const conf3 = await post('/api/vidvip/confirm-export', 'vv-trial', { authToken: auth3.json.authToken });
    assert.equal(conf3.status, 200, conf3.body);
    assert.equal(conf3.json.credits, 2, 'teesray export par 1 credit katega');
    assert.equal(conf3.json.trialFreeRemaining, 0);
    const paidTx = vidvipTx('vv-trial').filter((t) => t.creditsChange === -1);
    assert.equal(paidTx.length, 1);
    assert.match(paidTx[0].description, /vidvip_export/);
});

test('VIDVIP-TRIAL-ZERO-CREDIT: 0 credit par bhi trial authorize hota hai, trial ke baad 402', async () => {
    ensureUser('vv-zero', { credits: 0 });
    const auth = await post('/api/vidvip/authorize-export', 'vv-zero', { requestId: 'vv-zero-1' });
    assert.equal(auth.status, 200, auth.body);
    assert.equal(auth.json.trialFree, true);
    const conf = await post('/api/vidvip/confirm-export', 'vv-zero', { authToken: auth.json.authToken });
    assert.equal(conf.status, 200, conf.body);
    assert.equal(conf.json.credits, 0);
    assert.equal(conf.json.trialFreeRemaining, 1);

    // Trial khatam + 0 credit = 402, hold nahi banta.
    ensureUser('vv-zero2', { credits: 0, vidvipTrialUsed: 2 });
    const denied = await post('/api/vidvip/authorize-export', 'vv-zero2', { requestId: 'vv-zero2-1' });
    assert.equal(denied.status, 402, denied.body);
    assert.equal(denied.json.authorized, false);
});

test('VIDVIP-PRO: Pro saaf export, 1 credit, trial consume nahi hota', async () => {
    const u = ensureUser('vv-pro', { credits: 5, proPlan: 'lifetime', isPro: true });
    const m = await membership('vv-pro');
    assert.equal(m.isPro, true);
    assert.equal(m.planLabel, 'Lifetime');
    assert.equal(m.watermarkRequired, false);
    assert.equal(m.trialFreeRemaining, 2);

    const auth = await post('/api/vidvip/authorize-export', 'vv-pro', { requestId: 'vv-pro-1', fileSizeBytes: 123456 });
    assert.equal(auth.status, 200, auth.body);
    assert.equal(auth.json.trialFree, false, 'Pro trial consume nahi karta');
    assert.equal(auth.json.watermarkRequired, false, 'Pro export saaf hona chahiye');
    assert.equal(auth.json.creditsAvailable, 4);

    const conf = await post('/api/vidvip/confirm-export', 'vv-pro', { authToken: auth.json.authToken });
    assert.equal(conf.status, 200, conf.body);
    assert.equal(conf.json.credits, 4, 'Pro par bhi 1 credit katega');
    assert.equal(conf.json.trialFreeRemaining, 2, 'trial bacha rehna chahiye');
    assert.equal(u.vidvipTrialUsed, 0);
});

test('VIDVIP-CROSS-PURPOSE: vidvip token confirm/release-patch se nahi, patch token vidvip se nahi (404)', async () => {
    ensureUser('vv-cross', { credits: 5, vidvipTrialUsed: 2 });

    const vv = await post('/api/vidvip/authorize-export', 'vv-cross', { requestId: 'vv-cross-vv' });
    assert.equal(vv.status, 200, vv.body);
    const vvToken = vv.json.authToken;

    const viaPatchConfirm = await post('/api/confirm-patch', 'vv-cross', { authToken: vvToken });
    assert.equal(viaPatchConfirm.status, 404, viaPatchConfirm.body);
    const viaLiveConfirm = await post('/api/live/confirm-call', 'vv-cross', { authToken: vvToken });
    assert.equal(viaLiveConfirm.status, 404, viaLiveConfirm.body);
    const viaPatchRelease = await post('/api/release-patch', 'vv-cross', { authToken: vvToken });
    assert.equal(viaPatchRelease.status, 404, viaPatchRelease.body);
    const viaLiveRelease = await post('/api/live/release-call', 'vv-cross', { authToken: vvToken });
    assert.equal(viaLiveRelease.status, 404, viaLiveRelease.body);

    // Cross koshishon ke baad asal vidvip confirm phir bhi chalta hai.
    const conf = await post('/api/vidvip/confirm-export', 'vv-cross', { authToken: vvToken });
    assert.equal(conf.status, 200, conf.body);
    assert.equal(conf.json.credits, 4);

    // Ulta: patch token vidvip endpoints se commit/release nahi hota.
    const patch = await post('/api/authorize-patch', 'vv-cross', { requestId: 'vv-cross-patch' });
    assert.equal(patch.status, 200, patch.body);
    const patchToken = patch.json.authToken;
    const viaVvConfirm = await post('/api/vidvip/confirm-export', 'vv-cross', { authToken: patchToken });
    assert.equal(viaVvConfirm.status, 404, viaVvConfirm.body);
    const viaVvRelease = await post('/api/vidvip/release-export', 'vv-cross', { authToken: patchToken });
    assert.equal(viaVvRelease.status, 404, viaVvRelease.body);
    // Patch hold salamat hai — asal release chalta hai, credit nahi kata.
    const rel = await post('/api/release-patch', 'vv-cross', { authToken: patchToken });
    assert.equal(rel.status, 200, rel.body);
    assert.equal(rel.json.released, true);
    const m = await membership('vv-cross');
    assert.equal(m.credits, 4);
    assert.equal(m.creditsHeld, 0);
});

test('VIDVIP-CROSS-RECIPE: vidvip token se patch recipe nahi milti', async () => {
    ensureUser('vv-recipe', { credits: 5, vidvipTrialUsed: 2 });
    const vv = await post('/api/vidvip/authorize-export', 'vv-recipe', { requestId: 'vv-recipe-1' });
    assert.equal(vv.status, 200, vv.body);

    const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = publicKey.export({ type: 'spki', format: 'pem' });
    const rec = await post('/api/patch/request', 'vv-recipe', {
        method: 'normal',
        devicePubkeyPem: pem,
        authToken: vv.json.authToken
    });
    assert.equal(rec.status, 400, rec.body);
    assert.equal(rec.json.success, false);
    // Hold salamat: vidvip confirm phir bhi 1 credit kaatega.
    const conf = await post('/api/vidvip/confirm-export', 'vv-recipe', { authToken: vv.json.authToken });
    assert.equal(conf.status, 200, conf.body);
    assert.equal(conf.json.credits, 4);
});

test('VIDVIP-IDEMPOTENT: requestId retry wahi hold, dobara confirm alreadyConfirmed, katauti aik hi', async () => {
    const u = ensureUser('vv-idem', { credits: 2, vidvipTrialUsed: 2 });
    const a1 = await post('/api/vidvip/authorize-export', 'vv-idem', { requestId: 'vv-idem-1' });
    const a2 = await post('/api/vidvip/authorize-export', 'vv-idem', { requestId: 'vv-idem-1' });
    assert.equal(a1.status, 200, a1.body);
    assert.equal(a2.status, 200, a2.body);
    assert.equal(a2.json.authToken, a1.json.authToken, 'retry par wahi hold milna chahiye');
    assert.equal(a2.json.idempotent, true);
    assert.equal(a2.json.watermarkRequired, true);

    // Wahi requestId doosray purpose par 409.
    const crossReq = await post('/api/authorize-patch', 'vv-idem', { requestId: 'vv-idem-1' });
    assert.equal(crossReq.status, 409, crossReq.body);

    const c1 = await post('/api/vidvip/confirm-export', 'vv-idem', { authToken: a1.json.authToken });
    assert.equal(c1.status, 200, c1.body);
    assert.equal(c1.json.credits, 1);
    const c2 = await post('/api/vidvip/confirm-export', 'vv-idem', { authToken: a1.json.authToken });
    assert.equal(c2.status, 200, c2.body);
    assert.equal(c2.json.confirmed, true);
    assert.equal(c2.json.alreadyConfirmed, true);
    assert.equal(c2.json.credits, 1, 'dobara confirm par doosri katauti nahi');
    assert.equal(c2.json.trialFreeRemaining, 0);
    assert.equal(u.credits, 1);
    assert.equal(vidvipTx('vv-idem').filter((t) => t.creditsChange === -1).length, 1);
});

test('VIDVIP-TRIAL-IDEMPOTENT: trial confirm dobara count nahi barhata', async () => {
    const u = ensureUser('vv-tidem', { credits: 1 });
    const a = await post('/api/vidvip/authorize-export', 'vv-tidem', { requestId: 'vv-tidem-1' });
    assert.equal(a.json.trialFree, true);
    const c1 = await post('/api/vidvip/confirm-export', 'vv-tidem', { authToken: a.json.authToken });
    assert.equal(c1.json.trialFreeRemaining, 1);
    const c2 = await post('/api/vidvip/confirm-export', 'vv-tidem', { authToken: a.json.authToken });
    assert.equal(c2.status, 200, c2.body);
    assert.equal(c2.json.alreadyConfirmed, true);
    assert.equal(c2.json.trialFreeRemaining, 1, 'dobara confirm trial count nahi barhayega');
    assert.equal(u.vidvipTrialUsed, 1);
    assert.equal(u.credits, 1);
});

test('VIDVIP-RELEASE: release par kuch nahi kata — na credit, na trial count', async () => {
    const u = ensureUser('vv-release', { credits: 2 });

    // Trial hold release: trial bacha rehta hai.
    const a1 = await post('/api/vidvip/authorize-export', 'vv-release', { requestId: 'vv-rel-1' });
    assert.equal(a1.json.trialFree, true);
    const r1 = await post('/api/vidvip/release-export', 'vv-release', { authToken: a1.json.authToken });
    assert.equal(r1.status, 200, r1.body);
    assert.deepEqual(r1.json, { success: true, released: true });
    assert.equal(u.vidvipTrialUsed, 0);
    assert.equal(u.credits, 2);
    // Released token confirm nahi hota.
    const confReleased = await post('/api/vidvip/confirm-export', 'vv-release', { authToken: a1.json.authToken });
    assert.equal(confReleased.status, 404, confReleased.body);

    // Paid hold release: hold free, credit salamat.
    u.vidvipTrialUsed = 2;
    const a2 = await post('/api/vidvip/authorize-export', 'vv-release', { requestId: 'vv-rel-2' });
    assert.equal(a2.json.creditsAvailable, 1);
    const r2 = await post('/api/vidvip/release-export', 'vv-release', { authToken: a2.json.authToken });
    assert.equal(r2.status, 200, r2.body);
    const m = await membership('vv-release');
    assert.equal(m.credits, 2);
    assert.equal(m.creditsHeld, 0);
    assert.equal(m.creditsAvailable, 2);
});

test('VIDVIP-HOLD-SHARED: paid vidvip hold patch authorize ko rokta hai, trial hold nahi rokta', async () => {
    ensureUser('vv-shared', { credits: 1, vidvipTrialUsed: 2 });
    const vv = await post('/api/vidvip/authorize-export', 'vv-shared', { requestId: 'vv-shared-1' });
    assert.equal(vv.status, 200, vv.body);
    const patch = await post('/api/authorize-patch', 'vv-shared', { requestId: 'vv-shared-patch' });
    assert.equal(patch.status, 402, 'aik credit do jagah hold nahi ho sakta');
    await post('/api/vidvip/release-export', 'vv-shared', { authToken: vv.json.authToken });

    // Trial hold ke saath wahi 1 credit patch ke liye available hai.
    const u = users.find((x) => x.username === 'vv-shared');
    u.vidvipTrialUsed = 0;
    const trial = await post('/api/vidvip/authorize-export', 'vv-shared', { requestId: 'vv-shared-2' });
    assert.equal(trial.json.trialFree, true);
    const m = await membership('vv-shared');
    assert.equal(m.creditsHeld, 0, 'trial hold creditsHeld mein nahi gina jayega');
    assert.equal(m.creditsAvailable, 1);
    const patch2 = await post('/api/authorize-patch', 'vv-shared', { requestId: 'vv-shared-patch2' });
    assert.equal(patch2.status, 200, patch2.body);
});

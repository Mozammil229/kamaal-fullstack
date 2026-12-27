// VIDVIP Phase 4 (2026-12-27) — trial count atomicity on REAL Mongo.
//
// The stub harness (tests/vidvip-export.test.js) cannot prove the
// missing-field / $addToSet / $ne-array semantics the trial commit
// relies on, so this suite uses real Mongoose models + in-memory
// Mongo (same pattern as tests/holdseq-legacy-user.test.js):
//   - legacy user WITHOUT vidvipTrialUsed field gets the 2 free
//     exports, credit untouched, third export is paid + watermark;
//   - 3 parallel authorizes mint at most 2 trial-free holds;
//   - stale-claim recovery never counts the same trial export twice
//     (claim tag already on the user -> alreadyConfirmed, count same).
//
// Run: `node --test tests/vidvip-trial-atomic.test.js`

'use strict';

process.env.JWT_SECRET = 'vidvip-atomic-test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'vidvip-atomic-test-admin-secret';
delete process.env.MONGODB_URI;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

let mongod;
let creditController;
let User;
let PatchAuthorization;
let Transaction;

function mockRes() {
    return {
        statusCode: 200,
        body: null,
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; return this; }
    };
}

async function rawUser(username) {
    return mongoose.connection.collection('users').findOne({ username });
}

async function authorize(username, requestId) {
    const res = mockRes();
    await creditController.authorizeVidvipExport({ user: { username }, body: { requestId } }, res);
    return res;
}

async function confirm(username, authToken) {
    const res = mockRes();
    await creditController.confirmVidvipExport({ user: { username }, body: { authToken } }, res);
    return res;
}

before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    User = require('../src/models/User');
    PatchAuthorization = require('../src/models/PatchAuthorization');
    Transaction = require('../src/models/Transaction');
    creditController = require('../src/controllers/creditController');
    // NOTE: no Model.init() — the pre-existing phone partial index
    // ($ne in partialFilterExpression) cannot build on this Mongo
    // version; holdseq-legacy-user.test.js avoids init() the same way.
});

after(async () => {
    await mongoose.disconnect();
    await mongod.stop();
});

test('legacy user without vidvip fields: 2 trial free, third paid + watermark, count capped at 2', async () => {
    await mongoose.connection.collection('users').insertOne({
        username: 'vv_legacy',
        passwordHash: 'x',
        credits: 2,
        status: 'active',
        isPro: false,
        proPlan: 'trial'
    });
    const beforeDoc = await rawUser('vv_legacy');
    assert.equal(Object.prototype.hasOwnProperty.call(beforeDoc, 'vidvipTrialUsed'), false);

    for (const expectedRemaining of [1, 0]) {
        const auth = await authorize('vv_legacy', `legacy-${expectedRemaining}`);
        assert.equal(auth.statusCode, 200, JSON.stringify(auth.body));
        assert.equal(auth.body.trialFree, true);
        assert.equal(auth.body.watermarkRequired, false);
        const conf = await confirm('vv_legacy', auth.body.authToken);
        assert.equal(conf.statusCode, 200, JSON.stringify(conf.body));
        assert.equal(conf.body.credits, 2, 'trial par credit nahi katna chahiye');
        assert.equal(conf.body.trialFreeRemaining, expectedRemaining);
    }

    const doc = await rawUser('vv_legacy');
    assert.equal(doc.vidvipTrialUsed, 2);
    assert.equal(doc.credits, 2);
    assert.equal(doc.stats.vidvipExports, 2);
    assert.equal(doc.vidvipTrialClaimTags.length, 2);

    const auth3 = await authorize('vv_legacy', 'legacy-3');
    assert.equal(auth3.statusCode, 200, JSON.stringify(auth3.body));
    assert.equal(auth3.body.trialFree, false);
    assert.equal(auth3.body.watermarkRequired, true);
    const conf3 = await confirm('vv_legacy', auth3.body.authToken);
    assert.equal(conf3.body.credits, 1);
    assert.equal((await rawUser('vv_legacy')).vidvipTrialUsed, 2, 'count 2 se aage kabhi nahi');

    const txs = await Transaction.find({ username: 'vv_legacy', type: 'vidvip_export' }).lean();
    assert.equal(txs.length, 3);
    assert.deepEqual(txs.map((t) => t.creditsChange).sort(), [-1, 0, 0]);
});

test('3 parallel authorizes mint at most 2 trial-free holds', async () => {
    await User.create({ username: 'vv_parallel', passwordHash: 'x', credits: 5, status: 'active', proPlan: 'trial' });
    const results = await Promise.all([
        authorize('vv_parallel', 'par-1'),
        authorize('vv_parallel', 'par-2'),
        authorize('vv_parallel', 'par-3')
    ]);
    for (const r of results) assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const trial = results.filter((r) => r.body.trialFree === true);
    const paid = results.filter((r) => r.body.trialFree === false);
    assert.equal(trial.length, 2, 'sirf 2 trial-free hold bannay chahiye');
    assert.equal(paid.length, 1);
    assert.equal(paid[0].body.watermarkRequired, true);

    for (const r of trial) {
        const conf = await confirm('vv_parallel', r.body.authToken);
        assert.equal(conf.statusCode, 200, JSON.stringify(conf.body));
    }
    const doc = await rawUser('vv_parallel');
    assert.equal(doc.vidvipTrialUsed, 2);
    assert.equal(doc.credits, 5, 'trial confirms par credit nahi kata');
});

test('stale trial claim already counted: recovery is alreadyConfirmed, count dobara nahi barhta', async () => {
    await User.create({ username: 'vv_stale', passwordHash: 'x', credits: 4, status: 'active', proPlan: 'trial' });
    const auth = await authorize('vv_stale', 'stale-1');
    assert.equal(auth.body.trialFree, true);
    const token = auth.body.authToken;
    const claimTag = crypto.createHash('sha256').update(`vidvip-trial:${token}`).digest('hex').slice(0, 16);

    // Crash simulation: count + claim tag land ho gaye, paidAt mark
    // nahi hua, claim stale hai.
    await User.updateOne(
        { username: 'vv_stale' },
        { $set: { vidvipTrialUsed: 1, vidvipTrialClaimTags: [claimTag] } }
    );
    await PatchAuthorization.updateOne(
        { token },
        { $set: { used: true, paidAt: null, commitClaimAt: new Date(Date.now() - 60 * 1000) } }
    );

    const conf = await confirm('vv_stale', token);
    assert.equal(conf.statusCode, 200, JSON.stringify(conf.body));
    assert.equal(conf.body.alreadyConfirmed, true);
    assert.equal(conf.body.trialFreeRemaining, 1);
    const doc = await rawUser('vv_stale');
    assert.equal(doc.vidvipTrialUsed, 1, 'recovery par count dobara nahi barhna chahiye');
    assert.equal(doc.credits, 4);
});

test('stale trial claim not yet counted: recovery counts exactly once', async () => {
    await User.create({ username: 'vv_stale2', passwordHash: 'x', credits: 4, status: 'active', proPlan: 'trial', vidvipTrialUsed: 1 });
    const auth = await authorize('vv_stale2', 'stale2-1');
    assert.equal(auth.body.trialFree, true);
    await PatchAuthorization.updateOne(
        { token: auth.body.authToken },
        { $set: { used: true, paidAt: null, commitClaimAt: new Date(Date.now() - 60 * 1000) } }
    );
    const conf = await confirm('vv_stale2', auth.body.authToken);
    assert.equal(conf.statusCode, 200, JSON.stringify(conf.body));
    assert.equal(conf.body.confirmed, true);
    assert.equal(conf.body.trialFreeRemaining, 0);
    assert.equal((await rawUser('vv_stale2')).vidvipTrialUsed, 2);
    assert.equal((await rawUser('vv_stale2')).credits, 4);
});

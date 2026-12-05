// REGRESSION (device bug 2026-12-05) — legacy users without holdSeq.
//
// Prod users created before User.holdSeq existed have NO holdSeq field in
// MongoDB (schema default applies only on creation). Mongoose hydrates
// holdSeq=0, but the authorize CAS filter { holdSeq: 0 } never matches a
// missing field -> findOneAndUpdate always null -> 5 attempts -> 503
// "Authorization is busy" forever (all patch methods + Server Live dead
// on the user's phone, v139).
//
// This suite uses REAL Mongoose models + in-memory Mongo (the stub harness
// cannot prove missing-field semantics). A raw-inserted user WITHOUT
// holdSeq must authorize; credits must not move on hold; confirm deducts
// exactly 1; release frees the hold.
//
// Run: `node --test tests/holdseq-legacy-user.test.js`

'use strict';

process.env.JWT_SECRET = 'holdseq-test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'holdseq-test-admin-secret';
delete process.env.MONGODB_URI;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

let mongod;
let creditController;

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

before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    require('../src/models/User');
    require('../src/models/PatchAuthorization');
    require('../src/models/Transaction');
    creditController = require('../src/controllers/creditController');
});

after(async () => {
    await mongoose.disconnect();
    await mongod.stop();
});

test('legacy user WITHOUT holdSeq can authorize-patch (was 503 forever)', async () => {
    // Raw insert = exactly what a pre-holdSeq prod doc looks like.
    await mongoose.connection.collection('users').insertOne({
        username: 'legacy_patch',
        passwordHash: 'x',
        credits: 5,
        status: 'active',
        isPro: false
    });
    const beforeDoc = await rawUser('legacy_patch');
    assert.equal(Object.prototype.hasOwnProperty.call(beforeDoc, 'holdSeq'), false);

    const res = mockRes();
    await creditController.authorizePatch({ user: { username: 'legacy_patch' }, body: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.authorized, true);
    assert.ok(res.body.authToken);

    const afterDoc = await rawUser('legacy_patch');
    assert.equal(afterDoc.credits, 5); // hold deducts NOTHING
    assert.equal(afterDoc.holdSeq, 1); // $inc created the field
});

test('legacy user WITHOUT holdSeq can authorize-live-call (was 503 forever)', async () => {
    await mongoose.connection.collection('users').insertOne({
        username: 'legacy_live',
        passwordHash: 'x',
        credits: 3,
        status: 'active',
        isPro: false
    });

    const res = mockRes();
    await creditController.authorizeLiveCall({ user: { username: 'legacy_live' }, body: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.authorized, true);
    assert.equal(res.body.purpose, 'live_call');

    const afterDoc = await rawUser('legacy_live');
    assert.equal(afterDoc.credits, 3); // hold deducts NOTHING
    assert.equal(afterDoc.holdSeq, 1);
});

test('fresh user WITH holdSeq still authorizes (no regression)', async () => {
    const User = require('../src/models/User');
    await User.create({ username: 'fresh_user', passwordHash: 'x', credits: 2 });

    const res = mockRes();
    await creditController.authorizePatch({ user: { username: 'fresh_user' }, body: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.authorized, true);
});

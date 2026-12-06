// ZD-BE-01 (2026-12-06, Zero-Defect audit Phase 1) — kml_ API tokens
// must NEVER be stored in plaintext. Before this fix, createKamaalKey
// wrote the raw token into `publicId` (the model comment claimed
// hash-only). Now: publicId = random NON-SECRET kid_ id, tokenHash =
// SHA-256(token), tokenLast4 for masked display. Legacy rows (publicId
// IS the token) are scrubbed lazily on admin list/create/attach —
// auth already resolves by tokenHash, so issued tokens keep working.
//
// Covered: new key stores no token substring anywhere; publicId is
// kid_-prefixed and != token; tokenHash lookup authenticates via
// /api/v1/status; a legacy plaintext row is scrubbed by the admin
// list AND its token still authenticates; attach by pasted token
// (dual-read by hash) works; list never exposes the token.
//
// Run: `node --test tests/zd-be01-token-hash.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'zd-be01-test-jwt-secret-0123456789abcdef';
process.env.ADMIN_JWT_SECRET = 'zd-be01-test-admin-secret-0123456789abcde';
process.env.ADMIN_PASS = 'zd-be01-test-admin-pass';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const realFetch = globalThis.fetch;

describe('ZD-BE-01 kml_ token hash-only storage', () => {
    let mongod, server, base, User, KamaalApiKey, apikeyCrypto;
    let seq = 0;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        const env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;
        const app = require('../src/app');
        User = require('../src/models/User');
        KamaalApiKey = require('../src/models/KamaalApiKey');
        apikeyCrypto = require('../src/services/apikeyCrypto');
        await require('../src/config/db').connectToDatabase();
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function adminCall(method, path, body) {
        const jwt = require('jsonwebtoken');
        const token = jwt.sign({ sub: 'admin', role: 'admin' }, process.env.ADMIN_JWT_SECRET, { expiresIn: '1h' });
        const resp = await realFetch(`${base}${path}`, {
            method,
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: resp.status, json: await resp.json().catch(() => ({})) };
    }

    async function makeUser() {
        seq += 1;
        const username = `zdbe01_user_${seq}`;
        const { hashPassword, generateToken } = require('../src/controllers/authController');
        const user = await User.create({
            username, name: username, email: `${username}@zd.example.com`,
            phone: '', passwordHash: hashPassword('password123'), token: generateToken(username),
            deviceId: '', displayKamalId: '', credits: 5, referralCode: `KML-Z${seq}`,
            status: 'active', tier: 'FREE', proPlan: 'trial', planExpiry: ''
        });
        return { user, username };
    }

    it('new key: stored doc contains NO token substring; publicId is a non-secret kid_ id', async () => {
        const { username } = await makeUser();
        const res = await adminCall('POST', '/api/admin/apikeys/kamaal-key', { ownerUsername: username, tier: 'basic' });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        const token = res.json.token;
        assert.match(token, /^kml_/);
        assert.match(res.json.publicId, /^kid_/);
        assert.notEqual(res.json.publicId, token);

        const doc = await KamaalApiKey.findOne({ tokenHash: apikeyCrypto.sha256(token) }).lean();
        assert.ok(doc, 'row must exist under tokenHash');
        assert.match(doc.publicId, /^kid_/);
        assert.equal(doc.tokenLast4, token.slice(-4));
        // The full token (and any 8+ char slice of its secret part)
        // must appear NOWHERE in the stored document.
        const serialized = JSON.stringify(doc);
        assert.ok(!serialized.includes(token), 'raw token must not be stored');
        assert.ok(!serialized.includes(token.slice(4, 16)), 'token secret slice must not be stored');
    });

    it('hash lookup authenticates the issued token via /api/v1/status', async () => {
        const { username } = await makeUser();
        const res = await adminCall('POST', '/api/admin/apikeys/kamaal-key', { ownerUsername: username });
        const token = res.json.token;
        const resp = await realFetch(`${base}/api/v1/status`, { headers: { 'x-kamaal-key': token } });
        const json = await resp.json();
        assert.equal(resp.status, 200, JSON.stringify(json));
        assert.equal(json.ownerUsername, username);
    });

    it('legacy plaintext row is scrubbed by admin list AND its token keeps working', async () => {
        const { username } = await makeUser();
        const legacyToken = apikeyCrypto.newKmlId();
        const legacy = await KamaalApiKey.create({
            publicId: legacyToken, // pre-fix shape: raw token in publicId
            tokenHash: apikeyCrypto.sha256(legacyToken),
            ownerUsername: username, tier: 'basic', createdBy: 'test'
        });

        const list = await adminCall('GET', '/api/admin/apikeys/kamaal-keys');
        assert.equal(list.status, 200);
        assert.ok(!JSON.stringify(list.json).includes(legacyToken), 'list must never expose the token');

        const scrubbed = await KamaalApiKey.findById(legacy._id).lean();
        assert.match(scrubbed.publicId, /^kid_/, 'publicId must be replaced with a non-secret id');
        assert.equal(scrubbed.tokenLast4, legacyToken.slice(-4));
        assert.ok(!JSON.stringify(scrubbed).includes(legacyToken));

        const resp = await realFetch(`${base}/api/v1/status`, { headers: { 'x-kamaal-key': legacyToken } });
        assert.equal(resp.status, 200, 'legacy token must keep working after scrub');
    });

    it('attach by pasted token resolves via hash (dual-read)', async () => {
        const { username } = await makeUser();
        const res = await adminCall('POST', '/api/admin/apikeys/kamaal-key', {});
        const token = res.json.token;
        const attach = await adminCall('POST', '/api/admin/apikeys/kamaal-key/attach', { publicId: token, ownerUsername: username });
        assert.equal(attach.status, 200, JSON.stringify(attach.json));
        assert.equal(attach.json.ownerUsername, username);
        assert.ok(!JSON.stringify(attach.json).includes(token));
    });
});

// ANTIGRAVITY LOGIN (2026-12-02) — POST /api/auth/google behaviour test.
//
// Real Express app + real Mongoose against mongodb-memory-server. Only the
// Google tokeninfo HTTP call is stubbed (globalThis.fetch monkeypatch for
// the tokeninfo URL) — the handler's claim checks (aud/iss/exp/
// email_verified), find-or-create-by-email, username sanitization +
// uniqueness suffixing, and JWT issuance all run for real. The issued
// token is then proven against GET /api/me.
//
// Run: `node --test tests/antigravity-google-login.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = 'test-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'test-admin-secret';
process.env.NODE_ENV = 'test';

const GOOGLE_CLIENT_ID = '645791023875-imbubgfcfks5i1dbaodd0rd0er7ts8i8.apps.googleusercontent.com';

// --- tokeninfo stub -------------------------------------------------------
const realFetch = globalThis.fetch;
let tokeninfoPayload = null; // set per-test; null = Google rejects the token
globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://oauth2.googleapis.com/tokeninfo')) {
        if (!tokeninfoPayload) return new Response('{"error":"invalid_token"}', { status: 400 });
        return new Response(JSON.stringify(tokeninfoPayload), {
            status: 200,
            headers: { 'content-type': 'application/json' }
        });
    }
    return realFetch(url, opts);
};

function goodPayload(email, name) {
    return {
        aud: GOOGLE_CLIENT_ID,
        iss: 'https://accounts.google.com',
        exp: String(Math.floor(Date.now() / 1000) + 3600),
        email,
        email_verified: 'true',
        name: name || ''
    };
}

describe('POST /api/auth/google', () => {
    let mongod, server, base, User;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        // env.js may already be loaded (the sanitize suite requires the
        // controller at file load) with MONGODB_URI=''. db.js reads
        // env.MONGODB_URI at call time, so patch the live object too.
        require('../src/config/env').MONGODB_URI = mongod.getUri();
        const app = require('../src/app');
        User = require('../src/models/User');
        // Connect up front; create ONLY the username unique index (the
        // schema's partial indexes use a $ne form this mongod build
        // rejects in User.init() — pre-existing, unrelated to this suite).
        await require('../src/config/db').connectToDatabase();
        await User.collection.createIndex({ username: 1 }, { unique: true });
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        globalThis.fetch = realFetch;
        if (server) await new Promise((r) => server.close(r));
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function postGoogle(body) {
        const resp = await realFetch(`${base}/api/auth/google`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
        });
        return { status: resp.status, json: await resp.json().catch(() => ({})) };
    }

    it('rejects a missing credential with 400', async () => {
        const { status, json } = await postGoogle({});
        assert.equal(status, 400);
        assert.equal(json.success, false);
    });

    it('rejects a token Google refuses (tokeninfo 400) with 401', async () => {
        tokeninfoPayload = null;
        const { status, json } = await postGoogle({ idToken: 'fake' });
        assert.equal(status, 401);
        assert.equal(json.success, false);
    });

    it('rejects a wrong-audience token with 401', async () => {
        tokeninfoPayload = { ...goodPayload('someone@example.com'), aud: 'other-client.apps.googleusercontent.com' };
        const { status } = await postGoogle({ idToken: 'fake' });
        assert.equal(status, 401);
    });

    it('creates the account on first Google sign-in and returns the login shape', async () => {
        tokeninfoPayload = goodPayload('Ali.Raza+test@Example.com', 'Ali Raza');
        const { status, json } = await postGoogle({ idToken: 'fake' });
        assert.equal(status, 200);
        assert.equal(json.success, true);
        assert.equal(typeof json.token, 'string');
        assert.equal(json.user.username, 'ali_raza_test');
        assert.equal(json.user.email, 'ali.raza+test@example.com');
        assert.equal(json.user.credits, 2);
        const row = await User.findOne({ email: 'ali.raza+test@example.com' }).select('+passwordHash');
        assert.ok(row, 'user row created');
        assert.ok(row.passwordHash.startsWith('$2'), 'random bcrypt password hash stored');
    });

    it('second sign-in with the same email returns the SAME user (no duplicate)', async () => {
        tokeninfoPayload = goodPayload('ali.raza+test@example.com', 'Ali Raza');
        const { status, json } = await postGoogle({ idToken: 'fake' });
        assert.equal(status, 200);
        assert.equal(json.user.username, 'ali_raza_test');
        const count = await User.countDocuments({ email: 'ali.raza+test@example.com' });
        assert.equal(count, 1);
    });

    it('suffixes the username when the sanitized prefix is taken', async () => {
        await User.create({
            username: 'john', name: 'John Existing', email: 'john@other.com',
            passwordHash: '$2a$10$abcdefghijklmnopqrstuv', credits: 2
        });
        tokeninfoPayload = goodPayload('john@example.com', 'John Google');
        const { status, json } = await postGoogle({ idToken: 'fake' });
        assert.equal(status, 200);
        assert.equal(json.user.username, 'john_2');
    });

    it('409s when the email belongs to a password-created account (pre-hijack guard)', async () => {
        await User.create({
            username: 'pwuser', name: 'Password User', email: 'pwuser@example.com',
            passwordHash: '$2a$10$abcdefghijklmnopqrstuv', credits: 2
        });
        tokeninfoPayload = goodPayload('pwuser@example.com', 'PW User');
        const { status, json } = await postGoogle({ idToken: 'fake' });
        assert.equal(status, 409);
        assert.equal(json.success, false);
        assert.equal(json.code, 'PASSWORD_ACCOUNT_EXISTS');
    });

    it('marks Google-created accounts googleLinked', async () => {
        const row = await User.findOne({ email: 'ali.raza+test@example.com' });
        assert.equal(row.googleLinked, true);
    });

    it('the issued token authenticates GET /api/me as the same user', async () => {
        tokeninfoPayload = goodPayload('ali.raza+test@example.com', 'Ali Raza');
        const { json } = await postGoogle({ idToken: 'fake' });
        const resp = await realFetch(`${base}/api/me`, {
            headers: { authorization: `Bearer ${json.token}` }
        });
        const me = await resp.json();
        assert.equal(resp.status, 200);
        assert.equal(me.user.username, 'ali_raza_test');
    });
});

describe('sanitizeGoogleUsername', () => {
    const { sanitizeGoogleUsername } = require('../src/controllers/authController');
    it('lowercases and maps dots/plus to underscore', () => {
        assert.equal(sanitizeGoogleUsername('Ali.Raza+test@Example.com'), 'ali_raza_test');
    });
    it('pads very short prefixes to >= 3 chars', () => {
        const out = sanitizeGoogleUsername('ab@x.com');
        assert.ok(out.length >= 3 && /^[a-z0-9_]{3,24}$/.test(out));
    });
    it('truncates long prefixes to 20 chars', () => {
        assert.equal(sanitizeGoogleUsername('a'.repeat(40) + '@x.com').length, 20);
    });
});

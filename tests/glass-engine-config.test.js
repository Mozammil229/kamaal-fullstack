// DEFAULT GLASS ENGINE CONFIG (2026-12-06) — admin-editable
// defaultGlassEngine on AppConfig ('simple' | 'bilal' | 'liquid' |
// 'vaso', default 'liquid'), exposed publicly via GET /api/app/config
// and set via POST /api/admin/config/update.
//
// Covered: fresh config defaults to 'liquid'; invalid value -> 400
// with NO partial write (a sibling valid field in the same request
// must not land); each valid value saves; GET /api/app/config
// exposes the saved value.
//
// Real Express app + real Mongoose against mongodb-memory-server
// (same pattern as admin-economy.test.js).
//
// Run: `node --test tests/glass-engine-config.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = 'test-jwt-secret-glass-engine';
process.env.ADMIN_JWT_SECRET = 'test-admin-secret-glass-engine';
process.env.ADMIN_PASS = 'test-admin-pass-glass-engine';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const ADMIN = process.env.ADMIN_PASS;
const realFetch = globalThis.fetch;

describe('defaultGlassEngine config', () => {
    let mongod, server, base, AppConfig;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        require('../src/config/env').MONGODB_URI = mongod.getUri();
        require('../src/config/env').ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;
        const app = require('../src/app');
        AppConfig = require('../src/models/AppConfig');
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

    async function call(method, path, token, body) {
        const resp = await realFetch(`${base}${path}`, {
            method,
            headers: {
                'content-type': 'application/json',
                ...(token ? { authorization: `Bearer ${token}` } : {})
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: resp.status, json: await resp.json().catch(() => ({})) };
    }

    it('default is liquid on a fresh config (schema + public endpoint)', async () => {
        const r = await call('GET', '/api/app/config', null);
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.equal(r.json.defaultGlassEngine, 'liquid');
        const doc = await AppConfig.findOne({ key: 'global_config' }).lean();
        assert.equal(doc.defaultGlassEngine, 'liquid');
    });

    it('invalid value -> 400 and NO partial write', async () => {
        // Baseline: a known sibling value.
        const ok = await call('POST', '/api/admin/config/update', ADMIN, { defaultSignupCredits: 7 });
        assert.equal(ok.status, 200, JSON.stringify(ok.json));

        const bad = await call('POST', '/api/admin/config/update', ADMIN, {
            defaultGlassEngine: 'banana',
            defaultSignupCredits: 99
        });
        assert.equal(bad.status, 400, JSON.stringify(bad.json));

        const doc = await AppConfig.findOne({ key: 'global_config' }).lean();
        assert.equal(doc.defaultGlassEngine, 'liquid', 'glass engine must be untouched');
        assert.equal(doc.defaultSignupCredits, 7, 'sibling field must NOT be written on a rejected request');
    });

    it('valid values save and are exposed by GET /api/app/config', async () => {
        for (const engine of ['simple', 'bilal', 'vaso', 'liquid', 'mix']) {
            const r = await call('POST', '/api/admin/config/update', ADMIN, { defaultGlassEngine: engine });
            assert.equal(r.status, 200, `${engine}: ${JSON.stringify(r.json)}`);
            assert.equal(r.json.config.defaultGlassEngine, engine);

            const doc = await AppConfig.findOne({ key: 'global_config' }).lean();
            assert.equal(doc.defaultGlassEngine, engine);

            const pub = await call('GET', '/api/app/config', null);
            assert.equal(pub.status, 200);
            assert.equal(pub.json.defaultGlassEngine, engine);
        }
    });

    it('config update still requires admin auth', async () => {
        const noAuth = await call('POST', '/api/admin/config/update', null, { defaultGlassEngine: 'simple' });
        assert.equal(noAuth.status, 401);
    });
});

// GOLDEN-100 Phase G2 (2026-12-05) — WhatsApp custom notifications.
// Real Express app + real Mongoose against mongodb-memory-server (same
// pattern as golden100-g2.test.js). The Baileys bot is a local stub HTTP
// server; triggers are fire-and-forget, so tests poll briefly for the
// captured payload.
//
// Covered: template rendering + placeholder escaping, admin template
// override via config, no-config = skipped (not error, not fake-sent),
// trigger wiring: register → welcome, payment approve →
// payment_approved, payment reject → payment_rejected, referral grant →
// referral_reward (referrer), transfer → credits_received (receiver),
// and no-phone users get nothing.
//
// Run: `node --test tests/golden100-g2-notifications.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

process.env.JWT_SECRET = 'test-jwt-secret-golden100-g2n';
process.env.ADMIN_JWT_SECRET = 'test-admin-secret-golden100-g2n';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const realFetch = globalThis.fetch;

describe('GOLDEN-100 G2 WhatsApp notifications', () => {
    let mongod, server, base, User, PaymentProof, AppConfig, env;
    let webhookServer, webhookUrl;
    const captured = [];
    let seq = 0;

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        env = require('../src/config/env');
        env.MONGODB_URI = mongod.getUri();
        env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;
        env.WHATSAPP_OTP_WEBHOOK_URL = '';
        env.WHATSAPP_OTP_WEBHOOK_SECRET = '';
        const app = require('../src/app');
        User = require('../src/models/User');
        PaymentProof = require('../src/models/PaymentProof');
        AppConfig = require('../src/models/AppConfig');
        await require('../src/config/db').connectToDatabase();
        await User.collection.createIndex({ username: 1 }, { unique: true });
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;

        webhookServer = http.createServer((req, res) => {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                let body = null;
                try { body = JSON.parse(raw); } catch (_) { /* keep null */ }
                captured.push(body);
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end('{}');
            });
        });
        await new Promise((r) => webhookServer.listen(0, '127.0.0.1', r));
        webhookUrl = `http://127.0.0.1:${webhookServer.address().port}/wa`;
        env.WHATSAPP_OTP_WEBHOOK_URL = webhookUrl;
    });

    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        if (webhookServer) await new Promise((r) => webhookServer.close(r));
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

    async function adminCall(method, path, body) {
        // Admin auth: signed admin JWT (same shape adminLogin issues).
        const jwt = require('jsonwebtoken');
        const token = jwt.sign({ sub: 'admin', role: 'admin' }, process.env.ADMIN_JWT_SECRET, { expiresIn: '1h' });
        const resp = await realFetch(`${base}${path}`, {
            method,
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: resp.status, json: await resp.json().catch(() => ({})) };
    }

    // Triggers are fire-and-forget: poll for the captured payload.
    async function waitForCapture(pred, timeoutMs = 4000) {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            const hit = captured.find(pred);
            if (hit) return hit;
            await new Promise((r) => setTimeout(r, 50));
        }
        return null;
    }

    function nextPhone() {
        seq += 1;
        return `+92300222${String(3300 + seq)}`;
    }

    async function makeUser({ withPhone = true, credits = 2 } = {}) {
        seq += 1;
        const username = `g2n_user_${seq}`;
        const { hashPassword, generateToken } = require('../src/controllers/authController');
        const user = await User.create({
            username, name: username, email: `${username}@g2n.example.com`,
            phone: withPhone ? nextPhone() : '',
            passwordHash: hashPassword('password123'), token: generateToken(username),
            deviceId: '', displayKamalId: '', credits, referralCode: `KML-N${seq}`,
            status: 'active', tier: 'FREE', proPlan: 'trial', planExpiry: ''
        });
        return { user, username, phone: user.phone, token: user.token };
    }

    // ---- unit: rendering + escaping ----

    it('renderTemplate fills placeholders and escapes injected braces', () => {
        const { renderTemplate, sanitizeVar } = require('../src/services/whatsappService');
        assert.equal(
            renderTemplate('Hi {username}, {credits} credits, PKR {amount}, code {otp}', {
                username: 'ali', credits: 5, amount: 400, otp: '123456'
            }),
            'Hi ali, 5 credits, PKR 400, code 123456'
        );
        // A crafted username cannot inject placeholders or newlines.
        const evil = renderTemplate('Hi {username}!', { username: '{otp}\n999999' });
        assert.equal(evil, 'Hi otp 999999!');
        assert.equal(sanitizeVar('a{b}c'), 'abc');
        assert.equal(renderTemplate('Hi {username}!', {}), 'Hi !');
    });

    it('default templates exist for all six keys; otp carries {otp}', () => {
        const { DEFAULT_TEMPLATES, TEMPLATE_KEYS } = require('../src/services/whatsappService');
        assert.deepEqual(TEMPLATE_KEYS, ['otp', 'welcome', 'payment_approved', 'payment_rejected', 'referral_reward', 'credits_received']);
        for (const key of TEMPLATE_KEYS) {
            assert.ok(DEFAULT_TEMPLATES[key].includes('{username}'), key);
        }
        assert.ok(DEFAULT_TEMPLATES.otp.includes('{otp}'));
        assert.ok(DEFAULT_TEMPLATES.payment_approved.includes('{credits}'));
        assert.ok(DEFAULT_TEMPLATES.payment_approved.includes('{amount}'));
    });

    it('not configured: sendWhatsAppMessage is an honest skip, never fake-sent', async () => {
        const svc = require('../src/services/whatsappService');
        const saved = env.WHATSAPP_OTP_WEBHOOK_URL;
        env.WHATSAPP_OTP_WEBHOOK_URL = '';
        try {
            const beforeCount = captured.length;
            const result = await svc.sendWhatsAppMessage('+923001234567', 'welcome', { username: 'x' });
            assert.deepEqual(result, { sent: false, skipped: true });
            assert.equal(captured.length, beforeCount);
            assert.equal(svc.webhookConfigured(), false);
        } finally {
            env.WHATSAPP_OTP_WEBHOOK_URL = saved;
        }
    });

    it('admin template override wins over the default', async () => {
        const svc = require('../src/services/whatsappService');
        await AppConfig.findOneAndUpdate(
            { key: 'global_config' },
            { $set: { 'whatsappTemplates.welcome': 'Custom welcome for {username}!' } },
            { upsert: true }
        );
        try {
            const beforeCount = captured.length;
            const result = await svc.sendWhatsAppMessage('+923001234567', 'welcome', { username: 'zain' });
            assert.equal(result.sent, true);
            assert.equal(captured.length, beforeCount + 1);
            assert.equal(captured[captured.length - 1].message, 'Custom welcome for zain!');
            assert.equal(captured[captured.length - 1].templateKey, 'welcome');
        } finally {
            await AppConfig.findOneAndUpdate(
                { key: 'global_config' },
                { $set: { 'whatsappTemplates.welcome': '' } }
            );
        }
    });

    // ---- trigger wiring ----

    it('register with phone → welcome message', async () => {
        seq += 1;
        const username = `g2n_reg_${seq}`;
        const phoneLocal = `0300222${String(3300 + seq)}`;
        const reg = await call('POST', '/api/auth/register', null, {
            username, password: 'password123', phone: phoneLocal
        });
        assert.equal(reg.status, 200, JSON.stringify(reg.json));
        const hit = await waitForCapture((c) => c.templateKey === 'welcome' && c.message.includes(username));
        assert.ok(hit, 'welcome message must be sent');
        assert.match(hit.phone, /^\+92\d{10}$/);
    });

    it('register without phone → no message, registration unaffected', async () => {
        seq += 1;
        const username = `g2n_nophone_${seq}`;
        const reg = await call('POST', '/api/auth/register', null, {
            username, password: 'password123'
        });
        assert.equal(reg.status, 200, JSON.stringify(reg.json));
        await new Promise((r) => setTimeout(r, 300));
        assert.ok(!captured.some((c) => c.message && c.message.includes(username)));
    });

    it('payment approve → payment_approved; reject → payment_rejected', async () => {
        const { username, phone } = await makeUser();
        // ZD-AD-01 (2026-12-06): the approve grant is re-derived from
        // the proof's package — use a real 10-credit package proof so
        // creditsToAdd:10 matches the derived grant.
        const proof1 = await PaymentProof.create({
            username, method: 'easypaisa', amount: 400, transactionId: `G2N-TX-${seq}-A`,
            requestedPlan: 'CREDITS_10', requestedCredits: 10, status: 'pending'
        });
        const approve = await adminCall('POST', '/api/admin/payments/review', {
            proofId: String(proof1._id), approve: true, creditsToAdd: 10
        });
        assert.equal(approve.status, 200, JSON.stringify(approve.json));
        const okHit = await waitForCapture((c) => c.templateKey === 'payment_approved' && c.phone === phone);
        assert.ok(okHit, 'payment_approved must be sent');
        assert.ok(okHit.message.includes('400'));
        assert.ok(okHit.message.includes('10'));

        const proof2 = await PaymentProof.create({
            username, method: 'jazzcash', amount: 1000, transactionId: `G2N-TX-${seq}-B`,
            requestedPlan: 'PRO', status: 'pending'
        });
        const reject = await adminCall('POST', '/api/admin/payments/review', {
            proofId: String(proof2._id), approve: false
        });
        assert.equal(reject.status, 200, JSON.stringify(reject.json));
        const rejHit = await waitForCapture((c) => c.templateKey === 'payment_rejected' && c.phone === phone);
        assert.ok(rejHit, 'payment_rejected must be sent');
        assert.ok(rejHit.message.includes('1000'));
    });

    it('referral grant → referral_reward to the referrer', async () => {
        const referrer = await makeUser();
        const referred = await makeUser();
        const res = await call('POST', '/api/referral/apply', referred.token, { code: referrer.user.referralCode });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        const hit = await waitForCapture((c) => c.templateKey === 'referral_reward' && c.phone === referrer.phone);
        assert.ok(hit, 'referral_reward must go to the referrer');
        assert.ok(hit.message.includes(String(res.json.referrerCreditsAdded)));
    });

    it('credit transfer → credits_received to the receiver', async () => {
        const sender = await makeUser({ credits: 20 });
        const receiver = await makeUser();
        const res = await call('POST', '/api/credits/transfer', sender.token, {
            toUsername: receiver.username, amount: 3
        });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        const hit = await waitForCapture((c) => c.templateKey === 'credits_received' && c.phone === receiver.phone);
        assert.ok(hit, 'credits_received must go to the receiver');
        assert.ok(hit.message.includes('3'));
    });
});

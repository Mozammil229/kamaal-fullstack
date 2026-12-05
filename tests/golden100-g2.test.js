// GOLDEN-100 Phase G2 (2026-12-05) — password reset via WhatsApp OTP.
// Real Express app + real Mongoose against mongodb-memory-server (same
// pattern as golden100-g1.test.js). The Baileys bot is a local stub HTTP
// server; WHATSAPP_OTP_WEBHOOK_URL is flipped on the env module object
// (the controller reads it at call time).
//
// Covered: not-configured 503 (identical for known/unknown phones),
// generic no-leak request responses, hashed-only OTP storage, new
// request invalidates old code, expiry, 5-attempt cap, single-use,
// password actually changes, ALL sessions revoked on success, webhook
// payload contract (+ secret header), webhook failure deletes the OTP,
// short password rejected without burning an attempt.
//
// Run: `node --test tests/golden100-g2.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

process.env.JWT_SECRET = 'test-jwt-secret-golden100-g2';
process.env.ADMIN_JWT_SECRET = 'test-admin-secret-golden100-g2';
process.env.NODE_ENV = 'test';
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');
process.env.ENGINE_ENCRYPTION_KEY = TEST_KEY_B64;

const realFetch = globalThis.fetch;
const OLD_PW = 'old-password-1';
const NEW_PW = 'new-password-2';

describe('GOLDEN-100 G2 WhatsApp OTP password reset', () => {
    let mongod, server, base, User, Otp, RefreshToken, RevokedToken;
    let webhookServer, webhookUrl, env;
    const captured = [];
    let webhookMode = 'ok'; // 'ok' | 'fail'
    let phoneSeq = 0;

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
        Otp = require('../src/models/PasswordResetOtp');
        RefreshToken = require('../src/models/RefreshToken');
        RevokedToken = require('../src/models/RevokedToken');
        await require('../src/config/db').connectToDatabase();
        await User.collection.createIndex({ username: 1 }, { unique: true });
        await Otp.collection.createIndex({ phone: 1 }, { unique: true });
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;

        // Baileys bot stub: captures every POST, answers per webhookMode.
        webhookServer = http.createServer((req, res) => {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                let body = null;
                try { body = JSON.parse(raw); } catch (_) { /* keep null */ }
                captured.push({ headers: req.headers, body });
                res.writeHead(webhookMode === 'ok' ? 200 : 500, { 'content-type': 'application/json' });
                res.end('{}');
            });
        });
        await new Promise((r) => webhookServer.listen(0, '127.0.0.1', r));
        webhookUrl = `http://127.0.0.1:${webhookServer.address().port}/otp`;
    });

    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        if (webhookServer) await new Promise((r) => webhookServer.close(r));
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function call(method, path, body) {
        const resp = await realFetch(`${base}${path}`, {
            method,
            headers: { 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: resp.status, json: await resp.json().catch(() => ({})) };
    }

    function enableWebhook() {
        env.WHATSAPP_OTP_WEBHOOK_URL = webhookUrl;
        webhookMode = 'ok';
    }

    // Fresh user + fresh phone per test (per-phone rate limits: 3
    // requests / 10 min, 10 verifies / 10 min — tests must not share).
    async function makeUser() {
        phoneSeq += 1;
        const username = `g2_user_${phoneSeq}`;
        const phone = `+92300123${String(4500 + phoneSeq)}`;
        const { hashPassword, generateToken } = require('../src/controllers/authController');
        const user = await User.create({
            username, name: username, email: `${username}@g2.example.com`, phone,
            passwordHash: hashPassword(OLD_PW), token: generateToken(username),
            deviceId: '', displayKamalId: '', credits: 2, referralCode: `KML-G2${phoneSeq}`,
            status: 'active', tier: 'FREE', proPlan: 'trial', planExpiry: ''
        });
        return { user, username, phone };
    }

    function lastCapturedOtp() {
        const last = captured[captured.length - 1];
        const m = /code is (\d{6})/.exec(String(last?.body?.message || ''));
        assert.ok(m, `webhook message must carry a 6-digit code, got: ${JSON.stringify(last?.body)}`);
        return m[1];
    }

    async function requestOtp(phone) {
        return call('POST', '/api/auth/password-reset/request', { phone });
    }

    async function verifyOtp(phone, otp, newPassword = NEW_PW) {
        return call('POST', '/api/auth/password-reset/verify', { phone, otp, newPassword });
    }

    // ---- unit: phone normalization ----

    it('normalizePhone matches login/register forms', () => {
        const { normalizePhone } = require('../src/controllers/passwordResetController');
        assert.equal(normalizePhone('03001234567'), '+923001234567');
        assert.equal(normalizePhone('0300 1234567'), '+923001234567');
        assert.equal(normalizePhone('+92 300 1234567'), '+923001234567');
        assert.equal(normalizePhone('923001234567'), '+923001234567');
        assert.equal(normalizePhone('12345'), null);
        assert.equal(normalizePhone(''), null);
        assert.equal(normalizePhone('not-a-phone'), null);
    });

    // ---- not configured ----

    it('not configured: honest 503, identical for known and unknown phones', async () => {
        env.WHATSAPP_OTP_WEBHOOK_URL = '';
        const { phone } = await makeUser();
        const known = await requestOtp(phone);
        const unknown = await requestOtp('+923009999999');
        assert.equal(known.status, 503);
        assert.equal(unknown.status, 503);
        assert.deepEqual(known.json, unknown.json);
        assert.equal(known.json.error, 'Password reset via WhatsApp is not configured yet.');
        assert.equal(await Otp.countDocuments({ phone }), 0);
    });

    // ---- generic request / no leak ----

    it('configured: generic 200 for known and unknown phones, webhook only for known', async () => {
        enableWebhook();
        const { phone } = await makeUser();
        const beforeCount = captured.length;
        const known = await requestOtp(phone);
        const unknown = await requestOtp('+923008888888');
        assert.equal(known.status, 200, JSON.stringify(known.json));
        assert.equal(unknown.status, 200, JSON.stringify(unknown.json));
        assert.deepEqual(known.json, unknown.json);
        assert.equal(captured.length, beforeCount + 1);
        assert.equal(captured[captured.length - 1].body.phone, phone);
    });

    it('OTP is stored hashed only (HMAC), never plaintext', async () => {
        enableWebhook();
        const { phone } = await makeUser();
        const res = await requestOtp(phone);
        assert.equal(res.status, 200);
        const otp = lastCapturedOtp();
        const row = await Otp.findOne({ phone }).select('+otpHash').lean();
        assert.ok(row, 'OTP row must exist');
        const { hashOtp } = require('../src/controllers/passwordResetController');
        assert.equal(row.otpHash, hashOtp(phone, otp));
        assert.notEqual(row.otpHash, otp);
        assert.equal(row.otpHash.length, 64);
        for (const v of Object.values(row)) assert.notEqual(String(v), otp);
        assert.equal(row.attempts, 0);
        const ttlMs = new Date(row.expiresAt).getTime() - Date.now();
        assert.ok(ttlMs > 9 * 60 * 1000 && ttlMs <= 10 * 60 * 1000, `TTL ~10min, got ${ttlMs}ms`);
    });

    it('new request invalidates the old code', async () => {
        enableWebhook();
        const { phone } = await makeUser();
        await requestOtp(phone);
        const firstOtp = lastCapturedOtp();
        await requestOtp(phone);
        const secondOtp = lastCapturedOtp();
        assert.equal(await Otp.countDocuments({ phone }), 1);
        if (firstOtp !== secondOtp) {
            const stale = await verifyOtp(phone, firstOtp);
            assert.equal(stale.status, 401);
        }
        const ok = await verifyOtp(phone, secondOtp);
        assert.equal(ok.status, 200, JSON.stringify(ok.json));
    });

    it('expired code is rejected', async () => {
        enableWebhook();
        const { phone } = await makeUser();
        await requestOtp(phone);
        const otp = lastCapturedOtp();
        await Otp.updateOne({ phone }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
        const res = await verifyOtp(phone, otp);
        assert.equal(res.status, 401);
        assert.equal(res.json.error, 'Invalid or expired code.');
    });

    it('max 5 attempts: correct code on the 6th try is rejected, row deleted', async () => {
        enableWebhook();
        const { phone } = await makeUser();
        await requestOtp(phone);
        const otp = lastCapturedOtp();
        const wrong = otp === '000000' ? '000001' : '000000';
        for (let i = 0; i < 5; i += 1) {
            const res = await verifyOtp(phone, wrong);
            assert.equal(res.status, 401, `attempt ${i + 1}`);
        }
        const sixth = await verifyOtp(phone, otp);
        assert.equal(sixth.status, 401);
        assert.equal(await Otp.countDocuments({ phone }), 0);
    });

    it('single-use: success resets the password, reuse is rejected', async () => {
        enableWebhook();
        const { phone, username } = await makeUser();
        await requestOtp(phone);
        const otp = lastCapturedOtp();
        const ok = await verifyOtp(phone, otp);
        assert.equal(ok.status, 200, JSON.stringify(ok.json));
        const reuse = await verifyOtp(phone, otp);
        assert.equal(reuse.status, 401);
        const oldLogin = await call('POST', '/api/auth/login', { username, password: OLD_PW });
        assert.equal(oldLogin.status, 401);
        const newLogin = await call('POST', '/api/auth/login', { username, password: NEW_PW });
        assert.equal(newLogin.status, 200, JSON.stringify(newLogin.json));
    });

    it('success revokes ALL sessions (refresh rows + stored Android JWT)', async () => {
        enableWebhook();
        const { phone, user } = await makeUser();
        const oldToken = user.token;
        await RefreshToken.create({
            tokenHash: crypto.createHash('sha256').update('g2-refresh-value').digest('hex'),
            userId: user._id, familyId: 'g2-family',
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
            revokedAt: null, replacedByHash: null, createdAt: new Date()
        });
        await requestOtp(phone);
        const otp = lastCapturedOtp();
        const ok = await verifyOtp(phone, otp);
        assert.equal(ok.status, 200, JSON.stringify(ok.json));

        const rt = await RefreshToken.findOne({ familyId: 'g2-family' }).lean();
        assert.ok(rt.revokedAt, 'refresh row must be revoked');
        const fresh = await User.findById(user._id).select('token').lean();
        assert.equal(fresh.token, '');
        const { isTokenRevoked } = require('../src/middleware/auth');
        assert.equal(await isTokenRevoked(oldToken), true);
        assert.ok(await RevokedToken.countDocuments({}) >= 1);
    });

    it('webhook contract: {phone, message, templateKey} + X-Webhook-Secret header', async () => {
        enableWebhook();
        env.WHATSAPP_OTP_WEBHOOK_SECRET = 'g2-test-secret';
        try {
            const { phone, username } = await makeUser();
            const res = await requestOtp(phone);
            assert.equal(res.status, 200);
            const last = captured[captured.length - 1];
            assert.equal(last.headers['x-webhook-secret'], 'g2-test-secret');
            assert.equal(last.body.phone, phone);
            assert.equal(last.body.templateKey, 'otp');
            // Default 'otp' template (admin-editable; {username}/{otp} filled).
            assert.match(
                last.body.message,
                new RegExp(`^Assalam-o-Alaikum ${username}! Your KAMAAL password reset code is \\d{6}\\. Ye code 10 minute mein expire ho jayega\\. Kisi ke saath share na karein\\.$`)
            );
        } finally {
            env.WHATSAPP_OTP_WEBHOOK_SECRET = '';
        }
    });

    it('webhook failure: generic 503 and the OTP is deleted', async () => {
        enableWebhook();
        webhookMode = 'fail';
        try {
            const { phone } = await makeUser();
            const res = await requestOtp(phone);
            assert.equal(res.status, 503);
            assert.equal(res.json.error, 'Could not send the reset code. Please try again later.');
            assert.equal(await Otp.countDocuments({ phone }), 0);
        } finally {
            webhookMode = 'ok';
        }
    });

    it('short new password: 400 without burning an OTP attempt', async () => {
        enableWebhook();
        const { phone } = await makeUser();
        await requestOtp(phone);
        const otp = lastCapturedOtp();
        const short = await verifyOtp(phone, otp, 'short');
        assert.equal(short.status, 400);
        const row = await Otp.findOne({ phone }).lean();
        assert.equal(row.attempts, 0);
        const ok = await verifyOtp(phone, otp);
        assert.equal(ok.status, 200, JSON.stringify(ok.json));
    });

    it('audit rows written (requested + completed), never carrying the code', async () => {
        enableWebhook();
        const { phone, username } = await makeUser();
        await requestOtp(phone);
        const otp = lastCapturedOtp();
        await verifyOtp(phone, otp);
        const AdminAudit = require('../src/models/AdminAudit');
        const rows = await AdminAudit.find({ audience: username }).lean();
        const actions = rows.map((r) => r.action).sort();
        assert.deepEqual(actions, ['password_reset_completed', 'password_reset_requested']);
        assert.ok(!JSON.stringify(rows).includes(otp));
    });
});

'use strict';

// PAYMENT SCREENSHOT RETENTION (2026-12-04, owner order: "wo screenshot
// 2 din bad automatic delete permanent") — screenshot image bytes are
// PERMANENTLY deleted 2 days (48h) after submission; the proof record
// stays and is marked expired. Verified here:
//   - pure expiry/state helpers (boundary at exactly 48h)
//   - purge: fresh kept, >48h bytes gone + markers set, record intact
//   - admin image endpoint: fresh 200, expired 410 (bytes purged,
//     never served), no-screenshot 404, already-purged 410
//   - admin list: lazy purge runs, rows carry honest screenshotState
//   - cron purge handler + cronOnlyAuth (401 without/with wrong secret)
//
// DB-backed parts run a real mongod binary on a fixed port (same
// sandbox pattern as db-reconnect.test.js, different port) and skip
// gracefully when the cached binary is absent.
//
// Run: `node --test tests/payment-screenshot-retention.test.js`

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || 'test-admin-secret';
process.env.CRON_SECRET = 'test-cron-secret';
process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execSync } = require('node:child_process');

const {
    SCREENSHOT_RETENTION_MS,
    isScreenshotExpired,
    screenshotState
} = require('../src/services/paymentScreenshotRetention');
const { cronOnlyAuth } = require('../src/middleware/cronAuth');

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-12-04T12:00:00Z');

describe('retention helpers (pure)', () => {
    it('retention window is exactly 2 days', () => {
        assert.equal(SCREENSHOT_RETENTION_MS, 48 * HOUR);
    });

    it('fresh screenshot is not expired; exactly 48h is expired', () => {
        assert.equal(isScreenshotExpired({ createdAt: new Date(NOW - 47 * HOUR) }, NOW), false);
        assert.equal(isScreenshotExpired({ createdAt: new Date(NOW - 48 * HOUR) }, NOW), true);
        assert.equal(isScreenshotExpired({ createdAt: new Date(NOW - 49 * HOUR) }, NOW), true);
        assert.equal(isScreenshotExpired({ createdAt: NOW }, NOW), false);
        assert.equal(isScreenshotExpired(null, NOW), false);
        assert.equal(isScreenshotExpired({}, NOW), false);
    });

    it('screenshotState: available / expired / none', () => {
        const fresh = { createdAt: new Date(NOW - HOUR), screenshotData: 'data:image/jpeg;base64,AAA' };
        const old = { createdAt: new Date(NOW - 72 * HOUR), screenshotData: 'data:image/jpeg;base64,AAA' };
        const purged = { createdAt: new Date(NOW - 72 * HOUR), screenshotData: '', screenshotDeletedAt: NOW, screenshotDeleteReason: 'expired' };
        const none = { createdAt: NOW, screenshotData: '' };
        assert.equal(screenshotState(fresh, NOW), 'available');
        assert.equal(screenshotState(old, NOW), 'expired');
        assert.equal(screenshotState(purged, NOW), 'expired');
        assert.equal(screenshotState(none, NOW), 'none');
        assert.equal(screenshotState(null, NOW), 'none');
    });
});

describe('cronOnlyAuth', () => {
    function run(headers) {
        const req = { headers };
        const res = { statusCode: 200, body: null };
        res.status = (c) => { res.statusCode = c; return res; };
        res.json = (b) => { res.body = b; return res; };
        let nexted = false;
        cronOnlyAuth(req, res, () => { nexted = true; });
        return { res, nexted };
    }

    it('401s without a bearer token', () => {
        const { res, nexted } = run({});
        assert.equal(nexted, false);
        assert.equal(res.statusCode, 401);
    });

    it('401s with a wrong secret', () => {
        const { res, nexted } = run({ authorization: 'Bearer wrong-secret-value' });
        assert.equal(nexted, false);
        assert.equal(res.statusCode, 401);
    });

    it('passes with the correct secret', () => {
        const { nexted } = run({ authorization: 'Bearer test-cron-secret' });
        assert.equal(nexted, true);
    });
});

// ---------- DB-backed ----------

const MONGOD = path.join(os.homedir(), '.cache', 'mongodb-binaries', 'mongod-x64-ubuntu-8.2.6');
const PORT = 27201;
const URI = `mongodb://127.0.0.1:${PORT}/kamaal-screenshot-retention-test`;
const DBPATH = path.join(os.tmpdir(), 'kamaal-screenshot-retention-test');
const LOGPATH = path.join(os.tmpdir(), 'kamaal-screenshot-retention-test.log');
const PIDPATH = path.join(os.tmpdir(), 'kamaal-screenshot-retention-test.pid');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mongodStart() {
    fs.mkdirSync(DBPATH, { recursive: true });
    execSync(`"${MONGOD}" --dbpath "${DBPATH}" --port ${PORT} --bind_ip 127.0.0.1 --fork --logpath "${LOGPATH}" --pidfilepath "${PIDPATH}"`, { stdio: 'ignore' });
}
function mongodStop() {
    try {
        const pid = fs.readFileSync(PIDPATH, 'utf8').trim();
        if (pid) process.kill(Number(pid), 'SIGTERM');
    } catch (_) { /* already down */ }
}

function mockRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
}

const TINY_JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
let tidSeq = 10000000000;
const nextTid = () => String(tidSeq++);

describe('screenshot retention (DB-backed)', { skip: !fs.existsSync(MONGOD) }, () => {
    let mongoose;
    let PaymentProof;
    let adminController;
    let retention;

    before(async () => {
        try { mongodStop(); } catch (_) {}
        await sleep(300);
        fs.rmSync(DBPATH, { recursive: true, force: true });
        mongodStart();
        process.env.MONGODB_URI = URI;
        mongoose = require('mongoose');
        // Fresh requires so env/config pick up MONGODB_URI above.
        for (const m of ['../src/config/env', '../src/config/db', '../src/controllers/adminController', '../src/services/paymentScreenshotRetention']) {
            try { delete require.cache[require.resolve(m)]; } catch (_) {}
        }
        PaymentProof = require('../src/models/PaymentProof');
        adminController = require('../src/controllers/adminController');
        retention = require('../src/services/paymentScreenshotRetention');
        const { connectToDatabase } = require('../src/config/db');
        const deadline = Date.now() + 30000;
        for (;;) {
            try { await connectToDatabase(); } catch (_) {}
            if (mongoose.connection.readyState === 1) break;
            if (Date.now() > deadline) throw new Error('mongod connect timed out');
            await sleep(250);
        }
        await PaymentProof.deleteMany({});
    });

    after(async () => {
        try { await mongoose.disconnect(); } catch (_) {}
        try { mongodStop(); } catch (_) {}
        try { fs.rmSync(DBPATH, { recursive: true, force: true }); } catch (_) {}
    });

    async function makeProof({ ageHours, withScreenshot = true }) {
        return PaymentProof.create({
            username: 'retentionuser',
            method: 'easypaisa',
            transactionId: nextTid(),
            amount: 200,
            requestedPlan: 'CREDITS_10',
            requestedCredits: 10,
            screenshotData: withScreenshot ? TINY_JPEG : '',
            status: 'pending',
            createdAt: new Date(Date.now() - ageHours * HOUR)
        });
    }

    it('purge: fresh kept, >48h bytes permanently gone, record intact', async () => {
        const fresh = await makeProof({ ageHours: 1 });
        const old = await makeProof({ ageHours: 72 });
        const oldNoShot = await makeProof({ ageHours: 96, withScreenshot: false });

        const purged = await retention.purgeExpiredScreenshots();
        assert.equal(purged, 1, 'exactly the one expired screenshot is purged');

        const freshAfter = await PaymentProof.findById(fresh._id).lean();
        assert.equal(freshAfter.screenshotData, TINY_JPEG, 'fresh screenshot untouched');
        assert.equal(freshAfter.screenshotDeletedAt, null);

        const oldAfter = await PaymentProof.findById(old._id).lean();
        assert.equal(oldAfter.screenshotData, '', 'image bytes permanently removed');
        assert.ok(oldAfter.screenshotDeletedAt, 'purge time marked');
        assert.equal(oldAfter.screenshotDeleteReason, 'expired');
        // Record itself stays: identity + money fields intact.
        assert.equal(oldAfter.username, 'retentionuser');
        assert.equal(oldAfter.amount, 200);
        assert.equal(oldAfter.requestedPlan, 'CREDITS_10');
        assert.equal(oldAfter.status, 'pending');
        assert.equal(oldAfter.transactionId, old.transactionId);

        const noShotAfter = await PaymentProof.findById(oldNoShot._id).lean();
        assert.equal(noShotAfter.screenshotDeletedAt, null, 'proofs without screenshots are not marked');

        // Idempotent: a second sweep purges nothing more.
        assert.equal(await retention.purgeExpiredScreenshots(), 0);
    });

    it('image endpoint: fresh 200, expired 410 + purged, none 404, purged 410', async () => {
        const fresh = await makeProof({ ageHours: 2 });
        const old = await makeProof({ ageHours: 60 });
        const none = await makeProof({ ageHours: 1, withScreenshot: false });

        let res = mockRes();
        await adminController.getPaymentScreenshot({ params: { id: String(fresh._id) } }, res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.screenshotData, TINY_JPEG);

        res = mockRes();
        await adminController.getPaymentScreenshot({ params: { id: String(old._id) } }, res);
        assert.equal(res.statusCode, 410, 'expired screenshot is Gone, never served');
        assert.equal(res.body.screenshotState, 'expired');
        assert.equal(res.body.screenshotData, undefined);
        const oldAfter = await PaymentProof.findById(old._id).lean();
        assert.equal(oldAfter.screenshotData, '', 'endpoint purged the bytes on the spot');

        res = mockRes();
        await adminController.getPaymentScreenshot({ params: { id: String(none._id) } }, res);
        assert.equal(res.statusCode, 404);

        // Already-purged proof stays an honest 410, not a 404/200.
        res = mockRes();
        await adminController.getPaymentScreenshot({ params: { id: String(old._id) } }, res);
        assert.equal(res.statusCode, 410);
    });

    it('list: lazy purge runs and rows carry honest screenshotState', async () => {
        const old = await makeProof({ ageHours: 80 });
        const fresh = await makeProof({ ageHours: 3 });

        const res = mockRes();
        await adminController.listPayments({}, res);
        assert.equal(res.statusCode, 200);
        const byId = new Map(res.body.proofs.map((p) => [String(p._id), p]));

        const oldRow = byId.get(String(old._id));
        assert.equal(oldRow.screenshotState, 'expired');
        assert.equal(oldRow.hasScreenshot, false);
        const oldAfter = await PaymentProof.findById(old._id).lean();
        assert.equal(oldAfter.screenshotData, '', 'list swept the expired bytes');

        const freshRow = byId.get(String(fresh._id));
        assert.equal(freshRow.screenshotState, 'available');
        assert.equal(freshRow.hasScreenshot, true);
        assert.equal(freshRow.screenshotData, undefined, 'list never carries image bytes');
    });

    it('cron purge handler: 200 with purged count', async () => {
        await makeProof({ ageHours: 100 });
        const res = mockRes();
        await adminController.purgePaymentScreenshots({}, res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assert.ok(res.body.purged >= 1);
    });
});

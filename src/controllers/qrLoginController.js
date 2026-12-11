'use strict';

// QR LOGIN (2026-12-11) — WhatsApp-Web style: browser shows a QR code,
// the user's logged-in phone scans it and approves, the browser polls
// and receives a full PWA cookie session.
//
//   POST /api/pwa/auth/qr/create          (public, rate-limited)
//   GET  /api/pwa/auth/qr/:qrId/status    (public poll; issues the session
//                                          ONCE, when approved)
//   POST /api/pwa/auth/qr/:qrId/approve  (logged-in phone, CSRF-guarded)
//
// The QR payload is a login URL carrying `qrId.secret`. Only the SHA-256
// hash of the secret is stored; approve must present the real secret.
// Handlers are built by createQrLoginHandlers(deps) so tests can inject
// stub models (same pattern as pwaAuthController).

const crypto = require('crypto');
const { serverError } = require('../utils/serverError');
const { connectToDatabase, isDbConnected } = require('../config/db');
const DefaultQr = require('../models/QrLoginSession');
const DefaultUser = require('../models/User');
const authController = require('./authController');

const QR_TTL_MS = 5 * 60 * 1000; // QR lives 5 minutes, like WhatsApp Web.

function sha256Hex(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function safeEqualHex(a, b) {
    const ba = Buffer.from(String(a), 'utf8');
    const bb = Buffer.from(String(b), 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function frontendBase() {
    return process.env.PWA_FRONTEND_URL || 'https://kamaal-patcher-antigravity.vercel.app';
}

function toSafePwaUser(u) {
    const safe = authController.toSafeUser(u);
    if (safe) delete safe.token;
    return safe;
}

function createQrLoginHandlers(deps = {}) {
    const QrModel = deps.QrLoginSession || DefaultQr;
    const UserModel = deps.UserModel || DefaultUser;
    const db = deps.db || { connect: connectToDatabase, isConnected: isDbConnected };
    const issueSession = deps.issueSession
        || require('./pwaAuthController').issueSessionForUser;

    // POST /api/pwa/auth/qr/create — mint a fresh QR login session.
    async function create(req, res) {
        await db.connect();
        if (!db.isConnected()) {
            return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
        }
        try {
            const qrId = crypto.randomUUID();
            const secret = crypto.randomBytes(32).toString('hex');
            const now = new Date();
            await QrModel.create({
                qrId,
                codeHash: sha256Hex(secret),
                status: 'pending',
                userId: null,
                username: '',
                expiresAt: new Date(now.getTime() + QR_TTL_MS),
                createdAt: now
            });
            return res.json({
                success: true,
                qrId,
                loginUrl: `${frontendBase()}/?qr-login=${qrId}.${secret}`,
                expiresAt: new Date(now.getTime() + QR_TTL_MS).toISOString()
            });
        } catch (e) {
            return serverError(res, e);
        }
    }

    // GET /api/pwa/auth/qr/:qrId/status — poll. When approved, issues the
    // full cookie session EXACTLY ONCE (atomic pending->consumed claim
    // via status check + findOneAndUpdate).
    async function status(req, res) {
        await db.connect();
        if (!db.isConnected()) {
            return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
        }
        try {
            const row = await QrModel.findOne({ qrId: String(req.params.qrId || '') });
            if (!row) {
                return res.status(404).json({ success: false, status: 'invalid', error: 'QR code not found.' });
            }
            if (row.status === 'pending' && row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) {
                return res.json({ success: true, status: 'expired' });
            }
            if (row.status === 'consumed') {
                return res.json({ success: true, status: 'consumed' });
            }
            if (row.status !== 'approved') {
                return res.json({ success: true, status: row.status });
            }
            // Approved: claim it atomically, then issue the session.
            const claimed = await QrModel.findOneAndUpdate(
                { qrId: row.qrId, status: 'approved' },
                { $set: { status: 'consumed', consumedAt: new Date() } },
                { new: true }
            );
            if (!claimed) {
                return res.json({ success: true, status: 'consumed' });
            }
            const user = await UserModel.findById(row.userId);
            if (!user || user.status === 'banned') {
                return res.status(401).json({ success: false, status: 'invalid', error: 'Account unavailable.' });
            }
            await issueSession(res, req, user);
            return res.json({ success: true, status: 'approved', user: toSafePwaUser(user) });
        } catch (e) {
            return serverError(res, e);
        }
    }

    // POST /api/pwa/auth/qr/:qrId/approve — the logged-in phone confirms.
    // Body: { secret }. Route middleware supplies req.user (authenticateUser).
    async function approve(req, res) {
        await db.connect();
        if (!db.isConnected()) {
            return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
        }
        const secret = String(req.body?.secret || '');
        if (!secret) {
            return res.status(400).json({ success: false, error: 'Secret is required.' });
        }
        try {
            const row = await QrModel.findOne({ qrId: String(req.params.qrId || '') });
            if (!row) {
                return res.status(404).json({ success: false, error: 'QR code not found.' });
            }
            if (row.status !== 'pending') {
                return res.status(409).json({ success: false, error: 'This QR code was already used.' });
            }
            if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) {
                return res.status(410).json({ success: false, error: 'QR code expired. Scan a fresh one.' });
            }
            if (!safeEqualHex(sha256Hex(secret), row.codeHash)) {
                return res.status(403).json({ success: false, error: 'Invalid QR code.' });
            }
            const username = req.user?.username;
            const user = username ? await UserModel.findOne({ username }) : null;
            if (!user) {
                return res.status(401).json({ success: false, error: 'Login required on this phone.' });
            }
            if (user.status === 'banned') {
                return res.status(403).json({ success: false, error: 'Account banned.' });
            }
            const claimed = await QrModel.findOneAndUpdate(
                { qrId: row.qrId, status: 'pending' },
                { $set: { status: 'approved', userId: user._id, username: user.username, approvedAt: new Date() } },
                { new: true }
            );
            if (!claimed) {
                return res.status(409).json({ success: false, error: 'This QR code was already used.' });
            }
            return res.json({ success: true, message: 'Login approved. The other device will sign in now.' });
        } catch (e) {
            return serverError(res, e);
        }
    }

    return { create, status, approve };
}

const defaultHandlers = createQrLoginHandlers();

module.exports = { createQrLoginHandlers, ...defaultHandlers, QR_TTL_MS };

'use strict';

// GOLDEN-100 G2 (2026-12-05) — password reset via WhatsApp OTP.
//
// User decision 2026-12-05: "WhatsApp OTP se reset" — the sender is the
// user's Baileys bot service (separate track). This backend POSTs the
// ready-to-send message to WHATSAPP_OTP_WEBHOOK_URL; until that env var
// is set, the request endpoint answers an honest 503 for EVERY phone
// (configured-state is checked before any account lookup, so the 503
// cannot leak account existence).
//
// Webhook contract (implemented in src/services/whatsappService.js,
// documented in README.md for the bot track):
//   POST <WHATSAPP_OTP_WEBHOOK_URL>
//   Headers: Content-Type: application/json
//            X-Webhook-Secret: <WHATSAPP_OTP_WEBHOOK_SECRET> (only when set)
//   Body:    { "phone": "+92XXXXXXXXXX", "message": "<rendered 'otp'
//              template text>", "templateKey": "otp" }
//   Expect:  any 2xx within 8s. Non-2xx / timeout / network error =
//            send failed: the stored OTP is deleted and the caller gets
//            a generic 503 (never a fake "sent").
//
// OTP security:
//   - 6 digits from crypto.randomInt; stored ONLY as HMAC-SHA256 keyed
//     with JWT_SECRET and bound to the phone (same digest-storage
//     pattern as RefreshToken; a DB leak alone cannot recover codes).
//   - 10-minute expiry, max 5 verify attempts, one active code per
//     phone (a new request invalidates the old one), single-use.
//   - Constant-time comparison (timingSafeEqual on digests).
//   - The plaintext code is NEVER logged, NEVER stored, NEVER returned.
//   - Request responses are generic — identical whether the phone is
//     registered or not (no account enumeration).
//   - A successful reset revokes ALL sessions: every refresh-token row
//     for the user + the stored Android JWT (User.token).

const crypto = require('crypto');
const env = require('../config/env');
const { serverError } = require('../utils/serverError');
const { connectToDatabase, isDbConnected } = require('../config/db');
const DefaultUser = require('../models/User');
const DefaultRefreshToken = require('../models/RefreshToken');
const DefaultOtp = require('../models/PasswordResetOtp');
const DefaultAudit = require('../models/AdminAudit');
const authController = require('./authController');
const { revokeToken } = require('../middleware/auth');
const { sendWhatsAppMessage } = require('../services/whatsappService');

const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;

const GENERIC_REQUEST_MESSAGE = 'If an account exists for this phone number, a reset code has been sent via WhatsApp.';
const NOT_CONFIGURED_MESSAGE = 'Password reset via WhatsApp is not configured yet.';
const SEND_FAILED_MESSAGE = 'Could not send the reset code. Please try again later.';
const GENERIC_VERIFY_ERROR = 'Invalid or expired code.';

// Same normalization as login/register (03XXXXXXXXX -> +92XXXXXXXXXX,
// 92XXXXXXXXXX -> +92XXXXXXXXXX). Returns null for anything that is not
// a Pakistani mobile in +92 form — callers treat null as "no account"
// so malformed input gets the same generic response as an unknown phone.
function normalizePhone(raw) {
    const normalized = authController.normalizeLoginIdentifier(String(raw || '').trim());
    return /^\+92\d{10}$/.test(normalized) ? normalized : null;
}

function hashOtp(phone, otp) {
    return crypto.createHmac('sha256', env.JWT_SECRET).update(`${phone}:${otp}`).digest('hex');
}

function timingSafeHexEqual(aHex, bHex) {
    const a = Buffer.from(String(aHex || ''), 'hex');
    const b = Buffer.from(String(bHex || ''), 'hex');
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function createPasswordResetHandlers(deps = {}) {
    const UserModel = deps.UserModel || DefaultUser;
    const RefreshTokenModel = deps.RefreshTokenModel || DefaultRefreshToken;
    const OtpModel = deps.OtpModel || DefaultOtp;
    const AuditModel = deps.AuditModel || DefaultAudit;
    const db = deps.db || { connect: connectToDatabase, isConnected: isDbConnected };

    // Best-effort audit row (existing AdminAudit collection). Carries the
    // action + username only — NEVER the code or its hash.
    async function audit(action, username) {
        try {
            await AuditModel.create({ adminId: 'system', action, audience: String(username || ''), count: 1 });
        } catch (_) { /* audit must never fail the reset flow */ }
    }

    // POST /api/auth/password-reset/request {phone}
    async function requestReset(req, res) {
        await db.connect();
        // Configured-state FIRST: the honest 503 is identical for every
        // phone (registered, unregistered, malformed) — no existence leak.
        if (!String(env.WHATSAPP_OTP_WEBHOOK_URL || '').trim()) {
            return res.status(503).json({ success: false, error: NOT_CONFIGURED_MESSAGE });
        }
        const rawPhone = String(req.body?.phone || '').trim();
        if (!rawPhone) {
            return res.status(400).json({ success: false, error: 'Phone number is required.' });
        }
        if (!db.isConnected()) {
            return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
        }
        // Generate + hash up front so the unknown-phone path does the
        // same crypto work as the known-phone path (cheap timing cover).
        const otp = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        const phone = normalizePhone(rawPhone);
        try {
            const user = phone
                ? await UserModel.findOne({ phone }).select('_id username')
                : null;
            if (!user) {
                return res.json({ success: true, message: GENERIC_REQUEST_MESSAGE });
            }
            // One active code per phone: a new request kills the old one.
            await OtpModel.deleteMany({ phone });
            const row = await OtpModel.create({
                phone,
                userId: user._id,
                otpHash: hashOtp(phone, otp),
                attempts: 0,
                expiresAt: new Date(Date.now() + OTP_TTL_MS)
            });
            // Rendered from the admin-editable 'otp' template by the
            // shared WhatsApp service (free delivery via the Baileys
            // bot). The code rides only inside the message — the
            // service never logs message text.
            const sendResult = await sendWhatsAppMessage(phone, 'otp', { username: user.username, otp });
            if (!sendResult.sent) {
                // Never leave a live code the user never received.
                await OtpModel.deleteOne({ _id: row._id });
                return res.status(503).json({ success: false, error: SEND_FAILED_MESSAGE });
            }
            await audit('password_reset_requested', user.username);
            return res.json({ success: true, message: GENERIC_REQUEST_MESSAGE });
        } catch (e) {
            return serverError(res, e);
        }
    }

    // POST /api/auth/password-reset/verify {phone, otp, newPassword}
    async function verifyReset(req, res) {
        await db.connect();
        const rawPhone = String(req.body?.phone || '').trim();
        const otp = String(req.body?.otp || '').trim();
        const rawPassword = req.body?.newPassword;
        if (!rawPhone || !otp || !rawPassword) {
            return res.status(400).json({ success: false, error: 'Phone, code and new password are required.' });
        }
        // Phase F transport encryption, same as login/register.
        let plainPassword;
        try {
            plainPassword = authController.maybeDecryptPassword(rawPassword, req.body.passwordEncrypted);
        } catch (e) {
            // ZD-BE-04: only intentional errors (with .status) pass
            // their message; anything unexpected stays generic.
            return res.status(e.status || 500).json({ success: false, error: e.status ? e.message : 'Password error.' });
        }
        // Same minimum as register. Checked BEFORE the OTP attempt is
        // counted, so a too-short password never burns a code attempt.
        if (String(plainPassword).length < 8) {
            return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' });
        }
        if (!db.isConnected()) {
            return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
        }
        const phone = normalizePhone(rawPhone);
        try {
            const row = phone
                ? await OtpModel.findOne({ phone }).select('+otpHash')
                : null;
            if (!row || new Date(row.expiresAt).getTime() <= Date.now()) {
                if (row) await OtpModel.deleteOne({ _id: row._id });
                return res.status(401).json({ success: false, error: GENERIC_VERIFY_ERROR });
            }
            if (row.attempts >= MAX_ATTEMPTS) {
                await OtpModel.deleteOne({ _id: row._id });
                return res.status(401).json({ success: false, error: GENERIC_VERIFY_ERROR });
            }
            if (!timingSafeHexEqual(hashOtp(phone, otp), row.otpHash)) {
                const updated = await OtpModel.findOneAndUpdate(
                    { _id: row._id },
                    { $inc: { attempts: 1 } },
                    { new: true }
                );
                if (updated && updated.attempts >= MAX_ATTEMPTS) {
                    await OtpModel.deleteOne({ _id: row._id });
                }
                return res.status(401).json({ success: false, error: GENERIC_VERIFY_ERROR });
            }
            // Match: consume the code FIRST (single-use), then reset.
            await OtpModel.deleteOne({ _id: row._id });
            const user = await UserModel.findById(row.userId).select('username token');
            if (!user) {
                return res.status(401).json({ success: false, error: GENERIC_VERIFY_ERROR });
            }
            const oldToken = user.token;
            // SECURITY M1: tokenVersion bump + passwordChangedAt —
            // reset se pehle ke saare bearer tokens mar jate hain,
            // sirf stored wala nahi.
            await UserModel.updateOne(
                { _id: user._id },
                { $set: { passwordHash: authController.hashPassword(plainPassword), token: '', passwordChangedAt: new Date() }, $inc: { tokenVersion: 1 } }
            );
            // Revoke ALL sessions: every PWA refresh family + the stored
            // Android JWT, so no pre-reset session survives the reset.
            await RefreshTokenModel.updateMany(
                { userId: user._id },
                { $set: { revokedAt: new Date() } }
            );
            if (oldToken) await revokeToken(oldToken, 'password_reset');
            await audit('password_reset_completed', user.username);
            return res.json({ success: true, message: 'Password reset successful. Please login with your new password.' });
        } catch (e) {
            return serverError(res, e);
        }
    }

    return { requestReset, verifyReset };
}

const defaultHandlers = createPasswordResetHandlers();

module.exports = {
    createPasswordResetHandlers,
    ...defaultHandlers,
    // Test hooks (same pattern as authController's exported helpers).
    normalizePhone,
    hashOtp,
    OTP_TTL_MS,
    MAX_ATTEMPTS,
    GENERIC_REQUEST_MESSAGE,
    NOT_CONFIGURED_MESSAGE,
    SEND_FAILED_MESSAGE,
    GENERIC_VERIFY_ERROR
};

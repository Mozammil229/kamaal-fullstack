'use strict';

// GOLDEN-100 G2 (2026-12-05) — WhatsApp OTP password reset.
//
// One row per phone with a live reset code. Only the HMAC-SHA256 of the
// 6-digit code is stored (keyed with JWT_SECRET, bound to the phone) —
// the plaintext code exists only in memory and in the WhatsApp message,
// never in the database, never in logs. Rows expire after 10 minutes
// (TTL index) and are deleted on use, on attempt exhaustion, and when a
// newer code is requested for the same phone.

const mongoose = require('mongoose');

const PasswordResetOtpSchema = new mongoose.Schema({
    phone: { type: String, required: true, unique: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    // SECURITY: never returned by default — must be explicitly selected.
    otpHash: { type: String, required: true, select: false },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
    createdAt: { type: Date, default: Date.now }
});

// Auto-prune expired rows (an expired code answers 401 either way).
PasswordResetOtpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.PasswordResetOtp || mongoose.model('PasswordResetOtp', PasswordResetOtpSchema);

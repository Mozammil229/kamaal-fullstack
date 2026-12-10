'use strict';
// PASSKEY (2026-12-10) — WebAuthn credential (face/fingerprint) per user.
// Only the PUBLIC key (JWK) is stored; the private key never leaves the
// phone's secure hardware. credentialId is the base64url raw id.
const mongoose = require('mongoose');

const PasskeyCredentialSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    username: { type: String, required: true, index: true },
    credentialId: { type: String, required: true, unique: true, index: true },
    publicKeyJwk: { type: mongoose.Schema.Types.Mixed, required: true },
    alg: { type: Number, required: true },
    counter: { type: Number, default: 0 },
    transports: { type: [String], default: [] },
    deviceLabel: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
    lastUsedAt: { type: Date, default: null }
});

// One-time WebAuthn challenge (register/login). Only its SHA-256 hash is
// stored; rows self-delete via TTL after expiry (5 min).
const PasskeyChallengeSchema = new mongoose.Schema({
    challengeHash: { type: String, required: true, unique: true, index: true },
    purpose: { type: String, enum: ['register', 'login'], required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    username: { type: String, default: '' },
    expiresAt: { type: Date, required: true }
});
PasskeyChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = {
    PasskeyCredential: mongoose.models.PasskeyCredential || mongoose.model('PasskeyCredential', PasskeyCredentialSchema),
    PasskeyChallenge: mongoose.models.PasskeyChallenge || mongoose.model('PasskeyChallenge', PasskeyChallengeSchema)
};

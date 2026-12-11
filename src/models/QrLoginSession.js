'use strict';
// QR LOGIN (2026-12-11) — WhatsApp-Web style login: the browser shows a
// QR code, the user scans it with their (already logged-in) phone, the
// phone approves, and the browser gets a full PWA cookie session.
// Only the SHA-256 hash of the one-time secret is stored; the secret
// itself is only ever inside the QR payload. Rows self-delete via TTL.
const mongoose = require('mongoose');

const QrLoginSessionSchema = new mongoose.Schema({
    qrId: { type: String, required: true, unique: true, index: true },
    codeHash: { type: String, required: true, unique: true, index: true },
    status: { type: String, enum: ['pending', 'approved', 'consumed', 'expired'], default: 'pending', index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    username: { type: String, default: '' },
    expiresAt: { type: Date, required: true },
    createdAt: { type: Date, default: Date.now },
    approvedAt: { type: Date, default: null },
    consumedAt: { type: Date, default: null }
});
QrLoginSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.QrLoginSession
    || mongoose.model('QrLoginSession', QrLoginSessionSchema);

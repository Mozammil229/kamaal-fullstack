const mongoose = require('mongoose');

/**
 * PHASE B — Kamal ID device identity (blueprint §4, §7).
 *
 * One document per physical device, keyed by the client-computed SHA-256
 * deviceHash (ANDROID_ID + build values, hashed on-device; the raw ANDROID_ID
 * never leaves the phone). The displayId (KML-XXXX-XXXX-XX) is the masked,
 * human-readable form safe to quote to support.
 *
 * userId binds the device to the account that registered / logged in on it.
 * Identity for binding ALWAYS comes from the verified JWT — never from a
 * client-supplied username (BYOK lesson, Oct 2026).
 */
const DeviceSchema = new mongoose.Schema({
    deviceHash: { type: String, unique: true, required: true, index: true },
    displayId: { type: String, default: '' },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    firstSeenAt: { type: Date, default: Date.now },
    lastSeenAt: { type: Date, default: Date.now },
    model: { type: String, default: '' },
    appVersion: { type: String, default: '' },
    // P5 A3 — relay consent: is device ko doosre apne device se
    // command mil sakta hai ya nahi. Default band; user khud on kare.
    relayEnabled: { type: Boolean, default: false },
    // P8 D18 Lost Phone consent (default OFF, wajah screen app mein).
    lostEnabled: { type: Boolean, default: false },
    // DEVICE SESSION (2026-12-31): PWA linked device nishaniyan.
    platform: { type: String, default: '' },
    userAgent: { type: String, default: '' },
    screen: { type: String, default: '' },
    linkedVia: { type: String, default: '' },
    sessionFamilyId: { type: String, default: '', index: true },
    lastLoginAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null }
});

module.exports = mongoose.models.Device || mongoose.model('Device', DeviceSchema);

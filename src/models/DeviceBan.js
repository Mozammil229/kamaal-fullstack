const mongoose = require('mongoose');

/**
 * DEVICE BAN (2026-12-26) — PWA/browser device fingerprint registry.
 *
 * Alag model hai, maujooda Device.js (Android Kamal ID: single userId
 * binding + relay/lost consent) ko chheda nahi gaya — us ki semantics
 * mukhtalif hain. Yahan aik device se kai usernames aa sakte hain
 * (account badal badal kar abuse), is liye usernames array hai.
 *
 * deviceHash client-computed fingerprint hash hai (unique key).
 * deviceToken client ka persistent token hai (admin list mein kabhi
 * wapas nahi bheja jata). Summary fields (screen/cores/ram/timezone/
 * platform) sirf admin pehchan ke liye hain, auth ka hissa nahi.
 */
const DeviceBanSchema = new mongoose.Schema({
    deviceHash: { type: String, unique: true, required: true, index: true },
    deviceToken: { type: String, default: '' },
    usernames: { type: [String], default: [] },
    firstSeen: { type: Date, default: Date.now },
    lastSeen: { type: Date, default: Date.now, index: true },
    banned: { type: Boolean, default: false, index: true },
    banReason: { type: String, default: '' },
    bannedAt: { type: Date, default: null },
    screen: { type: String, default: '' },
    cores: { type: Number, default: null },
    ram: { type: String, default: '' },
    timezone: { type: String, default: '' },
    platform: { type: String, default: '' }
});

module.exports = mongoose.models.DeviceBan || mongoose.model('DeviceBan', DeviceBanSchema);

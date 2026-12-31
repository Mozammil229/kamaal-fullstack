'use strict';
// DEVICE PEHCHAN + AUTOMATIC LOGIN (2026-12-31): login par device
// server par user se link hoti hai, refresh family usi device se
// juri hoti hai. Device ID akeli login ka saboot NAHI — sirf
// refresh token ke saath mel khaye to session aage barhta hai.
// Shak wali tabdeeli (device gayab/badla, mel na khaye) par caller
// session rok kar dobara login mangta hai. Raw device ID store
// nahi hoti, sirf SHA-256 hash.
const crypto = require('crypto');
const Device = require('../models/Device');

function hashDeviceId(deviceId) {
    const raw = String(deviceId || '').trim();
    if (!raw || raw.length > 128) return '';
    return crypto.createHash('sha256').update(raw).digest('hex');
}

function clean(v, max) { return String(v == null ? '' : v).slice(0, max); }

// Request se device pehchan: body.deviceId ya X-Kamaal-Device-Id header.
function deviceFromRequest(req) {
    const body = (req && req.body) || {};
    const header = req && req.headers ? req.headers['x-kamaal-device-id'] : '';
    const rawId = clean(body.deviceId || header || '', 128).trim();
    const info = (body.deviceInfo && typeof body.deviceInfo === 'object') ? body.deviceInfo : {};
    return {
        rawId,
        deviceHash: hashDeviceId(rawId),
        platform: clean(info.platform || body.platform || '', 64),
        userAgent: clean(info.userAgent || (req && req.headers ? req.headers['user-agent'] : '') || '', 200),
        screen: clean(info.screen || '', 32),
    };
}

// Login/refresh par device ko user se link karo. Password/Google
// login asal saboot hai, is liye wahi device doosray account se
// login ho to link naye user par chala jata hai (purana session
// refresh par mel na khane se ruk jayega).
async function linkDevice(user, device, familyId) {
    if (!user || !device || !device.deviceHash) return null;
    const now = new Date();
    const set = {
        userId: user._id,
        lastSeenAt: now,
        lastLoginAt: now,
        revokedAt: null,
        linkedVia: 'pwa',
    };
    if (device.platform) set.platform = device.platform;
    if (device.userAgent) set.userAgent = device.userAgent;
    if (device.screen) set.screen = device.screen;
    if (familyId) set.sessionFamilyId = familyId;
    if (!set.model) set.model = device.platform || 'web';
    // AUDIT F5: malik badle to relay/lost consent purana nahi chalega.
    const existing = await Device.findOne({ deviceHash: device.deviceHash }).select('userId').lean();
    if (existing && existing.userId && String(existing.userId) !== String(user._id)) {
        set.relayEnabled = false;
        set.lostEnabled = false;
    }
    return Device.findOneAndUpdate(
        { deviceHash: device.deviceHash },
        { $set: set, $setOnInsert: { deviceHash: device.deviceHash, firstSeenAt: now } },
        { upsert: true, new: true }
    );
}

// Logout par device unlink: session family saaf, revoked nishan.
async function unlinkDevice(deviceHash, userId) {
    if (!deviceHash) return;
    const filter = { deviceHash };
    if (userId) filter.userId = userId;
    await Device.updateOne(filter, {
        $set: { sessionFamilyId: '', revokedAt: new Date(), lastSeenAt: new Date() },
    });
}

module.exports = { hashDeviceId, deviceFromRequest, linkDevice, unlinkDevice };

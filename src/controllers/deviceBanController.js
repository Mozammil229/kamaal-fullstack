'use strict';

// DEVICE BAN (2026-12-26) — fingerprint record + admin ban/unban.
//
// POST /api/security/fingerprint {deviceHash, deviceToken, screen,
//   cores, ram, timezone, platform} — guest bhi bhej sakta hai; login
//   ho (Bearer ya kamaal_access cookie, dono verified JWT) to username
//   bhi record hota hai. Identity hamesha verified token se, client
//   ke bheje username se kabhi nahi. Ban ho to 403 saada message,
//   warna 200 {success:true}. Banned device ka fingerprint bhi
//   record hota hai (lastSeen/usernames admin ke kaam ke hain).
//
// Admin (requireAdminAuth ke peeche, adminRoutes mein):
//   GET  /api/admin/devices
//   POST /api/admin/devices/:hash/ban   {reason}
//   POST /api/admin/devices/:hash/unban
// deviceToken admin list mein kabhi wapas nahi bheja jata.

const jwt = require('jsonwebtoken');
const env = require('../config/env');
const DeviceBan = require('../models/DeviceBan');
const { connectToDatabase, isDbConnected } = require('../config/db');
const { parseCookies, ACCESS_COOKIE } = require('../utils/pwaCookies');
const { bannedResponse, cleanDeviceHash } = require('../middleware/deviceBan');

function cleanStr(v, max) {
    return String(v == null ? '' : v).slice(0, max).trim();
}

function cleanCores(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 1024) : null;
}

// Login ho to username, warna null. Ghalat/expired token par guest —
// fingerprint kabhi auth ki wajah se fail nahi hota.
function usernameFromReq(req) {
    if (req.user && (req.user.username || req.user.sub)) {
        return String(req.user.username || req.user.sub).trim().toLowerCase();
    }
    const authHeader = String(req.headers['authorization'] || '');
    const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
    const token = bearer || parseCookies(req)[ACCESS_COOKIE] || '';
    if (!token) return null;
    try {
        const decoded = jwt.verify(token, env.JWT_SECRET);
        const username = decoded && (decoded.username || decoded.sub);
        return username ? String(username).trim().toLowerCase() : null;
    } catch (_) {
        return null;
    }
}

async function fingerprint(req, res) {
    const body = req.body || {};
    const deviceHash = cleanDeviceHash(body.deviceHash);
    if (!deviceHash) {
        return res.status(400).json({ success: false, error: 'Device maloomat adhoori hai. Dobara try karein.' });
    }
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Abhi service available nahi hai. Thodi der baad dobara try karein.' });
    }
    try {
        const now = new Date();
        const set = { lastSeen: now };
        const deviceToken = cleanStr(body.deviceToken, 256);
        if (deviceToken) set.deviceToken = deviceToken;
        const screen = cleanStr(body.screen, 64);
        if (screen) set.screen = screen;
        const cores = cleanCores(body.cores);
        if (cores !== null) set.cores = cores;
        const ram = cleanStr(body.ram, 32);
        if (ram) set.ram = ram;
        const timezone = cleanStr(body.timezone, 64);
        if (timezone) set.timezone = timezone;
        const platform = cleanStr(body.platform, 128);
        if (platform) set.platform = platform;

        const update = { $set: set, $setOnInsert: { deviceHash, firstSeen: now } };
        const username = usernameFromReq(req);
        if (username) update.$addToSet = { usernames: username };

        const row = await DeviceBan.findOneAndUpdate(
            { deviceHash }, update, { upsert: true, new: true }
        ).lean();
        if (row && row.banned) return bannedResponse(res);
        return res.json({ success: true });
    } catch (e) {
        console.warn('Fingerprint record failed:', e.message);
        return res.status(503).json({ success: false, error: 'Abhi service available nahi hai. Thodi der baad dobara try karein.' });
    }
}

function toAdminDevice(row) {
    return {
        deviceHash: row.deviceHash,
        deviceHashShort: String(row.deviceHash).slice(0, 12),
        usernames: row.usernames || [],
        firstSeen: row.firstSeen,
        lastSeen: row.lastSeen,
        banned: !!row.banned,
        banReason: row.banReason || '',
        bannedAt: row.bannedAt || null,
        screen: row.screen || '',
        cores: row.cores == null ? null : row.cores,
        ram: row.ram || '',
        timezone: row.timezone || '',
        platform: row.platform || ''
    };
}

async function listDevices(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    try {
        const rows = await DeviceBan.find({}).sort({ lastSeen: -1 }).limit(200).lean();
        return res.json({ success: true, devices: rows.map(toAdminDevice) });
    } catch (e) {
        console.warn('Admin device list failed:', e.message);
        return res.status(500).json({ success: false, error: 'Device list load nahi hui.' });
    }
}

async function banDevice(req, res) {
    const deviceHash = cleanDeviceHash(req.params.hash);
    if (!deviceHash) {
        return res.status(400).json({ success: false, error: 'Device hash lazmi hai.' });
    }
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    try {
        const now = new Date();
        // Upsert: admin kisi aise hash ko bhi ban kar sakta hai jo abhi
        // fingerprint se record nahi hua (masalan support par mila hash).
        const row = await DeviceBan.findOneAndUpdate(
            { deviceHash },
            {
                $set: {
                    banned: true,
                    banReason: cleanStr((req.body || {}).reason, 300),
                    bannedAt: now
                },
                $setOnInsert: { deviceHash, firstSeen: now, lastSeen: now }
            },
            { upsert: true, new: true }
        ).lean();
        return res.json({ success: true, device: toAdminDevice(row) });
    } catch (e) {
        console.warn('Admin device ban failed:', e.message);
        return res.status(500).json({ success: false, error: 'Device ban nahi hua.' });
    }
}

async function unbanDevice(req, res) {
    const deviceHash = cleanDeviceHash(req.params.hash);
    if (!deviceHash) {
        return res.status(400).json({ success: false, error: 'Device hash lazmi hai.' });
    }
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    try {
        const row = await DeviceBan.findOneAndUpdate(
            { deviceHash },
            { $set: { banned: false, banReason: '', bannedAt: null } },
            { new: true }
        ).lean();
        if (!row) {
            return res.status(404).json({ success: false, error: 'Ye device record mein nahi mila.' });
        }
        return res.json({ success: true, device: toAdminDevice(row) });
    } catch (e) {
        console.warn('Admin device unban failed:', e.message);
        return res.status(500).json({ success: false, error: 'Device unban nahi hua.' });
    }
}

module.exports = { fingerprint, listDevices, banDevice, unbanDevice };

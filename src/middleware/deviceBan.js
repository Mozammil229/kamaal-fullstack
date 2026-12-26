'use strict';

// DEVICE BAN (2026-12-26) — X-Kamaal-Device header check.
//
// Header ki value deviceHash hai (wahi jo POST /api/security/fingerprint
// mein record hota hai). Usool:
//   - Header na ho (purana app / purana user) -> guzarne do, tang nahi.
//   - Sirf ban list wala device rukta hai, saada message ke saath —
//     raw error / route / wajah user ko kabhi nahi dikhti.
//   - DB down ya lookup fail ho to fail-OPEN (auth.js ke banned-user
//     check jaisa): asal handler DB ke baghair khud 503 dega, aur
//     aik transient blip saaray users ko lock nahi karega.

const DeviceBan = require('../models/DeviceBan');
const { connectToDatabase, isDbConnected } = require('../config/db');

const DEVICE_BAN_MESSAGE = 'Ye device block hai. Support se rabta karein.';
const DEVICE_HEADER = 'x-kamaal-device';

function cleanDeviceHash(value) {
    return String(value == null ? '' : value).trim().slice(0, 128);
}

function bannedResponse(res) {
    return res.status(403).json({
        success: false,
        banned: true,
        message: DEVICE_BAN_MESSAGE,
        error: DEVICE_BAN_MESSAGE
    });
}

async function checkDeviceBan(req, res, next) {
    const deviceHash = cleanDeviceHash(req.headers[DEVICE_HEADER]);
    if (!deviceHash) return next();
    try {
        if (!isDbConnected()) await connectToDatabase();
        if (!isDbConnected()) return next(); // DB offline: handler khud jawab dega.
        const row = await DeviceBan.findOne({ deviceHash }).select('banned').lean();
        if (row && row.banned) return bannedResponse(res);
    } catch (e) {
        console.warn('Device ban check failed (failing open):', e.message);
    }
    return next();
}

module.exports = { checkDeviceBan, bannedResponse, cleanDeviceHash, DEVICE_BAN_MESSAGE };

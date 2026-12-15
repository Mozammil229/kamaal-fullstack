const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { connectToDatabase, isDbConnected } = require('../config/db');
const Device = require('../models/Device');
const RelayCommand = require('../models/RelayCommand');
const LostPhoneCommand = require('../models/LostPhoneCommand');
const User = require('../models/User');

/**
 * PHASE B — Kamal ID device endpoints (blueprint §4, §7).
 *
 * POST /api/device/register {deviceHash, displayId, model, appVersion}
 *   Auth: none on first register (a fresh install has no token yet); when a
 *   valid Bearer JWT IS present, the device binds to the user from the
 *   VERIFIED token — never to a client-supplied username (BYOK lesson).
 *   Idempotent upsert on deviceHash; always safe to retry.
 *
 * POST /api/device/resolve {deviceHash} -> {bound, displayId, username?}
 *   Reinstall-restore lookup. Read-only-ish: it returns whether the device
 *   is bound and to which username, but issues NO tokens. The full restore
 *   (short-lived restore token + password confirm) arrives in Phase C.
 *   Brute-forcing deviceHash is infeasible (64-hex SHA-256), and only the
 *   device owner knows their own hash, so returning the username is safe.
 */

function cleanStr(v, max) {
    return String(v == null ? '' : v).slice(0, max);
}

async function registerDevice(req, res) {
    await connectToDatabase();
    const body = req.body || {};
    const deviceHash = cleanStr(body.deviceHash, 128).trim();
    if (!deviceHash) {
        return res.status(400).json({ success: false, error: 'deviceHash is required.' });
    }
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline. Device registration requires database connection.' });
    }

    // Optional auth: bind to the JWT identity when the caller is logged in.
    let userId = null;
    const authHeader = req.headers['authorization'] || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token) {
        try {
            const decoded = jwt.verify(token, env.JWT_SECRET);
            const username = decoded && (decoded.username || decoded.sub);
            if (username) {
                const user = await User.findOne({ username: String(username).trim() });
                if (user) userId = user._id;
            }
        } catch (_) {
            // Invalid/expired token: register the device unbound. No error —
            // the local Kamal ID remains authoritative on the device.
        }
    }

    try {
        const now = new Date();
        // STAGE B FIX (2026-12-05) — rebind hijack: the upsert used to
        // overwrite userId with ANY authenticated caller's id, so user B
        // who learned user A's deviceHash could steal the binding (and
        // A's /my/devices + resolve-restore would point at B). A device
        // already bound to a DIFFERENT user keeps its binding: the
        // caller only refreshes lastSeenAt. Binding happens only when
        // the device is unbound or already bound to the caller. (The
        // app's hardware lock already forbids a second account on one
        // device, so no legit flow rebinds across users here.)
        const existing = await Device.findOne({ deviceHash }).select('userId displayId').lean();
        const boundToOther = !!(existing && existing.userId
            && (!userId || String(existing.userId) !== String(userId)));
        const update = { lastSeenAt: now };
        if (!boundToOther) {
            update.displayId = cleanStr(body.displayId, 32);
            update.model = cleanStr(body.model, 128);
            update.appVersion = cleanStr(body.appVersion, 32);
            if (userId) update.userId = userId;
        }
        const device = await Device.findOneAndUpdate(
            { deviceHash },
            { $set: update, $setOnInsert: { deviceHash, firstSeenAt: now } },
            { upsert: true, new: true }
        );
        return res.json({ success: true, displayId: device.displayId, bound: !!device.userId });
    } catch (e) {
        return res.status(500).json({ success: false, error: 'Device registration failed.' });
    }
}

async function resolveDevice(req, res) {
    await connectToDatabase();
    const deviceHash = cleanStr((req.body || {}).deviceHash, 128).trim();
    if (!deviceHash) {
        return res.status(400).json({ success: false, error: 'deviceHash is required.' });
    }
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline. Device lookup requires database connection.' });
    }

    try {
        const device = await Device.findOne({ deviceHash });
        if (device && device.userId) {
            const user = await User.findById(device.userId);
            if (user && user.status === 'active') {
                return res.json({
                    success: true,
                    bound: true,
                    displayId: device.displayId || user.displayKamalId || '',
                    username: user.username
                });
            }
        }
        // Legacy fallback: pre-Phase-B per-user deviceId binding.
        const legacy = await User.findOne({ deviceId: deviceHash, status: 'active' });
        if (legacy) {
            return res.json({
                success: true,
                bound: true,
                displayId: legacy.displayKamalId || '',
                username: legacy.username
            });
        }
        return res.json({ success: true, bound: false, displayId: '', username: null });
    } catch (e) {
        return res.status(500).json({ success: false, error: 'Device lookup failed.' });
    }
}

// ---- P5 A3 phone-to-phone relay (2026-12-15) ----
// Sirf apne account ke bound devices; target ka relay consent lazmi.
// Identity hamesha verified JWT se (req.user), client username kabhi nahi.

async function currentUser(req) {
    const username = req.user && (req.user.username || req.user.sub);
    if (!username) return null;
    return User.findOne({ username: String(username).trim(), status: 'active' });
}

async function ownDevice(user, deviceHash) {
    if (!user || !deviceHash) return null;
    return Device.findOne({ deviceHash, userId: user._id });
}

/** POST /api/device/relay/consent {deviceHash, enabled} — apna consent on/off. */
async function relayConsent(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ success: false, error: 'Login required.' });
    const deviceHash = cleanStr((req.body || {}).deviceHash, 128).trim();
    const device = await ownDevice(user, deviceHash);
    if (!device) return res.status(404).json({ success: false, error: 'Ye device aap ke account se bound nahi hai.' });
    device.relayEnabled = !!(req.body || {}).enabled;
    device.lastSeenAt = new Date();
    await device.save();
    return res.json({ success: true, relayEnabled: device.relayEnabled });
}

/** GET /api/device/relay/devices — apne bound devices ki list. */
async function relayDevices(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ success: false, error: 'Login required.' });
    const devices = await Device.find({ userId: user._id })
        .select('deviceHash displayId model relayEnabled lastSeenAt').lean();
    return res.json({ success: true, devices });
}

/** POST /api/device/relay/send {fromDeviceHash, toDeviceHash, command} */
async function relaySend(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ success: false, error: 'Login required.' });
    const body = req.body || {};
    const fromHash = cleanStr(body.fromDeviceHash, 128).trim();
    const toHash = cleanStr(body.toDeviceHash, 128).trim();
    const command = cleanStr(body.command, 500).trim();
    if (!fromHash || !toHash || !command) {
        return res.status(400).json({ success: false, error: 'fromDeviceHash, toDeviceHash aur command lazmi hain.' });
    }
    if (fromHash === toHash) {
        return res.status(400).json({ success: false, error: 'Apne hi device ko relay nahi hota.' });
    }
    const from = await ownDevice(user, fromHash);
    const to = await ownDevice(user, toHash);
    if (!from || !to) {
        return res.status(404).json({ success: false, error: 'Dono devices aap ke account se bound hone chahiye.' });
    }
    if (!to.relayEnabled) {
        return res.status(403).json({ success: false, error: 'Doosre phone par relay band hai — wahan setting se on karein.' });
    }
    const cmd = await RelayCommand.create({
        userId: user._id, fromDeviceHash: fromHash, toDeviceHash: toHash, command,
    });
    return res.json({ success: true, id: String(cmd._id), status: cmd.status });
}

/** GET /api/device/relay/poll?deviceHash= — apne liye pending commands. */
async function relayPoll(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ success: false, error: 'Login required.' });
    const deviceHash = cleanStr(req.query.deviceHash, 128).trim();
    const device = await ownDevice(user, deviceHash);
    if (!device) return res.status(404).json({ success: false, error: 'Ye device aap ke account se bound nahi hai.' });
    if (!device.relayEnabled) return res.json({ success: true, commands: [], relayEnabled: false });
    const commands = await RelayCommand.find({
        userId: user._id, toDeviceHash: deviceHash, status: 'pending',
    }).sort({ createdAt: 1 }).limit(10).lean();
    return res.json({
        success: true, relayEnabled: true,
        commands: commands.map((c) => ({ id: String(c._id), command: c.command, createdAt: c.createdAt })),
    });
}

/** POST /api/device/relay/ack {id, status: done|refused, result} */
async function relayAck(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ success: false, error: 'Login required.' });
    const body = req.body || {};
    const status = body.status === 'refused' ? 'refused' : 'done';
    const cmd = await RelayCommand.findOneAndUpdate(
        { _id: cleanStr(body.id, 64).trim(), userId: user._id, status: 'pending' },
        { $set: { status, result: cleanStr(body.result, 500) } },
        { new: true },
    ).catch(() => null);
    if (!cmd) return res.status(404).json({ success: false, error: 'Command nahi mila.' });
    return res.json({ success: true, status: cmd.status });
}

/** P8 D18/D19 — Lost Phone + Baby Monitor commands (deploy owed).
 *  Sirf apne bound device ko, sirf jab wahan lostEnabled ON ho.
 *  FCM jagana Firebase setup ke baad; abhi poll-based hai. */
async function lostConsent(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ success: false, error: 'Login required.' });
    const body = req.body || {};
    const device = await ownDevice(user, cleanStr(body.deviceHash, 128).trim());
    if (!device) return res.status(404).json({ success: false, error: 'Ye device aap ke account se bound nahi hai.' });
    device.lostEnabled = body.enabled === true;
    await device.save();
    return res.json({ success: true, lostEnabled: device.lostEnabled });
}

async function lostSend(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ success: false, error: 'Login required.' });
    const body = req.body || {};
    const kind = cleanStr(body.kind, 32).trim();
    if (!['ring', 'location', 'baby_start', 'baby_stop'].includes(kind)) {
        return res.status(400).json({ success: false, error: 'kind ring/location/baby_start/baby_stop mein se ho.' });
    }
    const to = await ownDevice(user, cleanStr(body.toDeviceHash, 128).trim());
    if (!to) return res.status(404).json({ success: false, error: 'Ye device aap ke account se bound nahi hai.' });
    if (!to.lostEnabled) {
        return res.status(403).json({ success: false, error: 'Us phone par Lost Phone band hai — wahan setting se on karein.' });
    }
    const cmd = await LostPhoneCommand.create({
        userId: user._id, toDeviceHash: to.deviceHash, kind,
    });
    return res.json({ success: true, id: String(cmd._id), kind,
        note: 'Command queue mein hai. FCM jagana Firebase setup ke baad hoga.' });
}

async function lostPoll(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ success: false, error: 'Login required.' });
    const deviceHash = cleanStr(req.query.deviceHash, 128).trim();
    const device = await ownDevice(user, deviceHash);
    if (!device) return res.status(404).json({ success: false, error: 'Ye device aap ke account se bound nahi hai.' });
    if (!device.lostEnabled) return res.json({ success: true, commands: [], lostEnabled: false });
    const commands = await LostPhoneCommand.find({
        userId: user._id, toDeviceHash: deviceHash, status: 'pending',
    }).sort({ createdAt: 1 }).limit(10).lean();
    return res.json({ success: true, lostEnabled: true,
        commands: commands.map((c) => ({ id: String(c._id), kind: c.kind, createdAt: c.createdAt })) });
}

async function lostAck(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) return res.status(503).json({ success: false, error: 'Database offline.' });
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ success: false, error: 'Login required.' });
    const body = req.body || {};
    const status = body.status === 'refused' ? 'refused' : 'done';
    const cmd = await LostPhoneCommand.findOneAndUpdate(
        { _id: cleanStr(body.id, 64).trim(), userId: user._id, status: 'pending' },
        { $set: { status, result: cleanStr(body.result, 500) } },
        { new: true },
    ).catch(() => null);
    if (!cmd) return res.status(404).json({ success: false, error: 'Command nahi mila.' });
    return res.json({ success: true, status: cmd.status });
}

module.exports = {
    registerDevice, resolveDevice,
    relayConsent, relayDevices, relaySend, relayPoll, relayAck,
    lostConsent, lostSend, lostPoll, lostAck,
};

const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Device = require('../models/Device');
const { serverError } = require('../utils/serverError');
const { connectToDatabase, isDbConnected } = require('../config/db');
const { toSafeUser } = require('./authController');

// PROFILE ARCHITECTURE (2026-12-02) — user-facing profile endpoints.
// Same rules as every money/account endpoint in this backend:
//  - identity ALWAYS from the verified JWT (req.user.username),
//  - own-data scoping on every query (another user's rows never leak),
//  - allowlisted response fields only,
//  - fail closed (503) when the DB is offline.

// PATCH /api/me/profile — edit display name and/or email.
// Username is the account key everywhere (ledger, holds, devices) and
// is deliberately NOT editable here. Password change is a separate
// flow and is not bundled into this endpoint.
async function updateMyProfile(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Authentication required.' });

    const body = req.body || {};
    const hasName = body.name !== undefined;
    const hasEmail = body.email !== undefined;
    if (!hasName && !hasEmail) {
        return res.status(400).json({ success: false, error: 'Nothing to update. Provide name and/or email.' });
    }

    const update = {};
    if (hasName) {
        if (typeof body.name !== 'string') {
            return res.status(400).json({ success: false, error: 'Name must be a string.' });
        }
        const name = body.name.trim();
        if (name.length > 80) {
            return res.status(400).json({ success: false, error: 'Name must be 80 characters or fewer.' });
        }
        update.name = name;
    }
    if (hasEmail) {
        if (typeof body.email !== 'string') {
            return res.status(400).json({ success: false, error: 'Email must be a string.' });
        }
        const email = body.email.trim().toLowerCase();
        if (email !== '' && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
            return res.status(400).json({ success: false, error: 'Please provide a valid email address.' });
        }
        update.email = email;
    }

    try {
        const user = await User.findOne({ username });
        if (!user) return res.status(404).json({ success: false, error: 'User not found.' });
        if (user.status === 'banned') return res.status(403).json({ success: false, error: 'Account banned.' });

        if (update.email) {
            // Email uniqueness (case-insensitive, own row excluded). The
            // partial unique index is the backstop — E11000 maps to 409.
            const escaped = update.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const clash = await User.findOne({
                email: { $regex: `^${escaped}$`, $options: 'i' },
                username: { $ne: username }
            });
            if (clash) {
                return res.status(409).json({ success: false, error: 'That email is already used by another account.' });
            }
        }

        let updated;
        try {
            updated = await User.findOneAndUpdate(
                { username },
                { $set: update },
                { new: true }
            );
        } catch (updateErr) {
            if (updateErr && updateErr.code === 11000) {
                return res.status(409).json({ success: false, error: 'That email is already used by another account.' });
            }
            throw updateErr;
        }
        if (!updated) return res.status(404).json({ success: false, error: 'User not found.' });
        return res.json({ success: true, user: toSafeUser(updated) });
    } catch (e) {
        return serverError(res, e);
    }
}

// PATCH /api/web/me/settings { autoDownload: boolean } — auto-download
// setting server-side save (2026-12-29). Route web namespace mein hai
// (frontend contract), lekin identity APP user hai (Bearer JWT ya
// PWA access cookie; cookie mode mein global CSRF guard lagta hai,
// Bearer mode skip karta hai — maujooda rules). WebUser is se alag hai.
async function updateMySettings(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Authentication required.' });

    const body = req.body || {};
    if (typeof body.autoDownload !== 'boolean') {
        return res.status(400).json({ success: false, error: 'autoDownload must be true or false.' });
    }
    try {
        const existing = await User.findOne({ username });
        if (!existing) return res.status(404).json({ success: false, error: 'User not found.' });
        if (existing.status === 'banned') {
            return res.status(403).json({ success: false, error: 'Account banned.' });
        }
        const updated = await User.findOneAndUpdate(
            { username },
            { $set: { autoDownload: body.autoDownload } },
            { new: true }
        );
        if (!updated) return res.status(404).json({ success: false, error: 'User not found.' });
        const user = toSafeUser(updated);
        if (user) delete user.token;
        return res.json({
            success: true,
            autoDownload: updated.autoDownload === true,
            settings: { autoDownload: updated.autoDownload === true },
            user
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// GET /api/my/transactions — the caller's own credit ledger rows.
// Safe fields only: no adminUser internals, no other user's rows.
async function getMyTransactions(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Authentication required.' });

    const rawLimit = Number(req.query.limit);
    const rawOffset = Number(req.query.offset);
    const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 20;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;

    try {
        const [rows, total] = await Promise.all([
            Transaction.find({ username }).sort({ createdAt: -1 }).skip(offset).limit(limit),
            Transaction.countDocuments({ username })
        ]);
        return res.json({
            success: true,
            total,
            limit,
            offset,
            transactions: rows.map((t) => ({
                id: t._id ? t._id.toString() : undefined,
                type: t.type,
                creditsChange: t.creditsChange,
                newBalance: t.newBalance,
                plan: t.plan || '',
                description: t.description || '',
                createdAt: t.createdAt
            }))
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// GET /api/my/devices — devices bound to the caller's account.
// deviceHash is never returned (it is the resolve-lookup key); the
// masked displayId is the support-safe identifier.
async function getMyDevices(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Authentication required.' });

    try {
        const user = await User.findOne({ username });
        if (!user) return res.status(404).json({ success: false, error: 'User not found.' });
        const rows = await Device.find({ userId: user._id }).sort({ lastSeenAt: -1 }).limit(50);
        return res.json({
            success: true,
            devices: rows.map((d) => ({
                displayId: d.displayId || '',
                model: d.model || '',
                appVersion: d.appVersion || '',
                firstSeenAt: d.firstSeenAt,
                lastSeenAt: d.lastSeenAt
            }))
        });
    } catch (e) {
        return serverError(res, e);
    }
}

module.exports = { updateMyProfile, updateMySettings, getMyTransactions, getMyDevices };

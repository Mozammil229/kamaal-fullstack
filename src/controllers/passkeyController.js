'use strict';
// PASSKEY (2026-12-10) — face/fingerprint login (WebAuthn).
// Register needs an existing password session; login needs only the
// phone's biometric prompt. Success issues the SAME PWA cookie session
// as password login, so the app opens straight on home.
const crypto = require('crypto');
const { serverError } = require('../utils/serverError');
const { connectToDatabase, isDbConnected } = require('../config/db');
const User = require('../models/User');
const { PasskeyCredential, PasskeyChallenge } = require('../models/PasskeyCredential');
const passkey = require('../services/passkeyService');
const pwaAuthController = require('./pwaAuthController');
const authController = require('./authController');

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const GENERIC = 'Passkey login failed. Please use your password.';

async function mintChallenge(purpose, user) {
    const challenge = passkey.b64url(crypto.randomBytes(32));
    await PasskeyChallenge.create({
        challengeHash: crypto.createHash('sha256').update(challenge).digest('hex'),
        purpose,
        userId: user ? user._id : null,
        username: user ? user.username : '',
        expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS)
    });
    return challenge;
}

// Consume = atomic delete, so a challenge can never be replayed.
async function consumeChallenge(challenge, purpose) {
    if (!challenge || typeof challenge !== 'string') return null;
    const hash = crypto.createHash('sha256').update(challenge).digest('hex');
    const row = await PasskeyChallenge.findOneAndDelete({ challengeHash: hash, purpose });
    if (!row || row.expiresAt.getTime() <= Date.now()) return null;
    return row;
}

function challengeFromClientData(clientDataJSONB64) {
    try {
        const data = JSON.parse(passkey.fromB64url(clientDataJSONB64).toString('utf8'));
        return typeof data.challenge === 'string' ? data.challenge : null;
    } catch (_) { return null; }
}

async function ready(res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
        return false;
    }
    return true;
}

// POST /api/pwa/auth/passkey/register/options (auth)
async function registerOptions(req, res) {
    if (!(await ready(res))) return;
    const rpId = passkey.rpIdFromOrigin(req.headers.origin);
    if (!rpId) return res.status(400).json({ success: false, error: 'Passkey is not available on this site.' });
    try {
        const user = await User.findOne({ username: req.user.username });
        if (!user) return res.status(401).json({ success: false, error: 'Invalid or expired session.' });
        const existing = await PasskeyCredential.find({ userId: user._id }).select('credentialId transports').lean();
        const challenge = await mintChallenge('register', user);
        return res.json({
            success: true,
            options: {
                challenge,
                rp: { id: rpId, name: 'Kamaal Patcher' },
                user: {
                    id: passkey.b64url(Buffer.from(String(user._id))),
                    name: user.username,
                    displayName: user.name || user.username
                },
                pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
                authenticatorSelection: {
                    authenticatorAttachment: 'platform',
                    residentKey: 'preferred',
                    userVerification: 'required'
                },
                attestation: 'none',
                timeout: 60000,
                excludeCredentials: existing.map((c) => ({
                    type: 'public-key', id: c.credentialId, transports: c.transports || []
                }))
            }
        });
    } catch (e) { return serverError(res, e); }
}

// POST /api/pwa/auth/passkey/register/verify (auth)
async function registerVerify(req, res) {
    if (!(await ready(res))) return;
    const rpId = passkey.rpIdFromOrigin(req.headers.origin);
    if (!rpId) return res.status(400).json({ success: false, error: 'Passkey is not available on this site.' });
    try {
        const user = await User.findOne({ username: req.user.username });
        if (!user) return res.status(401).json({ success: false, error: 'Invalid or expired session.' });
        const response = req.body?.response || {};
        const challenge = challengeFromClientData(response.clientDataJSON);
        const row = await consumeChallenge(challenge, 'register');
        if (!row || String(row.userId) !== String(user._id)) {
            return res.status(400).json({ success: false, error: 'Passkey challenge expired. Please try again.' });
        }
        let verified;
        try {
            verified = passkey.verifyRegistration({
                attestationObject: passkey.fromB64url(response.attestationObject),
                clientDataJSON: passkey.fromB64url(response.clientDataJSON),
                challenge,
                rpId
            });
        } catch (e) {
            return res.status(400).json({ success: false, error: `Passkey could not be verified. ${e.message}` });
        }
        if (req.body?.id && req.body.id !== verified.credentialId) {
            return res.status(400).json({ success: false, error: 'Passkey credential mismatch.' });
        }
        const clash = await PasskeyCredential.findOne({ credentialId: verified.credentialId }).lean();
        if (clash && String(clash.userId) !== String(user._id)) {
            return res.status(409).json({ success: false, error: 'This passkey belongs to another account.' });
        }
        const transports = Array.isArray(response.transports)
            ? response.transports.filter((t) => typeof t === 'string').slice(0, 8)
            : (Array.isArray(req.body?.transports) ? req.body.transports.filter((t) => typeof t === 'string').slice(0, 8) : []);
        await PasskeyCredential.findOneAndUpdate(
            { credentialId: verified.credentialId },
            {
                $set: {
                    userId: user._id, username: user.username,
                    publicKeyJwk: verified.publicKeyJwk, alg: verified.alg,
                    counter: verified.counter, transports,
                    deviceLabel: String(req.body?.deviceLabel || '').slice(0, 60)
                },
                $setOnInsert: { createdAt: new Date() }
            },
            { upsert: true, new: true }
        );
        return res.json({ success: true, message: 'Face / fingerprint login is on for this phone.' });
    } catch (e) { return serverError(res, e); }
}

// POST /api/pwa/auth/passkey/login/options (public; username optional)
async function loginOptions(req, res) {
    if (!(await ready(res))) return;
    const rpId = passkey.rpIdFromOrigin(req.headers.origin);
    if (!rpId) return res.status(400).json({ success: false, error: 'Passkey is not available on this site.' });
    try {
        let allowCredentials = [];
        const raw = String(req.body?.username || '').trim();
        if (raw) {
            const identifier = authController.normalizeLoginIdentifier(raw);
            const user = await User.findOne({
                $or: [{ username: identifier }, { email: identifier }, { phone: identifier }]
            }).select('_id').lean();
            if (user) {
                const creds = await PasskeyCredential.find({ userId: user._id })
                    .select('credentialId transports').lean();
                allowCredentials = creds.map((c) => ({
                    type: 'public-key', id: c.credentialId, transports: c.transports || []
                }));
            }
            // Unknown user: same response shape, empty list (no enumeration).
        }
        const challenge = await mintChallenge('login', null);
        return res.json({
            success: true,
            options: { challenge, rpId, timeout: 60000, userVerification: 'required', allowCredentials }
        });
    } catch (e) { return serverError(res, e); }
}

// POST /api/pwa/auth/passkey/login/verify (public) — success = cookie
// session, exactly like password login. App opens straight on home.
async function loginVerify(req, res) {
    if (!(await ready(res))) return;
    const rpId = passkey.rpIdFromOrigin(req.headers.origin);
    if (!rpId) return res.status(400).json({ success: false, error: GENERIC });
    try {
        const credentialId = String(req.body?.id || '');
        const response = req.body?.response || {};
        if (!credentialId || !response.clientDataJSON || !response.authenticatorData || !response.signature) {
            return res.status(400).json({ success: false, error: GENERIC });
        }
        const challenge = challengeFromClientData(response.clientDataJSON);
        const row = await consumeChallenge(challenge, 'login');
        if (!row) return res.status(400).json({ success: false, error: GENERIC });

        const cred = await PasskeyCredential.findOne({ credentialId });
        if (!cred) return res.status(401).json({ success: false, error: GENERIC });
        let verified;
        try {
            verified = passkey.verifyAssertion({
                authenticatorData: passkey.fromB64url(response.authenticatorData),
                clientDataJSON: passkey.fromB64url(response.clientDataJSON),
                signature: passkey.fromB64url(response.signature),
                challenge,
                rpId,
                publicKeyJwk: cred.publicKeyJwk,
                alg: cred.alg,
                storedCounter: cred.counter
            });
        } catch (_) {
            return res.status(401).json({ success: false, error: GENERIC });
        }
        const user = await User.findById(cred.userId);
        if (!user || user.status === 'banned') {
            return res.status(401).json({ success: false, error: GENERIC });
        }
        cred.counter = verified.counter;
        cred.lastUsedAt = new Date();
        await cred.save();
        await User.updateOne({ _id: user._id }, { $set: { lastActiveAt: new Date() } });
        await pwaAuthController.issueSessionForUser(res, req, user);
        const safe = authController.toSafeUser(user);
        if (safe) delete safe.token;
        return res.json({ success: true, user: safe });
    } catch (e) { return serverError(res, e); }
}

// GET /api/pwa/auth/passkey/list (auth)
async function list(req, res) {
    if (!(await ready(res))) return;
    try {
        const user = await User.findOne({ username: req.user.username }).select('_id').lean();
        if (!user) return res.status(401).json({ success: false, error: 'Invalid or expired session.' });
        const creds = await PasskeyCredential.find({ userId: user._id })
            .select('credentialId deviceLabel createdAt lastUsedAt').lean();
        return res.json({
            success: true,
            passkeys: creds.map((c) => ({
                id: c.credentialId, deviceLabel: c.deviceLabel || '',
                createdAt: c.createdAt, lastUsedAt: c.lastUsedAt
            }))
        });
    } catch (e) { return serverError(res, e); }
}

// DELETE /api/pwa/auth/passkey/:id (auth)
async function remove(req, res) {
    if (!(await ready(res))) return;
    try {
        const user = await User.findOne({ username: req.user.username }).select('_id').lean();
        if (!user) return res.status(401).json({ success: false, error: 'Invalid or expired session.' });
        await PasskeyCredential.deleteOne({ credentialId: String(req.params.id || ''), userId: user._id });
        return res.json({ success: true, message: 'Passkey removed.' });
    } catch (e) { return serverError(res, e); }
}

module.exports = { registerOptions, registerVerify, loginOptions, loginVerify, list, remove };

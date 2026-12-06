const crypto = require('crypto');
const { serverError } = require('../utils/serverError');
const ProviderApiKey = require('../models/ProviderApiKey');
const KamaalApiKey = require('../models/KamaalApiKey');
const AdminAudit = require('../models/AdminAudit');
const apikeyCrypto = require('../services/apikeyCrypto');
const pool = require('../services/providerKeyPool');
const { connectToDatabase } = require('../config/db');

// Admin API-key management — Kamaal API track (2026-11-05).
// Namespace /api/admin/apikeys/* (behind requireAdminAuth). The existing
// /api/admin/keys/* endpoints are REDEEM vouchers — untouched.
//
// SECURITY CONTRACT (enforced here, not just in the UI):
//   * A provider key is NEVER returned by any endpoint after creation
//     (only {id,last4} on create). It is stored AES-256-GCM encrypted +
//     SHA-256 hashed (dedup) + last4 (masked display).
//   * A kml_ token is returned in full ONCE, at creation. Only its
//     SHA-256 hash is stored; list endpoints show last4 only.
//   * No endpoint logs a key or token value. Audit rows carry ids/last4.
//   * Provider-key writes require encryption configured (503 otherwise);
//     kml_ issuance needs no enc key (hash-only storage).

const PROVIDERS = ['gemini', 'chatgpt'];
const TIERS = ['basic', 'advance'];

/** Best-effort admin audit (never fails the request). */
async function audit(adminUser, action, audience) {
    try {
        await AdminAudit.create({ adminId: adminUser || 'admin', action, audience: audience || '', count: 0 });
    } catch (_) { /* audit is best-effort */ }
}

function adminName(req) {
    return req.adminUser || 'admin';
}

// GET /api/admin/apikeys/providers
// Per-provider pool status: counts + masked rows. NEVER plaintext keys.
async function getProviders(req, res) {
    await connectToDatabase();
    try {
        const out = [];
        for (const p of PROVIDERS) out.push(await pool.listPoolStatus(p));
        return res.json({ success: true, providers: out });
    } catch (e) {
        return serverError(res, e);
    }
}

// POST /api/admin/apikeys/provider-key  { provider, key, label? }
// Adds one WORKING provider key to the pool. Returns {id,last4} ONLY.
async function addProviderKey(req, res) {
    await connectToDatabase();
    const { provider, key, label } = req.body || {};
    if (!PROVIDERS.includes(provider)) {
        return res.status(400).json({ success: false, error: 'provider must be gemini or chatgpt.' });
    }
    const plain = String(key || '').trim();
    if (plain.length < 10) {
        return res.status(400).json({ success: false, error: 'A working provider key is required (min 10 chars).' });
    }
    // Warm the panel-key cache (no-op when the env key is set).
    await apikeyCrypto.ensurePanelKeyLoaded();
    if (!apikeyCrypto.isConfigured()) {
        return res.status(503).json({
            success: false,
            code: 'APIKEY_ENC_NOT_CONFIGURED',
            error: 'Encryption is not set up yet. Set the encryption key from the "Encryption key" box in the API Keys tab of this admin panel — provider keys are never stored unencrypted.'
        });
    }
    const keyHash = apikeyCrypto.sha256(plain);
    const existing = await ProviderApiKey.findOne({ keyHash }).lean();
    if (existing) {
        return res.status(409).json({ success: false, error: 'This key is already in the pool.' });
    }
    let created;
    try {
        created = await ProviderApiKey.create({
            provider,
            label: String(label || '').slice(0, 80),
            encKey: apikeyCrypto.encryptValue(plain),
            keyHash,
            keyLast4: apikeyCrypto.maskLast4(plain),
            createdBy: adminName(req)
        });
    } catch (e) {
        if (e && e.code === 11000) {
            return res.status(409).json({ success: false, error: 'This key is already in the pool.' });
        }
        return serverError(res, e);
    }
    pool.refresh(provider);
    await audit(adminName(req), 'apikey.provider_key.create', `${provider}:${created.keyLast4}`);
    return res.json({ success: true, id: String(created._id), provider, last4: created.keyLast4 });
}

// POST /api/admin/apikeys/provider-key/revoke  { id }
// Soft-revoke: row kept for audit, never served by the pool again.
async function revokeProviderKey(req, res) {
    await connectToDatabase();
    const { id } = req.body || {};
    if (!id) return res.status(400).json({ success: false, error: 'id required.' });
    const row = await ProviderApiKey.findByIdAndUpdate(
        id,
        { $set: { status: 'revoked', revokedAt: new Date() } },
        { new: true }
    ).lean();
    if (!row) return res.status(404).json({ success: false, error: 'Provider key not found.' });
    pool.refresh(row.provider);
    await audit(adminName(req), 'apikey.provider_key.revoke', `${row.provider}:${row.keyLast4}`);
    return res.json({ success: true, id: String(row._id), provider: row.provider, last4: row.keyLast4, status: 'revoked' });
}

// ---- ZD-BE-01 (2026-12-06): hash-only token storage ------------------
// Rows issued before this fix stored the RAW token in publicId. Auth
// (kamaalApiController.resolveKey) already looks up by tokenHash, so
// those tokens keep working while we scrub: any row whose publicId
// hashes to its own tokenHash IS a legacy plaintext row — replace its
// publicId with a non-secret kid_ id and keep only tokenLast4. Bounded
// + best-effort; runs on admin list/create and on the attach/revoke
// dual-read below. No token is ever invalidated by the scrub.

function rowLast4(row) {
    if (row && row.tokenLast4) return String(row.tokenLast4);
    // Legacy row not yet scrubbed: publicId still IS the token.
    return String((row && row.publicId) || '').slice(-4);
}

async function scrubLegacyRow(row) {
    if (!row) return row;
    const pid = String(row.publicId || '');
    if (!pid.startsWith('kml_')) return row;
    if (apikeyCrypto.sha256(pid) !== row.tokenHash) return row;
    row.tokenLast4 = pid.slice(-4);
    row.publicId = apikeyCrypto.newPublicId();
    await row.save();
    return row;
}

async function scrubLegacyPublicIds() {
    try {
        const legacy = await KamaalApiKey.find({ publicId: /^kml_/ }).limit(500);
        for (const row of legacy) await scrubLegacyRow(row);
    } catch (_) { /* best-effort — retried on the next admin list/create */ }
}

// POST /api/admin/apikeys/kamaal-key  { ownerUsername?, tier? }
// Issues a Kamaal API key (kml_...). The FULL token is returned ONCE here
// and never again; only its SHA-256 hash + last4 are stored. publicId is
// a random NON-SECRET row id (kid_...), never the token (ZD-BE-01).
async function createKamaalKey(req, res) {
    await connectToDatabase();
    await scrubLegacyPublicIds();
    const { ownerUsername, tier } = req.body || {};
    const cleanTier = TIERS.includes(tier) ? tier : 'basic';
    const owner = String(ownerUsername || '').trim().slice(0, 100);
    let created = null;
    let token = '';
    for (let attempt = 0; attempt < 5 && !created; attempt++) {
        token = apikeyCrypto.newKmlId();
        try {
            created = await KamaalApiKey.create({
                publicId: apikeyCrypto.newPublicId(),
                tokenHash: apikeyCrypto.sha256(token),
                tokenLast4: token.slice(-4),
                ownerUsername: owner,
                tier: cleanTier,
                createdBy: adminName(req)
            });
        } catch (e) {
            if (e && e.code === 11000) continue; // collision — fresh id
            return serverError(res, e);
        }
    }
    if (!created) return res.status(500).json({ success: false, error: 'Could not issue a key. Try again.' });
    await audit(adminName(req), 'apikey.kamaal_key.create', `${token.slice(-4)}:${owner || 'unattached'}:${cleanTier}`);
    // FULL token, once. The admin must copy it now — it is never shown again.
    return res.json({
        success: true,
        token,
        publicId: created.publicId,
        last4: apikeyCrypto.maskLast4(token),
        ownerUsername: owner,
        tier: cleanTier
    });
}

// GET /api/admin/apikeys/kamaal-keys
// List issued keys: last4 only. NEVER token or tokenHash. publicId is a
// non-secret row id since ZD-BE-01; the list still exposes only the
// Mongo row id (for attach/revoke) and a masked display id.
async function listKamaalKeys(req, res) {
    await connectToDatabase();
    try {
        await scrubLegacyPublicIds();
        const rows = await KamaalApiKey.find().sort({ createdAt: -1 }).limit(200).lean();
        return res.json({
            success: true,
            keys: rows.map(r => ({
                id: String(r._id),
                displayId: 'kml_****' + rowLast4(r),
                last4: '****' + rowLast4(r),
                ownerUsername: r.ownerUsername || '',
                tier: r.tier,
                status: r.status,
                callsUsed: r.callsUsed || 0,
                lastUsedAt: r.lastUsedAt || null,
                createdAt: r.createdAt || null
            }))
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// Resolve a kml_ row for attach/revoke. Dual-read (ZD-BE-01 transition):
// by Mongo row id (what the admin UI has), by the non-secret publicId,
// by tokenHash (admin pasting the once-shown token), or by a legacy
// publicId that still IS the token (scrubbed on the spot when found).
async function findKamaalRow({ id, publicId }) {
    if (id && /^[0-9a-fA-F]{24}$/.test(String(id))) {
        return KamaalApiKey.findById(id);
    }
    if (publicId) {
        const value = String(publicId);
        const byPublicId = await KamaalApiKey.findOne({ publicId: value });
        if (byPublicId) return scrubLegacyRow(byPublicId);
        return KamaalApiKey.findOne({ tokenHash: apikeyCrypto.sha256(value) });
    }
    return null;
}

// POST /api/admin/apikeys/kamaal-key/attach  { id | publicId, ownerUsername }
// Attach (or re-assign) a kml_ key to a user. Credits are checked +
// deducted from this user on every /api/v1/chat call with the key.
async function attachKamaalKey(req, res) {
    await connectToDatabase();
    const { id, publicId, ownerUsername } = req.body || {};
    const owner = String(ownerUsername || '').trim();
    if ((!id && !publicId) || !owner) {
        return res.status(400).json({ success: false, error: 'id (or publicId) and ownerUsername are required.' });
    }
    const User = require('../models/User');
    const user = await User.findOne({ username: owner }).select('username').lean();
    if (!user) return res.status(404).json({ success: false, error: `User '${owner}' not found.` });
    const row = await findKamaalRow({ id, publicId });
    if (!row) return res.status(404).json({ success: false, error: 'Kamaal API key not found.' });
    row.ownerUsername = owner;
    await row.save();
    await audit(adminName(req), 'apikey.kamaal_key.attach', `${rowLast4(row)}:${owner}`);
    return res.json({ success: true, id: String(row._id), displayId: 'kml_****' + rowLast4(row), last4: '****' + rowLast4(row), ownerUsername: owner, tier: row.tier, status: row.status });
}

// POST /api/admin/apikeys/kamaal-key/revoke  { id | publicId }
async function revokeKamaalKey(req, res) {
    await connectToDatabase();
    const { id, publicId } = req.body || {};
    if (!id && !publicId) return res.status(400).json({ success: false, error: 'id (or publicId) required.' });
    const row = await findKamaalRow({ id, publicId });
    if (!row) return res.status(404).json({ success: false, error: 'Kamaal API key not found.' });
    row.status = 'revoked';
    row.revokedAt = new Date();
    await row.save();
    await audit(adminName(req), 'apikey.kamaal_key.revoke', `${rowLast4(row)}:${row.ownerUsername || 'unattached'}`);
    return res.json({ success: true, id: String(row._id), displayId: 'kml_****' + rowLast4(row), last4: '****' + rowLast4(row), status: 'revoked' });
}

module.exports = {
    getProviders,
    addProviderKey,
    revokeProviderKey,
    createKamaalKey,
    listKamaalKeys,
    attachKamaalKey,
    revokeKamaalKey,
    getEncryptionKeyStatus,
    setEncryptionKey
};

// ---- PANEL-STORED ENCRYPTION KEY (2026-11-08) -------------------------
// The encryption key for provider pool keys is set INSIDE this admin
// panel — NOT in the Vercel dashboard (user order 2026-11-08).
//   GET  /api/admin/apikeys/encryption-key/status
//        -> { success, configured, source: 'env' | 'panel' | null }
//        NEVER returns the key itself.
//   POST /api/admin/apikeys/encryption-key  { generate: true }
//        | { key: "<64 hex | base64 of 32 bytes>" }
//        -> { success, configured, source: 'panel', replaced: bool }
//        The key value is NEVER returned, logged, or echoed back.
// Env precedence: when APIKEY_ENCRYPTION_KEY is set in env, the panel
// input is refused (409) — the env key already does the job and a panel
// key would sit dormant and confuse. Remove the env var first to switch.

async function getEncryptionKeyStatus(req, res) {
    await connectToDatabase();
    await apikeyCrypto.ensurePanelKeyLoaded();
    return res.json({
        success: true,
        configured: apikeyCrypto.isConfigured(),
        source: apikeyCrypto.getKeySource()
    });
}

async function setEncryptionKey(req, res) {
    await connectToDatabase();
    const { key, generate } = req.body || {};
    await apikeyCrypto.ensurePanelKeyLoaded();
    if (apikeyCrypto.getKeySource() === 'env') {
        return res.status(409).json({
            success: false,
            code: 'ENC_KEY_ENV_SET',
            error: 'Encryption key is already set in the server env (Vercel) — the panel key is not needed. Remove the env var first if you want the panel key to take over.'
        });
    }
    let keyBuf = null;
    if (generate === true) {
        keyBuf = crypto.randomBytes(32);
    } else {
        keyBuf = apikeyCrypto.parseKeyInput(key);
        if (!keyBuf) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_ENCRYPTION_KEY',
                error: 'Key must be 64 hex characters, or base64 of exactly 32 bytes.'
            });
        }
    }
    try {
        const { replaced } = await apikeyCrypto.storePanelKey(keyBuf, adminName(req));
        await audit(adminName(req), 'apikey.encryption_key.set', replaced ? 'replaced' : 'new');
        return res.json({ success: true, configured: true, source: 'panel', replaced });
    } catch (e) {
        if (e && e.message === 'PANEL_KEY_UNAVAILABLE') {
            return res.status(503).json({
                success: false,
                code: 'PANEL_KEY_UNAVAILABLE',
                error: 'Panel key storage needs ADMIN_PASS set in the server env (it wraps the key). Ask the server owner to set it, then try again.'
            });
        }
        return serverError(res, e);
    }
}

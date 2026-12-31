const crypto = require('crypto');
const { serverError } = require('../utils/serverError');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const env = require('../config/env');
const User = require('../models/User');
const AppConfig = require('../models/AppConfig');
const { connectToDatabase } = require('../config/db');

// SECURITY FIX (#7): bcrypt with per-password salts. The old unsalted SHA-256
// is only used as a transparent-migration fallback inside verifyPassword.
function hashPassword(password) {
    return bcrypt.hashSync(String(password), 10);
}

// GOLDEN-100 #39 (2026-12-05): timing-oracle guard. A login for a
// non-existent user used to return 401 immediately (no bcrypt work),
// while an existing user paid the full bcrypt compare — response time
// alone revealed whether an account exists, despite the generic error
// message. Every missing-user login path now runs a dummy compare
// against this precomputed cost-10 hash (throwaway plaintext, not a
// credential) so both paths cost the same.
const DUMMY_PASSWORD_HASH = '$2a$10$S/IZSXzAATqzUDPBRLDGN.HIgPQRaH2RNGE9OoslVRohzWQ8pcX8u';
function dummyPasswordCompare(password) {
    try { bcrypt.compareSync(String(password), DUMMY_PASSWORD_HASH); } catch (_) { /* timing only */ }
}

// ADMIN WEB-USERS FIX (2026-12-04): record which client registered the
// account, from the x-kamaal-client header. Allowlist only; anything else
// (including a missing header — every current client) records ''. Pure
// display/filter marker for the admin panel; never used for auth.
const REGISTERED_VIA_VALUES = ['web', 'android', 'ios', 'vidvip'];
function registeredViaFromReq(req) {
    const raw = String((req && req.headers && req.headers['x-kamaal-client']) || '').trim().toLowerCase();
    return REGISTERED_VIA_VALUES.includes(raw) ? raw : '';
}

function legacySha256(password) {
    return crypto.createHash('sha256').update(String(password)).digest('hex');
}

/**
 * Verifies a password against the stored hash.
 * Returns { ok, migrate }: migrate=true means the stored hash used a legacy
 * scheme and should be re-hashed with bcrypt immediately (transparent
 * migration — no user password reset needed).
 */
// 4A (M-P1-07): legacy-password kill-switch. Default OFF — current behaviour
// (transparent bcrypt migration) is preserved for Android. When the operator
// sets DISABLE_LEGACY_PASSWORD_FALLBACK=true, legacy SHA-256/plaintext logins
// are REJECTED with legacyRejected:true and the caller answers 403
// "password reset required". No real user is force-reset by this change —
// flipping the switch is a separate, approval-gated operation.
const LEGACY_FALLBACK_DISABLED = process.env.DISABLE_LEGACY_PASSWORD_FALLBACK === 'true';
function verifyPassword(password, user) {
    const pw = String(password);
    const stored = user.passwordHash || '';
    // 1) bcrypt (current scheme)
    try {
        if (stored.startsWith('$2')) {
            return { ok: bcrypt.compareSync(pw, stored), migrate: false };
        }
    } catch (_) { /* fall through to legacy checks */ }
    const legacyMatch = stored === legacySha256(pw);
    if (legacyMatch && LEGACY_FALLBACK_DISABLED) {
        return { ok: false, migrate: false, legacyRejected: true };
    }
    // 2) legacy unsalted SHA-256 → migrate
    if (stored === legacySha256(pw)) return { ok: true, migrate: true };
    // SECURITY (2026-12-10): the ancient PLAINTEXT fallbacks
    // (stored === pw, user.password === pw) are REMOVED — a plaintext
    // value in the DB must never authenticate. bcrypt and SHA-256
    // (migrating) logins are unaffected; a hypothetical pre-hash row
    // now needs the password-reset / admin-set-password path.
    return { ok: false, migrate: false };
}

/**
 * PHASE F — opportunistic transport encryption for passwords.
 *
 * When the client fetched GET /api/auth/pubkey successfully, it RSA-OAEP-
 * SHA256-encrypts the password and sends {password: <base64>, passwordEncrypted: true}.
 * This decrypts it back to plaintext BEFORE the normal bcrypt flow runs, so
 * the rest of login/register is unchanged. When passwordEncrypted is falsy,
 * the value passes through untouched (plaintext-over-TLS fallback).
 *
 * Throws {status, message} on misconfiguration so callers can answer 503
 * honestly instead of failing the bcrypt compare with garbage.
 */
function maybeDecryptPassword(password, passwordEncrypted) {
    if (!passwordEncrypted) return password;
    const pem = env.RSA_PRIVATE_KEY_PEM;
    if (!pem) {
        throw { status: 503, message: 'Server encryption key not configured. Please try again later.' };
    }
    try {
        const buf = crypto.privateDecrypt(
            {
                key: pem,
                padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
                oaepHash: 'sha256'
            },
            Buffer.from(String(password), 'base64')
        );
        return buf.toString('utf8');
    } catch (_) {
        throw { status: 400, message: 'Password decryption failed.' };
    }
}

/**
 * PHASE F — GET /api/auth/pubkey (public; needed pre-login).
 * Serves the RSA PUBLIC key (SPKI PEM) derived from the private key in env.
 * The private key never leaves the server.
 */
function serverPubkey(req, res) {
    const pem = env.RSA_PRIVATE_KEY_PEM;
    if (!pem) {
        return res.status(503).json({ success: false, error: 'not-configured' });
    }
    try {
        const pub = crypto.createPublicKey(pem);
        const pubPem = pub.export({ type: 'spki', format: 'pem' });
        return res.json({ success: true, pem: String(pubPem) });
    } catch (e) {
        return res.status(500).json({ success: false, error: 'Key error.' });
    }
}

/**
 * SECURITY FIX (#3): explicit allowlist for user objects sent to clients.
 * NEVER includes passwordHash or customGeminiKey (also select:false in schema).
 */
function toSafeUser(u) {
    if (!u) return null;
    return {
        id: u._id ? u._id.toString() : undefined,
        username: u.username,
        name: u.name,
        email: u.email,
        phone: u.phone,
        displayKamalId: u.displayKamalId,
        preferredLanguage: u.preferredLanguage,
        // Auto-download setting (2026-12-29): legacy row = false.
        autoDownload: u.autoDownload === true,
        deviceId: u.deviceId,
        credits: u.credits,
        // PHASE E — TAG/LEVEL badge (computed on read from lifetime earned).
        creditsEarned: u.creditsEarned || 0,
        tag: require('../services/socialTagService').computeSocialTag(u.creditsEarned),
        isPro: require('../services/premiumService').effectivePremium(u),
        is_pro: require('../services/premiumService').effectivePremium(u),
        // PROFILE ARCHITECTURE (2026-12-02): account-status display —
        // true only for Google-created accounts (email verified by
        // construction). Password accounts stay false (no fake badge).
        googleLinked: !!u.googleLinked,
        status: u.status,
        tier: u.tier,
        plan: u.proPlan,
        proPlan: u.proPlan,
        planExpiry: u.planExpiry,
        role: u.role,
        referralCode: u.referralCode,
        customPrompt: u.customPrompt,
        stats: u.stats,
        // SECURITY M2 (2026-12-31): token user object mein NAHI —
        // /api/me se live session token leak hota tha. Login/register
        // jawab mein token alag top-level field rehta hai.
        lastActiveAt: u.lastActiveAt,
        createdAt: u.createdAt
    };
}

// SECURITY M1 (2026-12-31): tv = user.tokenVersion us waqt ka.
// Reset/logout-everywhere par version barhta hai aur purane tokens
// authenticateUser mein mar jate hain.
function generateToken(username, tokenVersion = 0) {
    return jwt.sign(
        { username, sub: username, role: 'user', tv: Number(tokenVersion) || 0 },
        env.JWT_SECRET,
        { expiresIn: '30d' }
    );
}

// v91 (BugHunter DB P0-3 / backend F12): normalize a login identifier the
// same way register stores it — Pakistani phone to +92 form, anything else
// lowercased (usernames are stored lowercase, emails are case-insensitive).
// The old code signed the token from the RAW identifier before the lookup,
// so an email/phone login minted a token whose username matched no user.
function normalizeLoginIdentifier(raw) {
    const digits = String(raw).replace(/\D/g, '');
    if (digits.length === 11 && digits.startsWith('03')) return '+92' + digits.substring(1);
    if ((digits.length === 12 || digits.length === 13) && digits.startsWith('92')) return '+' + digits;
    return String(raw).toLowerCase();
}

// Register Controller
// Reserved usernames (2026-12-24): impersonation guard — new registers
// (and Google-created accounts) can never claim these names. Existing
// accounts (e.g. the legacy 'admin' user) are untouched: this only
// gates account CREATION, never login.
const RESERVED_USERNAMES = new Set([
    'admin', 'administrator', 'kamaal', 'kammal',
    'support', 'system', 'moderator', 'root'
]);
function isReservedUsername(username) {
    return RESERVED_USERNAMES.has(String(username || '').trim().toLowerCase());
}

async function register(req, res) {
    await connectToDatabase();
    // v91 (BugHunter backend F4): getActiveConfig() used to run outside any
    // try/catch — a DB blip or first-create race threw an unhandled rejection
    // and the request hung until Vercel killed it.
    let conf;
    try {
        const { getActiveConfig } = require('./configController');
        conf = await getActiveConfig();
    } catch (_) {
        return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
    }
    if (conf?.maintenance?.enabled) {
        return res.status(503).json({ success: false, error: conf.maintenance.message });
    }

    // PHASE B: accepts {name, phone, username, password, deviceHash, displayId}
    // (+ optional model/appVersion). Backward compatible: old clients that
    // send only {username, password} still register (name defaults to the
    // username, phone stays empty, no device record beyond deviceId).
    const { username, password, name, email, phone, deviceId, deviceHash, displayId, model, appVersion, referralCode, ref } = req.body || {};
    // R1 (2026-12-05): the PWA sends the ?ref=CODE attribution as either
    // `referralCode` (Android shape) or `ref` (link param name). One value.
    const effectiveReferralCode = referralCode || ref || '';
    if (!username || !password) {
        return res.status(400).json({ success: false, error: 'Username and Password are required.' });
    }
    // PHASE F: decrypt an RSA-encrypted password before any length/hash use.
    let plainPassword;
    try {
        plainPassword = maybeDecryptPassword(password, req.body.passwordEncrypted);
    } catch (e) {
        // ZD-BE-04: only intentional errors (with .status) pass their
        // message; anything unexpected stays generic.
        return res.status(e.status || 500).json({ success: false, error: e.status ? e.message : 'Password error.' });
    }
    if (String(plainPassword).length < 8) {
        return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' });
    }

    // Username: normalized to lowercase, 3-24 chars, a-z 0-9 _ (blueprint §5).
    const cleanUsername = String(username).trim().toLowerCase();
    if (!/^[a-z0-9_]{3,24}$/.test(cleanUsername)) {
        return res.status(400).json({ success: false, error: 'Username must be 3-24 characters: lowercase letters, numbers, underscore.' });
    }
    if (isReservedUsername(cleanUsername)) {
        return res.status(400).json({ success: false, error: 'This username is reserved. Please choose another username.' });
    }

    // Name: 2-60 chars when provided; defaults to the username (old clients).
    const cleanName = String(name == null || String(name).trim() === '' ? cleanUsername : name).trim();
    if (cleanName.length < 2 || cleanName.length > 60) {
        return res.status(400).json({ success: false, error: 'Name must be 2-60 characters.' });
    }

    // Phone: Pakistani mobile 03XXXXXXXXX -> +92XXXXXXXXXX. Optional for old
    // clients; when provided it must be valid and unique.
    let cleanPhone = '';
    const rawPhone = String(phone == null ? '' : phone).trim();
    if (rawPhone !== '') {
        const digits = rawPhone.replace(/\D/g, '');
        if (digits.length === 11 && digits.startsWith('03')) {
            cleanPhone = '+92' + digits.substring(1);
        } else if (digits.length === 12 && digits.startsWith('92')) {
            cleanPhone = '+' + digits;
        } else {
            return res.status(400).json({ success: false, error: 'Phone number must be a Pakistani mobile like 03XXXXXXXXX.' });
        }
    }

    // v91 (BugHunter backend F28): email was stored unvalidated and never
    // uniqueness-checked, so email login was ambiguous. Validate format here;
    // uniqueness is checked inside the try block below (needs the DB guard).
    const cleanEmail = String(email == null ? '' : email).trim().toLowerCase();
    if (cleanEmail !== '') {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
        }
    }

    const pHash = hashPassword(plainPassword);
    const token = generateToken(cleanUsername);
    // GOLDEN-100 #38 (2026-12-05): new accounts get a RANDOM referral
    // code (the old deterministic SHA-256 derivation was computable by
    // anyone who knew username + displayId). Generated inside the try
    // below, just before the user row is created (uniqueness check
    // needs the DB). Existing deterministic codes keep working —
    // lookups always use the stored code.
    const { generateUniqueReferralCode } = require('./referralController');

    const { isDbConnected } = require('../config/db');
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline. User registration requires database connection.' });
    }

    try {
        const existing = await User.findOne({ username: cleanUsername });
        if (existing) {
            return res.status(400).json({ success: false, error: 'Username is already taken.' });
        }

        // v91 (BugHunter backend F28): email uniqueness (partial unique index
        // backs this check; legacy '' rows are unaffected).
        if (cleanEmail !== '') {
            const emailTaken = await User.findOne({ email: cleanEmail });
            if (emailTaken) {
                return res.status(400).json({ success: false, error: 'This email is already registered.' });
            }
        }

        // Hardware device binding check
        if (deviceId) {
            const boundUser = await User.findOne({ deviceId: deviceId.trim(), status: 'active' });
            if (boundUser && boundUser.username !== cleanUsername) {
                return res.status(400).json({
                    success: false,
                    error: `Device Bound: This physical device is already bound to '${boundUser.username}'. Please login or contact Admin for hardware reset.`
                });
            }
        }

        // PHASE D — the optional referral code is applied AFTER the user row
        // exists (the Referral row's unique referredKamalId fraud guard needs
        // the new _id). Base signup credits only here.
        // v91 (BugHunter DB P2-24): `|| 2` silently overrode an admin-set 0.
        const baseCredits = conf?.defaultSignupCredits ?? 2;
        const pendingReferralCode = effectiveReferralCode ? String(effectiveReferralCode).trim() : '';

        // Phone uniqueness (defense in depth alongside the partial unique index).
        if (cleanPhone !== '') {
            const phoneTaken = await User.findOne({ phone: cleanPhone });
            if (phoneTaken) {
                return res.status(400).json({ success: false, error: 'This phone number is already registered.' });
            }
        }

        const newUser = await User.create({
            username: cleanUsername,
            name: cleanName,
            email: cleanEmail,
            phone: cleanPhone,
            passwordHash: pHash,
            token,
            deviceId: deviceId ? deviceId.trim() : '',
            displayKamalId: String(displayId || '').slice(0, 32),
            credits: baseCredits,
            // GOLDEN-100 #38: random code for new accounts.
            referralCode: await generateUniqueReferralCode(),
            referredBy: effectiveReferralCode || '',
            registeredVia: registeredViaFromReq(req),
            status: 'active',
            tier: 'FREE',
            proPlan: 'trial',
            // v91 (BugHunter DB P2-23): trial users no longer report a
            // 'Lifetime' expiry — trial has no expiry string.
            planExpiry: ''
        });

        // PHASE B: create the Kamal ID device binding in the same flow.
        // Best-effort: a device-record failure must never fail registration.
        try {
            const cleanHash = String(deviceHash || '').trim().slice(0, 128);
            if (cleanHash) {
                const Device = require('../models/Device');
                // AUDIT F5: kisi aur ke device ki binding register se
                // chori nahi hogi — malik maujood ho to chhor do.
                const owned = await Device.findOne({ deviceHash: cleanHash }).select('userId').lean();
                if (!owned || !owned.userId || String(owned.userId) === String(newUser._id)) {
                await Device.findOneAndUpdate(
                    { deviceHash: cleanHash },
                    {
                        $set: {
                            displayId: String(displayId || '').slice(0, 32),
                            userId: newUser._id,
                            model: String(model || '').slice(0, 128),
                            appVersion: String(appVersion || '').slice(0, 32),
                            lastSeenAt: new Date()
                        },
                        $setOnInsert: { deviceHash: cleanHash, firstSeenAt: new Date() }
                    },
                    { upsert: true }
                );
                }
            }
        } catch (_) { /* device binding is best-effort */ }

        // PHASE D hook: optional referral code from RegisterScreen.
        // Fraud guard: only when deviceHash/displayId is present and the code
        // is valid does the row get marked 'applied' with 20+20 credits.
        // A referral problem NEVER fails registration.
        let referralApplied = false;
        if (pendingReferralCode) {
            try {
                const { applyReferralFor } = require('./referralController');
                const applied = await applyReferralFor({
                    code: pendingReferralCode,
                    user: newUser,
                    // R1: deviceHash is the strongest duplicate-account key;
                    // displayId next; applyReferralFor falls back to the
                    // per-user key for web registers carrying neither.
                    // REFERRAL M1: device header/body deviceId bhi fraud
                    // key hai (hash shuda) — web register par bhi aik
                    // device se baar baar referral nahi milega.
                    kamalId: String(deviceHash || displayId || '').trim()
                        || (() => { const d = String(req.headers['x-kamaal-device-id'] || deviceId || '').trim().slice(0, 128);
                            return d ? 'device:' + crypto.createHash('sha256').update(d).digest('hex') : ''; })()
                });
                referralApplied = applied.ok === true;
            } catch (_) { /* referral is best-effort */ }
        }

        // GOLDEN-100 G2: WhatsApp welcome message (fire-and-forget;
        // only when the new account has a phone; never blocks signup).
        try {
            require('../services/whatsappService').notifyUserWhatsApp(newUser, 'welcome', {});
        } catch (_) { /* notifications never fail registration */ }

        // BUGHUNTER H7 (2026-12-31): register par bhi PWA cookie
        // session (refresh family 90+ din) + device link, bilkul
        // login ki tarah — naya user pehle din se session-save mein.
        // Best-effort: cookie fail ho to register nahi rukta.
        try {
            const { issueSessionForUser } = require('./pwaAuthController');
            await issueSessionForUser(res, req, newUser);
        } catch (e) {
            console.warn('Register: PWA cookie session issuance failed:', e.message);
        }

        return res.json({
            success: true,
            message: 'Registration approved.',
            token,
            referralApplied,
            user: toSafeUser(newUser)
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// Login Controller
async function login(req, res) {
    await connectToDatabase();
    // v91 (BugHunter backend F4): config load wrapped — see register.
    let conf;
    try {
        const { getActiveConfig } = require('./configController');
        conf = await getActiveConfig();
    } catch (_) {
        return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
    }
    if (conf?.maintenance?.enabled) {
        return res.status(503).json({ success: false, error: conf.maintenance.message });
    }

    const { email, username, password, deviceId } = req.body;
    const rawIdentifier = String(email || username || req.body?.phone || '').trim();
    if (!rawIdentifier || !password) {
        return res.status(400).json({ success: false, error: 'Username/Email and Password are required.' });
    }
    // v91 (BugHunter DB P0-3): normalize BEFORE the lookup (phone -> +92,
    // username/email -> lowercase), exactly as register stores them.
    const identifier = normalizeLoginIdentifier(rawIdentifier);
    // PHASE F: decrypt an RSA-encrypted password before verification.
    let plainPassword;
    try {
        plainPassword = maybeDecryptPassword(password, req.body.passwordEncrypted);
    } catch (e) {
        // ZD-BE-04: only intentional errors (with .status) pass their
        // message; anything unexpected stays generic.
        return res.status(e.status || 500).json({ success: false, error: e.status ? e.message : 'Password error.' });
    }

    const { isDbConnected } = require('../config/db');
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline. User login requires database connection.' });
    }

    try {
        // NOTE: passwordHash is select:false — explicitly include it for verification.
        const user = await User.findOne({
            $or: [{ username: identifier }, { email: identifier }, { phone: identifier }]
        }).select('+passwordHash');

        // SECURITY FIX (#9): generic error for both cases — distinct messages
        // ("User not found" vs "Invalid password") allow username enumeration.
        // GOLDEN-100 #39: dummy bcrypt compare so the missing-user path
        // costs the same time as a real password check (no timing oracle).
        if (!user) {
            dummyPasswordCompare(plainPassword);
            return res.status(401).json({ success: false, error: 'Invalid credentials.' });
        }

        const { ok, migrate, legacyRejected } = verifyPassword(plainPassword, user);
        if (legacyRejected) {
            return res.status(403).json({ success: false, error: 'Password reset required. Please reset your password.', passwordResetRequired: true });
        }
        if (!ok) {
            return res.status(401).json({ success: false, error: 'Invalid credentials.' });
        }

        if (user.status === 'banned') {
            return res.status(403).json({ success: false, error: `Account Suspended: ${user.banReason || 'Policy violation'}` });
        }

        // Hardware lock check & bind
        let bindDevice = null;
        if (deviceId) {
            const cleanDevice = String(deviceId).trim();
            if (user.deviceId && user.deviceId !== cleanDevice) {
                return res.status(403).json({
                    success: false,
                    error: 'Hardware Mismatch: Account bound to another device. Contact Owner or request unlock from Admin.'
                });
            }
            if (!user.deviceId) {
                bindDevice = cleanDevice;
            }
        }

        // v91 (BugHunter DB P0-3): the token is signed from the RESOLVED
        // user.username — the old code signed the raw identifier before the
        // lookup, so email/phone logins minted unusable tokens.
        const token = generateToken(user.username, user.tokenVersion);
        // v91 (BugHunter DB P1-13): targeted $set instead of whole-doc save()
        // — save() revalidates every path, so a legacy out-of-enum document
        // made login 500 forever.
        const set = { token, lastActiveAt: new Date() };
        // Transparent migration: a legacy hash worked → re-hash with bcrypt now.
        if (migrate) set.passwordHash = hashPassword(plainPassword);
        if (bindDevice) set.deviceId = bindDevice;
        await User.updateOne({ _id: user._id }, { $set: set });
        user.token = token;
        if (bindDevice) user.deviceId = bindDevice;

        return res.json({
            success: true,
            message: 'Login authorized.',
            token,
            user: toSafeUser(user)
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// ANTIGRAVITY LOGIN (2026-12-02) — Google Sign-In for the web PWA.
//
// The client sends the Google ID token (credential) it got from Google
// Identity Services. We verify it server-side against Google's tokeninfo
// endpoint (no google-auth-library dependency in this backend) and check
// audience + issuer + expiry + verified email ourselves. The ID token is
// NEVER logged. On success the user gets the SAME session shape as
// password login: {success, message, token, user} with a generateToken()
// JWT — the PWA stores it exactly like a password-login token.
//
// Find-or-create is keyed on the verified Google email: an existing app
// account with that email logs straight in (same user as Android); a new
// email creates an account with a sanitized, uniqueness-suffixed username
// derived from the email prefix and a random unusable password hash
// (password login can never succeed on a Google-only account).

const GOOGLE_TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';

async function verifyGoogleIdToken(idToken) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let resp;
    try {
        resp = await fetch(`${GOOGLE_TOKENINFO_URL}?id_token=${encodeURIComponent(idToken)}`, {
            signal: controller.signal
        });
    } finally {
        clearTimeout(timer);
    }
    if (!resp.ok) return null;
    const payload = await resp.json().catch(() => null);
    if (!payload) return null;
    // tokeninfo returns strings; be strict about every claim we rely on.
    if (payload.aud !== env.GOOGLE_CLIENT_ID) return null;
    if (payload.iss !== 'accounts.google.com' && payload.iss !== 'https://accounts.google.com') return null;
    const exp = Number(payload.exp);
    if (!Number.isFinite(exp) || exp * 1000 <= Date.now()) return null;
    if (payload.email_verified !== 'true' && payload.email_verified !== true) return null;
    const email = String(payload.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
    return { email, name: String(payload.name || '').trim() };
}

// Email prefix -> a username register would accept: lowercase a-z0-9_,
// 3-24 chars. Truncated to 20 so a uniqueness suffix still fits.
function sanitizeGoogleUsername(email) {
    let base = String(email).split('@')[0].toLowerCase()
        .replace(/[^a-z0-9_]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 20)
        .replace(/_+$/g, '');
    if (base.length < 3) base = (base + '_user').slice(0, 20);
    return base;
}

async function googleLogin(req, res) {
    await connectToDatabase();
    let conf;
    try {
        const { getActiveConfig } = require('./configController');
        conf = await getActiveConfig();
    } catch (_) {
        return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
    }
    if (conf?.maintenance?.enabled) {
        return res.status(503).json({ success: false, error: conf.maintenance.message });
    }

    const idToken = String(req.body?.idToken || req.body?.credential || '').trim();
    if (!idToken) {
        return res.status(400).json({ success: false, error: 'Google credential is required.' });
    }

    const { isDbConnected } = require('../config/db');
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline. Google login requires database connection.' });
    }

    try {
        const googleUser = await verifyGoogleIdToken(idToken);
        if (!googleUser) {
            return res.status(401).json({ success: false, error: 'Google sign-in could not be verified.' });
        }

        let user = await User.findOne({ email: googleUser.email });
        // Pre-hijack guard: password register stores emails UNVERIFIED, so
        // an account that merely claims this email is not proof of
        // ownership. Only accounts created via Google (googleLinked) may
        // sign in with Google; password accounts keep password login.
        if (user && !user.googleLinked) {
            return res.status(409).json({
                success: false,
                error: 'This email is already registered with a password. Please login with your username and password.',
                code: 'PASSWORD_ACCOUNT_EXISTS'
            });
        }
        if (!user) {
            // First Google sign-in for this email: create the account with
            // the same defaults register uses (signup credits, referral
            // code, trial plan). passwordHash is required by the schema —
            // a bcrypt hash of a random secret nobody knows.
            // GOLDEN-100 #38: random referral code for new accounts.
            const { generateUniqueReferralCode } = require('./referralController');
            const baseCredits = conf?.defaultSignupCredits ?? 2;
            const base = sanitizeGoogleUsername(googleUser.email);
            let created = null;
            for (let attempt = 0; attempt < 50 && !created; attempt++) {
                const candidate = attempt === 0 ? base : `${base}_${attempt + 1}`.slice(0, 24);
                if (!/^[a-z0-9_]{3,24}$/.test(candidate)) continue;
                if (isReservedUsername(candidate)) continue;
                // Explicit existence check first — never rely solely on the
                // unique index throwing (index-build lag on a fresh DB
                // would otherwise allow a duplicate username).
                const taken = await User.findOne({ username: candidate }).select('_id').lean();
                if (taken) continue;
                try {
                    created = await User.create({
                        username: candidate,
                        name: (googleUser.name || candidate).slice(0, 60),
                        email: googleUser.email,
                        phone: '',
                        passwordHash: hashPassword(crypto.randomBytes(32).toString('hex')),
                        googleLinked: true,
                        token: '',
                        deviceId: '',
                        displayKamalId: '',
                        credits: baseCredits,
                        referralCode: await generateUniqueReferralCode(),
                        referredBy: '',
                        registeredVia: registeredViaFromReq(req),
                        status: 'active',
                        tier: 'FREE',
                        proPlan: 'trial',
                        planExpiry: ''
                    });
                } catch (e) {
                    // Duplicate key (username raced or email raced): if the
                    // email now exists, that row is the user; otherwise try
                    // the next suffix.
                    if (e && e.code === 11000) {
                        const raced = await User.findOne({ email: googleUser.email });
                        if (raced) { created = raced; break; }
                        continue;
                    }
                    throw e;
                }
            }
            if (!created) {
                return res.status(500).json({ success: false, error: 'Could not create an account for this Google sign-in.' });
            }
            user = created;
        }

        if (user.status === 'banned') {
            return res.status(403).json({ success: false, error: `Account Suspended: ${user.banReason || 'Policy violation'}` });
        }

        const token = generateToken(user.username, user.tokenVersion);
        await User.updateOne({ _id: user._id }, { $set: { token, lastActiveAt: new Date() } });
        user.token = token;

        // STAGE B (2026-12-05): ALSO issue the PWA cookie session so the
        // web client can migrate off the localStorage JWT (FE-01).
        // Additive only — the {token, user} body below is unchanged for
        // Android/existing clients. Lazy require avoids a load-time
        // cycle (pwaAuthController requires this module). Best-effort:
        // a cookie-issuance failure must never fail a valid Google login.
        try {
            const { issueSessionForUser } = require('./pwaAuthController');
            await issueSessionForUser(res, req, user);
        } catch (e) {
            console.warn('Google login: PWA cookie session issuance failed:', e.message);
        }

        return res.json({
            success: true,
            message: 'Login authorized.',
            token,
            user: toSafeUser(user)
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// Verify Controller (JWT-authenticated; username from verified token ONLY.
// BH-1 FIX: the ?username= / body.username fallback is removed — it let
// anyone verify-as / enumerate any user without a token.)
async function verify(req, res) {
    await connectToDatabase();
    const username = req.user?.username;
    if (!username) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
    }

    try {
        const user = await User.findOne({ username: String(username).trim() });
        if (!user) return res.status(404).json({ success: false, error: 'User not found.' });
        if (user.status === 'banned') return res.status(403).json({ success: false, error: `Account suspended: ${user.banReason || 'Banned'}` });

        // v91 (BugHunter DB P1-13): targeted $set, not whole-doc save().
        await User.updateOne({ _id: user._id }, { $set: { lastActiveAt: new Date() } });
        // SECURITY FIX (#3): allowlisted user object — no passwordHash/customGeminiKey.
        return res.json({ success: true, user: toSafeUser(user) });
    } catch (e) {
        return serverError(res, e);
    }
}

// v91 (BugHunter backend F26): user logout — revokes the bearer token so it
// stops working immediately instead of staying valid for up to 30 days.
// The app calls this before clearing its local session (Phase 2).
async function userLogout(req, res) {
    const rawToken = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    if (rawToken && typeof rawToken === 'string') {
        const { revokeToken } = require('../middleware/auth');
        await revokeToken(rawToken.trim(), 'user_logout');
    }
    return res.json({ success: true, message: 'Logged out.' });
}

module.exports = {
    register,
    login,
    googleLogin,
    verify,
    userLogout,
    serverPubkey,
    maybeDecryptPassword,
    verifyPassword,
    LEGACY_FALLBACK_DISABLED,
    // 4D: shared by the PWA cookie-auth controller so the credential
    // semantics (normalization, password verification + migration, safe
    // user shape, token claims) stay identical to app login by construction.
    toSafeUser,
    generateToken,
    normalizeLoginIdentifier,
    hashPassword,
    // GOLDEN-100 #39: shared timing-oracle guard for the PWA login path.
    dummyPasswordCompare,
    isReservedUsername,
    RESERVED_USERNAMES,
    // ANTIGRAVITY LOGIN test hooks (same pattern as middleware/auth's
    // _localRevocationCount): let the suite assert the Google tokeninfo
    // claim checks + username sanitization without a real Google token.
    verifyGoogleIdToken,
    sanitizeGoogleUsername,
    // ADMIN WEB-USERS FIX (2026-12-04) test hook.
    registeredViaFromReq
};

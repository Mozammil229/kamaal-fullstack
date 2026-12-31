const crypto = require('crypto');
const mongoose = require('mongoose');
const { serverError } = require('../utils/serverError');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const User = require('../models/User');
// ADMIN SET PASSWORD (2026-12-06): merged-list rows live in User (app/
// PWA) or WebUser (patcher site); refresh rows are the PWA sessions.
const WebUser = require('../models/WebUser');
const RefreshToken = require('../models/RefreshToken');
const { hashPassword } = require('./authController');
const PaymentProof = require('../models/PaymentProof');
const RedeemKey = require('../models/RedeemKey');
const Transaction = require('../models/Transaction');
const ChatMessage = require('../models/ChatMessage');
const SupportMessage = require('../models/SupportMessage');
const AppConfig = require('../models/AppConfig');
const Referral = require('../models/Referral');
// GOLDEN-100 G2 (2026-12-05): password-reset counts for telemetry
// (AdminAudit rows written by passwordResetController; counts only).
const AdminAudit = require('../models/AdminAudit');
const { revokeToken, timingSafeSecretEqual } = require('../middleware/auth');
const { connectToDatabase, isDbConnected } = require('../config/db');
const { ADMIN_COOKIE, CSRF_COOKIE, setCookie, clearCookie, parseCookies } = require('../utils/pwaCookies');
// SCREENSHOT RETENTION (2026-12-04): payment screenshots auto-delete
// permanently 2 days after submission (record stays, image purged).
const {
    purgeExpiredScreenshots,
    purgeExpiredScreenshotsSafe,
    purgeScreenshotIfExpired,
    screenshotState
} = require('../services/paymentScreenshotRetention');

// Admin Login
// 4A (M-P2-19): getUsers response allowlist (exported for the regression test).
const USER_LIST_FIELDS = 'username name email phone deviceId credits creditsEarned tag isPro betaMember proPlan planExpiry planExpiryDate tier status banReason role referralCode referredBy autoDownload newYearOfferDate newYearOfferUsed createdAt lastActiveAt';

// 4A (M-P1-04): fixed ~400ms delay on failed admin logins (constant-time:
// the same delay runs whether the username or the password was wrong).
async function adminLogin(req, res) {
    const { username, password } = req.body;
    if (!username || !password) {
        await new Promise(r => setTimeout(r, 400));
        return res.status(400).json({ success: false, error: 'Username and password required.' });
    }

    // STAGE B (2026-12-05): timing-safe compares (digest + timingSafeEqual)
    // so the single owner credential cannot be probed byte-by-byte.
    if (timingSafeSecretEqual(username, env.ADMIN_USER) && timingSafeSecretEqual(password, env.ADMIN_PASS)) {
        const expiresAt = Date.now() + env.ADMIN_TOKEN_TTL_MS;
        const sessionToken = jwt.sign(
            {
                sub: env.ADMIN_USER,
                role: 'admin',
                iss: 'kammal-auth',
                jti: crypto.randomBytes(16).toString('hex')
            },
            env.ADMIN_JWT_SECRET,
            { expiresIn: '24h' }
        );

        // 4D: ALSO set the admin JWT as an httpOnly cookie for the PWA
        // admin panel (24h). The token in the body is kept
        // byte-compatible for existing clients.
        // ZD-AD-02 (2026-12-06): Path=/api (was /api/admin) so the
        // panel's /api/web/admin/* calls also carry the cookie — the
        // panel is cookie-only now (no localStorage token to steal).
        setCookie(res, req, ADMIN_COOKIE, sessionToken, '/api', env.ADMIN_TOKEN_TTL_MS, true, 'lax'); // A3 audit
        // 4E F-02: ALSO set/rotate the double-submit CSRF cookie, so
        // admin sessions have a CSRF value for the guard (which now
        // enforces on the admin cookie too). Same helper as user login:
        // NOT httpOnly (the panel JS must read it), Path=/, 24h.
        setCookie(res, req, CSRF_COOKIE, crypto.randomBytes(32).toString('hex'), '/', env.ADMIN_TOKEN_TTL_MS, false);

        return res.json({
            success: true,
            token: sessionToken,
            expiresAt,
            admin: { username: env.ADMIN_USER, role: 'Owner' }
        });
    }
    await new Promise(r => setTimeout(r, 400));
    return res.status(401).json({ success: false, error: 'Invalid Admin Username or Password.' });
}

// Admin Logout — 4D: also revokes a cookie-presented admin JWT and
// clears the `kamaal_admin` cookie. (The route is admin-authenticated;
// see adminRoutes.js.)
async function adminLogout(req, res) {
    const rawToken = req.headers['x-admin-key'] || req.headers['authorization']?.replace(/^Bearer\s+/i, '')
        || parseCookies(req)[ADMIN_COOKIE];
    if (rawToken && typeof rawToken === 'string') {
        await revokeToken(rawToken.trim(), 'admin_logout');
    }
    clearCookie(res, req, ADMIN_COOKIE, '/api', true, 'lax');
    // ZD-AD-02: also clear the pre-fix Path=/api/admin cookie so a
    // stale one cannot linger in the browser after logout.
    clearCookie(res, req, ADMIN_COOKIE, '/api/admin', true, 'lax');
    return res.json({ success: true, message: 'Logged out.' });
}

// Telemetry Radar
async function getTelemetry(req, res) {
    await connectToDatabase();
    try {
        const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
        let totalUsers = 0, activeUsers = 0, vipUsers = 0, pendingPayments = 0, totalPatches = 0, total4KEnhances = 0;
        // GOLDEN-100 G2: WhatsApp-OTP password-reset counts (audit rows;
        // counts only — codes/hashes are never stored in the audit trail).
        let passwordResetRequests24h = 0, passwordResetRequestsTotal = 0, passwordResetCompleted24h = 0;

        if (isDbConnected()) {
            totalUsers = await User.countDocuments();
            activeUsers = await User.countDocuments({ lastActiveAt: { $gte: fifteenMinsAgo } });
            vipUsers = await User.countDocuments({ isPro: true });
            pendingPayments = await PaymentProof.countDocuments({ status: 'pending' });
            const dayAgoMs = Date.now() - 24 * 60 * 60 * 1000;
            passwordResetRequests24h = await AdminAudit.countDocuments({ action: 'password_reset_requested', createdAt: { $gte: dayAgoMs } });
            passwordResetRequestsTotal = await AdminAudit.countDocuments({ action: 'password_reset_requested' });
            passwordResetCompleted24h = await AdminAudit.countDocuments({ action: 'password_reset_completed', createdAt: { $gte: dayAgoMs } });

            const statsAgg = await User.aggregate([
                { $group: { _id: null, patches: { $sum: '$stats.videosPatched' }, enhances: { $sum: '$stats.videosEnhanced4K' } } }
            ]);
            if (statsAgg.length > 0) {
                totalPatches = statsAgg[0].patches || 0;
                total4KEnhances = statsAgg[0].enhances || 0;
            }
        }

        return res.json({
            success: true,
            telemetry: {
                radarActiveUsers: activeUsers,
                totalUsers,
                vipUsers,
                pendingPayments,
                totalPatches,
                total4KEnhances,
                passwordResetRequests24h,
                passwordResetRequestsTotal,
                passwordResetCompleted24h,
                dbStatus: isDbConnected() ? 'ONLINE (Atlas)' : 'STANDBY',
                serverTime: Date.now()
            }
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// Get All Users
async function getUsers(req, res) {
    await connectToDatabase();
    const { search, limit } = req.query;
    try {
        // v91 (BugHunter backend F20): the raw admin search string was fed to
        // RegExp unescaped — a malformed pattern 500d, a crafted one could
        // ReDoS the query. Escape first (messageController already does this).
        const esc = search ? String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
        const query = search ? {
            $or: [
                { username: new RegExp(esc, 'i') },
                { email: new RegExp(esc, 'i') },
                { phone: new RegExp(esc, 'i') }
            ]
        } : {};

        // 4A (M-P2-19): explicit field allowlist — the old '-token -__v' still
        // returned every other field. passwordHash/customGeminiKey/fcmToken
        // are select:false in the schema AND absent here (defence in depth).
        const users = await User.find(query)
            .sort({ createdAt: -1 })
            .limit(Math.min(200, Number(limit) || 100))
            .select(USER_LIST_FIELDS)
            .lean();

        // Legacy rows mein autoDownload field nahi hota — default false.
        // DEVICE SESSION + NEW YEAR OFFER (2026-12-31): har user ki
        // linked devices gin-ti (hash kabhi nahi) + aaj offer used.
        const Device = require('../models/Device');
        const { loadOfferState, offerUsedToday } = require('../services/newYearOffer');
        const deviceCounts = await Device.aggregate([
            { $match: { userId: { $in: users.map((u) => u._id) }, revokedAt: null } },
            { $group: { _id: '$userId', n: { $sum: 1 }, lastLoginAt: { $max: '$lastLoginAt' } } }
        ]).catch(() => []);
        const byUser = new Map(deviceCounts.map((d) => [String(d._id), d]));
        const offer = await loadOfferState();
        const withSettings = users.map((u) => ({
            ...u, autoDownload: u.autoDownload === true,
            linkedDevices: (byUser.get(String(u._id)) || {}).n || 0,
            deviceLastLoginAt: (byUser.get(String(u._id)) || {}).lastLoginAt || null,
            newYearOfferUsedToday: offerUsedToday(u)
        }));
        return res.json({ success: true, count: withSettings.length, users: withSettings, newYearOffer: offer });
    } catch (e) {
        return serverError(res, e);
    }
}

// Update User (Credits, Pro, Expiry, Ban, Device Unlock, Beta Membership)
async function updateUser(req, res) {
    await connectToDatabase();
    const {
        username,
        name,
        credits,
        creditAction, // 'set', 'add', 'deduct'
        isPro,
        proPlan,
        planExpiry,
        planExpiryDate,
        status,
        banReason,
        customPrompt,
        resetDevice,
        adminNote,
        betaMember
    } = req.body;

    if (!username) return res.status(400).json({ success: false, error: 'Username required.' });

    // v91 (BugHunter DB P1-7 / backend F21): validate BEFORE touching the
    // document — a non-finite credits value used to flow into Math.max and
    // save NaN; a non-enum proPlan/status used to 500 the whole update.
    const { mapPlanToEnum, isValidProPlan } = require('../services/planService');
    let creditsNum = null;
    if (credits !== undefined) {
        creditsNum = Number(credits);
        // BUGHUNTER M5 (2026-12-31): negative/fractional credits
        // band — add(-50) balance zero se neeche le jata tha aur
        // fractional balance ledger ko kharab karta tha. Credits
        // hamesha poora number, 0 ya zyada (hadd 10,000,000).
        if (!Number.isFinite(creditsNum) || !Number.isInteger(creditsNum) || creditsNum < 0 || creditsNum > 10000000) {
            return res.status(400).json({ success: false, error: 'Credits poora number hona chahiye, 0 se 10,000,000 ke beech.' });
        }
    }
    let mappedPlan = null;
    if (proPlan !== undefined) {
        // Accept the marketing vocabulary too (PRO/VIP/LIFETIME) — mapped,
        // never assigned raw (BugHunter DB P0-1/P0-2).
        mappedPlan = mapPlanToEnum(proPlan);
        if (!isValidProPlan(mappedPlan)) {
            return res.status(400).json({ success: false, error: 'Invalid proPlan value.' });
        }
    }
    if (status !== undefined && !['active', 'banned'].includes(String(status))) {
        return res.status(400).json({ success: false, error: 'Status must be active or banned.' });
    }
    let expiryDate = undefined;
    if (planExpiryDate !== undefined) {
        if (planExpiryDate) {
            const d = new Date(planExpiryDate);
            if (isNaN(d.getTime())) {
                return res.status(400).json({ success: false, error: 'Invalid planExpiryDate.' });
            }
            expiryDate = d;
        } else {
            expiryDate = null;
        }
    }
    if (customPrompt !== undefined && typeof customPrompt === 'string' && customPrompt.length > 4000) {
        return res.status(400).json({ success: false, error: 'Custom prompt is too long (max 4000 chars).' });
    }
    // ADMIN USER EDIT (2026-12-06): display name from the panel's Edit
    // modal. Validated before touching the document, like the rest.
    let cleanName = undefined;
    if (name !== undefined) {
        if (typeof name !== 'string' || name.trim().length > 100) {
            return res.status(400).json({ success: false, error: 'Name must be a string of at most 100 characters.' });
        }
        cleanName = name.trim();
    }

    try {
        const user = await User.findOne({ username });
        if (!user) return res.status(404).json({ success: false, error: 'User not found.' });

        const oldCredits = user.credits || 0;
        let creditsDelta = 0;
        // v91: credits move atomically — add/deduct via a clamped pipeline
        // update (never below 0), 'set' via $set. No whole-doc save, so a
        // legacy out-of-enum document cannot 500 the update (DB P1-13).
        const set = {};
        let pipeline = null;
        if (creditsNum !== null) {
            if (creditAction === 'add') {
                pipeline = [{ $set: { credits: { $add: ['$credits', creditsNum] } } }];
                creditsDelta = creditsNum;
            } else if (creditAction === 'deduct') {
                pipeline = [{ $set: { credits: { $max: [0, { $subtract: ['$credits', creditsNum] }] } } }];
                // BUGHUNTER M5: ledger delta asal — balance se zyada
                // deduct par delta sirf utna jitna asal kata.
                creditsDelta = -Math.min(creditsNum, Math.max(0, oldCredits));
            } else {
                set.credits = Math.max(0, creditsNum);
                creditsDelta = set.credits - oldCredits;
            }
        }

        if (cleanName !== undefined) set.name = cleanName;
        if (isPro !== undefined) set.isPro = Boolean(isPro);
        // Expiry fix (2026-12-09): plan grant par expiry bhi sahi set
        // ho (monthly 30d / yearly 365d / lifetime null / trial saaf),
        // warna purani guzri date naye grant ko bhi band kar deti thi.
        // Admin ne expiry khud bheji ho to wahi chalegi (neeche).
        const { planGrantFields } = require('../services/premiumService');
        if (mappedPlan !== null) {
            Object.assign(set, planGrantFields(mappedPlan));
            // Consistency (2026-12-09 security fix): plan hi sach hai.
            // Trial/none set karna premium BAND karta hai (isPro=false)
            // chahe panel isPro bheje ya na bheje; paid plan premium
            // ON karta hai. Pehle trial set hota tha lekin isPro=true
            // reh jata tha — trial user ko premium haq milta raha.
        } else if (isPro !== undefined) {
            // Sirf isPro toggle aaye to plan bhi usi ke mutabiq karo,
            // warna trial+isPro / paid-plan+!isPro wali uljhan banti hai.
            const cur = String(user.proPlan || 'trial').toLowerCase();
            if (Boolean(isPro) && (cur === 'trial' || cur === 'none')) Object.assign(set, planGrantFields('monthly'));
            if (!Boolean(isPro) && ['monthly', 'yearly', 'lifetime'].includes(cur)) Object.assign(set, planGrantFields('trial'));
        }
        if (planExpiry !== undefined) set.planExpiry = planExpiry;
        if (expiryDate !== undefined) set.planExpiryDate = expiryDate;
        if (status !== undefined) set.status = status;
        if (banReason !== undefined) set.banReason = banReason;
        if (customPrompt !== undefined) set.customPrompt = customPrompt;
        if (betaMember !== undefined) set.betaMember = Boolean(betaMember);
        if (resetDevice === true) set.deviceId = '';
        // PHASE E: only positive grants grow lifetime-earned (deducts/sets-down do not).
        if (creditsDelta > 0) {
            const { computeSocialTag } = require('../services/socialTagService');
            set.creditsEarned = (Number(user.creditsEarned) || 0) + creditsDelta;
            set.tag = computeSocialTag(set.creditsEarned);
        }

        const updated = pipeline
            ? await User.findOneAndUpdate({ _id: user._id }, pipeline, { new: true })
            : (Object.keys(set).length > 0
                ? await User.findOneAndUpdate({ _id: user._id }, { $set: set }, { new: true })
                : user);
        // Pipeline path still needs the $set fields applied.
        let finalUser = updated;
        if (pipeline && Object.keys(set).length > 0) {
            finalUser = await User.findOneAndUpdate({ _id: user._id }, { $set: set }, { new: true });
        }
        if (!finalUser) return res.status(404).json({ success: false, error: 'User not found.' });

        // ADMIN POWER (2026-12-31): device reset aadha tha — sirf
        // deviceId khali hota tha, purani refresh session family
        // chalti rehti thi. Ab reset par saari refresh families +
        // linked-device session + stored Android JWT revoke, taake
        // purani session kahin na chale (set-password wala tareeqa).
        let sessionsRevoked = 0;
        if (resetDevice === true) {
            const now = new Date();
            const rt = await RefreshToken.updateMany(
                { userId: finalUser._id, revokedAt: null }, { $set: { revokedAt: now } });
            sessionsRevoked = rt.modifiedCount || 0;
            const Device = require('../models/Device');
            await Device.updateMany(
                { userId: finalUser._id },
                { $set: { sessionFamilyId: '', revokedAt: now } });
            // SECURITY M1: tokenVersion bump — purani device ke
            // saare bearer tokens bhi mar jayein.
            await User.updateOne({ _id: finalUser._id }, { $set: { token: '' }, $inc: { tokenVersion: 1 } });
            if (finalUser.token) {
                await revokeToken(finalUser.token, 'admin_device_reset');
                finalUser.token = '';
            }
        }

        // BUGHUNTER M5: ledger mein asal delta (final - purana),
        // andaza nahi.
        const actualDelta = creditsNum !== null ? (Number(finalUser.credits) || 0) - oldCredits : 0;
        if (actualDelta !== 0) {
            // Audit row is best-effort (BugHunter backend F7).
            try {
                await Transaction.create({
                    username: finalUser.username,
                    type: actualDelta > 0 ? 'admin_grant' : 'admin_deduct',
                    creditsChange: actualDelta,
                    newBalance: finalUser.credits,
                    plan: finalUser.proPlan,
                    planExpiry: finalUser.planExpiry,
                    description: adminNote || `Admin credit update (${actualDelta > 0 ? '+' : ''}${actualDelta})`,
                    adminUser: req.adminUser || '👑 Master Admin'
                });
            } catch (e) {
                console.error('[admin updateUser] audit row failed after grant:', e.message);
            }
        }

        // AUDIT 2026-12-31 (A5): poora document nahi — live session
        // token aur baqi hassas fields admin response se bahar.
        const safeUser = finalUser.toObject ? finalUser.toObject() : { ...finalUser };
        delete safeUser.token;
        delete safeUser.passwordHash;
        delete safeUser.customGeminiKey;
        delete safeUser.fcmToken;
        return res.json({ success: true, message: `Updated user '${username}' successfully.`, sessionsRevoked, user: safeUser });
    } catch (e) {
        return serverError(res, e);
    }
}

// ADMIN SET PASSWORD (2026-12-06) — admin sets a user's password from
// the panel. User order: the WhatsApp-OTP reset is retired from the
// app; a locked-out user talks to the admin on WhatsApp and the admin
// sets the new password here (the OTP backend code stays, inert).
// POST /api/admin/users/:id/set-password {newPassword, source}
// source 'web'|'app' picks the collection (same merged-list pattern as
// the webAuthController admin update/delete); missing source falls
// back web-first then app; an invalid source is a 400. The password is
// bcrypt-hashed with the same helper as register/login and ALL
// sessions are revoked exactly like the OTP reset flow did: app users
// lose every refresh-token row + the stored Android JWT (User.token,
// also pushed to RevokedToken); web users get passwordChangedAt, which
// the webAuth middleware enforces against the token's iat (web JWTs
// are stateless, so the timestamp IS the revocation). The password —
// plain or hashed — is NEVER logged, returned, or written to audit.
async function setUserPassword(req, res) {
    await connectToDatabase();
    const id = String(req.params.id || '');
    if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({ success: false, error: 'Invalid user id.' });
    }
    const newPassword = req.body && req.body.newPassword;
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
        return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' });
    }
    const source = req.body && req.body.source;
    if (source !== undefined && source !== null && source !== '' && source !== 'web' && source !== 'app') {
        return res.status(400).json({ success: false, error: 'Field "source" must be "web" or "app".' });
    }
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
    }
    try {
        // Explicit source wins; missing source (old cached panel) tries
        // WebUser first, then User — the row's own model is the match.
        let doc = null;
        let isApp = false;
        if (source === 'web') {
            doc = await WebUser.findById(id).select('email');
        } else if (source === 'app') {
            doc = await User.findById(id).select('username token');
            isApp = true;
        } else {
            doc = await WebUser.findById(id).select('email');
            if (!doc) {
                doc = await User.findById(id).select('username token');
                isApp = !!doc;
            }
        }
        if (!doc) return res.status(404).json({ success: false, error: 'User not found.' });

        const passwordHash = hashPassword(newPassword);
        if (isApp) {
            const oldToken = doc.token;
            await User.updateOne({ _id: doc._id }, { $set: { passwordHash, token: '', passwordChangedAt: new Date() }, $inc: { tokenVersion: 1 } }); // SECURITY M1: purane tokens mar jayein
            // Revoke ALL sessions: every PWA refresh family + the stored
            // Android JWT (same as the OTP reset flow).
            await RefreshToken.updateMany({ userId: doc._id }, { $set: { revokedAt: new Date() } });
            if (oldToken) await revokeToken(oldToken, 'admin_set_password');
        } else {
            await WebUser.updateOne(
                { _id: doc._id },
                { $set: { passwordHash, passwordChangedAt: new Date() } }
            );
        }

        // Audit: admin identity + target + timestamp (AdminAudit
        // createdAt) only — NEVER the password or its hash.
        try {
            await AdminAudit.create({
                adminId: req.adminUser || 'admin',
                action: 'admin_set_password',
                audience: isApp ? String(doc.username || '') : String(doc.email || ''),
                count: 1
            });
        } catch (e) {
            console.error('[admin setUserPassword] audit row failed:', e.message);
        }

        return res.json({
            success: true,
            message: 'Password updated. All existing sessions for this user were revoked.',
            source: isApp ? 'app' : 'web'
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// Get Transactions Audit Log
async function getTransactions(req, res) {
    await connectToDatabase();
    const { username, limit } = req.query;
    try {
        const query = username ? { username } : {};
        const transactions = await Transaction.find(query)
            .sort({ createdAt: -1 })
            .limit(Math.min(200, Number(limit) || 50))
            .lean();
        return res.json({ success: true, transactions });
    } catch (e) {
        return serverError(res, e);
    }
}

// Global Announcement Broadcast
async function broadcast(req, res) {
    await connectToDatabase();
    const { text } = req.body;
    if (!text) return res.status(400).json({ success: false, error: 'Message text required.' });

    const cleanText = String(text).trim();
    // 4A (M-P2-18): broadcast cap 1000 chars (plan §4.8 rule 5).
    if (cleanText.length > 1000) return res.status(400).json({ success: false, error: 'Broadcast is too long (max 1000 characters).' });
    try {
        const bcast = await ChatMessage.create({
            channel: 'global',
            sender: '👑 Owner',
            recipient: 'global',
            text: cleanText,
            isOwner: true,
            pinned: true,
            timestamp: Date.now()
        });

        await SupportMessage.create({
            sender: '👑 Admin Official',
            message: cleanText,
            isAdmin: true,
            // v91 (BugHunter backend F5): broadcasts are global by design —
            // flagged so getSupportMessages can show them without the bare
            // `isAdmin: true` clause that leaked every admin DM to everyone.
            broadcast: true,
            timestamp: Date.now()
        });

        let conf = await AppConfig.findOne({ key: 'global_config' });
        if (conf) {
            if (!conf.whiteLabel) conf.whiteLabel = {};
            conf.whiteLabel.announcementBanner = cleanText;
            await conf.save();
        }

        return res.json({ success: true, message: 'Broadcast sent globally to all users.', broadcast: bcast });
    } catch (e) {
        return serverError(res, e);
    }
}

// Send Direct Alert Message
async function sendDirectMessage(req, res) {
    await connectToDatabase();
    const { recipient, text } = req.body;
    if (!recipient || !text) return res.status(400).json({ success: false, error: 'Recipient and text required.' });

    const cleanRecipient = recipient.trim();
    const cleanText = String(text).trim();

    try {
        await ChatMessage.create({
            channel: '@' + cleanRecipient,
            sender: '👑 Owner',
            recipient: cleanRecipient,
            text: cleanText,
            isOwner: true,
            timestamp: Date.now()
        });

        await SupportMessage.create({
            sender: '👑 Owner Desk',
            // v91 (BugHunter backend F5): the recipient USERNAME belongs in
            // recipientUsername — the old code misused deviceId for it, which
            // made the message matchable by anyone passing ?deviceId=.
            recipientUsername: cleanRecipient,
            deviceId: '',
            message: cleanText,
            isAdmin: true,
            timestamp: Date.now()
        });

        return res.json({ success: true, message: `Direct notification sent to @${cleanRecipient}.` });
    } catch (e) {
        return serverError(res, e);
    }
}

// Review Payment Proof (Approve / Reject)
async function reviewPayment(req, res) {
    await connectToDatabase();
    const { proofId, approve, creditsToAdd, setPlan } = req.body;
    if (!proofId) return res.status(400).json({ success: false, error: 'Proof ID required.' });

    try {
        const proof = await PaymentProof.findById(proofId);
        if (!proof) return res.status(404).json({ success: false, error: 'Payment proof not found.' });

        if (proof.status !== 'pending') {
            return res.status(400).json({
                success: false,
                error: `Payment proof has already been ${proof.status}. Duplicate processing rejected.`,
                currentStatus: proof.status
            });
        }

        if (approve) {
            // ZD-AD-01 (2026-12-06): the grant is RE-DERIVED server-side
            // from the proof's package. requestedPlan/requestedCredits
            // were set server-side at submission from PLAN_PACKAGES
            // (creditController.submitPaymentProof) — never by the client.
            // A client-sent creditsToAdd/setPlan that disagrees with the
            // proof's package is REJECTED (400, proof stays pending)
            // instead of silently granting the wrong amount — the old
            // panel hardcoded 1000/MONTHLY for every proof. Deliberate
            // admin overrides go through the user Edit endpoint, not the
            // money button. (Supersedes BH-6's "creditsToAdd required":
            // the derived value is the server truth either way.)
            const { PLAN_PACKAGES } = require('./creditController');
            const pkg = PLAN_PACKAGES[String(proof.requestedPlan || '').toUpperCase()];
            const derivedCredits = pkg ? pkg.credits : Number(proof.requestedCredits);
            if (!Number.isFinite(derivedCredits) || derivedCredits <= 0) {
                return res.status(400).json({ success: false, error: 'This proof has no valid package credits. Reject it, or adjust the user via Edit.' });
            }
            if (creditsToAdd !== undefined && creditsToAdd !== null && Number(creditsToAdd) !== derivedCredits) {
                return res.status(400).json({ success: false, error: `Grant mismatch: this proof's package (${proof.requestedPlan}) grants ${derivedCredits} credits, not ${creditsToAdd}. Nothing was granted.` });
            }
            const grantedCredits = derivedCredits;
            // v91 (BugHunter DB P0-2): the plan vocabulary ('PRO'/'VIP'/
            // 'LIFETIME') was assigned raw to the strict proPlan enum — the
            // save threw ValidationError on EVERY default approval (500, proof
            // stuck pending). Map first, assign second.
            const { mapPlanToEnum, isCreditsOnlyPackage } = require('../services/planService');
            // OWNER PACKAGES (2026-12-04, BugHunter P2): a credit-bundle
            // proof (CREDITS_10/CREDITS_100) grants credits ONLY — no
            // isPro/proPlan/tier/expiry over-grant.
            const creditsOnly = isCreditsOnlyPackage(proof.requestedPlan);
            const derivedPlan = creditsOnly ? null : mapPlanToEnum(proof.requestedPlan || 'PRO');
            if (setPlan) {
                // Accept the proof's own package name (what the panel
                // sends) or any vocabulary mapping to the same enum plan.
                const samePackage = String(setPlan).trim().toUpperCase() === String(proof.requestedPlan || '').trim().toUpperCase();
                const sameEnum = !creditsOnly && mapPlanToEnum(setPlan) === derivedPlan;
                if (!samePackage && !sameEnum) {
                    return res.status(400).json({ success: false, error: `Grant mismatch: this proof's package is ${proof.requestedPlan}. Nothing was granted.` });
                }
            }
            const grantedPlan = derivedPlan;

            // v91 (BugHunter backend F8 / DB P1-4): CLAIM the proof atomically
            // FIRST (status:'pending' guard) — two concurrent approves used
            // to both pass the check and both grant. If the claim loses the
            // race, another admin already processed it.
            // AUDIT 2026-12-31 (A4): user pehle check karo — user na
            // mile to proof pending hi rahe, approved+credits-gayab na ho.
            const user = await User.findOne({ username: proof.username });
            if (!user) {
                return res.status(404).json({ success: false, error: 'Payment user not found. Proof is still pending.' });
            }
            const claimed = await PaymentProof.findOneAndUpdate(
                { _id: proof._id, status: 'pending' },
                { $set: { status: 'approved' } },
                { new: true }
            );
            if (!claimed) {
                return res.status(400).json({ success: false, error: 'Payment proof was already processed.' });
            }

            try {
                // v91: ONE atomic grant ($inc credits/earned + $set plan).
                const { computeSocialTag } = require('../services/socialTagService');
                const newEarned = (Number(user.creditsEarned) || 0) + grantedCredits;
                const setFields = { tag: computeSocialTag(newEarned) };
                if (!creditsOnly) {
                    // Expiry fix (2026-12-09): grant par expiry sahi set
                    // ho — pehle planExpiry hamesha 'Lifetime' likha jata
                    // tha aur planExpiryDate purani guzri date par reh
                    // kar naye grant ko bhi band kar deti thi.
                    const { planGrantFields } = require('../services/premiumService');
                    Object.assign(setFields, planGrantFields(grantedPlan));
                    setFields.tier = 'VIP';
                }
                const updatedUser = await User.findOneAndUpdate(
                    { _id: user._id },
                    {
                        $inc: { credits: grantedCredits, creditsEarned: grantedCredits },
                        $set: setFields
                    },
                    { new: true }
                );

                // Audit + notification rows are best-effort: the grant already
                // landed; a failure here must not 500 the approval (F7).
                try {
                    await Transaction.create({
                        username: user.username,
                        type: 'payment_approval',
                        creditsChange: grantedCredits,
                        newBalance: updatedUser ? updatedUser.credits : user.credits + grantedCredits,
                        plan: grantedPlan || proof.requestedPlan || '',
                        planExpiry: creditsOnly ? (user.planExpiry || '') : (setFields.planExpiry || ''),
                        description: `Payment Proof Approved (${proof.method.toUpperCase()} - PKR ${proof.amount}, TxID: ${proof.transactionId})`,
                        adminUser: req.adminUser || '👑 Master Admin'
                    });
                } catch (e) {
                    console.error('[reviewPayment] audit row failed after grant:', e.message);
                }
                try {
                    await ChatMessage.create({
                        channel: '@' + proof.username, // AUDIT F11: payment sab ko na dikhe
                        sender: '👑 Owner',
                        recipient: proof.username,
                        text: creditsOnly
                            ? `🎉 Congratulations! Your payment of PKR ${proof.amount} has been APPROVED. ${grantedCredits} Credits are active!`
                            : `🎉 Congratulations! Your payment of PKR ${proof.amount} has been APPROVED. ${grantedCredits} Credits & ${grantedPlan} Plan are active!`,
                        isOwner: true,
                        timestamp: Date.now()
                    });
                } catch (e) {
                    console.error('[reviewPayment] notify message failed:', e.message);
                }
                // GOLDEN-100 G2: WhatsApp payment-approved message
                // (fire-and-forget; phone on record only).
                try {
                    require('../services/whatsappService').notifyUserWhatsApp(user, 'payment_approved', {
                        credits: grantedCredits,
                        amount: proof.amount
                    });
                } catch (_) { /* notifications never fail a review */ }
            } catch (grantErr) {
                // A4: grant fail ho to proof pending wapas — retry mumkin.
                await PaymentProof.findOneAndUpdate(
                    { _id: proof._id, status: 'approved' },
                    { $set: { status: 'pending' } }
                ).catch(() => {});
                throw grantErr;
            }

            return res.json({ success: true, message: 'Payment approved.' });
        } else {
            // Reject path: claim atomically too (same double-processing guard).
            const claimed = await PaymentProof.findOneAndUpdate(
                { _id: proof._id, status: 'pending' },
                { $set: { status: 'rejected', adminNote: req.body.adminNote || 'Payment rejected by administrator.' } },
                { new: true }
            );
            if (!claimed) {
                return res.status(400).json({ success: false, error: 'Payment proof was already processed.' });
            }
            // GOLDEN-100 G2: WhatsApp payment-rejected message
            // (fire-and-forget; phone on record only).
            try {
                User.findOne({ username: proof.username }).select('username phone')
                    .then((u) => {
                        if (u) require('../services/whatsappService').notifyUserWhatsApp(u, 'payment_rejected', { amount: proof.amount });
                    })
                    .catch(() => { /* notifications never fail a review */ });
            } catch (_) { /* notifications never fail a review */ }
            return res.json({ success: true, message: 'Payment rejected.' });
        }
    } catch (e) {
        return serverError(res, e);
    }
}

// List Payments
async function listPayments(req, res) {
    await connectToDatabase();
    try {
        // SCREENSHOT RETENTION (2026-12-04): lazy purge — sweep any
        // screenshot older than 2 days before listing, so an expired
        // image is physically gone (and marked) even if the daily
        // cron has not run. Best-effort: never fails the list.
        await purgeExpiredScreenshotsSafe();
        // PAYMENT SCREENSHOT (2026-12-04): the list NEVER carries image
        // bytes (100 proofs x ~1 MB would explode the payload and spread
        // financial PII). Each row gets hasScreenshot + the submitter's
        // display name; the image itself is fetched one-by-one from
        // GET /api/admin/payments/:id/screenshot (admin-only).
        const proofs = await PaymentProof.find()
            .select('-screenshotData')
            .sort({ createdAt: -1 })
            .limit(100)
            .lean();
        const withShot = await PaymentProof.find(
            { screenshotData: { $nin: ['', null] } },
            { _id: 1 }
        ).lean();
        const shotIds = new Set(withShot.map((p) => String(p._id)));
        const usernames = [...new Set(proofs.map((p) => p.username).filter(Boolean))];
        const users = usernames.length
            ? await User.find({ username: { $in: usernames } }, { username: 1, name: 1 }).lean()
            : [];
        const nameByUsername = new Map(users.map((u) => [u.username, u.name || '']));
        const rows = proofs.map((p) => ({
            ...p,
            userName: nameByUsername.get(p.username) || '',
            hasScreenshot: shotIds.has(String(p._id)),
            // SCREENSHOT RETENTION (2026-12-04): honest per-row state —
            // 'available' | 'expired' (auto-deleted after 2 days) |
            // 'none'. screenshotData was excluded by the select above,
            // so derive from the id set + purge markers on the row.
            screenshotState: shotIds.has(String(p._id))
                ? 'available'
                : ((p.screenshotDeletedAt || p.screenshotDeleteReason) ? 'expired' : 'none')
        }));
        return res.json({ success: true, proofs: rows });
    } catch (e) {
        return serverError(res, e);
    }
}

// GET /api/admin/payments/:id/screenshot — one proof's screenshot image
// (base64 data URL). Admin-only via requireAdminAuth on the router.
// Contents are never logged.
// SCREENSHOT RETENTION (2026-12-04): screenshots auto-delete permanently
// 2 days after submission. An expired image is purged on the spot and
// answered 410 Gone with an honest 'expired' message — the bytes are
// NEVER served past the retention window.
async function getPaymentScreenshot(req, res) {
    await connectToDatabase();
    try {
        const id = String(req.params.id || '');
        if (!/^[a-f0-9]{24}$/i.test(id)) {
            return res.status(400).json({ success: false, error: 'Invalid payment id.' });
        }
        const proof = await PaymentProof.findById(id)
            .select('screenshotData createdAt screenshotDeletedAt screenshotDeleteReason')
            .lean();
        if (!proof) {
            return res.status(404).json({ success: false, error: 'No screenshot for this proof.' });
        }
        const state = screenshotState(proof);
        if (state === 'expired') {
            // Physically remove the bytes now (covers the gap between
            // sweeps), then answer honestly — never the image.
            await purgeScreenshotIfExpired(proof);
            return res.status(410).json({
                success: false,
                error: 'Screenshot expired — auto-deleted 2 days after submission.',
                screenshotState: 'expired'
            });
        }
        if (!proof.screenshotData) {
            return res.status(404).json({ success: false, error: 'No screenshot for this proof.' });
        }
        return res.json({ success: true, screenshotData: proof.screenshotData });
    } catch (e) {
        return serverError(res, e);
    }
}

// GET /api/admin/payments/purge-screenshots — daily Vercel Cron sweep
// (cron-secret auth ONLY, registered before the admin-auth wall in
// adminRoutes; see middleware/cronAuth.js). Permanently deletes the
// image bytes of every proof older than 2 days; records stay.
async function purgePaymentScreenshots(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    try {
        const purged = await purgeExpiredScreenshots();
        return res.json({ success: true, purged });
    } catch (e) {
        return serverError(res, e);
    }
}

// List Vouchers
async function listKeys(req, res) {
    await connectToDatabase();
    try {
        const keys = await RedeemKey.find().sort({ createdAt: -1 }).limit(150).lean();
        return res.json({ success: true, keys });
    } catch (e) {
        return serverError(res, e);
    }
}

// Create Bulk Voucher Keys
async function createKeys(req, res) {
    await connectToDatabase();
    const { count, prefix, credits, plan, isPro } = req.body;
    const num = Math.min(100, Math.max(1, Number(count) || 1));
    const pre = prefix ? String(prefix).toUpperCase() : 'VIP';
    const keys = [];
    let failed = 0;

    // v91 (BugHunter backend F25): the old loop aborted mid-batch on the
    // first duplicate-key E11000 with a 500 and no record of what was
    // created. Each key now retries with a fresh code; failures are counted.
    for (let i = 0; i < num; i++) {
        let created = null;
        for (let attempt = 0; attempt < 3 && !created; attempt++) {
            const randCode = crypto.randomBytes(9).toString('hex').toUpperCase(); // AUDIT: zyada entropy
            const keyStr = `${pre}-${randCode}`;
            try {
                created = await RedeemKey.create({
                    key: keyStr,
                    credits: Math.min(100000, Math.max(1, Number(credits) || 500)),
                    plan: plan || 'PRO',
                    isPro: isPro !== undefined ? Boolean(isPro) : true
                });
            } catch (e) {
                if (e && e.code === 11000) continue; // collision — fresh code
                throw e;
            }
        }
        if (created) keys.push(created.key);
        else failed += 1;
    }
    return res.json({ success: true, count: keys.length, failed, keys });
}

// SECURITY (2026-12-10): full config for the admin panel ONLY
// (requireAdminAuth wall in adminRoutes). The public /api/app/config
// no longer carries patchMethods internal ids, onlineTool.customPath
// or whatsappTemplates — the panel form loads those from here.
async function getAdminConfig(req, res) {
    await connectToDatabase();
    if (!isDbConnected()) {
        return res.status(503).json({ success: false, error: 'Database offline.' });
    }
    try {
        const conf = await AppConfig.findOne({ key: 'global_config' }).lean();
        const { PWA_METHODS, canonicalMethodId } = require('../patch/pwaMethods');
        // Legacy disabled/default ids 5-darjay catalog par canonical
        // karke bhejo, taake panel toggles sahi darjay par lagein.
        const rawPm = conf?.patchMethods || {};
        const catalogIds = new Set(PWA_METHODS.map((m) => m.id));
        const canonicalDefault = rawPm.defaultId ? canonicalMethodId(rawPm.defaultId) : null;
        return res.json({
            success: true,
            patchMethods: {
                disabledIds: [...new Set((Array.isArray(rawPm.disabledIds) ? rawPm.disabledIds : [])
                    .map((id) => canonicalMethodId(id))
                    .filter((id) => catalogIds.has(id)))],
                defaultId: catalogIds.has(canonicalDefault) ? canonicalDefault : null
            },
            // Method catalog for the App Control toggles — internal ids
            // go ONLY to the authenticated admin (never the public
            // config, never baked into the public admin.html).
            patchMethodCatalog: PWA_METHODS.map((m) => ({
                id: m.id, name: m.name, premium: !!m.premium,
                quality: m.quality || '', creditCost: m.creditCost || 1
            })),
            onlineTool: conf?.onlineTool || {},
            whatsappTemplates: conf?.whatsappTemplates || {},
            // Economy + AI form values (2026-12-24): the panel used to
            // load these from the public config / user-auth AI endpoint,
            // which never carried them — Save then overwrote live values
            // with stale form defaults. Defaults mirror AppConfig.
            defaultSignupCredits: conf?.defaultSignupCredits ?? 2,
            referralReward: conf?.referralReward ?? 5,
            referralNewUserBonus: conf?.referralNewUserBonus ?? 5,
            referralReferrerReward: conf?.referralReferrerReward ?? 5,
            referralMultiplier: conf?.referralMultiplier ?? 1,
            referralMaxPerDayPerReferrer: conf?.referralMaxPerDayPerReferrer ?? 20,
            transferMaxPerTx: conf?.transferMaxPerTx ?? 50,
            transferDailyCap: conf?.transferDailyCap ?? 100,
            defaultGlassEngine: conf?.defaultGlassEngine || 'liquid',
            currentModel: conf?.currentModel || '',
            // NEW YEAR OFFER haalat (2026-12-31) — tareekh hadd code mein.
            newYearOffer: await require('../services/newYearOffer').loadOfferState(),
            systemPrompt: conf?.systemPrompt || '',
            liveInstructions: conf?.liveInstructions ?? ''
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// Remote App Governance Config Update
async function updateConfig(req, res) {
    await connectToDatabase();
    const {
        maintenance,
        minAppVersion,
        latestAppVersion,
        updateUrl,
        updateNotes,
        forceUpdate,
        featureFlags,
        whiteLabel,
        defaultSignupCredits,
        referralReward,
        // R1/R2 (2026-12-05): referral split rates + transfer limits.
        referralNewUserBonus,
        referralReferrerReward,
        referralMultiplier,
        referralMaxPerDayPerReferrer,
        transferMaxPerTx,
        transferDailyCap,
        systemPrompt,
        currentModel,
        // Glass engine default (2026-12-06).
        defaultGlassEngine,
        liveInstructions,
        onlineTool,
        // GOLDEN-100 G2: WhatsApp message templates (admin panel form).
        whatsappTemplates,
        // Admin method control (2026-12-08).
        patchMethods
    } = req.body;

    // Glass engine default (2026-12-06): enum-validated up front so an
    // invalid value rejects the whole request with NO partial write.
    if (defaultGlassEngine !== undefined && !['simple', 'bilal', 'liquid', 'vaso', 'mix'].includes(defaultGlassEngine)) {
        return res.status(400).json({ success: false, error: 'defaultGlassEngine must be one of: simple, bilal, liquid, vaso, mix.' });
    }

    // v91 (BugHunter backend F21): reject non-finite numbers up front —
    // Number(NaN) used to flow into the doc and 500 on save.
    if (defaultSignupCredits !== undefined) {
        const dsc = Number(defaultSignupCredits);
        if (!Number.isFinite(dsc) || dsc < 0) {
            return res.status(400).json({ success: false, error: 'defaultSignupCredits must be a finite number >= 0.' });
        }
    }
    if (referralReward !== undefined) {
        const rr = Number(referralReward);
        if (!Number.isFinite(rr) || rr < 0) {
            return res.status(400).json({ success: false, error: 'referralReward must be a finite number >= 0.' });
        }
    }
    // R1/R2 (2026-12-05): same finite-number guard for the new economy knobs.
    // F-4 fix (2026-12-05): sane UPPER bounds enforced server-side (a typo
    // like 99999999 must not become a live reward rate). 0 is meaningful:
    // referral bonus/reward 0 = no grant; referralMaxPerDayPerReferrer 0 =
    // no daily cap; transfer caps 0 = transfers disabled (kill-switch).
    const ECONOMY_BOUNDS = {
        referralNewUserBonus: 1000,
        referralReferrerReward: 1000,
        referralMultiplier: 10,
        referralMaxPerDayPerReferrer: 10000,
        transferMaxPerTx: 100000,
        transferDailyCap: 1000000
    };
    for (const [field, value] of Object.entries({
        referralNewUserBonus, referralReferrerReward, referralMultiplier,
        referralMaxPerDayPerReferrer, transferMaxPerTx, transferDailyCap
    })) {
        if (value !== undefined) {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 0 || n > ECONOMY_BOUNDS[field]) {
                return res.status(400).json({ success: false, error: `${field} must be a finite number between 0 and ${ECONOMY_BOUNDS[field]}.` });
            }
        }
    }
    // P2 M1: version fields must be semver (x.y.z) — a free-text value
    // like "3.5.044" once reached the DB and broke update comparison.
    const { isValidVersionName } = require('../config/appVersion');
    for (const [field, value] of [['minAppVersion', minAppVersion], ['latestAppVersion', latestAppVersion]]) {
        if (value !== undefined && !isValidVersionName(String(value))) {
            return res.status(400).json({ success: false, error: field + ' must be a version like 1.0.142.' });
        }
    }

    try {
        // v91 (BugHunter DB P1-9): get-or-create via atomic upsert — the old
        // findOne + `new AppConfig` + save() raced on cold starts (two
        // serverless invocations -> E11000 on the unique key -> 500).
        let conf = await AppConfig.findOneAndUpdate(
            { key: 'global_config' },
            { $setOnInsert: { key: 'global_config' } },
            { upsert: true, new: true }
        );

        const set = {};
        if (maintenance) {
            set.maintenance = {
                ...((conf.maintenance && typeof conf.maintenance.toObject === 'function') ? conf.maintenance.toObject() : (conf.maintenance || {})),
                ...maintenance,
                countdownEnd: maintenance.countdownEnd ? new Date(maintenance.countdownEnd) : conf.maintenance?.countdownEnd
            };
        }
        if (minAppVersion !== undefined) set.minAppVersion = String(minAppVersion).trim();
        if (latestAppVersion !== undefined) set.latestAppVersion = String(latestAppVersion).trim();
        if (updateUrl !== undefined) set.updateUrl = String(updateUrl).trim();
        if (updateNotes !== undefined) set.updateNotes = String(updateNotes).trim();
        if (forceUpdate !== undefined) set.forceUpdate = Boolean(forceUpdate);
        if (featureFlags !== undefined) set.featureFlags = { ...conf.featureFlags, ...featureFlags };
        if (whiteLabel !== undefined) set.whiteLabel = { ...conf.whiteLabel, ...whiteLabel };
        if (defaultSignupCredits !== undefined) set.defaultSignupCredits = Number(defaultSignupCredits);
        if (referralReward !== undefined) set.referralReward = Number(referralReward);
        // R1/R2 (2026-12-05): referral split rates + transfer limits.
        if (referralNewUserBonus !== undefined) set.referralNewUserBonus = Math.floor(Number(referralNewUserBonus));
        if (referralReferrerReward !== undefined) set.referralReferrerReward = Math.floor(Number(referralReferrerReward));
        if (referralMultiplier !== undefined) set.referralMultiplier = Number(referralMultiplier);
        if (referralMaxPerDayPerReferrer !== undefined) set.referralMaxPerDayPerReferrer = Math.floor(Number(referralMaxPerDayPerReferrer));
        if (transferMaxPerTx !== undefined) set.transferMaxPerTx = Math.floor(Number(transferMaxPerTx));
        if (transferDailyCap !== undefined) set.transferDailyCap = Math.floor(Number(transferDailyCap));
        if (systemPrompt !== undefined) set.systemPrompt = systemPrompt;
        if (currentModel !== undefined) set.currentModel = currentModel;
        // Glass engine default (2026-12-06): value already enum-validated above.
        if (defaultGlassEngine !== undefined) set.defaultGlassEngine = defaultGlassEngine;
        // VOXPILOT PHASE 2 (v58): admin-editable Live custom instructions.
        if (liveInstructions !== undefined) set.liveInstructions = String(liveInstructions).slice(0, 4000);
        if (onlineTool !== undefined && onlineTool !== null && typeof onlineTool === 'object') {
            const prev = (conf.onlineTool && typeof conf.onlineTool.toObject === 'function')
                ? conf.onlineTool.toObject() : (conf.onlineTool || {});
            const next = { ...prev };
            if (onlineTool.enabled !== undefined) next.enabled = Boolean(onlineTool.enabled);
            if (onlineTool.minCredits !== undefined) {
                const mc = Number(onlineTool.minCredits);
                if (Number.isFinite(mc) && mc >= 0) next.minCredits = mc;
            }
            if (onlineTool.theme !== undefined) {
                next.theme = onlineTool.theme === 'light' ? 'light' : 'neon-dark';
            }
            if (onlineTool.customPath !== undefined) {
                let p = String(onlineTool.customPath).trim().toLowerCase()
                    .replace(/[^a-z0-9-]/g, '').replace(/^-+|-+$/g, '');
                if (p && p !== 'api' && p !== 'admin') next.customPath = p;
            }
            set.onlineTool = next;
        }

        // GOLDEN-100 G2: WhatsApp templates — per-key merge, 1000-char
        // cap each; empty string restores the built-in default.
        if (whatsappTemplates !== undefined && whatsappTemplates !== null && typeof whatsappTemplates === 'object') {
            const { TEMPLATE_KEYS } = require('../services/whatsappService');
            const prev = (conf.whatsappTemplates && typeof conf.whatsappTemplates.toObject === 'function')
                ? conf.whatsappTemplates.toObject() : (conf.whatsappTemplates || {});
            const next = { ...prev };
            for (const key of TEMPLATE_KEYS) {
                if (whatsappTemplates[key] !== undefined) {
                    next[key] = String(whatsappTemplates[key]).slice(0, 1000);
                }
            }
            set.whatsappTemplates = next;
        }

        // Admin method control (2026-12-08): validated as a whole —
        // unknown ids dropped, never all-off, default never off.
        if (patchMethods !== undefined) {
            const { normalizePatchMethods } = require('../patch/pwaMethods');
            const checked = normalizePatchMethods(patchMethods);
            if (checked.error) {
                return res.status(400).json({ success: false, error: checked.error });
            }
            set.patchMethods = checked.value;
        }

        // Targeted $set — no whole-doc save (DB P1-13 revalidation hazard).
        conf = Object.keys(set).length > 0
            ? await AppConfig.findOneAndUpdate({ key: 'global_config' }, { $set: set }, { new: true })
            : conf;
        return res.json({ success: true, message: 'System Governance & Upgrade Configuration saved successfully.', config: conf });
    } catch (e) {
        return serverError(res, e);
    }
}

// ADMIN ECONOMY OVERVIEWS (2026-12-05) — referral + transfer visibility
// for the admin panel. Read-only aggregates over the existing Referral
// rows and Transaction ledger (transfer_out rows). Admin-only via
// requireAdminAuth on the router. No balances are exposed beyond the
// usernames/amounts already visible in the transactions view.

// GET /api/admin/referral/overview — totals, top referrers, recent events.
async function getReferralOverview(req, res) {
    await connectToDatabase();
    try {
        const [totals] = await Referral.aggregate([
            { $match: { status: 'applied' } },
            {
                $group: {
                    _id: null,
                    totalReferrals: { $sum: 1 },
                    // Split fields on R1+ rows; legacy rows carry only
                    // creditsAwarded (total of both sides).
                    newUserCredits: { $sum: { $ifNull: ['$referredCredits', 0] } },
                    referrerCredits: { $sum: { $ifNull: ['$referrerCredits', 0] } },
                    totalCreditsAwarded: { $sum: { $ifNull: ['$creditsAwarded', 0] } }
                }
            }
        ]);
        const topReferrers = await Referral.aggregate([
            { $match: { status: 'applied' } },
            {
                $group: {
                    _id: '$referrerUsername',
                    referrals: { $sum: 1 },
                    creditsEarned: {
                        $sum: {
                            $cond: [
                                { $ne: ['$referrerCredits', null] },
                                '$referrerCredits',
                                { $floor: { $divide: [{ $ifNull: ['$creditsAwarded', 0] }, 2] } }
                            ]
                        }
                    }
                }
            },
            { $sort: { referrals: -1, creditsEarned: -1 } },
            { $limit: 10 }
        ]);
        const recent = await Referral.find({ status: 'applied' })
            .sort({ createdAt: -1 })
            .limit(20)
            .select('referrerUsername referredUsername creditsAwarded referrerCredits referredCredits createdAt')
            .lean();
        return res.json({
            success: true,
            overview: {
                totalReferrals: totals?.totalReferrals || 0,
                newUserCreditsGranted: totals?.newUserCredits || 0,
                referrerCreditsGranted: totals?.referrerCredits || 0,
                totalCreditsGranted: totals?.totalCreditsAwarded || 0,
                topReferrers: topReferrers.map((t) => ({
                    username: t._id || '',
                    referrals: t.referrals,
                    creditsEarned: t.creditsEarned
                })),
                recent: recent.map((r) => ({
                    referrerUsername: r.referrerUsername || '',
                    referredUsername: r.referredUsername || '',
                    referrerCredits: r.referrerCredits != null ? r.referrerCredits : Math.floor((Number(r.creditsAwarded) || 0) / 2),
                    referredCredits: r.referredCredits != null ? r.referredCredits : Math.ceil((Number(r.creditsAwarded) || 0) / 2),
                    createdAt: r.createdAt
                }))
            }
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// GET /api/admin/transfers/overview — totals + recent transfers.
// transfer_out ledger rows are the source (one per successful send);
// the receiver username is parsed from the ledger description
// ("Sent N credits to @username") written by transferCredits.
async function getTransfersOverview(req, res) {
    await connectToDatabase();
    try {
        const [totals] = await Transaction.aggregate([
            { $match: { type: 'transfer_out' } },
            {
                $group: {
                    _id: null,
                    totalTransfers: { $sum: 1 },
                    totalTransferred: { $sum: { $abs: '$creditsChange' } }
                }
            }
        ]);
        const recent = await Transaction.find({ type: 'transfer_out' })
            .sort({ createdAt: -1 })
            .limit(20)
            .select('username creditsChange description createdAt')
            .lean();
        return res.json({
            success: true,
            overview: {
                totalTransfers: totals?.totalTransfers || 0,
                totalTransferred: totals?.totalTransferred || 0,
                recent: recent.map((t) => {
                    const m = /to @([A-Za-z0-9_.-]+)/.exec(String(t.description || ''));
                    return {
                        fromUsername: t.username || '',
                        toUsername: m ? m[1] : '',
                        amount: Math.abs(Number(t.creditsChange) || 0),
                        createdAt: t.createdAt
                    };
                })
            }
        });
    } catch (e) {
        return serverError(res, e);
    }
}

module.exports = {
    adminLogin,
    adminLogout,
    getTelemetry,
    getUsers,
    updateUser,
    setUserPassword,
    getTransactions,
    broadcast,
    sendDirectMessage,
    reviewPayment,
    listPayments,
    getPaymentScreenshot,
    purgePaymentScreenshots,
    listKeys,
    createKeys,
    updateConfig,
    getAdminConfig,
    getReferralOverview,
    getTransfersOverview,
    USER_LIST_FIELDS
};

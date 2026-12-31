const mongoose = require('mongoose');

const UserSchema = new mongoose.Schema({
    username: { type: String, unique: true, required: true, index: true },
    name: { type: String, default: '' },
    email: { type: String, default: '' },
    phone: { type: String, default: '', index: true },
    // PHASE B — Kamal ID (masked display ID, safe to show) + language pref.
    displayKamalId: { type: String, default: '' },
    preferredLanguage: { type: String, enum: ['en', 'ur', 'pa'], default: 'en' },
    // AUTO-DOWNLOAD SETTING (2026-12-29 user order): patch ke baad
    // output khud download ho ya nahi — server-side save taake har
    // device/browser par wahi setting mile. Default OFF; legacy rows
    // mein field nahi hota, readers false samajhte hain.
    autoDownload: { type: Boolean, default: false },
    // SECURITY: never returned by default — must be explicitly selected.
    passwordHash: { type: String, required: true, select: false },
    // ANTIGRAVITY LOGIN (2026-12-02): true only for accounts CREATED via
    // Google Sign-In (POST /api/auth/google). Password register stores the
    // email unverified, so a Google sign-in must never silently land in a
    // password-created account that merely claims the same email
    // (pre-hijack) — googleLogin answers 409 for those instead.
    googleLinked: { type: Boolean, default: false },
    // ADMIN WEB-USERS FIX (2026-12-04): which client created the account
    // ('web' | 'android' | 'ios' | 'vidvip'), from the x-kamaal-client header at
    // register time. '' = unknown (all pre-existing rows + clients that
    // don't send the header). Display/filter marker only — never auth.
    registeredVia: { type: String, default: '' },
    token: { type: String, default: '' },
    deviceId: { type: String, default: '', index: true },
    credits: { type: Number, default: 2 },
    // R2 (2026-12-05) — promotional/referral credits: the NON-transferable
    // subset of `credits` (total spendable = purchased + promo; `credits`
    // stays the single balance the hold/commit paths read, unchanged).
    // Migration choice: pre-existing balances are purchased/transferable,
    // so this defaults to 0. Referral rewards increment BOTH fields.
    // Invariant: 0 <= promoCredits <= credits (enforced in ledgerService).
    promoCredits: { type: Number, default: 0 },
    // DECEMBER SPECIAL (2026-12-10): daily free-credit claim guard.
    // promoClaimDate = Asia/Karachi YYYY-MM-DD of last claim (one claim
    // per user per day, atomic). promoExpiringCredits = subset of
    // promoCredits granted by the campaign that expires at
    // promoExpiresAt (claim + 24h); spends shrink it first (ledger),
    // the lazy sweep removes whatever is left after expiry.
    promoClaimDate: { type: String, default: '' },
    promoDeviceHash: { type: String, default: '', index: true },
    promoExpiresAt: { type: Date, default: null },
    promoExpiringCredits: { type: Number, default: 0 },
    // P-1b (D-12c, HOLD MODEL): optimistic-concurrency sequence for
    // authorize-patch. Only authorize mints PatchAuthorization rows, and
    // the count-live-holds -> mint sequence is serialized by an atomic
    // findOneAndUpdate guarded on the observed holdSeq (loser retries and
    // re-counts), so two concurrent authorizes for the last credit cannot
    // both succeed. Bumped ONLY by authorize-patch, never by confirm /
    // release / recipe-consume (those only shrink the live-hold count).
    holdSeq: { type: Number, default: 0 },
    // Credits CRITICAL/HIGH fix (2026-12-16): authorize mutex. The old
    // holdSeq CAS only serialized the sequence bump, NOT count->mint, so
    // two concurrent authorizes could both see the last credit available
    // and both mint. holdLockUntil/holdLockId are a short-TTL per-user
    // lock held across count+mint (shared by patch + live authorize).
    holdLockUntil: { type: Date, default: null },
    holdLockId: { type: String, default: '' },
    // PHASE E — lifetime credits earned (drives TAG/LEVEL badges via
    // socialTagService.computeSocialTag); `tag` is a persisted convenience
    // recomputed on every credit grant. fcmToken is stored only (E5).
    creditsEarned: { type: Number, default: 0 },
    tag: { type: String, default: 'Desi Tadka' },
    fcmToken: { type: String, default: '', select: false },
    isPro: { type: Boolean, default: false },
    // BETA MEMBERSHIP (Story Video v2, Phase A — 2026-10-21): admin-approved
    // flag (admin panel toggle). Gates beta features server-side — e.g. the
    // structured/XML path in /api/chat returns 403 BETA_REQUIRED without it.
    betaMember: { type: Boolean, default: false },
    proPlan: { type: String, enum: ['none', 'trial', 'monthly', 'yearly', 'lifetime'], default: 'trial' },
    // v91 (BugHunter DB P2-23): trial users had planExpiry 'Lifetime' — a
    // contradiction (trial is not lifetime). Trial now has no expiry string.
    planExpiry: { type: String, default: '' },
    planExpiryDate: { type: Date, default: null },
    tier: { type: String, default: 'FREE' },
    status: { type: String, enum: ['active', 'banned'], default: 'active' },
    banReason: { type: String, default: '' },
    role: { type: String, enum: ['user', 'admin', 'reseller', 'vip'], default: 'user' },
    referralCode: { type: String, default: '' },
    referredBy: { type: String, default: '' },
    customPrompt: { type: String, default: '' },
    // SECURITY: the user's private Gemini key — never returned by default.
    customGeminiKey: { type: String, default: '', select: false },
    socialLinks: {
        tiktok: { type: String, default: '' },
        instagram: { type: String, default: '' },
        youtube: { type: String, default: '' },
        bio: { type: String, default: '' }
    },
    // VIDVIP Phase 4 (2026-12-27): one-time trial — 2 free watermark-free
    // Vidvip exports per account, ever (user faisla; the 3-day Pro trial
    // plan is superseded). vidvipTrialUsed only ever increments atomically
    // at confirm-export, capped at 2 in the update filter. Legacy rows
    // without the field read as 0. vidvipTrialClaimTags holds the stable
    // per-token claim tags already counted, so a crashed/repeated trial
    // confirm can never count the same export twice.
    vidvipTrialUsed: { type: Number, default: 0 },
    vidvipTrialClaimTags: { type: [String], default: [] },
    // NEW YEAR OFFER (2026-12-31): 1-3 Jan 2027 roz 2 free patch.
    // newYearOfferDate = PKT tareekh jis din count chala,
    // newYearOfferUsed = us din kitni free patch confirm huin,
    // claimTags = har confirm ka stable nishan (double count na ho),
    // offerDeviceHash/offerDeviceDate = device par roz ki hadd.
    newYearOfferDate: { type: String, default: '' },
    newYearOfferUsed: { type: Number, default: 0 },
    newYearOfferClaimTags: { type: [String], default: [] },
    stats: {
        videosPatched: { type: Number, default: 0 },
        videosEnhanced4K: { type: Number, default: 0 },
        // VIDVIP Phase 4: Vidvip exports counted apart from Kamaal patches.
        vidvipExports: { type: Number, default: 0 },
        totalBandwidthBytes: { type: Number, default: 0 }
    },
    // SECURITY M1 (2026-12-31): tokenVersion — password reset /
    // admin set-password / logout-everywhere / device reset par +1
    // hota hai; JWT ka tv claim is se mel na khaye to token mar
    // jata hai (purane bearer tokens zinda nahi rehte). Legacy rows
    // mein field nahi = 0, aur tv-baghair purana token bhi 0 gina
    // jata hai — pehle bump tak chalta hai, us ke baad relogin.
    tokenVersion: { type: Number, default: 0 },
    passwordChangedAt: { type: Date, default: null },
    // LIVE QUOTA (2026-12-31): roz ke Live mint gin-ti (PKT tareekh).
    // Free/Trial 1 mint/day (10 min session window), Premium 12/day
    // (2 ghante). Reconnect re-mint gin-ti nahi barhata.
    liveUsageDate: { type: String, default: '' },
    liveMintsToday: { type: Number, default: 0 },
    lastActiveAt: { type: Date, default: Date.now },
    createdAt: { type: Date, default: Date.now }
});

// PHASE B — phone uniqueness that does not break existing rows: the partial
// unique index only applies to documents carrying a real phone number, so
// legacy '' values never collide.
UserSchema.index({ phone: 1 }, { unique: true, partialFilterExpression: { phone: { $ne: '' } } });

// v91 (BugHunter DB P1-16): hot-query indexes. Email gets the same partial-
// unique treatment as phone (real emails unique, legacy '' rows unaffected).
UserSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $ne: '' } } });
UserSchema.index({ referralCode: 1 });
UserSchema.index({ createdAt: -1 });
UserSchema.index({ lastActiveAt: -1 });
UserSchema.index({ isPro: 1 });

module.exports = mongoose.models.User || mongoose.model('User', UserSchema);

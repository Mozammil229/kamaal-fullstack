const express = require('express');
const cors = require('cors');
const path = require('path');

const authRoutes = require('./routes/authRoutes');
const creditRoutes = require('./routes/creditRoutes');
const configRoutes = require('./routes/configRoutes');
const chatRoutes = require('./routes/chatRoutes');
const aiRoutes = require('./routes/aiRoutes');
const userRoutes = require('./routes/userRoutes');
const adminRoutes = require('./routes/adminRoutes');
// Kamaal API track (2026-11-05): public API, kml_ key auth, credit-gated.
const kamaalApiRoutes = require('./routes/kamaalApiRoutes');
const onlineToolRoutes = require('./routes/onlineToolRoutes');
// PHASE C — Admin messaging (blueprint §6/§7).
const messageRoutes = require('./routes/messageRoutes');
// Crash reports (app one-tap send, JWT-authenticated POST /api/crash-reports).
const crashReportRoutes = require('./routes/crashReportRoutes');
// v66 — Wink AI video enhance (stateless JSON proxy; server never gets video bytes).
const winkRoutes = require('./routes/winkRoutes');
// 4A (M-P2-12): the temporary S5 C1 subtitles probe route was deleted here.
// PATCHER SITE — web users (2026-11-09): POST /api/web/register, POST
// /api/web/login, GET /api/web/me (web JWT), /api/web/admin/* (admin JWT).
// Separate collection/auth from the app — see src/models/WebUser.js.
const webRoutes = require('./routes/webRoutes');
// Donut feed (YouTube Data API nightly cache): GET /api/donut/feed,
// GET|POST /api/donut/refresh (Vercel Cron secret or admin auth).
const donutRoutes = require('./routes/donutRoutes');
// NEWS MODE N1 + N2 — Google News RSS headlines: GET /api/news,
// GET /api/news/search?q=. Public (no JWT); mounted BEFORE socialRoutes
// for the same reason as donutRoutes (socialRoutes' blanket
// router.use(authenticateUser) would 401 these open endpoints).
const newsRoutes = require('./routes/newsRoutes');
const deviceRoutes = require('./routes/deviceRoutes');
// P5 A11 — shop price live search: GET /api/shop/search?q= (auth).
const shopRoutes = require('./routes/shopRoutes');
const referralRoutes = require('./routes/referralRoutes');
// PHASE F — server-side patcher: POST /api/patch/request, POST /api/patch/apply.
const patchRoutes = require('./routes/patchRoutes');
// FLOW ENGINE X P13 — cross-device sync: /api/flow/sync/*, /api/flow/templates/*, /api/flow/workspaces/*.
const flowSyncRoutes = require('./routes/flowSyncRoutes');
// PHASE E — Social app: threads/messages/feed/stories/contacts (blueprint E1/E2/E3/E5).
const socialRoutes = require('./routes/socialRoutes');
// MULTI-AGENT P1 — ops audit trail: POST/GET /api/ops/audit (internal key
// or admin JWT). Mounted before socialRoutes (see mount comment below).
const opsRoutes = require('./routes/opsRoutes');
// PROFILE ARCHITECTURE (2026-12-02) — encrypted PWA patch-engine key:
// GET /api/engine/key (JWT-authenticated, fail-closed when unconfigured).
const engineRoutes = require('./routes/engineRoutes');
// TIKTOK ANALYZER (2026-12-02) — Mode A oEmbed proxy:
// GET /api/tiktok/profile, GET /api/tiktok/video (JWT + rate-limited).
const tiktokRoutes = require('./routes/tiktokRoutes');
const authController = require('./controllers/authController');
const { authenticateUser } = require('./middleware/auth');
const { loginRateLimit, registerRateLimit, loginUserRateLimit } = require('./routes/authRoutes');

const app = express();

// 4A (M-P1-03): CORS allowlist replaces origin:'*' + credentials:true.
// Origins come from CORS_ALLOWED_ORIGINS (comma-separated). Default: the live
// Vercel API origin only — the PWA origin is added by the operator once
// hosting (H-01) is answered. Requests with no Origin (Android app, curl)
// are always allowed; a disallowed Origin gets no ACAO header.
// Locked origins are ALWAYS allowed; CORS_ALLOWED_ORIGINS only ADDS
// more (2026-12-24: the production env value predated kammal.groups.id
// / mozammil229.github.io and silently overrode the code default).
const CORS_ALLOWED_ORIGINS = [...new Set([
    'https://kamaal-fullstack-ten.vercel.app',
    'https://kamaal-patcher-antigravity.vercel.app',
    'https://kammal.groups.id',
    'https://mozammil229.github.io',
    ...(process.env.CORS_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)
])];
// ANTIGRAVITY LOGIN (2026-12-02): local dev origins for the Antigravity PWA
// (Vite dev/preview) — non-production only, never widened on Vercel.
if (process.env.NODE_ENV !== 'production') {
    for (const devOrigin of ['http://localhost:5173', 'http://localhost:4173', 'http://127.0.0.1:5173', 'http://127.0.0.1:4173']) {
        if (!CORS_ALLOWED_ORIGINS.includes(devOrigin)) CORS_ALLOWED_ORIGINS.push(devOrigin);
    }
}
app.use(cors({
    origin: (origin, cb) => {
        if (!origin) return cb(null, true);
        if (CORS_ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
        return cb(null, false);
    },
    credentials: true
}));
// 4A (M-P2-16): security headers. HSTS only once HTTPS is enforced end-to-end.
// 4D (W2): CSP ENFORCED (was Report-Only in 4A). Directives per audit §4.8
// rule 9. style-src 'self' WITHOUT 'unsafe-inline': the PWA's React style={}
// props compile to CSSOM assignments (el.style.*), which CSP does not block —
// proven by built-bundle grep (0 `style=` attributes, 0 setAttribute('style'),
// 0 <style> in dist/index.html; only .style.*= assignments). The <style> in
// dist/offline.html is served by the PWA host, not this API, so this header
// never governs it. SW + Three.js chunks are same-origin (ARCHITECTURE.md),
// so script-src 'self' cannot block them. connect-src gains PWA_API_ORIGIN
// when the operator sets it (see .env.example); the PWA origin itself is NOT
// hardcoded here — it is added via CORS_ALLOWED_ORIGINS once H-01 is answered.
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer-when-downgrade');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), payment=()');
    const proto = req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http');
    if (proto === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    const pwaApiOrigin = String(process.env.PWA_API_ORIGIN || '').trim();
    const connectSrc = ['\'self\'', 'https://kamaal-fullstack-ten.vercel.app']
        .concat(/^https?:\/\/[^\s;,]+$/.test(pwaApiOrigin) ? [pwaApiOrigin] : [])
        .join(' ');
    res.setHeader('Content-Security-Policy',
        `default-src 'self'; script-src 'self'; style-src 'self'; connect-src ${connectSrc}; img-src 'self' data: https:; media-src 'self' blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'self'`);
    next();
});
// v91 (BugHunter backend F28): the JSON body limit was 15MB — far above
// anything the API accepts (largest legit JSON payload is a 64KB crash
// stack trace). 4MB caps abuse (oversized message/recipe bodies) early.
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true, limit: '4mb' }));
// 4A (M-P2-18): server-side input validation layer (caps, numeric checks, clamps).
const { validateInput } = require('./middleware/validateInput');
app.use(validateInput);
// ---- 4D (PWA cookie auth) — CSRF guard ---------------------------------
// Global on /api, AFTER express.json (above). It enforces ONLY when the
// request carries the `kamaal_access` cookie, so Bearer/anonymous traffic
// (Android app, public routes) is unaffected. W2 owns the CORS/headers
// block above — this block does not touch it.
const { csrfGuard } = require('./middleware/csrfGuard');
app.use('/api', csrfGuard);
// ---- end 4D CSRF guard --------------------------------------------------

// Request logging in development
if (process.env.NODE_ENV !== 'production') {
    app.use((req, res, next) => {
        console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
        next();
    });
}

// 1. Core API Route Mounts
app.use('/api/auth', authRoutes);
app.use('/api', creditRoutes);
// PROFILE ARCHITECTURE (2026-12-02): GET /api/engine/key.
app.use('/api', engineRoutes);
// TIKTOK ANALYZER (2026-12-02): GET /api/tiktok/profile + /video.
app.use('/api', tiktokRoutes);
app.use('/api', configRoutes);
app.use('/api', chatRoutes);
app.use('/api', aiRoutes);
app.use('/api', userRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/v1', kamaalApiRoutes);
app.use('/api', onlineToolRoutes);
// PHASE B — Kamal ID device identity (matches the /api/* convention).
app.use('/api/device', deviceRoutes);
// PHASE D — referrals: POST /api/referral/apply, GET /api/referral/my.
app.use('/api/referral', referralRoutes);
// PHASE F — server-side patch recipes (methods live on the server, not in the APK).
app.use('/api/patch', patchRoutes);
// FLOW ENGINE X P13 — cross-device sync (opaque encrypted blobs + allowlisted metadata).
app.use('/api/flow', flowSyncRoutes);
// PHASE E — social: /api/social/* + /api/user/fcm-token (auth-only, JWT identity).
// NOTE: donutRoutes is mounted BEFORE socialRoutes on purpose — socialRoutes
// has a blanket router.use(authenticateUser) that rejects ANY non-user-JWT
// Authorization header, which would 401 the Vercel Cron secret and the
// admin JWT on /api/donut/refresh before cronOrAdminAuth ever runs.
// (Caught by the local boot test 2026-10-28: both refresh auth paths 401'd.)
app.use('/api', donutRoutes);
// NEWS MODE: /api/news + /api/news/search (public; see newsRoutes.js).
app.use('/api', newsRoutes);
// P5 A11 shop search (auth inside route).
app.use('/api', shopRoutes);
// MULTI-AGENT P1 — ops audit trail: POST/GET /api/ops/audit (internal key
// or admin JWT; see opsRoutes.js). Mounted BEFORE socialRoutes on purpose —
// same reason as donutRoutes above: socialRoutes' blanket
// router.use(authenticateUser) would 401 the ops internal-key Bearer before
// opsAuth ever runs.
app.use('/api', opsRoutes);
// 4A (M-P2-12): the temporary S5 C1 subtitles probe route was deleted.
// The comment below belonged to its mount; the web-auth mount follows.
// socialRoutes on purpose: socialRoutes' blanket router.use(authenticateUser)
// would 401 the admin x-admin-key Bearer before requireAdminAuth ever runs
// (same trap as donut/news/ops — see their mount comments).
// PATCHER SITE — web auth. Mounted at /api/web (not /api — the /api
// aliases below must keep serving the APP auth) and BEFORE socialRoutes
// on purpose (same trap as probe/donut/news/ops): socialRoutes' blanket
// router.use(authenticateUser) would 401 the web JWT on /api/web/me and
// the admin-JWT Bearer on /api/web/admin/* before the web middleware
// ever runs.
app.use('/api/web', webRoutes);
// ---- 4D (PWA cookie auth) — ONE mount block -----------------------------
// POST /api/pwa/auth/login|refresh|logout|logout-everywhere (same app
// users as Android; see src/routes/pwaAuthRoutes.js). Mounted BEFORE
// socialRoutes on purpose: socialRoutes' blanket router.use(authenticateUser)
// would 401 the unauthenticated login/refresh calls before these handlers
// ever run (same trap as donut/news/ops/web above).
const pwaAuthRoutes = require('./routes/pwaAuthRoutes');
app.use('/api/pwa/auth', pwaAuthRoutes);
// DEVICE BAN (2026-12-26): POST /api/security/fingerprint (guest bhi) —
// socialRoutes se pehle, warna blanket authenticateUser 401 karega.
const securityRoutes = require('./routes/securityRoutes');
app.use('/api/security', securityRoutes);
// ---- end 4D PWA auth mount ----------------------------------------------
// 4F (S-F1) — the unauthenticated /api/register + /api/login aliases MUST
// live BEFORE the socialRoutes mount: socialRoutes' blanket
// router.use(authenticateUser) would 401 them before the handlers ever run
// (same trap as the 4D pwaAuth mount above; the 4E mount check only asserted
// NOT-404, so it could not see the shadowing).
// STAGE B FIX (2026-12-05): the /api/register alias had NO rate limiter —
// mass account creation via the alias bypassed the 5/min throttle on
// /api/auth/register. Same limiter instance, same bucket.
const { checkDeviceBan } = require('./middleware/deviceBan');
app.post('/api/register', registerRateLimit, checkDeviceBan, authController.register);
// BH-2 FIX: the /api/login alias gets the same rate limiter as /api/auth/login.
// STAGE B: + the per-identifier 5/min limiter, same as /api/auth/login.
app.post('/api/login', loginRateLimit, loginUserRateLimit, checkDeviceBan, authController.login);
// AUDIT 2026-12-31 (A8): messageRoutes socialRoutes se PEHLE — warna
// social ka blanket authenticateUser admin cookie-only Chats calls ko
// 401 kar deta tha, admin routes tak pohanchti hi nahi theen. Har
// message route apna auth khud lagati hai.
app.use('/api', messageRoutes);
app.use('/api', socialRoutes);
// PHASE E — serve uploaded social media (server-randomized filenames only).
app.use('/uploads', express.static(path.join(__dirname, '..', 'public', 'uploads')));
// Crash reports (mounted at /api; the route carries its own path).
app.use('/api', crashReportRoutes);
// v66 — Wink AI video enhance (mounted at /api; routes carry /wink/* paths).
app.use('/api', winkRoutes);

// 2. Direct Aliases required by Android Retrofit specifications:
// - /api/register -> authController.register (moved ABOVE the socialRoutes
//   mount in 4F/S-F1 — see there; the unauthenticated aliases cannot live here)
// - /api/login -> authController.login (moved ABOVE the socialRoutes mount)
// - /api/verify -> authController.verify
// - /api/me -> authController.verify
// BH-1 FIX: /api/verify + /api/me aliases now require auth; verify() uses the
// JWT username only (no ?username= fallback).
app.get('/api/verify', authenticateUser, authController.verify);
app.get('/api/me', authenticateUser, authController.verify);

// Root Fallback / Status
app.get('/', (req, res) => {
    res.json({
        success: true,
        service: 'Kamaal API Server v2.0',
        architecture: 'Modular Production Engine',
        status: 'Online',
        timestamp: Date.now()
    });
});

// Online Tool gated page — path is admin-configurable (default /online-tool).
// The ?token= query param IS the auth (5-min, single-use). Reads config per
// request so an admin path change takes effect without a redeploy.
app.get('*', async (req, res, next) => {
    try {
        const { getActiveConfig } = require('./controllers/configController');
        const { getOnlineToolConfig, serveToolPage } = require('./controllers/onlineToolController');
        const conf = await getActiveConfig();
        const toolCfg = getOnlineToolConfig(conf);
        const path = String(req.path || '').replace(/^\/+|\/+$/g, '').toLowerCase();
        if (path === toolCfg.customPath) return serveToolPage(req, res);
    } catch (e) {
        console.warn('Online tool path check error:', e.message);
    }
    next();
});

// 404 Handler (2026-12-25 user order: route/API path user ko screen par
// kabhi nahi dikhna chahiye — asal path sirf server log mein, user ko
// saada message).
app.use((req, res) => {
    console.warn('404:', req.method, req.originalUrl);
    res.status(404).json({ success: false, error: 'Ye cheez abhi available nahi hai. Thodi der baad dobara try karein.' });
});

// Global Error Handler — always generic in every environment (M-P2-17).
const { serverError } = require('./utils/serverError');
app.use((err, req, res, next) => {
    serverError(res, err);
});

module.exports = app;

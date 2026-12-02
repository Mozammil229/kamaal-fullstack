'use strict';
// TikTok Analyzer (Mode A) — official TikTok oEmbed proxy service.
//
// Authority: patcher-os-clone-redesign-audit/TIKTOK-ANALYZER-FINDINGS.md.
// TikTok's oEmbed endpoint is the ONLY no-approval, no-auth permitted
// source for arbitrary public profiles/videos. It returns identity +
// embed markup ONLY — never follower/like/view counts. This service
// never invents stats: every normalized result carries
// statsAvailable:false so the client can render an honest gap.
//
// HARD RULES (findings §5 / spec §5):
//   - Official oEmbed endpoint ONLY (https://www.tiktok.com/oembed).
//   - NO HTML scraping of tiktok.com, NO unofficial endpoints (TikWM etc.).
//   - NO cookies, passwords, session tokens, or private-account bypass.
//   - Short-link resolution follows redirects with fetch only to learn
//     the canonical URL — the landing page body is never parsed.

const OEMBED_BASE = 'https://www.tiktok.com/oembed';

// One request must finish well inside Vercel's default function timeout
// (same discipline as winkService / extractController).
const HTTP_TIMEOUT_MS = 8000;
// Brief per-URL cache: oEmbed responses are near-static (findings §6.1
// suggests 5-15 min). 5 min per normalized username / video URL.
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
// Refuse to buffer unbounded upstream bodies (oEmbed JSON is tiny).
const MAX_UPSTREAM_BYTES = 256 * 1024;
// Redirect hop cap for vm./vt. short-link resolution.
const MAX_REDIRECTS = 5;

// TikTok usernames: letters, digits, underscore, period. 24 chars max.
const USERNAME_RE = /^[A-Za-z0-9._]{1,24}$/;
const TIKTOK_HOSTS = new Set([
    'tiktok.com',
    'www.tiktok.com',
    'm.tiktok.com',
    'vm.tiktok.com',
    'vt.tiktok.com'
]);
const SHORT_HOSTS = new Set(['vm.tiktok.com', 'vt.tiktok.com']);

class TikTokError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'TikTokError';
        this.status = status || 502;
        this.code = code || 'TIKTOK_UPSTREAM_ERROR';
    }
}

// ---------------------------------------------------------------------------
// In-memory cache (per Vercel instance — same best-effort pattern as
// newsController's cache; each serverless instance keeps its own).
// ---------------------------------------------------------------------------
const cache = new Map();

function getCache(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.fetchedAt > CACHE_TTL_MS) {
        cache.delete(key);
        return null;
    }
    return entry;
}

function setCache(key, data) {
    if (cache.size > MAX_CACHE_ENTRIES) cache.clear();
    cache.set(key, { data, fetchedAt: Date.now() });
}

// Test hook: tests assert cache hits without sleeping 5 minutes.
function clearCache() {
    cache.clear();
}

// ---------------------------------------------------------------------------
// Input normalization
// ---------------------------------------------------------------------------

function isValidUsername(value) {
    return typeof value === 'string' && USERNAME_RE.test(value);
}

// Extract @username from a canonical profile URL path like /@name or
// /@name/video/123 (video URLs return null here — use extractVideoId).
function usernameFromUrl(parsed) {
    const m = /^\/@([A-Za-z0-9._]{1,24})(?:\/|$)/.exec(parsed.pathname || '');
    return m ? m[1] : null;
}

function videoIdFromUrl(parsed) {
    const m = /\/video\/(\d{1,30})(?:\/|$)/.exec(parsed.pathname || '');
    return m ? m[1] : null;
}

function canonicalProfileUrl(username) {
    return `https://www.tiktok.com/@${username}`;
}

function canonicalVideoUrl(username, videoId) {
    return `https://www.tiktok.com/@${username}/video/${videoId}`;
}

// Parse user input into a typed target. Pure — no network. Returns one
// of:
//   { kind: 'profile', username, profileUrl }
//   { kind: 'video', username, videoId, videoUrl }
//   { kind: 'short', url }            (needs resolveShortLink first)
// Throws TikTokError(400, 'INVALID_INPUT') for anything else. The
// controller uses this for the profile endpoint (which also accepts a
// pasted video URL by extracting its @username) and the video endpoint
// (which requires a video target).
function parseInput(raw) {
    if (typeof raw !== 'string') {
        throw new TikTokError(400, 'INVALID_INPUT', 'Paste a TikTok profile or video link, or type a username.');
    }
    const input = raw.trim();
    if (!input || input.length > 2048) {
        throw new TikTokError(400, 'INVALID_INPUT', 'Paste a TikTok profile or video link, or type a username.');
    }

    // Bare username, with or without a leading @.
    const bare = input.startsWith('@') ? input.slice(1) : input;
    if (isValidUsername(bare)) {
        return { kind: 'profile', username: bare, profileUrl: canonicalProfileUrl(bare) };
    }

    // Anything else must parse as an http(s) URL on a TikTok host.
    let parsed;
    try {
        parsed = new URL(input);
    } catch (_) {
        throw new TikTokError(400, 'INVALID_INPUT', 'Paste a TikTok profile or video link, or type a username.');
    }
    if (!/^https?:$/.test(parsed.protocol)) {
        throw new TikTokError(400, 'INVALID_INPUT', 'Paste a TikTok profile or video link, or type a username.');
    }
    const host = (parsed.hostname || '').toLowerCase();
    if (!TIKTOK_HOSTS.has(host)) {
        throw new TikTokError(400, 'INVALID_INPUT', 'Paste a TikTok profile or video link, or type a username.');
    }
    if (SHORT_HOSTS.has(host)) {
        return { kind: 'short', url: parsed.toString() };
    }

    const username = usernameFromUrl(parsed);
    if (!username) {
        throw new TikTokError(400, 'INVALID_INPUT', 'Paste a TikTok profile or video link, or type a username.');
    }
    const videoId = videoIdFromUrl(parsed);
    if (videoId) {
        return { kind: 'video', username, videoId, videoUrl: canonicalVideoUrl(username, videoId) };
    }
    return { kind: 'profile', username, profileUrl: canonicalProfileUrl(username) };
}

// ---------------------------------------------------------------------------
// HTTP helpers — global fetch with AbortController timeout (same pattern
// as extractController.fetchJsonOnce). Injectable for tests.
// ---------------------------------------------------------------------------

async function fetchWithTimeout(url, options) {
    const opts = options || {};
    const fetchImpl = opts.fetchImpl || fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
    try {
        return await fetchImpl(url, {
            signal: ctrl.signal,
            redirect: opts.redirect || 'follow',
            headers: {
                'User-Agent': 'KamaalApp/1.0 (server oEmbed proxy)',
                'Accept': 'application/json'
            }
        });
    } catch (e) {
        if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) {
            throw new TikTokError(502, 'TIKTOK_TIMEOUT', "TikTok isn't responding right now. Try again shortly.");
        }
        throw new TikTokError(502, 'TIKTOK_UNREACHABLE', "TikTok isn't responding right now. Try again shortly.");
    } finally {
        clearTimeout(timer);
    }
}

// Resolve a vm./vt. short link to its canonical URL by following
// redirects. ONLY the final URL is read — the response body is never
// parsed (no scraping). Returns the parsed target of the final URL.
// Per-hop host validation (BugHunter P2): every hop's host is checked
// against TIKTOK_HOSTS BEFORE fetching it, so a redirect chain can
// never bounce the server at a non-TikTok host (SSRF hardening). A hop
// that leaves the allowlist aborts with the same upstream-error path
// as any other resolution failure.
async function resolveShortLink(url, options) {
    const fetchImpl = (options && options.fetchImpl) || fetch;
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        let hopHost;
        try {
            hopHost = (new URL(current).hostname || '').toLowerCase();
        } catch (_) {
            throw new TikTokError(502, 'TIKTOK_UNREACHABLE', "TikTok isn't responding right now. Try again shortly.");
        }
        if (!TIKTOK_HOSTS.has(hopHost)) {
            throw new TikTokError(502, 'TIKTOK_UNREACHABLE', "TikTok isn't responding right now. Try again shortly.");
        }
        const res = await fetchWithTimeout(current, { fetchImpl, redirect: 'manual' });
        if (res.status >= 300 && res.status < 400) {
            const location = res.headers && typeof res.headers.get === 'function'
                ? res.headers.get('location')
                : null;
            if (!location) break;
            // Resolve relative Location against the current URL.
            try {
                current = new URL(location, current).toString();
            } catch (_) {
                break;
            }
            continue;
        }
        // Final response (any non-redirect status): the URL we landed on
        // is the canonical one. res.url is set by fetch after following;
        // with manual redirect we track `current` ourselves.
        const finalUrl = res.url || current;
        return parseInput(finalUrl);
    }
    throw new TikTokError(502, 'TIKTOK_UNREACHABLE', "TikTok isn't responding right now. Try again shortly.");
}

// Call the official oEmbed endpoint for one canonical TikTok URL.
// Returns the parsed JSON object. Throws TikTokError with the mapped
// status/code for every non-200 state:
//   upstream 400 -> 404 PROFILE_NOT_FOUND_OR_PRIVATE
//   upstream 429 -> 429 TIKTOK_RATE_LIMITED (+ retryAfterSeconds)
//   timeout      -> 502 TIKTOK_TIMEOUT
//   anything else-> 502 TIKTOK_UPSTREAM_ERROR
async function callOEmbed(targetUrl, options) {
    const oembedUrl = `${OEMBED_BASE}?url=${encodeURIComponent(targetUrl)}`;
    const res = await fetchWithTimeout(oembedUrl, options || {});

    if (res.status === 429) {
        const retryAfter = res.headers && typeof res.headers.get === 'function'
            ? res.headers.get('retry-after')
            : null;
        const err = new TikTokError(429, 'TIKTOK_RATE_LIMITED', 'Too many lookups — try again in a moment.');
        const secs = Number(retryAfter);
        err.retryAfterSeconds = Number.isFinite(secs) && secs > 0 ? Math.ceil(secs) : 60;
        throw err;
    }
    if (res.status === 400) {
        // Live-verified (findings §1.3): non-existent profile returns
        // HTTP 400 {"message":"Something went wrong","code":400}.
        throw new TikTokError(404, 'PROFILE_NOT_FOUND_OR_PRIVATE', 'Profile not found or not public. Check the username and try again.');
    }
    if (res.status !== 200) {
        throw new TikTokError(502, 'TIKTOK_UPSTREAM_ERROR', "TikTok isn't responding right now. Try again shortly.");
    }

    let text;
    try {
        text = await res.text();
    } catch (_) {
        throw new TikTokError(502, 'TIKTOK_UPSTREAM_ERROR', "TikTok isn't responding right now. Try again shortly.");
    }
    if (typeof text !== 'string' || text.length > MAX_UPSTREAM_BYTES) {
        throw new TikTokError(502, 'TIKTOK_UPSTREAM_ERROR', "TikTok isn't responding right now. Try again shortly.");
    }
    let json;
    try {
        json = JSON.parse(text);
    } catch (_) {
        throw new TikTokError(502, 'TIKTOK_UPSTREAM_ERROR', "TikTok isn't responding right now. Try again shortly.");
    }
    if (!json || typeof json !== 'object') {
        throw new TikTokError(502, 'TIKTOK_UPSTREAM_ERROR', "TikTok isn't responding right now. Try again shortly.");
    }
    return json;
}

// ---------------------------------------------------------------------------
// Normalization — ONLY fields oEmbed actually returns (findings §1.5).
// No avatar, bio, verified flag, or counts exist upstream; none are
// invented here. statsAvailable:false is explicit and permanent for
// Mode A (arbitrary profiles).
// ---------------------------------------------------------------------------

function normalizeProfile(oembed, username) {
    return {
        username: oembed.embed_product_id || username,
        displayName: oembed.author_name || null,
        profileUrl: oembed.author_url || canonicalProfileUrl(username),
        embedProductId: oembed.embed_product_id || username,
        embedHtml: typeof oembed.html === 'string' && oembed.html ? oembed.html : null,
        statsAvailable: false
    };
}

function normalizeVideo(oembed, videoId, videoUrl) {
    return {
        videoId: oembed.embed_product_id || videoId,
        videoUrl,
        embedProductId: oembed.embed_product_id || videoId,
        embedHtml: typeof oembed.html === 'string' && oembed.html ? oembed.html : null,
        // Official Embed Player (findings §1.6): lets the client render
        // the player even when oEmbed returns an empty html field.
        playerUrl: `https://www.tiktok.com/player/v1/${oembed.embed_product_id || videoId}`,
        statsAvailable: false
    };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// Look up a profile by username-or-URL input. Accepts a bare username,
// @username, profile URL, video URL (profile of its author), or a
// vm./vt. short link. Returns { data, cached, fetchedAt }.
async function getProfile(rawInput, options) {
    let target = parseInput(rawInput);
    if (target.kind === 'short') {
        target = await resolveShortLink(target.url, options || {});
    }
    // A pasted video URL resolves to its author's profile here.
    const username = target.username;
    if (!isValidUsername(username)) {
        throw new TikTokError(400, 'INVALID_INPUT', 'Paste a TikTok profile or video link, or type a username.');
    }

    const cacheKey = `profile:${username.toLowerCase()}`;
    const hit = getCache(cacheKey);
    if (hit) return { data: hit.data, cached: true, fetchedAt: hit.fetchedAt };

    const oembed = await callOEmbed(canonicalProfileUrl(username), options || {});
    const data = normalizeProfile(oembed, username);
    setCache(cacheKey, data);
    return { data, cached: false, fetchedAt: Date.now() };
}

// Look up a video by URL. Requires a video target (video URL or a short
// link that resolves to one). Returns { data, cached, fetchedAt }.
// Note (findings §1.3): oEmbed does NOT validate video existence — a
// deleted/private video still returns 200 and TikTok's own player
// renders the unavailable state. We never claim the video exists.
async function getVideo(rawUrl, options) {
    let target = parseInput(rawUrl);
    if (target.kind === 'short') {
        target = await resolveShortLink(target.url, options || {});
    }
    if (target.kind !== 'video') {
        throw new TikTokError(400, 'INVALID_INPUT', 'Paste a TikTok video link.');
    }

    const cacheKey = `video:${target.videoId}`;
    const hit = getCache(cacheKey);
    if (hit) return { data: hit.data, cached: true, fetchedAt: hit.fetchedAt };

    const oembed = await callOEmbed(target.videoUrl, options || {});
    const data = normalizeVideo(oembed, target.videoId, target.videoUrl);
    setCache(cacheKey, data);
    return { data, cached: false, fetchedAt: Date.now() };
}

module.exports = {
    TikTokError,
    parseInput,
    getProfile,
    getVideo,
    resolveShortLink,
    callOEmbed,
    normalizeProfile,
    normalizeVideo,
    clearCache,
    OEMBED_BASE,
    CACHE_TTL_MS,
    HTTP_TIMEOUT_MS
};

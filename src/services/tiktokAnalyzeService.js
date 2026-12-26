'use strict';
// TikTok video analyzer — GET /api/tiktok/analyze?url=<video link>
// (2026-12-26, user order). Fetches the public TikTok video page and
// reads ONLY the __UNIVERSAL_DATA_FOR_REHYDRATION__ JSON itemStruct
// (stats / author / music / video quality fields). PlayAddr / download
// URLs from that payload are NEVER copied into the response — the
// normalizer below picks fields explicitly, one by one.
//
// Safety discipline (same as tiktokService):
//   - TikTok hosts only, checked on the input AND on every redirect
//     hop before fetching it (SSRF guard for vm./vt. short links).
//   - 8s overall timeout, ~2MB response body cap.
//   - Plain-words errors only; upstream internals are never echoed.
//   - 5-minute in-memory cache. No credits are charged (free check).

const { TikTokError, parseInput } = require('./tiktokService');

const HTTP_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const TIKTOK_HOSTS = new Set([
    'tiktok.com',
    'www.tiktok.com',
    'm.tiktok.com',
    'vm.tiktok.com',
    'vt.tiktok.com'
]);

const MSG_INVALID = 'Sahi TikTok video link paste karein.';
const MSG_UPSTREAM = 'TikTok abhi jawab nahi de raha. Thodi dair baad dobara try karein.';
const MSG_NOT_FOUND = 'Video nahi mili ya public nahi hai. Link check karke dobara try karein.';
const MSG_RATE = 'Bohat zyada check ho gaye hain. Thodi dair baad dobara try karein.';

// ---------------------------------------------------------------------------
// Cache (per-instance, best-effort — same pattern as tiktokService)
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

function clearCache() {
    cache.clear();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function toCount(value) {
    const n = toNumber(value);
    return n === null ? null : Math.trunc(n);
}

function round2(n) {
    return n === null ? null : Math.round(n * 100) / 100;
}

function cleanString(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// encodeUserTag se editor/method ka andaza. Pehchana na jaye to 'Other' —
// kabhi jhoota dawa nahi, ye sirf andaza (guess) hai.
function guessMethod(encodeUserTag) {
    const tag = typeof encodeUserTag === 'string' ? encodeUserTag.toLowerCase() : '';
    if (!tag.trim()) return 'Other';
    if (tag.includes('kamaal') || tag.includes('kammal')) return 'Kamaal App';
    if (tag.includes('capcut')) return 'CapCut';
    if (tag.includes('premiere')) return 'Adobe Premiere Pro';
    if (tag.includes('after effects') || tag.includes('aftereffects')) return 'After Effects';
    if (tag.includes('davinci')) return 'DaVinci Resolve';
    if (tag.includes('filmora')) return 'Filmora';
    if (tag.includes('kinemaster')) return 'KineMaster';
    if (tag.includes('inshot')) return 'InShot';
    if (tag.includes('alight')) return 'Alight Motion';
    if (tag.includes('handbrake')) return 'HandBrake';
    if (tag.includes('ffmpeg') || tag.includes('lavf')) return 'FFmpeg';
    if (/\bvn\b/.test(tag)) return 'VN Editor';
    return 'Other';
}

// itemStruct -> saaf response shape. PlayAddr/downloadAddr yahan kabhi
// copy nahi hota (fields aik aik karke chune gaye hain).
function normalizeAnalyze(item, fallback) {
    const stats = (item && item.stats) || {};
    const author = (item && item.author) || {};
    const music = (item && item.music) || {};
    const video = (item && item.video) || {};

    const width = toCount(video.width);
    const height = toCount(video.height);
    const definition = cleanString(video.definition) || cleanString(video.videoQuality);
    const resolutionLabel = definition
        || cleanString(video.ratio)
        || (width && height ? `${Math.min(width, height)}p` : null);

    // Sab se zyada bitrate wali gear entry se fps (agar video.bitrate na ho
    // to bitrate bhi wahin se).
    const gears = Array.isArray(video.bitrateInfo) ? video.bitrateInfo : [];
    let bestGear = null;
    for (const gear of gears) {
        const br = gear ? toNumber(gear.Bitrate) : null;
        if (br !== null && (!bestGear || br > bestGear.br)) {
            bestGear = { br, fps: toNumber(gear.BitrateFPS), codec: cleanString(gear.CodecType) };
        }
    }
    const bitrate = toNumber(video.bitrate) || (bestGear ? bestGear.br : null);
    const sizeBytes = toNumber(video.size);

    const createSec = toNumber(item && item.createTime);
    const createdAt = createSec
        ? new Date(createSec * 1000).toISOString()
        : null;

    const videoId = cleanString(item && item.id) || (fallback && fallback.videoId) || null;
    const uniqueId = cleanString(author.uniqueId) || (fallback && fallback.username) || null;
    const cover = cleanString(video.cover);

    return {
        videoId,
        videoUrl: uniqueId && videoId
            ? `https://www.tiktok.com/@${uniqueId}/video/${videoId}`
            : ((fallback && fallback.videoUrl) || null),
        author: {
            uniqueId,
            nickname: cleanString(author.nickname),
            verified: author.verified === true
        },
        desc: typeof (item && item.desc) === 'string' ? item.desc : '',
        createdAt,
        stats: {
            views: toCount(stats.playCount),
            likes: toCount(stats.diggCount),
            comments: toCount(stats.commentCount),
            shares: toCount(stats.shareCount),
            favorites: toCount(stats.collectCount)
        },
        quality: {
            width,
            height,
            resolutionLabel,
            fps: bestGear ? bestGear.fps : null,
            bitrateMbps: bitrate ? round2(bitrate / 1000000) : null,
            codec: cleanString(video.codecType) || (bestGear ? bestGear.codec : null),
            sizeMB: sizeBytes ? round2(sizeBytes / (1024 * 1024)) : null,
            durationSec: toNumber(video.duration),
            definition
        },
        methodGuess: guessMethod(video.encodeUserTag),
        musicTitle: cleanString(music.title),
        locationCreated: cleanString(item && item.locationCreated),
        coverUrl: cover && /^https:\/\//.test(cover) ? cover : null
    };
}

function extractItemStruct(html) {
    if (typeof html !== 'string') return null;
    const m = /<script[^>]*id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/.exec(html);
    if (!m) return null;
    let json;
    try {
        json = JSON.parse(m[1]);
    } catch (_) {
        return null;
    }
    const scope = json && json.__DEFAULT_SCOPE__;
    const detail = scope && scope['webapp.video-detail'];
    const item = detail && detail.itemInfo && detail.itemInfo.itemStruct;
    return item && typeof item === 'object' ? item : null;
}

// Body parho lekin cap se zyada kabhi buffer na karo. Stream mile to
// stream se, warna text() se (tests ke mock fetch ke liye).
async function readBodyCapped(res) {
    const lenHeader = res.headers && typeof res.headers.get === 'function'
        ? Number(res.headers.get('content-length'))
        : NaN;
    if (Number.isFinite(lenHeader) && lenHeader > MAX_BODY_BYTES) {
        throw new TikTokError(502, 'TIKTOK_UPSTREAM_ERROR', MSG_UPSTREAM);
    }
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_BODY_BYTES) {
                try { await reader.cancel(); } catch (_) { /* ignore */ }
                throw new TikTokError(502, 'TIKTOK_UPSTREAM_ERROR', MSG_UPSTREAM);
            }
            chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks).toString('utf8');
    }
    const text = await res.text();
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
        throw new TikTokError(502, 'TIKTOK_UPSTREAM_ERROR', MSG_UPSTREAM);
    }
    return text;
}

// Video page fetch karo: short link ke redirects khud follow karo, har
// hop ka host pehle check karo (SSRF guard), kul 8s timeout.
async function fetchVideoPage(startUrl, options) {
    const fetchImpl = (options && options.fetchImpl) || globalThis.fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
    let current = startUrl;
    try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            let parsed;
            try {
                parsed = new URL(current);
            } catch (_) {
                throw new TikTokError(502, 'TIKTOK_UNREACHABLE', MSG_UPSTREAM);
            }
            if (!/^https?:$/.test(parsed.protocol)
                || !TIKTOK_HOSTS.has((parsed.hostname || '').toLowerCase())) {
                // Redirect TikTok se bahar gaya — wahan kabhi fetch nahi.
                throw new TikTokError(502, 'TIKTOK_UNREACHABLE', MSG_UPSTREAM);
            }

            let res;
            try {
                res = await fetchImpl(current, {
                    signal: ctrl.signal,
                    redirect: 'manual',
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                        'Accept': 'text/html,application/xhtml+xml',
                        'Accept-Language': 'en-US,en;q=0.9'
                    }
                });
            } catch (e) {
                if (e instanceof TikTokError) throw e;
                if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) {
                    throw new TikTokError(502, 'TIKTOK_TIMEOUT', MSG_UPSTREAM);
                }
                throw new TikTokError(502, 'TIKTOK_UNREACHABLE', MSG_UPSTREAM);
            }

            if (res.status >= 300 && res.status < 400) {
                const location = res.headers && typeof res.headers.get === 'function'
                    ? res.headers.get('location')
                    : null;
                if (!location) {
                    throw new TikTokError(502, 'TIKTOK_UPSTREAM_ERROR', MSG_UPSTREAM);
                }
                try {
                    current = new URL(location, current).toString();
                } catch (_) {
                    throw new TikTokError(502, 'TIKTOK_UPSTREAM_ERROR', MSG_UPSTREAM);
                }
                continue;
            }
            if (res.status === 429) {
                const retryAfter = res.headers && typeof res.headers.get === 'function'
                    ? Number(res.headers.get('retry-after'))
                    : NaN;
                const err = new TikTokError(429, 'TIKTOK_RATE_LIMITED', MSG_RATE);
                err.retryAfterSeconds = Number.isFinite(retryAfter) && retryAfter > 0
                    ? Math.ceil(retryAfter)
                    : 60;
                throw err;
            }
            if (res.status === 404) {
                throw new TikTokError(404, 'VIDEO_NOT_FOUND_OR_PRIVATE', MSG_NOT_FOUND);
            }
            if (res.status !== 200) {
                throw new TikTokError(502, 'TIKTOK_UPSTREAM_ERROR', MSG_UPSTREAM);
            }
            const html = await readBodyCapped(res);
            return { html, finalUrl: current };
        }
        throw new TikTokError(502, 'TIKTOK_UNREACHABLE', MSG_UPSTREAM);
    } finally {
        clearTimeout(timer);
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// GET /api/tiktok/analyze ka asal kaam. Sirf video link ya vm./vt. short
// link qabool hai; profile link / username / doosri site = 400.
// Returns { data, cached, fetchedAt }.
async function analyzeVideo(rawUrl, options) {
    let target;
    try {
        target = parseInput(rawUrl);
    } catch (_) {
        throw new TikTokError(400, 'INVALID_INPUT', MSG_INVALID);
    }
    if (target.kind !== 'video' && target.kind !== 'short') {
        throw new TikTokError(400, 'INVALID_INPUT', MSG_INVALID);
    }

    const startUrl = target.kind === 'short' ? target.url : target.videoUrl;
    const cacheKey = target.kind === 'video'
        ? `analyze:${target.videoId}`
        : `analyze:${startUrl}`;
    const hit = getCache(cacheKey);
    if (hit) return { data: hit.data, cached: true, fetchedAt: hit.fetchedAt };

    const { html, finalUrl } = await fetchVideoPage(startUrl, options || {});
    const item = extractItemStruct(html);
    if (!item) {
        throw new TikTokError(404, 'VIDEO_NOT_FOUND_OR_PRIVATE', MSG_NOT_FOUND);
    }

    // Short link se aaye hon to final URL se username/videoId fallback lo.
    let fallback = target.kind === 'video' ? target : null;
    if (!fallback) {
        try {
            const parsedFinal = parseInput(finalUrl);
            if (parsedFinal.kind === 'video') fallback = parsedFinal;
        } catch (_) { /* itemStruct hi asal source hai */ }
    }

    const data = normalizeAnalyze(item, fallback);
    setCache(cacheKey, data);
    if (data.videoId) setCache(`analyze:${data.videoId}`, data);
    return { data, cached: false, fetchedAt: Date.now() };
}

module.exports = {
    analyzeVideo,
    extractItemStruct,
    normalizeAnalyze,
    guessMethod,
    clearCache,
    CACHE_TTL_MS,
    HTTP_TIMEOUT_MS,
    MAX_BODY_BYTES
};

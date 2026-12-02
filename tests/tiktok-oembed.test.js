// TikTok Analyzer (Mode A) — oEmbed proxy tests (2026-12-02).
//
// Covers the service + HTTP layer for:
//   GET /api/tiktok/profile?input=<username-or-url>
//   GET /api/tiktok/video?url=<video-url>
//
// Upstream TikTok is NEVER called: a mock fetchImpl is injected into
// the service (the same dependency-injection style winkService uses
// for its HTTP client). HTTP-layer tests run the real Express app
// against mongodb-memory-server (same pattern as
// antigravity-profile-engine.test.js) with the service stubbed at the
// require.cache level so no network is touched.
//
// Run: `node --test tests/tiktok-oembed.test.js`

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = 'test-jwt-secret-tiktok';
process.env.ADMIN_JWT_SECRET = 'test-admin-jwt-secret-tiktok';
process.env.NODE_ENV = 'test';

const tiktokService = require('../src/services/tiktokService');
const { TikTokError, parseInput, getProfile, getVideo, resolveShortLink, clearCache } = tiktokService;

// ---------------------------------------------------------------------------
// Mock fetch helpers
// ---------------------------------------------------------------------------

function fakeHeaders(map) {
    return {
        get(name) {
            const key = String(name).toLowerCase();
            return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
        }
    };
}

function jsonResponse(status, body, extraHeaders) {
    return {
        status,
        url: '',
        headers: fakeHeaders(extraHeaders || {}),
        async text() { return typeof body === 'string' ? body : JSON.stringify(body); }
    };
}

function redirectResponse(location) {
    return {
        status: 302,
        url: '',
        headers: fakeHeaders({ location }),
        async text() { return ''; }
    };
}

// Fixture shaped EXACTLY like the live profile oEmbed response
// (findings §1.2, captured 2026-12-02).
const PROFILE_OEMBED = {
    version: '1.0',
    type: 'rich',
    title: "Scout, Suki & Stella's Creator Profile",
    author_url: 'https://www.tiktok.com/@scout2015',
    author_name: 'Scout, Suki & Stella',
    width: '100%',
    height: '100%',
    html: '<blockquote class="tiktok-embed"></blockquote>',
    provider_url: 'https://www.tiktok.com',
    provider_name: 'TikTok',
    embed_product_id: 'scout2015',
    embed_type: 'profile'
};

// Fixture shaped like the live video oEmbed response (findings §1.1).
const VIDEO_OEMBED = {
    version: '1.0',
    type: 'video',
    width: '325',
    height: '578',
    html: '',
    provider_url: 'https://www.tiktok.com',
    provider_name: 'TikTok',
    embed_product_id: '6718335390845095173',
    embed_type: 'video'
};

// ---------------------------------------------------------------------------
// Service: input normalization
// ---------------------------------------------------------------------------

describe('tiktok service: input normalization', () => {
    it('bare username, @username, and profile URL all normalize', () => {
        for (const input of ['scout2015', '@scout2015', 'https://www.tiktok.com/@scout2015', 'https://www.tiktok.com/@scout2015/']) {
            const target = parseInput(input);
            assert.equal(target.kind, 'profile');
            assert.equal(target.username, 'scout2015');
            assert.equal(target.profileUrl, 'https://www.tiktok.com/@scout2015');
        }
    });

    it('video URL parses to a video target with canonical URL', () => {
        const target = parseInput('https://www.tiktok.com/@scout2015/video/6718335390845095173?is_from_webapp=1');
        assert.equal(target.kind, 'video');
        assert.equal(target.username, 'scout2015');
        assert.equal(target.videoId, '6718335390845095173');
        assert.equal(target.videoUrl, 'https://www.tiktok.com/@scout2015/video/6718335390845095173');
    });

    it('short links parse as short targets', () => {
        for (const host of ['vm.tiktok.com', 'vt.tiktok.com']) {
            const target = parseInput(`https://${host}/ZMabcdef/`);
            assert.equal(target.kind, 'short');
        }
    });

    it('invalid input is rejected with 400 INVALID_INPUT', () => {
        const bad = ['', '   ', 'has spaces!', 'https://example.com/@scout2015', 'ftp://www.tiktok.com/@scout2015', 'https://www.tiktok.com/discover', 'a'.repeat(25)];
        for (const input of bad) {
            assert.throws(
                () => parseInput(input),
                (e) => e instanceof TikTokError && e.status === 400 && e.code === 'INVALID_INPUT',
                `input should be rejected: ${JSON.stringify(input)}`
            );
        }
    });
});

// ---------------------------------------------------------------------------
// Service: profile lookup
// ---------------------------------------------------------------------------

describe('tiktok service: profile lookup', () => {
    before(() => clearCache());

    it('valid profile returns honest normalized shape (no stats fields)', async () => {
        const calls = [];
        const fetchImpl = async (url) => {
            calls.push(url);
            return jsonResponse(200, PROFILE_OEMBED);
        };
        const { data, cached, fetchedAt } = await getProfile('@scout2015', { fetchImpl });
        assert.equal(cached, false);
        assert.ok(Number.isFinite(fetchedAt));
        assert.equal(data.username, 'scout2015');
        assert.equal(data.displayName, 'Scout, Suki & Stella');
        assert.equal(data.profileUrl, 'https://www.tiktok.com/@scout2015');
        assert.equal(data.embedProductId, 'scout2015');
        assert.equal(data.embedHtml, PROFILE_OEMBED.html);
        assert.equal(data.statsAvailable, false);
        // No invented stats, ever.
        for (const field of ['followers', 'followerCount', 'following', 'likes', 'likeCount', 'videoCount', 'avatar', 'avatarUrl', 'bio', 'verified']) {
            assert.equal(data[field], undefined, `field must not be invented: ${field}`);
        }
        // Called the official oEmbed endpoint with the canonical URL.
        assert.equal(calls.length, 1);
        assert.equal(calls[0], 'https://www.tiktok.com/oembed?url=' + encodeURIComponent('https://www.tiktok.com/@scout2015'));
    });

    it('second lookup for the same username is a cache hit (no upstream call)', async () => {
        let upstreamCalls = 0;
        const fetchImpl = async () => {
            upstreamCalls += 1;
            return jsonResponse(200, PROFILE_OEMBED);
        };
        const { data, cached } = await getProfile('scout2015', { fetchImpl });
        assert.equal(cached, true);
        assert.equal(upstreamCalls, 0);
        assert.equal(data.username, 'scout2015');
    });

    it('oEmbed 400 maps to 404 PROFILE_NOT_FOUND_OR_PRIVATE', async () => {
        clearCache();
        const fetchImpl = async () => jsonResponse(400, { message: 'Something went wrong', code: 400 });
        await assert.rejects(
            () => getProfile('ghostuser99999', { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 404 && e.code === 'PROFILE_NOT_FOUND_OR_PRIVATE'
        );
    });

    it('upstream timeout maps to 502 TIKTOK_TIMEOUT', async () => {
        clearCache();
        const fetchImpl = async () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
        };
        await assert.rejects(
            () => getProfile('scout2015', { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 502 && e.code === 'TIKTOK_TIMEOUT'
        );
    });

    it('upstream network failure maps to 502 TIKTOK_UNREACHABLE', async () => {
        clearCache();
        const fetchImpl = async () => { throw new Error('getaddrinfo ENOTFOUND www.tiktok.com'); };
        await assert.rejects(
            () => getProfile('scout2015', { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 502 && e.code === 'TIKTOK_UNREACHABLE'
        );
    });

    it('upstream 429 maps to 429 TIKTOK_RATE_LIMITED with Retry-After seconds', async () => {
        clearCache();
        const fetchImpl = async () => jsonResponse(429, '', { 'retry-after': '42' });
        await assert.rejects(
            () => getProfile('scout2015', { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 429 && e.code === 'TIKTOK_RATE_LIMITED' && e.retryAfterSeconds === 42
        );
    });

    it('short link resolves through redirects to the canonical profile', async () => {
        clearCache();
        const fetchImpl = async (url) => {
            if (url.startsWith('https://vm.tiktok.com/')) {
                return redirectResponse('https://www.tiktok.com/@scout2015');
            }
            if (url.startsWith('https://www.tiktok.com/oembed')) {
                return jsonResponse(200, PROFILE_OEMBED);
            }
            // Landing-page GET during resolution — body must never be parsed.
            return jsonResponse(200, '<html>landing page</html>');
        };
        const { data, cached } = await getProfile('https://vm.tiktok.com/ZMabcdef/', { fetchImpl });
        assert.equal(cached, false);
        assert.equal(data.username, 'scout2015');
        assert.equal(data.displayName, 'Scout, Suki & Stella');
    });

    it('pasted video URL resolves to the author profile', async () => {
        clearCache();
        const fetchImpl = async () => jsonResponse(200, PROFILE_OEMBED);
        const { data } = await getProfile('https://www.tiktok.com/@scout2015/video/6718335390845095173', { fetchImpl });
        assert.equal(data.username, 'scout2015');
    });
});

// ---------------------------------------------------------------------------
// Service: short-link redirect host validation (BugHunter P2 — SSRF hardening)
// ---------------------------------------------------------------------------

describe('tiktok service: short-link redirect host validation', () => {
    before(() => clearCache());

    it('redirect leaving the allowlist aborts and never fetches the foreign host', async () => {
        const calls = [];
        const fetchImpl = async (url) => {
            calls.push(url);
            if (url.startsWith('https://vm.tiktok.com/')) {
                return redirectResponse('https://evil.example.com/@scout2015');
            }
            return jsonResponse(200, '<html>foreign</html>');
        };
        await assert.rejects(
            () => resolveShortLink('https://vm.tiktok.com/ZMabcdef/', { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 502 && e.code === 'TIKTOK_UNREACHABLE'
        );
        // Only the short link itself was fetched — the foreign host was not.
        assert.equal(calls.length, 1);
        assert.ok(calls.every((u) => !u.includes('evil.example.com')));
    });

    it('second hop leaving the allowlist aborts before fetching the foreign host', async () => {
        const calls = [];
        const fetchImpl = async (url) => {
            calls.push(url);
            if (url.startsWith('https://vm.tiktok.com/')) {
                return redirectResponse('https://www.tiktok.com/@scout2015');
            }
            if (url.startsWith('https://www.tiktok.com/@scout2015')) {
                return redirectResponse('https://evil.example.com/steal');
            }
            return jsonResponse(200, '<html>foreign</html>');
        };
        await assert.rejects(
            () => resolveShortLink('https://vm.tiktok.com/ZMabcdef/', { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 502 && e.code === 'TIKTOK_UNREACHABLE'
        );
        assert.equal(calls.length, 2);
        assert.ok(calls.every((u) => !u.includes('evil.example.com')));
    });

    it('initial URL on a foreign host aborts without any fetch', async () => {
        const calls = [];
        const fetchImpl = async (url) => {
            calls.push(url);
            return jsonResponse(200, '<html>foreign</html>');
        };
        await assert.rejects(
            () => resolveShortLink('https://evil.example.com/ZMabcdef/', { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 502 && e.code === 'TIKTOK_UNREACHABLE'
        );
        assert.equal(calls.length, 0);
    });

    it('legitimate multi-hop chain (vt -> vm -> www) still resolves', async () => {
        const calls = [];
        const fetchImpl = async (url) => {
            calls.push(url);
            if (url.startsWith('https://vt.tiktok.com/')) {
                return redirectResponse('https://vm.tiktok.com/ZMabcdef/');
            }
            if (url.startsWith('https://vm.tiktok.com/')) {
                return redirectResponse('https://www.tiktok.com/@scout2015');
            }
            return jsonResponse(200, '<html>landing page</html>');
        };
        const target = await resolveShortLink('https://vt.tiktok.com/ZMabcdef/', { fetchImpl });
        assert.equal(target.kind, 'profile');
        assert.equal(target.username, 'scout2015');
        assert.equal(calls.length, 3);
        for (const u of calls) {
            assert.ok(
                ['vt.tiktok.com', 'vm.tiktok.com', 'www.tiktok.com'].includes(new URL(u).hostname),
                `fetched host must be allowlisted: ${u}`
            );
        }
    });
});

// ---------------------------------------------------------------------------
// Service: video lookup
// ---------------------------------------------------------------------------

describe('tiktok service: video lookup', () => {
    before(() => clearCache());

    it('valid video returns embed + player URL, statsAvailable false', async () => {
        const fetchImpl = async () => jsonResponse(200, VIDEO_OEMBED);
        const { data, cached } = await getVideo('https://www.tiktok.com/@scout2015/video/6718335390845095173', { fetchImpl });
        assert.equal(cached, false);
        assert.equal(data.videoId, '6718335390845095173');
        assert.equal(data.videoUrl, 'https://www.tiktok.com/@scout2015/video/6718335390845095173');
        assert.equal(data.embedProductId, '6718335390845095173');
        assert.equal(data.embedHtml, null); // upstream html was empty — never fabricated
        assert.equal(data.playerUrl, 'https://www.tiktok.com/player/v1/6718335390845095173');
        assert.equal(data.statsAvailable, false);
        for (const field of ['views', 'viewCount', 'likes', 'likeCount', 'comments', 'shares']) {
            assert.equal(data[field], undefined, `field must not be invented: ${field}`);
        }
    });

    it('profile URL on the video endpoint is 400 INVALID_INPUT', async () => {
        const fetchImpl = async () => jsonResponse(200, VIDEO_OEMBED);
        await assert.rejects(
            () => getVideo('https://www.tiktok.com/@scout2015', { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 400 && e.code === 'INVALID_INPUT'
        );
    });

    it('video oEmbed 400 maps to 404 (same error mapping)', async () => {
        clearCache();
        const fetchImpl = async () => jsonResponse(400, { message: 'Something went wrong', code: 400 });
        await assert.rejects(
            () => getVideo('https://www.tiktok.com/@scout2015/video/6718335390845095173', { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 404 && e.code === 'PROFILE_NOT_FOUND_OR_PRIVATE'
        );
    });
});

// ---------------------------------------------------------------------------
// HTTP layer: real app, real JWT, service stubbed (no network)
// ---------------------------------------------------------------------------

describe('tiktok HTTP endpoints', () => {
    let mongod, server, base, token;

    before(async () => {
        // Stub the service BEFORE the app (and therefore the controller)
        // loads, so HTTP tests never touch the network. The stub keeps
        // the real TikTokError class so error mapping is exercised.
        const servicePath = require.resolve('../src/services/tiktokService');
        const stub = {
            TikTokError,
            async getProfile(input) {
                if (input === 'ghostuser') {
                    throw new TikTokError(404, 'PROFILE_NOT_FOUND_OR_PRIVATE', 'Profile not found or not public. Check the username and try again.');
                }
                if (input === 'slowuser') {
                    throw new TikTokError(502, 'TIKTOK_TIMEOUT', "TikTok isn't responding right now. Try again shortly.");
                }
                if (input === 'bad input!!') {
                    throw new TikTokError(400, 'INVALID_INPUT', 'Paste a TikTok profile or video link, or type a username.');
                }
                if (input === 'limiteduser') {
                    const err = new TikTokError(429, 'TIKTOK_RATE_LIMITED', 'Too many lookups — try again in a moment.');
                    err.retryAfterSeconds = 42;
                    throw err;
                }
                return {
                    data: {
                        username: 'scout2015',
                        displayName: 'Scout, Suki & Stella',
                        profileUrl: 'https://www.tiktok.com/@scout2015',
                        embedProductId: 'scout2015',
                        embedHtml: PROFILE_OEMBED.html,
                        statsAvailable: false
                    },
                    cached: false,
                    fetchedAt: 1700000000000
                };
            },
            async getVideo() {
                return {
                    data: {
                        videoId: '6718335390845095173',
                        videoUrl: 'https://www.tiktok.com/@scout2015/video/6718335390845095173',
                        embedProductId: '6718335390845095173',
                        embedHtml: null,
                        playerUrl: 'https://www.tiktok.com/player/v1/6718335390845095173',
                        statsAvailable: false
                    },
                    cached: false,
                    fetchedAt: 1700000000000
                };
            }
        };
        require.cache[servicePath] = { id: servicePath, filename: servicePath, loaded: true, exports: stub };

        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        require('../src/config/env').MONGODB_URI = mongod.getUri();
        const app = require('../src/app');
        const User = require('../src/models/User');
        await require('../src/config/db').connectToDatabase();
        await User.collection.createIndex({ username: 1 }, { unique: true });
        server = app.listen(0);
        await new Promise((r) => server.on('listening', r));
        base = `http://127.0.0.1:${server.address().port}`;

        const reg = await call('POST', '/api/auth/register', null, { username: 'tiktok_user', password: 'password123', email: 'tt@example.com' });
        assert.equal(reg.status, 200, JSON.stringify(reg.json));
        token = reg.json.token;
    });

    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        const mongoose = require('mongoose');
        await mongoose.disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    async function call(method, path, tok, body) {
        const resp = await fetch(`${base}${path}`, {
            method,
            headers: {
                'content-type': 'application/json',
                ...(tok ? { authorization: `Bearer ${tok}` } : {})
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {})
        });
        return { status: resp.status, headers: resp.headers, json: await resp.json().catch(() => ({})) };
    }

    it('profile: unauthenticated request is 401', async () => {
        const { status } = await call('GET', '/api/tiktok/profile?input=scout2015', null);
        assert.equal(status, 401);
    });

    it('video: unauthenticated request is 401', async () => {
        const { status } = await call('GET', '/api/tiktok/video?url=https%3A%2F%2Fwww.tiktok.com%2F%40scout2015%2Fvideo%2F6718335390845095173', null);
        assert.equal(status, 401);
    });

    it('profile: authenticated lookup returns the honest shape', async () => {
        const { status, json } = await call('GET', '/api/tiktok/profile?input=scout2015', token);
        assert.equal(status, 200, JSON.stringify(json));
        assert.equal(json.success, true);
        assert.equal(json.username, 'scout2015');
        assert.equal(json.displayName, 'Scout, Suki & Stella');
        assert.equal(json.profileUrl, 'https://www.tiktok.com/@scout2015');
        assert.equal(json.embedProductId, 'scout2015');
        assert.equal(json.embedHtml, PROFILE_OEMBED.html);
        assert.equal(json.statsAvailable, false);
        assert.equal(json.fetchedAt, 1700000000000);
        assert.equal(json.followers, undefined);
    });

    it('profile: missing input is 400 INVALID_INPUT', async () => {
        const { status, json } = await call('GET', '/api/tiktok/profile', token);
        assert.equal(status, 400);
        assert.equal(json.code, 'INVALID_INPUT');
    });

    it('profile: invalid input is 400 INVALID_INPUT', async () => {
        const { status, json } = await call('GET', '/api/tiktok/profile?input=bad%20input!!', token);
        assert.equal(status, 400);
        assert.equal(json.code, 'INVALID_INPUT');
    });

    it('profile: not-found profile is 404 PROFILE_NOT_FOUND_OR_PRIVATE', async () => {
        const { status, json } = await call('GET', '/api/tiktok/profile?input=ghostuser', token);
        assert.equal(status, 404);
        assert.equal(json.code, 'PROFILE_NOT_FOUND_OR_PRIVATE');
    });

    it('profile: upstream timeout is 502 with a safe message', async () => {
        const { status, json } = await call('GET', '/api/tiktok/profile?input=slowuser', token);
        assert.equal(status, 502);
        assert.equal(json.code, 'TIKTOK_TIMEOUT');
        // No internal diagnostics echoed.
        assert.equal(json.stack, undefined);
        assert.equal(json.detail, undefined);
    });

    it('profile: upstream 429 passes through with Retry-After', async () => {
        const { status, headers, json } = await call('GET', '/api/tiktok/profile?input=limiteduser', token);
        assert.equal(status, 429);
        assert.equal(json.code, 'TIKTOK_RATE_LIMITED');
        assert.equal(headers.get('retry-after'), '42');
    });

    it('video: authenticated lookup returns embed + player URL', async () => {
        const url = encodeURIComponent('https://www.tiktok.com/@scout2015/video/6718335390845095173');
        const { status, json } = await call('GET', `/api/tiktok/video?url=${url}`, token);
        assert.equal(status, 200, JSON.stringify(json));
        assert.equal(json.videoId, '6718335390845095173');
        assert.equal(json.playerUrl, 'https://www.tiktok.com/player/v1/6718335390845095173');
        assert.equal(json.statsAvailable, false);
    });

    it('video: missing url is 400 INVALID_INPUT', async () => {
        const { status, json } = await call('GET', '/api/tiktok/video', token);
        assert.equal(status, 400);
        assert.equal(json.code, 'INVALID_INPUT');
    });
});

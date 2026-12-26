// TikTok video analyzer tests — GET /api/tiktok/analyze (2026-12-26).
// Asal network test mein NAHI: mock fetchImpl inject hota hai, bilkul
// tiktok-oembed.test.js wale tareeqe se.
// Run: `node --test tests/tiktok-analyze.test.js`

'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { TikTokError } = require('../src/services/tiktokService');
const analyzeService = require('../src/services/tiktokAnalyzeService');
const { analyzeVideo, guessMethod, clearCache } = analyzeService;

// ---------------------------------------------------------------------------
// Fixture: asal itemStruct jaisi shape (verified fields, 2026-12-26).
// PlayAddr jaan boojh kar rakha hai taake test sabit kare ke response
// mein download URL kabhi leak nahi hota.
// ---------------------------------------------------------------------------
const ITEM = {
    id: '7715476664477568264',
    desc: 'Test video #fyp',
    createTime: '1796399405',
    stats: {
        diggCount: 253,
        shareCount: 62,
        commentCount: 18,
        playCount: 8004,
        collectCount: '234'
    },
    author: { uniqueId: 'fckveza', nickname: 'VE ZA', verified: false },
    music: { title: 'suara asli - VE ZA' },
    locationCreated: 'ID',
    video: {
        width: 576,
        height: 1024,
        duration: 90,
        ratio: '540p',
        bitrate: 240528,
        size: '2735025',
        format: 'mp4',
        codecType: 'h264',
        definition: '540p',
        videoQuality: 'lower',
        VQScore: '0',
        encodeUserTag: 'capcut_12_3',
        bitrateInfo: [
            {
                Bitrate: 240528,
                BitrateFPS: 30,
                GearName: 'lower_540_0',
                PlayAddr: { UrlList: ['https://secret.example.com/DO-NOT-LEAK.mp4'] }
            }
        ],
        cover: 'https://p16.example.com/cover.jpg',
        playAddr: 'https://secret.example.com/DO-NOT-LEAK.mp4',
        downloadAddr: 'https://secret.example.com/DO-NOT-LEAK.mp4'
    }
};

function pageHtml(item) {
    const payload = {
        __DEFAULT_SCOPE__: {
            'webapp.video-detail': { itemInfo: { itemStruct: item } }
        }
    };
    return `<html><head></head><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(payload)}</script></body></html>`;
}

function fakeHeaders(map) {
    return {
        get(name) {
            const key = String(name).toLowerCase();
            return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
        }
    };
}

function htmlResponse(status, body, extraHeaders) {
    return {
        status,
        url: '',
        headers: fakeHeaders(extraHeaders || {}),
        async text() { return body; }
    };
}

const VIDEO_URL = 'https://www.tiktok.com/@fckveza/video/7715476664477568264';

describe('tiktok analyze: parse sahi', () => {
    beforeEach(() => clearCache());

    it('video page se saaf stats + quality shape nikalta hai', async () => {
        const calls = [];
        const fetchImpl = async (url) => {
            calls.push(url);
            return htmlResponse(200, pageHtml(ITEM));
        };
        const { data, cached } = await analyzeVideo(VIDEO_URL, { fetchImpl });
        assert.equal(cached, false);
        assert.equal(calls.length, 1);
        assert.equal(calls[0], VIDEO_URL);

        assert.equal(data.videoId, '7715476664477568264');
        assert.equal(data.videoUrl, VIDEO_URL);
        assert.deepEqual(data.author, { uniqueId: 'fckveza', nickname: 'VE ZA', verified: false });
        assert.equal(data.desc, 'Test video #fyp');
        assert.equal(data.createdAt, new Date(1796399405 * 1000).toISOString());
        assert.deepEqual(data.stats, {
            views: 8004,
            likes: 253,
            comments: 18,
            shares: 62,
            favorites: 234
        });
        assert.deepEqual(data.quality, {
            width: 576,
            height: 1024,
            resolutionLabel: '540p',
            fps: 30,
            bitrateMbps: 0.24,
            codec: 'h264',
            sizeMB: 2.61,
            durationSec: 90,
            definition: '540p'
        });
        assert.equal(data.methodGuess, 'CapCut');
        assert.equal(data.musicTitle, 'suara asli - VE ZA');
        assert.equal(data.locationCreated, 'ID');
        assert.equal(data.coverUrl, 'https://p16.example.com/cover.jpg');

        // PlayAddr / download URL response mein kabhi nahi.
        const serialized = JSON.stringify(data);
        assert.ok(!serialized.includes('DO-NOT-LEAK'), 'download URL leak ho gaya');
        assert.ok(!/playAddr|downloadAddr|PlayAddr/i.test(serialized));
    });

    it('encodeUserTag khaali / na-pehchana ho to methodGuess Other', () => {
        assert.equal(guessMethod(''), 'Other');
        assert.equal(guessMethod(undefined), 'Other');
        assert.equal(guessMethod('kuch-ajeeb-tag'), 'Other');
        assert.equal(guessMethod('Kamaal App | kammal.groups.id | abc123'), 'Kamaal App');
    });

    it('doosri bar wahi video cache se aati hai (upstream call nahi)', async () => {
        let upstreamCalls = 0;
        const fetchImpl = async () => {
            upstreamCalls += 1;
            return htmlResponse(200, pageHtml(ITEM));
        };
        await analyzeVideo(VIDEO_URL, { fetchImpl });
        const second = await analyzeVideo(VIDEO_URL, { fetchImpl });
        assert.equal(second.cached, true);
        assert.equal(upstreamCalls, 1);
        assert.equal(second.data.stats.views, 8004);
    });

    it('vm short link redirect resolve karke analyze karta hai', async () => {
        const calls = [];
        const fetchImpl = async (url) => {
            calls.push(url);
            if (url.startsWith('https://vm.tiktok.com/')) {
                return htmlResponse(302, '', { location: VIDEO_URL });
            }
            return htmlResponse(200, pageHtml(ITEM));
        };
        const { data } = await analyzeVideo('https://vm.tiktok.com/ZMabcdef/', { fetchImpl });
        assert.equal(data.videoId, '7715476664477568264');
        assert.equal(data.stats.views, 8004);
        assert.equal(calls.length, 2);
    });
});

describe('tiktok analyze: ghalat link / SSRF guard', () => {
    beforeEach(() => clearCache());

    it('ghalat link par 400 INVALID_INPUT, fetch bilkul nahi', async () => {
        let calls = 0;
        const fetchImpl = async () => { calls += 1; return htmlResponse(200, pageHtml(ITEM)); };
        for (const bad of ['', '   ', 'ye link nahi hai', 'https://www.tiktok.com/@fckveza', '@fckveza']) {
            await assert.rejects(
                () => analyzeVideo(bad, { fetchImpl }),
                (e) => e instanceof TikTokError && e.status === 400 && e.code === 'INVALID_INPUT',
                `reject hona chahiye: ${JSON.stringify(bad)}`
            );
        }
        assert.equal(calls, 0);
    });

    it('non-tiktok host reject (400), fetch bilkul nahi', async () => {
        let calls = 0;
        const fetchImpl = async () => { calls += 1; return htmlResponse(200, pageHtml(ITEM)); };
        for (const bad of [
            'https://evil.example.com/@fckveza/video/7715476664477568264',
            'https://www.tiktok.com.evil.example.com/@fckveza/video/7715476664477568264',
            'http://169.254.169.254/latest/meta-data/'
        ]) {
            await assert.rejects(
                () => analyzeVideo(bad, { fetchImpl }),
                (e) => e instanceof TikTokError && e.status === 400 && e.code === 'INVALID_INPUT',
                `reject hona chahiye: ${bad}`
            );
        }
        assert.equal(calls, 0);
    });

    it('redirect TikTok se bahar jaye to foreign host fetch nahi hota', async () => {
        const calls = [];
        const fetchImpl = async (url) => {
            calls.push(url);
            return htmlResponse(302, '', { location: 'https://evil.example.com/steal' });
        };
        await assert.rejects(
            () => analyzeVideo('https://vt.tiktok.com/ZMabcdef/', { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 502
        );
        assert.equal(calls.length, 1);
        assert.ok(calls.every((u) => !u.includes('evil.example.com')));
    });
});

describe('tiktok analyze: upstream fail = saada error', () => {
    beforeEach(() => clearCache());

    it('upstream 500 par saada 502, raw detail nahi', async () => {
        const fetchImpl = async () => htmlResponse(500, 'Internal Server Error: db password xyz');
        await assert.rejects(
            () => analyzeVideo(VIDEO_URL, { fetchImpl }),
            (e) => e instanceof TikTokError
                && e.status === 502
                && !e.message.includes('xyz')
                && !/internal|stack|password/i.test(e.message)
        );
    });

    it('network fail par saada 502, raw error nahi', async () => {
        const fetchImpl = async () => { throw new Error('getaddrinfo ENOTFOUND www.tiktok.com'); };
        await assert.rejects(
            () => analyzeVideo(VIDEO_URL, { fetchImpl }),
            (e) => e instanceof TikTokError
                && e.status === 502
                && !e.message.includes('ENOTFOUND')
        );
    });

    it('page mein itemStruct na mile to saada 404', async () => {
        const fetchImpl = async () => htmlResponse(200, '<html><body>captcha wall</body></html>');
        await assert.rejects(
            () => analyzeVideo(VIDEO_URL, { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 404
                && e.code === 'VIDEO_NOT_FOUND_OR_PRIVATE'
        );
    });

    it('body cap (2MB) se bara jawab reject hota hai', async () => {
        const fetchImpl = async () => htmlResponse(200, 'x'.repeat(2 * 1024 * 1024 + 1));
        await assert.rejects(
            () => analyzeVideo(VIDEO_URL, { fetchImpl }),
            (e) => e instanceof TikTokError && e.status === 502
        );
    });
});

describe('tiktok analyze: controller handler', () => {
    beforeEach(() => clearCache());

    function fakeRes() {
        return {
            statusCode: 200,
            body: null,
            status(code) { this.statusCode = code; return this; },
            json(payload) { this.body = payload; return this; },
            setHeader() { return this; }
        };
    }

    it('success par success:true + saaf shape (global fetch mock)', async () => {
        const controller = require('../src/controllers/tiktokController');
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => htmlResponse(200, pageHtml(ITEM));
        try {
            const res = fakeRes();
            await controller.analyzeVideo(
                { user: { username: 'tester' }, query: { url: VIDEO_URL } },
                res
            );
            assert.equal(res.statusCode, 200);
            assert.equal(res.body.success, true);
            assert.equal(res.body.stats.views, 8004);
            assert.equal(res.body.methodGuess, 'CapCut');
            assert.ok(!JSON.stringify(res.body).includes('DO-NOT-LEAK'));
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it('url missing ho to 400 saada message', async () => {
        const controller = require('../src/controllers/tiktokController');
        const res = fakeRes();
        await controller.analyzeVideo({ user: { username: 'tester' }, query: {} }, res);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.success, false);
        assert.equal(res.body.code, 'INVALID_INPUT');
    });

    it('login baghair 401', async () => {
        const controller = require('../src/controllers/tiktokController');
        const res = fakeRes();
        await controller.analyzeVideo({ query: { url: VIDEO_URL } }, res);
        assert.equal(res.statusCode, 401);
    });
});

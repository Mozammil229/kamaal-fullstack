'use strict';
// TikTok Analyzer (Mode A) — HTTP handlers for the oEmbed proxy.
//   GET /api/tiktok/profile?input=<username-or-url>
//   GET /api/tiktok/video?url=<video-url>
// Both are JWT-authenticated (routes apply authenticateUser +
// rateLimit). The username on the verified token is required; nothing
// about the caller is ever sent upstream or logged.
//
// Response discipline (findings §6.3): honest plain-words errors only.
// Upstream diagnostics, tokens, and internal details are never echoed.
// statsAvailable:false is part of every success shape — Mode A has no
// permitted stats source for arbitrary profiles, and none is invented.

const tiktokService = require('../services/tiktokService');
const tiktokAnalyzeService = require('../services/tiktokAnalyzeService');
const { setRetryAfter } = require('../utils/retryAfter');
const { TikTokError } = tiktokService;

function sendTikTokError(res, err) {
    if (err instanceof TikTokError) {
        if (err.status === 429) {
            setRetryAfter(res, err.retryAfterSeconds);
        }
        return res.status(err.status).json({
            success: false,
            error: err.message,
            code: err.code
        });
    }
    // Never echo internals (same discipline as serverError / wink).
    return res.status(502).json({
        success: false,
        error: "TikTok isn't responding right now. Try again shortly.",
        code: 'TIKTOK_UPSTREAM_ERROR'
    });
}

// GET /api/tiktok/profile?input=<username-or-url>
async function getProfile(req, res) {
    const username = req.user && req.user.username;
    if (!username) {
        return res.status(401).json({ success: false, error: 'Authentication required.', code: 'AUTH_REQUIRED' });
    }
    const input = req.query && req.query.input;
    if (typeof input !== 'string' || !input.trim()) {
        return res.status(400).json({
            success: false,
            error: 'Paste a TikTok profile or video link, or type a username.',
            code: 'INVALID_INPUT'
        });
    }
    try {
        const { data, cached, fetchedAt } = await tiktokService.getProfile(input);
        return res.json({
            success: true,
            cached,
            fetchedAt,
            username: data.username,
            displayName: data.displayName,
            profileUrl: data.profileUrl,
            embedProductId: data.embedProductId,
            embedHtml: data.embedHtml,
            statsAvailable: data.statsAvailable
        });
    } catch (e) {
        return sendTikTokError(res, e);
    }
}

// GET /api/tiktok/video?url=<video-url>
async function getVideo(req, res) {
    const username = req.user && req.user.username;
    if (!username) {
        return res.status(401).json({ success: false, error: 'Authentication required.', code: 'AUTH_REQUIRED' });
    }
    const url = req.query && req.query.url;
    if (typeof url !== 'string' || !url.trim()) {
        return res.status(400).json({
            success: false,
            error: 'Paste a TikTok video link.',
            code: 'INVALID_INPUT'
        });
    }
    try {
        const { data, cached, fetchedAt } = await tiktokService.getVideo(url);
        return res.json({
            success: true,
            cached,
            fetchedAt,
            videoId: data.videoId,
            videoUrl: data.videoUrl,
            embedProductId: data.embedProductId,
            embedHtml: data.embedHtml,
            playerUrl: data.playerUrl,
            statsAvailable: data.statsAvailable
        });
    } catch (e) {
        return sendTikTokError(res, e);
    }
}

// GET /api/tiktok/analyze?url=<video-url>
// Free check — credits nahi kat-te. Response mein sirf saaf stats/quality
// fields hain; PlayAddr/download URL kabhi nahi diya jata.
async function analyzeVideo(req, res) {
    const username = req.user && req.user.username;
    if (!username) {
        return res.status(401).json({ success: false, error: 'Authentication required.', code: 'AUTH_REQUIRED' });
    }
    const url = req.query && req.query.url;
    if (typeof url !== 'string' || !url.trim()) {
        return res.status(400).json({
            success: false,
            error: 'Sahi TikTok video link paste karein.',
            code: 'INVALID_INPUT'
        });
    }
    try {
        const { data, cached, fetchedAt } = await tiktokAnalyzeService.analyzeVideo(url);
        return res.json({ success: true, cached, fetchedAt, ...data });
    } catch (e) {
        return sendTikTokError(res, e);
    }
}

module.exports = { getProfile, getVideo, analyzeVideo, sendTikTokError };

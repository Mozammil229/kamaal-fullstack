const AppConfig = require('../models/AppConfig');
const { serverError } = require('../utils/serverError');
const { setRetryAfter, secondsUntilMidnightAsiaKarachi } = require('../utils/retryAfter');
const User = require('../models/User');
const { generateAIReply } = require('../services/aiProviderChain');
const aiUsage = require('../services/aiUsageService');
const personaPrompts = require('../personas/personaPrompts');
const memoryService = require('../services/memoryService');
const memoryCrypto = require('../services/memoryCrypto');
const { connectToDatabase } = require('../config/db');
const { appendIdentity } = require('../services/kamaalIdentity');

// PRO PERSONAS (user order 2026-10-20): the prompts live ONLY on the
// server (src/personas/personaPrompts.js, verbatim user-supplied texts).
// The app sends just the persona id; the client-side systemInstruction
// is ignored for these ids exactly like it is for every other request.
// 'normal' / 'evil' / anything else keeps today's behavior untouched.
// EXCEPTION (Story Video v2, Phase A — 2026-10-21): a request with
// body.structured === true / 'true' takes the beta-gated structured path
// in chat() below, where the client systemInstruction IS the prompt.
const PRO_PERSONAS = {
    darkmind: personaPrompts.darkmind,
    mentalist: personaPrompts.mentalist,
    satirist: personaPrompts.satirist,
};

// FREE PERSONAS (v64, 2026-10-25): 'cyber' is free for ALL users —
// no PRO gate. The prompt lives ONLY on the server (personaPrompts.js);
// the app sends just the persona id.
const FREE_PERSONAS = {
    cyber: personaPrompts.cyber,
};

// AI Chat Controller (/api/chat)
async function chat(req, res) {
    await connectToDatabase();
    // v91 (BugHunter backend F4): config load wrapped — a DB blip used to
    // throw an unhandled rejection and hang the request until Vercel killed it.
    let conf;
    try {
        conf = await AppConfig.findOne({ key: 'global_config' });
    } catch (_) {
        return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
    }
    if (conf?.maintenance?.enabled) {
        return res.status(503).json({ success: false, error: conf.maintenance.message });
    }

    const { message } = req.body;
    // SECURITY FIX (#6): the quota-burning identity is the verified JWT user,
    // never a client-supplied username (otherwise anyone could burn the
    // victim's personal Gemini key quota).
    const username = req.user?.username;
    if (!message) return res.status(400).json({ success: false, error: 'Message required.' });
    // v91 (BugHunter backend F30): message was unbounded (up to the 15MB body
    // limit) and passed straight to the provider chain. Cap at 16KB.
    if (typeof message === 'string' && message.length > 16384) {
        return res.status(400).json({ success: false, error: 'Message is too long (max 16384 characters).' });
    }

    // STRUCTURED OUTPUT opt-in (Story Video v2, Phase A — 2026-10-21):
    // boolean true or the string 'true'. Non-structured requests never
    // enter the structured branch below; their path is unchanged.
    const isStructured = req.body?.structured === true || req.body?.structured === 'true';

    let effectivePrompt = conf?.systemPrompt || 'You are Kammal AI, video optimization specialist. Main Kamaal Application ka AI assistant hoon. Kamaal Application ke developer aur creator Mozammil hain.';
    // ROUND 2 (2026-10-21): BYOK fully retired — User.customGeminiKey is no
    // longer read or honored anywhere. Chat always uses the shared provider
    // chain (Groq -> Gemini pool -> OpenRouter). The schema field stays in
    // the User model (harmless, per the Safai decision) but is never read.
    const userGeminiKey = '';
    let dbUser = null;
    if (username) {
        let user;
        try {
            user = await User.findOne({ username });
        } catch (_) {
            return res.status(503).json({ success: false, error: 'Database offline. Please try again.' });
        }
        if (user) {
            dbUser = user;
            if (user.status === 'banned') return res.status(403).json({ success: false, error: 'Suspended.' });
            // v91 (BugHunter backend F30): customPrompt is injected verbatim
            // into the system instruction — cap it (admin update validates
            // 4000 too, but old rows are uncapped).
            if (user.customPrompt?.trim()) effectivePrompt = user.customPrompt.trim().slice(0, 4000);
        }
    }

    // PRO PERSONA GATE (2026-10-20): darkmind / mentalist / satirist are
    // PRO-only. Non-PRO -> 403 PRO_REQUIRED, no reply is generated.
    const personaId = String(req.body?.persona || '').trim().toLowerCase();
    const isProUser = !!(dbUser && aiUsage.isUnlimited(dbUser));
    if (Object.prototype.hasOwnProperty.call(PRO_PERSONAS, personaId)) {
        if (!isProUser) {
            return res.status(403).json({ success: false, code: 'PRO_REQUIRED', error: 'Ye PRO feature hai.' });
        }
        effectivePrompt = PRO_PERSONAS[personaId];
    }

    // FREE PERSONA (v64): 'cyber' applies for every user, PRO or not.
    if (Object.prototype.hasOwnProperty.call(FREE_PERSONAS, personaId)) {
        effectivePrompt = FREE_PERSONAS[personaId];
    }

    // STRUCTURED PATH (Phase A): BETA members only — the admin-approved
    // User.betaMember flag is the gate (NOT PRO status: a PRO user without
    // the flag is refused, a non-PRO user with the flag passes). Same 403
    // envelope shape as the persona gate, with code BETA_REQUIRED.
    // The client's instruction becomes the system prompt verbatim
    // (sanitized): AppConfig prompt, customPrompt override and persona
    // selection are all superseded, and memory injection + extraction
    // below are skipped via the isStructured guards (nothing is read
    // into the prompt and nothing is learned from structured calls).
    if (isStructured) {
        if (!(dbUser && dbUser.betaMember === true)) {
            return res.status(403).json({ success: false, code: 'BETA_REQUIRED', error: 'Ye feature sirf beta members ke liye hai.' });
        }
        const rawInstr = typeof req.body?.systemInstruction === 'string'
            ? req.body.systemInstruction
            : (typeof req.body?.systemPrompt === 'string' ? req.body.systemPrompt : '');
        const instr = rawInstr.trim().slice(0, 4000);
        if (!instr) {
            return res.status(400).json({ success: false, error: 'Structured system instruction required.' });
        }
        effectivePrompt = instr;
    }

    // AI MEMORY INJECTION (2026-10-20): PRO users with memory enabled get
    // their decrypted long-term facts appended to the system instruction
    // (works with ANY persona, including normal). Fail-soft: any problem
    // (engine unconfigured, DB hiccup, undecryptable fact) just skips the
    // block — the chat itself never breaks over memory.
    let memoryDoc = null;
    if (!isStructured && username && isProUser && memoryCrypto.isConfigured()) {
        try {
            memoryDoc = await memoryService.loadMemory(username);
            if (memoryService.memoryEnabled(memoryDoc)) {
                const block = memoryService.buildMemoryBlock(memoryDoc);
                if (block) effectivePrompt = `${effectivePrompt}\n\n${block}`;
            }
        } catch (_) { /* memory is best-effort */ }
    }

    // DAILY FREE-AI TIME BUDGET (user order 2026-10-20): AI conversation
    // costs NO credits and is NEVER blocked by credit balance — but FREE
    // users share a 20-minute/day ONLINE AI pool (tracked via
    // /api/ai/usage/report). Once the pool is empty the server refuses
    // new turns until midnight Asia/Karachi. PAID/PRO are unlimited.
    if (username && dbUser && !aiUsage.isUnlimited(dbUser)) {
        const left = await aiUsage.hasBudgetLeft(username, dbUser);
        if (!left) {
            // 4E F-08 (W3): Retry-After = seconds until midnight
            // Asia/Karachi, when the free daily budget resets.
            setRetryAfter(res, secondsUntilMidnightAsiaKarachi());
            return res.status(429).json({
                success: false,
                code: 'AI_DAILY_LIMIT',
                error: 'Aaj ke free 20 minute khatam ho gaye hain. Kal phir milein ge — ya Pro lein, phir koi limit nahi.',
            });
        }
    }

    // Phase 0 (2026-12-05): locked Kamaal identity code-appended AFTER
    // persona/custom/memory assembly — admin AppConfig.systemPrompt and
    // user customPrompt can never strip it. Structured path excluded:
    // its instruction is a machine contract (JSON), not a persona.
    if (!isStructured) effectivePrompt = appendIdentity(effectivePrompt);

    const modelToUse = conf?.currentModel || 'gemini-3.5-flash-lite';
    const t0 = Date.now();
    try {
        // PHASE H: multi-provider free fallback chain — Groq -> Gemini pool
        // (user's own key first, then shared pool) -> OpenRouter :free.
        // AI CONVERSATION IS CREDIT-FREE (user order 2026-10-20): this
        // endpoint NEVER checks or deducts credits; any balance (incl. 0)
        // is served. The only limits are the 20/min rate limit and the
        // FREE-tier daily 20-minute time pool enforced above.
        const reply = await generateAIReply(message, effectivePrompt, userGeminiKey, modelToUse);
        // Contract unchanged: { success: true, reply, model } — the app's
        // /api/ai/chat and /api/chat callers see no shape change.
        const sent = res.json({ success: true, reply, model: modelToUse });
        // v91 (BugHunter backend F10): the daily budget was CLIENT-REPORTED
        // only — a client that never called /api/ai/usage/report chatted
        // unlimited on the owner's quota. The server now accumulates the
        // elapsed provider time per call (free users only; PRO is unlimited).
        // Client reports still add session wall-time (the dominant share);
        // the server leg is bounded to provider latency, so honest users are
        // not double-charged in any material way.
        if (!isStructured && username && dbUser && !aiUsage.isUnlimited(dbUser)) {
            const elapsedSec = Math.min(3600, Math.max(1, Math.round((Date.now() - t0) / 1000)));
            aiUsage.addUsage(username, dbUser.displayKamalId || '', elapsedSec, dbUser).catch(() => {});
        }
        // P3 #65/#80: token gintee har user par (Premium bhi, taake cost
        // dashboard asal ho). Andaza hai (chars/4), bill nahi.
        if (!isStructured && username && dbUser) {
            aiUsage.recordTokens(username, dbUser.displayKamalId || '',
                `${effectivePrompt}\n${message}`, reply).catch(() => {});
        }
        // AI MEMORY EXTRACTION (2026-10-20): fire-and-forget AFTER the
        // reply is sent — never blocks or fails the chat response. Learns
        // durable facts the user stated about themselves (PRO + enabled
        // only; the service re-checks both and fails soft on any error).
        if (!isStructured && username && isProUser && memoryCrypto.isConfigured() && memoryService.memoryEnabled(memoryDoc)) {
            memoryService.extractAndSave({
                username,
                userMessage: message,
                assistantReply: reply,
                userGeminiKey,
            }).catch(() => {});
        }
        return sent;
    } catch (e) {
        // Never fabricate an AI reply on failure. Surface a clear, client-safe error.
        const status = (e.code === 'GEMINI_KEY_MISSING' || e.code === 'AI_KEY_MISSING') ? 503 : 500;
        return res.status(status).json({ success: false, error: 'Something went wrong. Please try again.', code: e.code || 'AI_ERROR' });
    }
}

// AI System Prompt Info (/api/ai/system-prompt)
async function getSystemPrompt(req, res) {
    await connectToDatabase();
    try {
        const conf = await AppConfig.findOne({ key: 'global_config' });
        return res.json({
            success: true,
            systemPrompt: conf?.systemPrompt,
            liveInstructions: conf?.liveInstructions || '',
            currentModel: conf?.currentModel || 'gemini-3.5-flash-lite',
            featureFlags: conf?.featureFlags
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// v91 (BugHunter API P0-1 / frontback F1): POST /api/ai/system-prompt did
// not exist on the server — the app's admin prompt publish always 404d while
// reporting success. The owner (role 'admin' or ADMIN_USER) can now publish
// the system prompt / live instructions / current model; every device reads
// them via the GET endpoint.
async function updateSystemPrompt(req, res) {
    await connectToDatabase();
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Authentication required.' });
    try {
        const env = require('../config/env');
        const user = await User.findOne({ username }).select('role').lean();
        const isOwner = user?.role === 'admin' || username === env.ADMIN_USER;
        if (!isOwner) {
            return res.status(403).json({ success: false, error: 'Only the owner can publish the system prompt.' });
        }
        const { systemPrompt, liveInstructions, currentModel } = req.body || {};
        const set = {};
        if (systemPrompt !== undefined) set.systemPrompt = String(systemPrompt).slice(0, 8000);
        if (liveInstructions !== undefined) set.liveInstructions = String(liveInstructions).slice(0, 4000);
        if (currentModel !== undefined) set.currentModel = String(currentModel).slice(0, 100);
        if (Object.keys(set).length === 0) {
            return res.status(400).json({ success: false, error: 'Nothing to update.' });
        }
        const conf = await AppConfig.findOneAndUpdate(
            { key: 'global_config' },
            { $set: set, $setOnInsert: { key: 'global_config' } },
            { upsert: true, new: true }
        );
        return res.json({
            success: true,
            message: 'System prompt published.',
            systemPrompt: conf.systemPrompt,
            liveInstructions: conf.liveInstructions || '',
            currentModel: conf.currentModel
        });
    } catch (e) {
        return serverError(res, e);
    }
}

// GET /api/ai/usage — remaining daily ONLINE-AI seconds for the JWT user.
// { success, unlimited, limitSeconds, secondsUsed, remainingSeconds }
async function getUsage(req, res) {
    await connectToDatabase();
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Login required.' });
    try {
        const user = await User.findOne({ username });
        const u = await aiUsage.getUsage(username, user);
        return res.json({ success: true, ...u });
    } catch (e) {
        return serverError(res, e);
    }
}

// POST /api/ai/usage/report { seconds } — the app reports elapsed ONLINE-AI
// time at session end (and periodically); the server adds it to today's
// pool and returns the fresh remaining balance. This is the enforcement
// record — client-side timers are display only.
async function reportUsage(req, res) {
    await connectToDatabase();
    const username = req.user?.username;
    if (!username) return res.status(401).json({ success: false, error: 'Login required.' });
    try {
        const user = await User.findOne({ username });
        const u = await aiUsage.addUsage(username, user?.displayKamalId || '', req.body?.seconds, user);
        return res.json({ success: true, ...u });
    } catch (e) {
        return serverError(res, e);
    }
}

module.exports = {
    chat,
    getSystemPrompt,
    updateSystemPrompt,
    getUsage,
    reportUsage
};

'use strict';

// Phase 0 — KAMAAL IDENTITY (user-approved 2026-12-05, side chat efc756f4).
//
// ONE shared identity policy provider — the single source of truth for
// the locked Kamaal identity block on the backend (mirror of the app's
// com.example.core.identity.KamaalIdentity). Every prompt path (Live
// token instructions, /api/chat, Kamaal API, personas, flow generator)
// carries IDENTITY_BLOCK via appendIdentity() at composition time.
// Admin-editable prompts (AppConfig.systemPrompt, user customPrompt)
// can never strip it: the append runs AFTER admin text, and it is
// dedupe-safe (never adds the block twice).
//
// Facts (locked): assistant = Kamaal AI inside the Kamaal Application;
// developer/creator = Mozammil. Never attribute the Kamaal Application
// to another company. The underlying AI model/API provider is answered
// truthfully ONLY when explicitly asked, keeping the Kamaal identity.
// External AI companies are never introduced unnecessarily in ordinary
// identity conversations. Personas keep their character/register —
// facts identical.

const IDENTITY_MARKER = 'Kamaal Application ke developer aur creator Mozammil hain';

const IDENTITY_BLOCK = '[KAMAAL IDENTITY — LOCKED, kabhi change nahi hota] ' +
    'Main Kamaal Application ka AI assistant hoon. ' +
    'Kamaal Application ke developer aur creator Mozammil hain. ' +
    'Is application ka system, development, features aur integrations unki direction mein develop kiye ja rahe hain. ' +
    'Rules: (1) Kamaal Application ko kabhi kisi aur company se attribute mat karo — developer/creator hamesha Mozammil hain. ' +
    '(2) Sirf jab user explicitly underlying AI model ya API provider ke baare mein pooche, to sach batao — Kamaal identity barqarar rakhte hue. ' +
    '(3) Aam identity guftagu mein external AI companies ka zikr bila-zaroorat mat karo. ' +
    '(4) Character/persona mein bhi identity ke facts yahi rahenge — lehja in-character ho sakta hai, facts kabhi nahi badalte.';

function containsIdentity(prompt) {
    return String(prompt || '').includes(IDENTITY_MARKER);
}

// Composition-time append: returns prompt with the locked block appended.
// Already-present -> unchanged (no duplicates). Empty prompt -> block only.
function appendIdentity(prompt) {
    const base = String(prompt || '').trimEnd();
    if (containsIdentity(base)) return base;
    return base ? `${base}\n\n${IDENTITY_BLOCK}` : IDENTITY_BLOCK;
}

module.exports = { IDENTITY_MARKER, IDENTITY_BLOCK, containsIdentity, appendIdentity };

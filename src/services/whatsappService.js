'use strict';

// GOLDEN-100 G2 (2026-12-05) — WhatsApp notifications via the Baileys bot.
//
// One sender for every WhatsApp message (password-reset OTP + custom
// notifications). The backend POSTs the fully rendered message to
// WHATSAPP_OTP_WEBHOOK_URL (the user's Baileys bot service — separate
// track; contract in README.md). Delivery is FREE via the bot — there
// is no paid SMS anywhere in this design.
//
//   POST <WHATSAPP_OTP_WEBHOOK_URL>
//   Headers: Content-Type: application/json
//            X-Webhook-Secret: <WHATSAPP_OTP_WEBHOOK_SECRET> (when set)
//   Body:    { "phone": "+92XXXXXXXXXX", "message": "<rendered text>",
//              "templateKey": "otp" | "welcome" | ... }
//   Expect:  any 2xx within 8s.
//
// Honesty rules:
//   - Not configured (env unset) = honest no-op: returns
//     { sent: false, skipped: true } and logs ONE line with the
//     template key only. Never fake-sent, never an exception.
//   - Send failure = { sent: false } + one log line (template key
//     only). The message text — above all an OTP code — is NEVER
//     logged, here or anywhere else.
//   - Notification triggers are fire-and-forget (notifyUserWhatsApp):
//     a WhatsApp problem must never fail registration, a payment
//     review, a referral grant, or a credit transfer.
//
// Templates are admin-editable (AppConfig.whatsappTemplates, admin
// panel form). Empty/unset = the built-in default below. Placeholders:
// {username} {credits} {amount} {otp} — values are escaped (braces and
// control characters stripped) so user data can never inject template
// syntax.

const env = require('../config/env');

const WEBHOOK_TIMEOUT_MS = 8000;
const TEMPLATE_KEYS = ['otp', 'welcome', 'payment_approved', 'payment_rejected', 'referral_reward', 'credits_received'];

const DEFAULT_TEMPLATES = {
    otp: 'Assalam-o-Alaikum {username}! Your KAMAAL password reset code is {otp}. Ye code 10 minute mein expire ho jayega. Kisi ke saath share na karein.',
    welcome: 'Assalam-o-Alaikum {username}! KAMAAL mein khush amdeed. Aap ka account ready hai — app khol kar video patch karna shuru karein. Shukriya!',
    payment_approved: 'Mubarak ho {username}! Aap ki payment (PKR {amount}) approve ho gayi hai aur {credits} credits aap ke account mein add ho gaye hain. Shukriya!',
    payment_rejected: 'Assalam-o-Alaikum {username}, aap ki payment proof (PKR {amount}) approve nahi ho saki. Baraye meharbani sahi screenshot ke saath dobara try karein ya support se rabta karein.',
    referral_reward: 'Mubarak ho {username}! Aap ke referral code se ek naya user join hua hai — aap ko {credits} credits mil gaye hain. Dostoon ko invite karte rahein!',
    credits_received: 'Assalam-o-Alaikum {username}! Aap ko {credits} credits receive hue hain. App mein apna balance check karein.'
};

// Escape a substitution value: strip template braces + control chars
// and collapse whitespace, so a crafted username can never smuggle
// placeholders or line breaks into a rendered message.
function sanitizeVar(value) {
    return String(value == null ? '' : value)
        .replace(/[{}]/g, '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
}

function renderTemplate(templateText, vars = {}) {
    return String(templateText || '').replace(/\{(username|credits|amount|otp)\}/g, (_, key) => sanitizeVar(vars[key]));
}

// Admin override (AppConfig.whatsappTemplates) wins; empty/missing
// falls back to the built-in default. Any config error = default.
async function getTemplateText(templateKey) {
    const fallback = DEFAULT_TEMPLATES[templateKey] || '';
    try {
        const { getActiveConfig } = require('../controllers/configController');
        const conf = await getActiveConfig();
        const override = conf?.whatsappTemplates?.[templateKey];
        if (typeof override === 'string' && override.trim()) return override;
    } catch (_) { /* defaults stand */ }
    return fallback;
}

function webhookConfigured() {
    return Boolean(String(env.WHATSAPP_OTP_WEBHOOK_URL || '').trim());
}

// Send one rendered WhatsApp message. Never throws.
// -> { sent: true } | { sent: false, skipped: true } | { sent: false }
async function sendWhatsAppMessage(phone, templateKey, vars = {}) {
    const to = String(phone || '').trim();
    if (!to || !TEMPLATE_KEYS.includes(templateKey)) {
        return { sent: false, skipped: true };
    }
    if (!webhookConfigured()) {
        console.info(`[whatsapp] skipped ${templateKey}: webhook not configured`);
        return { sent: false, skipped: true };
    }
    const message = renderTemplate(await getTemplateText(templateKey), vars);
    const headers = { 'content-type': 'application/json' };
    const secret = String(env.WHATSAPP_OTP_WEBHOOK_SECRET || '').trim();
    if (secret) headers['x-webhook-secret'] = secret;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
        const resp = await fetch(String(env.WHATSAPP_OTP_WEBHOOK_URL).trim(), {
            method: 'POST',
            headers,
            body: JSON.stringify({ phone: to, message, templateKey }),
            signal: controller.signal
        });
        if (!resp.ok) {
            console.warn(`[whatsapp] send failed ${templateKey}: bot answered ${resp.status}`);
            return { sent: false };
        }
        return { sent: true };
    } catch (_) {
        console.warn(`[whatsapp] send failed ${templateKey}: bot unreachable`);
        return { sent: false };
    } finally {
        clearTimeout(timer);
    }
}

// Fire-and-forget trigger for user-facing events. Only users with a
// phone on record are notified. Never blocks, never throws.
function notifyUserWhatsApp(user, templateKey, vars = {}) {
    try {
        const phone = String(user?.phone || '').trim();
        if (!phone) return;
        const merged = { username: user?.username || '', ...vars };
        sendWhatsAppMessage(phone, templateKey, merged).catch(() => { /* logged inside */ });
    } catch (_) { /* notifications must never break the main operation */ }
}

module.exports = {
    TEMPLATE_KEYS,
    DEFAULT_TEMPLATES,
    sanitizeVar,
    renderTemplate,
    getTemplateText,
    webhookConfigured,
    sendWhatsAppMessage,
    notifyUserWhatsApp
};

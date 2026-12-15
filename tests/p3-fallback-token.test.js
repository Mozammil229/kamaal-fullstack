// P3 #64 fallback chain test + #65 token budget unit test.
// Chain: Gemini unconfigured (no keys in test env) -> Groq stubbed fetch.
// Takeover time: Groq 429 -> cooldown, agli call Groq skip karti hai.
const test = require('node:test');
const assert = require('node:assert');

process.env.JWT_SECRET = 'test-only-jwt-secret';
process.env.ADMIN_JWT_SECRET = 'test-only-admin-jwt-secret';
process.env.GROQ_API_KEY = 'test-groq-key-1234567890';
delete process.env.OPENROUTER_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_BACKUP_KEYS;

const chain = require('../src/services/aiProviderChain');
const aiUsage = require('../src/services/aiUsageService');

function groqOk(reply) {
    return async () => ({
        ok: true, status: 200,
        text: async () => JSON.stringify({
            choices: [{ message: { content: reply } }],
        }),
    });
}

test('#64 fallback: Gemini na ho to Groq serve karta hai', async () => {
    chain.__resetProviderCooldowns();
    const realFetch = global.fetch;
    global.fetch = groqOk('groq jawab');
    try {
        const reply = await chain.generateAIReply('salam', 'sys', '', 'gemini-x');
        assert.strictEqual(reply, 'groq jawab');
    } finally { global.fetch = realFetch; }
});

test('#64 takeover: Groq 429 par cooldown, agli call skip', async () => {
    chain.__resetProviderCooldowns();
    const realFetch = global.fetch;
    let calls = 0;
    global.fetch = async () => {
        calls += 1;
        return { ok: false, status: 429, text: async () => 'quota exceeded' };
    };
    try {
        await assert.rejects(
            chain.generateAIReply('salam', 'sys', '', 'gemini-x'),
            (e) => e.code === 'AI_NO_RESPONSE');
        const firstCalls = calls;
        await assert.rejects(
            chain.generateAIReply('salam', 'sys', '', 'gemini-x'));
        // Cooldown mein Groq dobara try nahi hota — takeover foran hai.
        assert.strictEqual(calls, firstCalls);
    } finally { global.fetch = realFetch; chain.__resetProviderCooldowns(); }
});

test('#64 khaali message reject hota hai', async () => {
    await assert.rejects(
        chain.generateAIReply('  ', 'sys', '', 'gemini-x'),
        (e) => e.code === 'AI_BAD_REQUEST');
});

test('#65 token budget: Free kam, Premium zyada', () => {
    assert.strictEqual(aiUsage.tokenBudgetFor({ proPlan: 'trial' }), 50000);
    assert.strictEqual(aiUsage.tokenBudgetFor({ isPro: true }), 1000000);
    assert.strictEqual(aiUsage.tokenBudgetFor({ proPlan: 'monthly' }), 1000000);
    assert.strictEqual(aiUsage.estimateTokens('12345678'), 2);
    assert.strictEqual(aiUsage.estimateTokens(''), 0);
});

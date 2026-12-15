// P5 A11 Shop Assistant (152 programme, 2026-12-15).
//
// User faisla: live web search se price batao, lekin app hamesha kahe
// "search mein ye price mili hai" — guarantee kabhi nahi, LLM guess
// kabhi nahi. Yahan sirf search result text se Rs prices nikaltay hain
// (asal text se, andaza nahi); kuch na mile to saaf mana.
//
// Auth lazmi (abuse cap), query chhoti, cache 10 min, timeout 8s.
// SHOP_SEARCH_OVERRIDE test hook hai (news wala hi pattern).
const axios = require('axios');

const MAX_QUERY_LEN = 120;
const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map();

function searchUrl(q) {
    if (process.env.SHOP_SEARCH_OVERRIDE) {
        return process.env.SHOP_SEARCH_OVERRIDE.replace('{q}', encodeURIComponent(q));
    }
    return `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q + ' price Pakistan Rs')}`;
}

/** Search HTML se saaf text (tags hata kar). */
function htmlToText(html) {
    return String(html || '')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ');
}

/** Asal text se Rs prices — andaza kabhi nahi. */
function extractPrices(text) {
    const out = new Set();
    const re = /(?:rs\.?|pkr|₨)\s*([\d,]{3,})/gi;
    let m;
    while ((m = re.exec(String(text || ''))) !== null) {
        const n = Number(m[1].replace(/,/g, ''));
        if (Number.isFinite(n) && n >= 50 && n <= 10000000) out.add(n);
    }
    return [...out].sort((a, b) => a - b).slice(0, 5);
}

function honestLine(query, prices) {
    if (!prices.length) {
        return `'${query}' ki price search mein saaf nahi mili — dukaan ki site par khud dekh lein. Main andaze se price nahi batata.`;
    }
    const list = prices.map((p) => 'Rs ' + p.toLocaleString('en-PK')).join(', ');
    return `Search mein '${query}' ki price ${list} mili hai. Ye search wali price hai, har dukaan par alag ho sakti hai — khareedne se pehle site par confirm kar lein.`;
}

/** GET /api/shop/search?q= (auth) */
async function shopSearch(req, res) {
    const q = String(req.query.q || '').trim().slice(0, MAX_QUERY_LEN);
    if (!q) return res.status(400).json({ success: false, error: 'q lazmi hai.' });
    const hit = cache.get(q.toLowerCase());
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
        return res.json({ success: true, query: q, prices: hit.prices, line: honestLine(q, hit.prices), cached: true });
    }
    try {
        const resp = await axios.get(searchUrl(q), {
            timeout: 8000,
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KamaalApp/1.0)' },
            responseType: 'text',
        });
        const prices = extractPrices(htmlToText(resp.data));
        cache.set(q.toLowerCase(), { at: Date.now(), prices });
        return res.json({ success: true, query: q, prices, line: honestLine(q, prices), cached: false });
    } catch (_) {
        return res.status(502).json({
            success: false,
            error: 'Search abhi nahi ho saki — thodi der baad try karein. Price andaze se nahi batayi jati.',
        });
    }
}

module.exports = { shopSearch, extractPrices, honestLine, htmlToText };

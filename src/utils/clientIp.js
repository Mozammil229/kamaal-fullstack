'use strict';
// SECURITY M3 (2026-12-31): aik hi IP helper sab limiters ke liye.
// x-forwarded-for ka pehla hissa client khud likh sakta hai (spoof) —
// wo kabhi seedha nahi parhna. Vercel par x-real-ip edge khud set
// karta hai (client wali value overwrite ho jati hai); us ke baghair
// Express ka req.ip (trust proxy setting ke hisaab se) istemal hota
// hai, phir socket address. Raw XFF kabhi nahi.
function clientIp(req) {
    const headers = (req && req.headers) || {};
    const realIp = String(headers['x-real-ip'] || '').trim();
    if (/^[0-9a-fA-F:.]+$/.test(realIp) && realIp.length <= 45) return realIp;
    if (req && typeof req.ip === 'string' && req.ip) return req.ip;
    const sock = req && req.socket && req.socket.remoteAddress;
    return sock || 'unknown';
}
module.exports = { clientIp };

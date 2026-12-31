'use strict';
// SECURITY M4 (2026-12-31): credentialed CORS origins sirf asal public
// site (kammal.groups.id) + admin ka apna origin (backend domain,
// jahan admin.html rehta hai). Testing origins (github.io /
// antigravity vercel) default BAND hain — sirf tab chalte hain jab
// operator khud CORS_ALLOW_TESTING_ORIGINS=true lagaye, aur tab bhi
// sirf CORS_ALLOWED_ORIGINS mein likhe hue. Localhost sirf
// non-production mein.
const LOCKED_ORIGINS = [
    'https://kammal.groups.id',
    'https://kamaal-fullstack-ten.vercel.app'
];
function allowedOrigins() {
    const out = [...LOCKED_ORIGINS];
    if (process.env.CORS_ALLOW_TESTING_ORIGINS === 'true') {
        for (const o of String(process.env.CORS_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
            if (!out.includes(o)) out.push(o);
        }
    }
    if (process.env.NODE_ENV !== 'production') {
        for (const o of ['http://localhost:5173', 'http://localhost:4173', 'http://127.0.0.1:5173', 'http://127.0.0.1:4173']) {
            if (!out.includes(o)) out.push(o);
        }
    }
    return out;
}
function isAllowedOrigin(origin) {
    return !!origin && allowedOrigins().includes(origin);
}
module.exports = { LOCKED_ORIGINS, allowedOrigins, isAllowedOrigin };

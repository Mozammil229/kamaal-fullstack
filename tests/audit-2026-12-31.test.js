'use strict';
// AUDIT 2026-12-31 fixes: A1 admin key guessing limit, A3 admin cookie
// Lax, A5 updateUser token strip (static), A8 chats mount order, A2
// tailwind self-host. Env dummy (suite pattern).
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-0123456789abcdef';
process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || 'test-admin-secret-0123456789abcdef';
process.env.ADMIN_PASS = 'test-admin-pass-123';
process.env.ADMIN_USER = 'admin';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('A1: galat admin key par delay+429 hadd, sahi key chalti hai', async () => {
  const { requireAdminAuth } = require('../src/middleware/auth');
  const run = (key, ip) => new Promise((resolve) => {
    const req = { headers: { 'x-admin-key': key, 'x-forwarded-for': ip } };
    const res = {
      statusCode: 200, body: null,
      setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; resolve({ req, res: this, next: false }); return this; },
    };
    requireAdminAuth(req, res, () => resolve({ req, res, next: true }));
  });
  const ip = '203.0.113.77';
  let last;
  for (let i = 0; i < 11; i += 1) last = await run('wrong-' + i, ip);
  assert.strictEqual(last.res.statusCode, 429, '11vi nakami par 429');
  const good = await run('test-admin-pass-123', '203.0.113.78');
  assert.strictEqual(good.next, true, 'sahi key doosri IP se chalti hai');
});

test('A3: admin cookie Lax override, PWA default None barqarar', () => {
  const { setCookie } = require('../src/utils/pwaCookies');
  const capture = () => {
    let opts = null;
    const res = { cookie: (n, v, o) => { opts = o; } };
    const req = { secure: true, headers: {} };
    return { res, req, get: () => opts };
  };
  let c = capture();
  setCookie(c.res, c.req, 'kamaal_admin', 'x', '/api', 1000, true, 'lax');
  assert.strictEqual(c.get().sameSite, 'lax');
  c = capture();
  setCookie(c.res, c.req, 'kamaal_access', 'x', '/api', 1000, true);
  assert.strictEqual(c.get().sameSite, 'none', 'PWA cross-site cookie waisi hi');
});

test('A5+A4: updateUser token strip, payment user-missing par pending', () => {
  const s = read('src/controllers/adminController.js');
  assert.ok(s.includes('delete safeUser.token'));
  assert.ok(s.includes('Payment user not found. Proof is still pending.'));
  assert.ok(s.includes("{ $set: { status: 'pending' } }"), 'grant fail par proof wapas');
});

test('A8: messageRoutes socialRoutes se pehle mount', () => {
  const s = read('src/app.js');
  const m = s.indexOf("app.use('/api', messageRoutes)");
  const soc = s.indexOf("app.use('/api', socialRoutes)");
  assert.ok(m !== -1 && soc !== -1 && m < soc);
});

test('A2: tailwind self-hosted, CSP mein CDN script nahi', () => {
  assert.ok(read('public/admin.html').includes('/js/tailwind-cdn.js'));
  assert.ok(!read('public/admin.html').includes('cdn.tailwindcss.com'));
  assert.ok(fs.statSync(path.join(root, 'public/js/tailwind-cdn.js')).size > 100000);
  assert.ok(!read('vercel.json').includes('cdn.tailwindcss.com'));
});

'use strict';
// Regression test: /api/health must ESTABLISH the DB connection, not just
// snapshot it.
//
// Bug (live-verified 2026-12-07): getHealth only read isDbConnected() while
// every other controller awaits connectToDatabase(). On a cold start the
// fire-and-forget connect in api/index.js is still in flight when the first
// probe lands, so health reported DEGRADED/503 on a healthy backend —
// first probe DEGRADED, warm probes OK, and /api/app/config (which awaits
// the connect) served real DB data, proving Atlas + env were fine.
//
// Fix (src/controllers/configController.js getHealth): await
// connectToDatabase() before reading state. Warm instances pay nothing
// (cached connection); cold instances wait for the in-flight attempt;
// a genuinely-down DB still answers 503 (covered by F-11 in
// 4a-regressions.test.js, which runs with MONGODB_URI unset).
//
// Runs a real mongod binary on a fixed port. Skips gracefully when the
// cached mongod binary is absent.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execSync } = require('node:child_process');

process.env.JWT_SECRET = 'test-jwt-secret-for-health-connect-test';
process.env.ADMIN_JWT_SECRET = 'test-admin-secret-for-health-connect-test';
process.env.NODE_ENV = 'test';

const MONGOD = path.join(os.homedir(), '.cache', 'mongodb-binaries', 'mongod-x64-ubuntu-8.2.6');
const PORT = 27201;
const URI = `mongodb://127.0.0.1:${PORT}/`;
const DBPATH = path.join(os.tmpdir(), 'kamaal-health-connect-test');
const LOGPATH = path.join(os.tmpdir(), 'kamaal-health-connect-test.log');
const PIDPATH = path.join(os.tmpdir(), 'kamaal-health-connect-test.pid');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function mongodStart() {
  fs.mkdirSync(DBPATH, { recursive: true });
  execSync(`"${MONGOD}" --dbpath "${DBPATH}" --port ${PORT} --bind_ip 127.0.0.1 --fork --logpath "${LOGPATH}" --pidfilepath "${PIDPATH}"`, { stdio: 'ignore' });
}
function mongodStop() {
  try {
    const pid = fs.readFileSync(PIDPATH, 'utf8').trim();
    if (pid) process.kill(Number(pid), 'SIGTERM');
  } catch (_) { /* already down */ }
}

describe('health endpoint establishes the DB connection', { skip: !fs.existsSync(MONGOD) }, () => {
  let server;
  let port;
  let mongoose;

  function req(method, path) {
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      });
      r.on('error', reject);
      r.end();
    });
  }

  before(async () => {
    try { mongodStop(); } catch (_) {}
    await sleep(500);
    fs.rmSync(DBPATH, { recursive: true, force: true });
    mongodStart();
    process.env.MONGODB_URI = URI;
    // src/app.js never connects on its own (only api/index.js and
    // src/server.js fire-and-forget it) — so at this point mongoose has
    // never connected in this process. That is the cold-start shape.
    const app = require('../src/app');
    mongoose = require('mongoose');
    assert.equal(mongoose.connection.readyState, 0, 'precondition: DB never connected in this process');
    server = app.listen(0);
    await new Promise((r) => server.on('listening', r));
    port = server.address().port;
  });

  after(async () => {
    try { await new Promise((r) => server.close(r)); } catch (_) {}
    try { await mongoose.disconnect(); } catch (_) {}
    try { mongodStop(); } catch (_) {}
    try { fs.rmSync(DBPATH, { recursive: true, force: true }); } catch (_) {}
  });

  it('first health probe on a never-connected instance returns 200 OK', async () => {
    const r = await req('GET', '/api/health');
    assert.equal(r.status, 200, `expected 200, got ${r.status}: ${r.body}`);
    const body = JSON.parse(r.body);
    assert.equal(body.status, 'OK');
    assert.match(body.database, /Connected/);
    assert.equal(mongoose.connection.readyState, 1, 'health must have established the connection');
  });

  it('health reconnects after a forced drop (freeze/thaw shape)', async () => {
    await mongoose.disconnect();
    assert.equal(mongoose.connection.readyState, 0, 'precondition: dropped');
    const r = await req('GET', '/api/health');
    assert.equal(r.status, 200, `expected 200 after drop, got ${r.status}: ${r.body}`);
    const body = JSON.parse(r.body);
    assert.equal(body.status, 'OK');
    assert.match(body.database, /Connected/);
    assert.equal(mongoose.connection.readyState, 1, 'health must have reconnected');
  });
});

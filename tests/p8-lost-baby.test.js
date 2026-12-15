// P8 D18/D19 — Lost Phone + Baby Monitor structure tests (DB nahi).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('lost routes auth ke peeche hain', () => {
    const src = read('src/routes/deviceRoutes.js');
    for (const p of ['/lost/consent', '/lost/send', '/lost/poll', '/lost/ack']) {
        assert.ok(src.includes(`'${p}', authenticateUser`), p + ' auth missing');
    }
});

test('lost consent default OFF, sirf apna bound device', () => {
    assert.match(read('src/models/Device.js'), /lostEnabled: \{ type: Boolean, default: false \}/);
    const ctl = read('src/controllers/deviceController.js');
    assert.match(ctl, /if \(!to\.lostEnabled\)/);
    assert.match(ctl, /ownDevice\(user/);
});

test('command kinds mehdood, TTL hai, FCM sach likha hai', () => {
    const model = read('src/models/LostPhoneCommand.js');
    for (const k of ['ring', 'location', 'baby_start', 'baby_stop']) assert.ok(model.includes(k));
    assert.match(model, /expireAfterSeconds: 0/);
    assert.match(model, /FCM send abhi nahi/);
});

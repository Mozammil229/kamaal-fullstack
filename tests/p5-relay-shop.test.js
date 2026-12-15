// P5 A3 relay + A11 shop — pure logic tests (DB/network nahi).
const test = require('node:test');
const assert = require('node:assert');
const { extractPrices, honestLine, htmlToText } = require('../src/controllers/shopController');

test('shop: asal text se prices, andaza nahi', () => {
    const prices = extractPrices('Daraz par Rs 12,499 aur PKR 9,999 mein mila, Rs 50 wala sticker alag');
    assert.deepStrictEqual(prices, [9999, 12499]);
});

test('shop: price na mile to saaf mana, guarantee kabhi nahi', () => {
    const line = honestLine('phone', []);
    assert.match(line, /andaze se price nahi/);
    const line2 = honestLine('phone', [12499]);
    assert.match(line2, /Search mein/);
    assert.match(line2, /confirm kar lein/);
});

test('shop: html saaf hota hai', () => {
    assert.strictEqual(htmlToText('<p>Rs <b>1,000</b></p>').trim(), 'Rs 1,000');
});

test('relay: routes auth ke peeche hain', () => {
    const src = require('fs').readFileSync(
        require('path').join(__dirname, '..', 'src', 'routes', 'deviceRoutes.js'), 'utf8');
    for (const p of ['/relay/consent', '/relay/devices', '/relay/send', '/relay/poll', '/relay/ack']) {
        assert.ok(src.includes(`'${p}', authenticateUser`), p + ' auth missing');
    }
    const shop = require('fs').readFileSync(
        require('path').join(__dirname, '..', 'src', 'routes', 'shopRoutes.js'), 'utf8');
    assert.ok(shop.includes("'/shop/search', authenticateUser"));
});

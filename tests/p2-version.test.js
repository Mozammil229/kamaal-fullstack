'use strict';
// P2 M1 (2026-12-15): version single-source + semver validation.
const test = require('node:test');
const assert = require('node:assert');
const { LATEST_VERSION_CODE, LATEST_VERSION_NAME, isValidVersionName } = require('../src/config/appVersion');

test('latest version constants match shipped app 145/1.0.144', () => {
    assert.strictEqual(LATEST_VERSION_CODE, 145);
    assert.strictEqual(LATEST_VERSION_NAME, '1.0.144');
});

test('isValidVersionName accepts semver, rejects free text', () => {
    assert.strictEqual(isValidVersionName('1.0.143'), true);
    assert.strictEqual(isValidVersionName(' 2.0.0 '), true);
    assert.strictEqual(isValidVersionName('3.5.044'), true); // shape ok; value is admin's call
    assert.strictEqual(isValidVersionName('v144'), false);
    assert.strictEqual(isValidVersionName('latest'), false);
    assert.strictEqual(isValidVersionName(''), false);
    assert.strictEqual(isValidVersionName(null), false);
    assert.strictEqual(isValidVersionName(undefined), false);
});

test('configController no longer hardcodes stale 92/1.0.91', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src/controllers/configController.js'), 'utf8');
    assert.ok(!src.includes('1.0.91'), 'stale version name gone');
    assert.ok(src.includes("require('../config/appVersion')"), 'single source imported');
});

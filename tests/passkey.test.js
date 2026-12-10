'use strict';
/**
 * PASSKEY (2026-12-10) — WebAuthn face/fingerprint verification.
 * Real ES256 keypair, hand-built attestation ('none') + assertion,
 * verified by passkeyService exactly as the controller calls it.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const passkey = require('../src/services/passkeyService');
const RP = 'kamaal-patcher-antigravity.vercel.app';
const ORIGIN = `https://${RP}`;

// Minimal CBOR encoder for the shapes a real authenticator sends.
function cborHead(major, arg) {
    if (arg < 24) return Buffer.from([(major << 5) | arg]);
    if (arg < 256) return Buffer.from([(major << 5) | 24, arg]);
    const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(arg, 1); return b;
}
function cbor(value) {
    if (typeof value === 'number') return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
    if (typeof value === 'string') { const s = Buffer.from(value); return Buffer.concat([cborHead(3, s.length), s]); }
    if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
    if (value instanceof Map) {
        const parts = [cborHead(5, value.size)];
        for (const [k, v] of value) parts.push(cbor(k), cbor(v));
        return Buffer.concat(parts);
    }
    throw new Error('test cbor: unsupported');
}

function makeCredential() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const credId = crypto.randomBytes(32);
    const cose = new Map([
        [1, 2], [3, -7], [-1, 1],
        [-2, Buffer.from(jwk.x, 'base64url')],
        [-3, Buffer.from(jwk.y, 'base64url')]
    ]);
    return { privateKey, credId, cose };
}

function authData({ counter = 1, attested = false, credId, cose, uv = true }) {
    const flags = 0x01 | (uv ? 0x04 : 0) | (attested ? 0x40 : 0);
    const head = Buffer.alloc(37);
    crypto.createHash('sha256').update(RP).digest().copy(head, 0);
    head[32] = flags;
    head.writeUInt32BE(counter, 33);
    if (!attested) return head;
    const len = Buffer.alloc(2); len.writeUInt16BE(credId.length, 0);
    return Buffer.concat([head, Buffer.alloc(16), len, credId, cbor(cose)]);
}

function clientData(type, challenge) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }));
}

describe('passkey webauthn', () => {
    it('registration attestation verifies and extracts the public key', () => {
        const { credId, cose } = makeCredential();
        const challenge = passkey.b64url(crypto.randomBytes(32));
        const attObj = cbor(new Map([
            ['fmt', 'none'],
            ['attStmt', new Map()],
            ['authData', authData({ attested: true, credId, cose, counter: 0 })]
        ]));
        const out = passkey.verifyRegistration({
            attestationObject: attObj,
            clientDataJSON: clientData('webauthn.create', challenge),
            challenge, rpId: RP
        });
        assert.equal(out.credentialId, passkey.b64url(credId));
        assert.equal(out.alg, -7);
        assert.equal(out.publicKeyJwk.kty, 'EC');
    });

    it('login assertion verifies; wrong challenge / no UV / replay counter refuse', () => {
        const { privateKey, credId, cose } = makeCredential();
        const challenge = passkey.b64url(crypto.randomBytes(32));
        const reg = passkey.verifyRegistration({
            attestationObject: cbor(new Map([
                ['fmt', 'none'], ['attStmt', new Map()],
                ['authData', authData({ attested: true, credId, cose, counter: 0 })]
            ])),
            clientDataJSON: clientData('webauthn.create', challenge),
            challenge, rpId: RP
        });

        const sign = (counter, ch, uv = true) => {
            const ad = authData({ counter, uv });
            const cd = clientData('webauthn.get', ch);
            const signed = Buffer.concat([ad, crypto.createHash('sha256').update(cd).digest()]);
            const signature = crypto.sign('sha256', signed, { key: privateKey, dsaEncoding: 'der' });
            return { authenticatorData: ad, clientDataJSON: cd, signature };
        };

        const good = sign(1, challenge);
        const out = passkey.verifyAssertion({
            ...good, challenge, rpId: RP,
            publicKeyJwk: reg.publicKeyJwk, alg: reg.alg, storedCounter: 0
        });
        assert.equal(out.counter, 1);

        // Replay: same counter again must refuse.
        assert.throws(() => passkey.verifyAssertion({
            ...good, challenge, rpId: RP,
            publicKeyJwk: reg.publicKeyJwk, alg: reg.alg, storedCounter: 1
        }), /counter/);

        // No biometric (UV flag off) must refuse.
        assert.throws(() => passkey.verifyAssertion({
            ...sign(2, challenge, false), challenge, rpId: RP,
            publicKeyJwk: reg.publicKeyJwk, alg: reg.alg, storedCounter: 1
        }), /verification required/);

        // Wrong challenge must refuse.
        assert.throws(() => passkey.verifyAssertion({
            ...sign(2, passkey.b64url(crypto.randomBytes(32))), challenge, rpId: RP,
            publicKeyJwk: reg.publicKeyJwk, alg: reg.alg, storedCounter: 1
        }), /Challenge mismatch/);
    });

    it('rp id allowlist: our site + localhost only', () => {
        assert.equal(passkey.rpIdFromOrigin(ORIGIN), RP);
        assert.equal(passkey.rpIdFromOrigin('http://localhost:5173'), 'localhost');
        assert.equal(passkey.rpIdFromOrigin('https://evil.example.com'), null);
        assert.equal(passkey.rpIdFromOrigin(''), null);
    });
});

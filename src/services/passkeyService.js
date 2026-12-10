'use strict';
// PASSKEY (2026-12-10) — WebAuthn (face/fingerprint) verification with
// Node crypto only (no new dependency). Supports ES256 (-7) and RS256
// (-257), attestation 'none' (what we request). User verification
// (biometric/PIN) is REQUIRED — that is the whole point of the feature.
const crypto = require('crypto');

const ALLOWED_RP_IDS = new Set([
    'kamaal-patcher-antigravity.vercel.app',
    'localhost',
    '127.0.0.1'
]);

function b64url(buf) {
    return Buffer.from(buf).toString('base64url');
}
function fromB64url(s) {
    return Buffer.from(String(s || ''), 'base64url');
}
function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest();
}

// RP id comes from the browser Origin, allowlisted — a passkey minted for
// our site can never be replayed from another site, and vice versa.
function rpIdFromOrigin(origin) {
    try {
        const host = new URL(String(origin || '')).hostname.toLowerCase();
        return ALLOWED_RP_IDS.has(host) ? host : null;
    } catch (_) {
        return null;
    }
}

// ---- minimal CBOR decoder (maps, arrays, strings, bytes, ints, bool/null)
function decodeCbor(buf, offset = 0) {
    const first = buf[offset];
    const major = first >> 5;
    let info = first & 0x1f;
    let pos = offset + 1;
    let arg;
    if (info < 24) arg = info;
    else if (info === 24) { arg = buf[pos]; pos += 1; }
    else if (info === 25) { arg = buf.readUInt16BE(pos); pos += 2; }
    else if (info === 26) { arg = buf.readUInt32BE(pos); pos += 4; }
    else if (info === 27) { arg = Number(buf.readBigUInt64BE(pos)); pos += 8; }
    else throw new Error('Unsupported CBOR length');
    switch (major) {
        case 0: return { value: arg, next: pos };
        case 1: return { value: -1 - arg, next: pos };
        case 2: return { value: buf.subarray(pos, pos + arg), next: pos + arg };
        case 3: return { value: buf.subarray(pos, pos + arg).toString('utf8'), next: pos + arg };
        case 4: {
            const arr = [];
            for (let i = 0; i < arg; i++) {
                const r = decodeCbor(buf, pos);
                arr.push(r.value); pos = r.next;
            }
            return { value: arr, next: pos };
        }
        case 5: {
            const map = new Map();
            for (let i = 0; i < arg; i++) {
                const k = decodeCbor(buf, pos); pos = k.next;
                const v = decodeCbor(buf, pos); pos = v.next;
                map.set(k.value, v.value);
            }
            return { value: map, next: pos };
        }
        case 7:
            if (info === 20) return { value: false, next: pos };
            if (info === 21) return { value: true, next: pos };
            if (info === 22) return { value: null, next: pos };
            throw new Error('Unsupported CBOR simple value');
        default:
            throw new Error('Unsupported CBOR major type');
    }
}

function coseKeyToJwk(cose) {
    const kty = cose.get(1);
    const alg = cose.get(3);
    if (kty === 2 && alg === -7) { // EC2 / ES256 / P-256
        if (cose.get(-1) !== 1) throw new Error('Unsupported EC curve');
        return { alg, jwk: { kty: 'EC', crv: 'P-256', x: b64url(cose.get(-2)), y: b64url(cose.get(-3)) } };
    }
    if (kty === 3 && alg === -257) { // RSA / RS256
        return { alg, jwk: { kty: 'RSA', n: b64url(cose.get(-1)), e: b64url(cose.get(-2)) } };
    }
    throw new Error('Unsupported passkey algorithm');
}

function parseAuthData(authData) {
    if (!Buffer.isBuffer(authData) || authData.length < 37) throw new Error('Bad authenticator data');
    const rpIdHash = authData.subarray(0, 32);
    const flags = authData[32];
    const counter = authData.readUInt32BE(33);
    return {
        rpIdHash,
        userPresent: Boolean(flags & 0x01),
        userVerified: Boolean(flags & 0x04),
        attested: Boolean(flags & 0x40),
        counter,
        rest: authData.subarray(37)
    };
}

function checkClientData(clientDataJSON, expectedType, expectedChallengeB64url, rpId) {
    let data;
    try { data = JSON.parse(Buffer.from(clientDataJSON).toString('utf8')); }
    catch (_) { throw new Error('Bad client data'); }
    if (data.type !== expectedType) throw new Error('Wrong ceremony type');
    if (data.challenge !== expectedChallengeB64url) throw new Error('Challenge mismatch');
    if (data.crossOrigin) throw new Error('Cross-origin passkey refused');
    const host = (() => { try { return new URL(data.origin).hostname.toLowerCase(); } catch (_) { return ''; } })();
    if (host !== rpId) throw new Error('Origin mismatch');
    return data;
}

function checkAuthDataHead(parsed, rpId) {
    if (!crypto.timingSafeEqual(parsed.rpIdHash, sha256(Buffer.from(rpId)))) {
        throw new Error('RP mismatch');
    }
    if (!parsed.userPresent) throw new Error('User not present');
    if (!parsed.userVerified) throw new Error('Face/fingerprint verification required');
}

// Register: verify attestation ('none') and extract credential + public key.
function verifyRegistration({ attestationObject, clientDataJSON, challenge, rpId }) {
    checkClientData(clientDataJSON, 'webauthn.create', challenge, rpId);
    const att = decodeCbor(Buffer.from(attestationObject)).value;
    if (!(att instanceof Map)) throw new Error('Bad attestation');
    const fmt = att.get('fmt');
    if (fmt !== 'none') throw new Error('Unsupported attestation format');
    const authData = att.get('authData');
    const parsed = parseAuthData(authData);
    checkAuthDataHead(parsed, rpId);
    if (!parsed.attested) throw new Error('No attested credential data');
    // rest = aaguid(16) + credIdLen(2) + credId + COSE public key
    const rest = parsed.rest;
    if (rest.length < 18) throw new Error('Bad attested data');
    const credIdLen = rest.readUInt16BE(16);
    const credId = rest.subarray(18, 18 + credIdLen);
    if (credId.length !== credIdLen || credIdLen === 0) throw new Error('Bad credential id');
    const cose = decodeCbor(rest, 18 + credIdLen).value;
    if (!(cose instanceof Map)) throw new Error('Bad COSE key');
    const { alg, jwk } = coseKeyToJwk(cose);
    // Prove the JWK imports cleanly before we store it.
    crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return { credentialId: b64url(credId), publicKeyJwk: jwk, alg, counter: parsed.counter };
}

// Login: verify the assertion signature against the stored public key.
function verifyAssertion({ authenticatorData, clientDataJSON, signature, challenge, rpId, publicKeyJwk, alg, storedCounter }) {
    checkClientData(clientDataJSON, 'webauthn.get', challenge, rpId);
    const authData = Buffer.from(authenticatorData);
    const parsed = parseAuthData(authData);
    checkAuthDataHead(parsed, rpId);
    // Clone detection: counter must move forward (0/0 = counterless auth).
    if (!(parsed.counter === 0 && (storedCounter || 0) === 0) && parsed.counter <= (storedCounter || 0)) {
        throw new Error('Passkey counter did not advance');
    }
    const signed = Buffer.concat([authData, sha256(Buffer.from(clientDataJSON))]);
    const key = crypto.createPublicKey({ key: publicKeyJwk, format: 'jwk' });
    let ok = false;
    if (alg === -7) {
        ok = crypto.verify('sha256', signed, { key, dsaEncoding: 'der' }, Buffer.from(signature));
    } else if (alg === -257) {
        ok = crypto.verify('sha256', signed, { key, padding: crypto.constants.RSA_PKCS1_V15_PADDING }, Buffer.from(signature));
    } else {
        throw new Error('Unsupported passkey algorithm');
    }
    if (!ok) throw new Error('Bad passkey signature');
    return { counter: parsed.counter };
}

module.exports = {
    ALLOWED_RP_IDS,
    b64url,
    fromB64url,
    sha256,
    rpIdFromOrigin,
    decodeCbor,
    verifyRegistration,
    verifyAssertion
};

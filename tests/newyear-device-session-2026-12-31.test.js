'use strict';
/** 2026-12-31: New Year offer (1-3 Jan 2027 roz 2 free) + device session. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || 'test-admin-secret';
process.env.NODE_ENV = 'test';

const offer = require('../src/services/newYearOffer');
const { hashDeviceId, deviceFromRequest } = require('../src/services/deviceSession');

describe('new year offer tareekh hadd (PKT)', () => {
    it('31 Dec band, 1-3 Jan active, 4 Jan band', () => {
        assert.equal(offer.offerState(new Date('2026-12-31T12:00:00+05:00')).active, false);
        assert.equal(offer.offerState(new Date('2027-01-01T00:01:00+05:00')).active, true);
        assert.equal(offer.offerState(new Date('2027-01-03T23:59:00+05:00')).active, true);
        assert.equal(offer.offerState(new Date('2027-01-04T00:01:00+05:00')).active, false);
        // UTC 31 Dec 20:00 = PKT 1 Jan 01:00
        assert.equal(offer.offerState(new Date('2026-12-31T20:00:00Z')).date, '2027-01-01');
    });
    it('device hash raw ID nahi, mel pakka', () => {
        const h = hashDeviceId('KML-DEV-ABC');
        assert.equal(h.length, 64);
        assert.notEqual(h, 'KML-DEV-ABC');
        assert.equal(deviceFromRequest({ body: { deviceId: 'KML-DEV-ABC' }, headers: {} }).deviceHash, h);
        assert.equal(hashDeviceId(''), '');
    });
    it('gemini default lite hai', () => {
        const AppConfig = require('../src/models/AppConfig');
        assert.equal(AppConfig.schema.path('currentModel').defaultValue, 'gemini-3.5-flash-lite');
    });
});

describe('offer-free commit hadd (in-memory mongo)', () => {
    let mongod, User, PatchAuthorization, credit;
    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        require('../src/config/env').MONGODB_URI = mongod.getUri();
        User = require('../src/models/User');
        PatchAuthorization = require('../src/models/PatchAuthorization');
        credit = require('../src/controllers/creditController');
        await require('../src/config/db').connectToDatabase();
        await User.create({ username: 'offer-user', passwordHash: 'x', credits: 0 });
        await User.create({ username: 'offer-user-2', passwordHash: 'x', credits: 0 });
    });
    after(async () => {
        await require('mongoose').disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });
    async function hold(username, token, deviceHash) {
        await PatchAuthorization.create({
            token, username, purpose: 'patch', method: '', methodId: 'kammal-method-5',
            offerFree: true, offerDate: offer.pktDateString(), offerDeviceHash: deviceHash,
            creditCost: 1, used: false, paidAt: null, commitClaimAt: null,
            expiresAt: new Date(Date.now() + 10 * 60 * 1000)
        });
    }
    it('pehli 2 free (credit 0 par bhi), teesri band, repeat double count nahi', async () => {
        const dh = hashDeviceId('device-1');
        await hold('offer-user', 'tok1', dh);
        assert.equal((await credit._commitHold('offer-user', 'tok1', 'patch')).outcome, 'offer');
        assert.equal((await credit._commitHold('offer-user', 'tok1', 'patch')).outcome, 'already');
        await hold('offer-user', 'tok2', dh);
        assert.equal((await credit._commitHold('offer-user', 'tok2', 'patch')).outcome, 'offer');
        await hold('offer-user', 'tok3', dh);
        assert.equal((await credit._commitHold('offer-user', 'tok3', 'patch')).outcome, 'offer-exhausted');
        const u = await User.findOne({ username: 'offer-user' }).lean();
        assert.equal(u.credits, 0);
        assert.equal(u.newYearOfferUsed, 2);
    });
    it('purani tareekh ka hold counter reset nahi karta (audit rollover)', async () => {
        await PatchAuthorization.create({
            token: 'tok-old', username: 'offer-user-2', purpose: 'patch', method: '',
            methodId: 'kammal-method-5', offerFree: true, offerDate: '2020-01-01',
            offerDeviceHash: hashDeviceId('device-old'), creditCost: 1, used: false,
            paidAt: null, commitClaimAt: null, expiresAt: new Date(Date.now() + 600000)
        });
        assert.equal((await credit._commitHold('offer-user-2', 'tok-old', 'patch')).outcome, 'offer-exhausted');
    });
    it('naya account usi device par free nahi le sakta', async () => {
        const dh = hashDeviceId('device-1');
        await hold('offer-user-2', 'tok4', dh);
        assert.equal((await credit._commitHold('offer-user-2', 'tok4', 'patch')).outcome, 'offer-exhausted');
        const u = await User.findOne({ username: 'offer-user-2' }).lean();
        assert.equal(u.newYearOfferUsed || 0, 0);
    });
});

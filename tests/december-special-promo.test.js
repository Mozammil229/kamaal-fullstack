'use strict';
/**
 * DECEMBER SPECIAL (2026-12-10) — daily free credits.
 * 1-27 Dec roz 2 credits, din mein ek claim (atomic), 24h expiry,
 * New Year sirf admin on kare to. Service level, in-memory Mongo.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.JWT_SECRET = crypto.randomBytes(24).toString('hex');
process.env.ADMIN_JWT_SECRET = crypto.randomBytes(24).toString('hex');
process.env.NODE_ENV = 'test';

describe('december special promo', () => {
    let mongod, User, AppConfig, promo;
    const dec10 = new Date('2026-12-10T07:00:00Z'); // 12:00 PKT

    before(async () => {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create();
        process.env.MONGODB_URI = mongod.getUri();
        require('../src/config/env').MONGODB_URI = mongod.getUri();
        User = require('../src/models/User');
        AppConfig = require('../src/models/AppConfig');
        promo = require('../src/services/promoService');
        await require('../src/config/db').connectToDatabase();
        await User.create({ username: 'promo-user', passwordHash: 'x', credits: 5, promoCredits: 0 });
    });

    after(async () => {
        await require('mongoose').disconnect().catch(() => {});
        if (mongod) await mongod.stop();
    });

    it('window: 1-27 Dec active, 26 Dec off, New Year admin on se active', () => {
        assert.equal(promo.campaignState({}, dec10).active, true);
        assert.equal(promo.campaignState({}, new Date('2026-12-25T18:00:00Z')).active, true); // 25 Dec 23:00 PKT
        assert.equal(promo.campaignState({}, new Date('2026-12-27T18:00:00Z')).active, true);
        assert.equal(promo.campaignState({}, new Date('2026-12-28T07:00:00Z')).active, false);
        assert.equal(promo.campaignState({ newYearEnabled: true }, new Date('2026-12-26T07:00:00Z')).active, true);
        assert.equal(promo.campaignState({ enabled: false }, dec10).active, false);
        assert.equal(promo.pktDateString(new Date('2026-12-10T20:00:00Z')), '2026-12-11'); // 1 AM PKT next day
    });

    it('admin endsAt Jan 5 bhi ho to offer 27 Dec par cap (JAN 5 kabhi active nahi)', () => {
        // 28 Dec PKT: admin endsAt 5 Jan 2027 ke bawajood band.
        assert.equal(promo.campaignState(
            { startsAt: '2026-12-01T00:00:00+05:00', endsAt: '2027-01-05T23:59:59+05:00' },
            new Date('2026-12-28T07:00:00Z'),
        ).active, false);
        // 27 Dec PKT: abhi bhi active.
        assert.equal(promo.campaignState(
            { startsAt: '2026-12-01T00:00:00+05:00', endsAt: '2027-01-05T23:59:59+05:00' },
            new Date('2026-12-27T18:00:00Z'),
        ).active, true);
    });

    it('claim: roz 2 credits, doosra claim usi din band', async () => {
        const r1 = await promo.claimDailyPromo('promo-user', dec10);
        assert.equal(r1.ok, true);
        assert.equal(r1.granted, 2);
        assert.equal(r1.credits, 7);
        const r2 = await promo.claimDailyPromo('promo-user', dec10);
        assert.equal(r2.ok, false);
        assert.equal(r2.code, 'ALREADY_CLAIMED');
        const u = await User.findOne({ username: 'promo-user' }).lean();
        assert.equal(u.credits, 7);
        assert.equal(u.promoCredits, 2);
        assert.equal(u.promoExpiringCredits, 2);
    });

    it('expiry: 24h baad bache hue free credits hat jate hain, purchased rehte hain', async () => {
        const removed = await promo.expirePromoCredits('promo-user', new Date(dec10.getTime() + 25 * 3600e3));
        assert.equal(removed, 2);
        const u = await User.findOne({ username: 'promo-user' }).lean();
        assert.equal(u.credits, 5);
        assert.equal(u.promoCredits, 0);
        assert.equal(u.promoExpiringCredits, 0);
    });

    it('device: ek device se doosra account usi din claim nahi kar sakta', async () => {
        await User.create({ username: 'promo-user-2', passwordHash: 'x', credits: 0 });
        const r1 = await promo.claimDailyPromo('promo-user', new Date('2026-12-12T07:00:00Z'), 'device-abc');
        assert.equal(r1.ok, true);
        const r2 = await promo.claimDailyPromo('promo-user-2', new Date('2026-12-12T08:00:00Z'), 'device-abc');
        assert.equal(r2.ok, false);
        assert.equal(r2.code, 'DEVICE_ALREADY_CLAIMED');
    });

    it('admin off: campaign band ho to claim nahi milta', async () => {
        await AppConfig.findOneAndUpdate(
            { key: 'global_config' },
            { $set: { 'promoCampaign.enabled': false } },
            { upsert: true },
        );
        const r = await promo.claimDailyPromo('promo-user', new Date('2026-12-11T07:00:00Z'));
        assert.equal(r.ok, false);
        assert.equal(r.code, 'CAMPAIGN_OFF');
    });
});

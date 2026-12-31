'use strict';
// NEW YEAR OFFER device hadd (2026-12-31): aik device par roz
// zyada se zyada 2 offer-free patch, naya account bana kar bhi
// nahi. Sirf device ID ka hash store hota hai, raw ID nahi.
const mongoose = require('mongoose');

const OfferDeviceClaimSchema = new mongoose.Schema({
    deviceHash: { type: String, required: true, index: true },
    date: { type: String, required: true }, // PKT YYYY-MM-DD
    used: { type: Number, default: 0 },
    claimTags: { type: [String], default: [] },
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
});
OfferDeviceClaimSchema.index({ deviceHash: 1, date: 1 }, { unique: true });
OfferDeviceClaimSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.OfferDeviceClaim
    || mongoose.model('OfferDeviceClaim', OfferDeviceClaimSchema);

'use strict';
// REWARDS (2026-12-24 user order): spin / check-in / daily-task claims.
// Ek user, ek type, ek din (PKT dateKey) mein ek hi claim — unique index
// hi double-claim / idempotency ki asal hifazat hai. Task claims mein
// taskId bhi key ka hissa hai taake har task alag claim ho sake.
const mongoose = require('mongoose');

const RewardClaimSchema = new mongoose.Schema({
    username: { type: String, required: true, index: true },
    type: { type: String, enum: ['spin', 'checkin', 'task'], required: true },
    taskId: { type: String, default: '' },
    dateKey: { type: String, required: true }, // Asia/Karachi YYYY-MM-DD
    credits: { type: Number, default: 0 },
    title: { type: String, default: '' },
}, { timestamps: true });

RewardClaimSchema.index(
    { username: 1, type: 1, taskId: 1, dateKey: 1 },
    { unique: true }
);

module.exports = mongoose.models.RewardClaim
    || mongoose.model('RewardClaim', RewardClaimSchema);

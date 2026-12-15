const mongoose = require('mongoose');

/**
 * P8 D18 Lost Phone + D19 Baby Monitor signaling (2026-12-15).
 * Deploy + Firebase setup user approval ke baad — ye code local hai.
 * FCM send abhi nahi (server key nahi); phone poll karke command leta
 * hai. Location sirf maangne par, background tracking kabhi nahi.
 */
const LostPhoneCommandSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    toDeviceHash: { type: String, required: true, index: true },
    kind: { type: String, enum: ['ring', 'location', 'baby_start', 'baby_stop'], required: true },
    status: { type: String, enum: ['pending', 'done', 'refused'], default: 'pending' },
    result: { type: String, default: '', maxlength: 500 },
    createdAt: { type: Date, default: Date.now },
    expireAt: { type: Date, default: () => new Date(Date.now() + 60 * 60 * 1000) },
});
LostPhoneCommandSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.LostPhoneCommand ||
    mongoose.model('LostPhoneCommand', LostPhoneCommandSchema);

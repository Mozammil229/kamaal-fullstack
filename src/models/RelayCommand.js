const mongoose = require('mongoose');

/**
 * P5 A3 (152 programme, 2026-12-15) — phone-to-phone relay queue.
 *
 * Aik user ke apne doosre device ko command bhejna. Sirf wahi devices
 * jo usi account se bound hon aur jinhon ne relay consent ON kiya ho
 * (Device.relayEnabled). Command text chhota rakha hai; sensitive
 * kaam (paisa/delete/password) relay se kabhi nahi — app side gate.
 * TTL: purani commands khud saaf (expireAt index).
 */
const RelayCommandSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    fromDeviceHash: { type: String, required: true },
    toDeviceHash: { type: String, required: true, index: true },
    command: { type: String, required: true, maxlength: 500 },
    status: { type: String, enum: ['pending', 'done', 'refused'], default: 'pending' },
    result: { type: String, default: '', maxlength: 500 },
    createdAt: { type: Date, default: Date.now },
    expireAt: { type: Date, default: () => new Date(Date.now() + 24 * 60 * 60 * 1000) },
});
RelayCommandSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.RelayCommand || mongoose.model('RelayCommand', RelayCommandSchema);

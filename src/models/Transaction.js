const mongoose = require('mongoose');

const TransactionSchema = new mongoose.Schema({
    username: { type: String, required: true, index: true },
    type: {
        type: String,
        // Union (merge 2026-12-16): deploy promo/transfer types +
        // v148 usage_refund (recipe-issue failure refund).
        // VIDVIP Phase 4 (2026-12-27): 'vidvip_export' = Vidvip export
        // commit (paid: creditsChange -1; trial-free: creditsChange 0),
        // so admin/ledger can tell Vidvip exports from Kamaal patches.
        enum: ['admin_grant', 'admin_deduct', 'voucher_redeem', 'payment_approval', 'usage_deduct', 'usage_refund', 'referral_bonus', 'transfer_out', 'transfer_in', 'promo_daily_claim', 'promo_expire', 'vidvip_export'],
        default: 'admin_grant'
    },
    creditsChange: { type: Number, required: true },
    newBalance: { type: Number, default: 0 },
    plan: { type: String, default: '' },
    planExpiry: { type: String, default: '' },
    description: { type: String, default: '' },
    // Credits fix (2026-12-16): sha256(authToken) prefix for hold commits,
    // so stale-claim recovery can prove a deduct already landed (ledger
    // row exists) instead of deducting twice. Never the raw token.
    authTag: { type: String, default: '', index: true },
    adminUser: { type: String, default: '👑 Master Admin' },
    createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.models.Transaction || mongoose.model('Transaction', TransactionSchema);

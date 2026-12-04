const mongoose = require('mongoose');

const PaymentProofSchema = new mongoose.Schema({
    username: { type: String, required: true, index: true },
    method: { type: String, enum: ['jazzcash', 'easypaisa', 'nayapay', 'bank'], default: 'jazzcash' },
    transactionId: { type: String, required: true, unique: true },
    amount: { type: Number, default: 500 },
    requestedPlan: { type: String, default: 'PRO' },
    requestedCredits: { type: Number, default: 1000 },
    screenshotUrl: { type: String, default: '' },
    // PAYMENT SCREENSHOT (2026-12-04): compressed base64 data URL
    // (client resizes to <=1280px JPEG; server caps at 1.5M chars).
    // Vercel Blob is not configured, so Mongo holds the image. This is
    // financial PII: admin-only reads, never logged, never returned by
    // list endpoints (see adminController.listPayments).
    screenshotData: { type: String, default: '' },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true },
    adminNote: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.models.PaymentProof || mongoose.model('PaymentProof', PaymentProofSchema);

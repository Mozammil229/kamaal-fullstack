'use strict';

const mongoose = require('mongoose');

// v91 — server-side patch authorization records (BugHunter backend F6).
//
// authorize-patch deducts 1 credit; requestRecipe must now prove the
// deduction happened. authorizePatch creates one single-use record and
// returns its token; requestRecipe atomically consumes it. A client that
// skips /api/authorize-patch can no longer mint recipes for free.
// Rows live 10 minutes (TTL) — the authorize -> recipe round-trip is
// immediate in the app flow.

const patchAuthorizationSchema = new mongoose.Schema({
    token: { type: String, required: true, unique: true, index: true },
    username: { type: String, required: true, index: true },
    method: { type: String, default: '' },
    // Merge (2026-12-16): the PWA methodId the hold was authorized for
    // (deploy stored it in `method`, which poisoned the v148 method:''
    // release/recipe guards — `method` is the recipe-issued marker).
    methodId: { type: String, default: '' },
    // D1 (Myra-Merge, 2026-12-03): what the hold is FOR — 'patch' (video
    // patch, the original flow) or 'live_call' (server Live voice call,
    // 1 credit per call). Rows minted before this field existed have no
    // purpose; every reader treats a missing purpose as 'patch'. The
    // hold COUNT (countLiveHolds) deliberately spans both purposes: one
    // credit can never be held twice, whatever it is held for. Confirm /
    // release are purpose-scoped so a live-call token can never be
    // committed through the patch endpoints (or vice versa).
    // VIDVIP Phase 4 (2026-12-27): third purpose 'vidvip_export' — same
    // collection, same shared credit hold count, exact purpose guards.
    purpose: { type: String, default: 'patch', index: true },
    // VIDVIP Phase 4 policy snapshot, frozen at authorize time: the
    // export's watermark/trial terms never change mid-export even if
    // the plan changes before confirm. trialFree rows hold NO credit
    // (countLiveHolds excludes them); confirm increments the user's
    // vidvipTrialUsed instead of deducting. Defaults keep patch/live
    // rows exactly as before.
    watermarkRequired: { type: Boolean, default: false },
    trialFree: { type: Boolean, default: false },
    // NEW YEAR OFFER (2026-12-31): offerFree hold credit nahi rokta,
    // confirm par roz-wala count barhta hai. offerDate PKT tareekh,
    // offerDeviceHash abuse rokne ke liye (hash, raw ID nahi).
    offerFree: { type: Boolean, default: false },
    offerDate: { type: String, default: '' },
    offerDeviceHash: { type: String, default: '' },
    fileSizeBytes: { type: Number, default: 0 },
    // Quality darjay (2026-12-29): hold kitne credits reserve karta
    // hai — darjay ke hisaab se 1/2/3/5/6. Legacy rows mein field
    // nahi, readers 1 samajhte hain.
    creditCost: { type: Number, default: 1 },
    // v147 F2: idempotent hold key (client UUID per patch attempt).
    requestId: { type: String, default: null },
    used: { type: Boolean, default: false, index: true },
    // Credits CRITICAL/HIGH fix (2026-12-16): used=true is NOT proof of
    // payment — a crash between the used flip and the deduct left an
    // unpaid row that repeat-confirm reported as alreadyConfirmed (free
    // patch). paidAt is set ONLY after the deduct lands; explicit null =
    // new-code row not yet paid (recoverable), absent field = legacy row
    // paid under the old code (idempotent, never re-charged).
    // commitClaimAt timestamps the in-flight commit so a repeat confirm
    // can tell "still deducting" (409) from "crashed unpaid" (recover).
    // No defaults on purpose: defaults would erase the legacy distinction.
    paidAt: { type: Date },
    // LIVE MINT GATE (2026-12-31): live_call hold par pehla mint kab
    // claim hua. Aik hold = aik call; mint baghair hold nahi, aur
    // confirm se pehle doosra mint nahi. Paid hold par session
    // window ke andar reconnect re-mint jaiz hai (Android rasta).
    liveMintClaimAt: { type: Date, default: null },
    commitClaimAt: { type: Date },
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true, index: true }
});

patchAuthorizationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
// v147 F2: aik user + aik requestId = aik hi hold (retry safe).
patchAuthorizationSchema.index(
    { username: 1, requestId: 1 },
    { unique: true, partialFilterExpression: { requestId: { $type: 'string' } } }
);

module.exports = mongoose.models.PatchAuthorization || mongoose.model('PatchAuthorization', patchAuthorizationSchema);

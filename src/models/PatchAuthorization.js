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
    // D1 (Myra-Merge, 2026-12-03): what the hold is FOR — 'patch' (video
    // patch, the original flow) or 'live_call' (server Live voice call,
    // 1 credit per call). Rows minted before this field existed have no
    // purpose; every reader treats a missing purpose as 'patch'. The
    // hold COUNT (countLiveHolds) deliberately spans both purposes: one
    // credit can never be held twice, whatever it is held for. Confirm /
    // release are purpose-scoped so a live-call token can never be
    // committed through the patch endpoints (or vice versa).
    purpose: { type: String, default: 'patch', index: true },
    // v147 F2: idempotent hold key (client UUID per patch attempt).
    requestId: { type: String, default: null },
    used: { type: Boolean, default: false, index: true },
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

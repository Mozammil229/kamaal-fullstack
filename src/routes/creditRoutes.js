const express = require('express');
const router = express.Router();
const creditController = require('../controllers/creditController');
const { authenticateUser, optionalAuthenticateUser } = require('../middleware/auth');
const { checkDeviceBan } = require('../middleware/deviceBan');
const promoController = require('../controllers/promoController');
const { rateLimit } = require('../middleware/rateLimit');

// v91 (BugHunter backend F27): money-adjacent endpoints were unthrottled —
// redeem/deduct/payment-proof could be hammered in a loop. Per-user buckets.
// 4D (W2, §4.8 rule 8): redeem tightened 10 -> 5/min per spec; authorize-patch
// added at 10/min/user (was unthrottled — a credit-spend endpoint with no
// limiter). Deduct stays 20/min (pre-existing, not in the 4D list).
const redeemRateLimit = rateLimit({ windowMs: 60 * 1000, max: 5, message: 'Too many voucher attempts. Try again in a minute.' });
const deductRateLimit = rateLimit({ windowMs: 60 * 1000, max: 20, message: 'Too many requests. Try again in a minute.' });
const proofRateLimit = rateLimit({ windowMs: 60 * 1000, max: 5, message: 'Too many payment proofs. Try again in a minute.' });
const authorizeRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many patch authorizations. Try again in a minute.' });
// P-1 (D-12b): confirm-patch mirrors authorize-patch at 10/min/user —
// confirming is cheap but the flip is a write, so it gets the same bucket.
const confirmRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many patch confirmations. Try again in a minute.' });
// P-1b (D-12c): release-patch mirrors confirm-patch at 10/min/user —
// releasing deletes the hold row, so it gets the same bucket.
const releaseRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many patch releases. Try again in a minute.' });

// SECURITY FIX: every credit route requires a valid user JWT. Usernames are
// taken from the verified token (req.user.username), never from body/query —
// otherwise anyone could read, spend, or drain another user's credits.
// P-1b (D-12c, HOLD MODEL): authorize-patch HOLDS 1 credit server-side
// (a live PatchAuthorization row); the deduct happens at the commit step
// (confirm-patch, or requestRecipe for Android). It must be
// JWT-authenticated so nobody can hold (or drain) another user's credits
// by username alone.
router.get('/credits', authenticateUser, creditController.getCredits);
// R2 (2026-12-05): user-to-user transfer of PURCHASED credits only
// (promo/referral credits never move). 10/min/user like confirm-patch.
const transferRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many transfers. Try again in a minute.' });
router.post('/credits/transfer', authenticateUser, transferRateLimit, creditController.transferCredits);
router.post(['/deduct', '/credits/deduct'], authenticateUser, deductRateLimit, creditController.deductCredit);
router.post('/authorize-patch', authenticateUser, authorizeRateLimit, checkDeviceBan, creditController.authorizePatch);
// P-1 (D-12b, server confirm): flips a minted authorization used:false ->
// true AND deducts 1 credit (P-1b commit step). Idempotent: a repeat
// confirm is 200 alreadyConfirmed, never a second deduction.
// P-1b (D-12c, hold release): POST /api/release-patch deletes a live
// unused authorization, freeing its hold. No credit moves either way.
router.post('/confirm-patch', authenticateUser, confirmRateLimit, creditController.confirmPatch);
router.post('/release-patch', authenticateUser, releaseRateLimit, creditController.releasePatch);
// D1 (2026-12-03): server Live call credits — 1 credit per call, same
// hold model as patches (authorize holds, confirm commits at
// setupComplete, release frees). Same 10/min/user buckets as their
// patch counterparts. BYOK direct calls never reach these routes.
const liveAuthorizeRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many live call authorizations. Try again in a minute.' });
const liveConfirmRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many live call confirmations. Try again in a minute.' });
const liveReleaseRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many live call releases. Try again in a minute.' });
router.post('/live/authorize-call', authenticateUser, liveAuthorizeRateLimit, creditController.authorizeLiveCall);
router.post('/live/confirm-call', authenticateUser, liveConfirmRateLimit, creditController.confirmLiveCall);
router.post('/live/release-call', authenticateUser, liveReleaseRateLimit, creditController.releaseLiveCall);
// VIDVIP Phase 4 (2026-12-27): shared Kamaal account/credits. Membership
// preview + export hold/commit/release (purpose 'vidvip_export').
// Authorize par device-ban check authorize-patch jaisa lazmi hai;
// confirm/release par nahi (beech export ban lagay to pehle se
// authorized export ka commit na rukay — purana rawaiya barqarar).
const vidvipMembershipRateLimit = rateLimit({ windowMs: 60 * 1000, max: 30, message: 'Too many requests. Try again in a minute.' });
const vidvipAuthorizeRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many export authorizations. Try again in a minute.' });
const vidvipConfirmRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many export confirmations. Try again in a minute.' });
const vidvipReleaseRateLimit = rateLimit({ windowMs: 60 * 1000, max: 10, message: 'Too many export releases. Try again in a minute.' });
router.get('/vidvip/membership', authenticateUser, vidvipMembershipRateLimit, creditController.getVidvipMembership);
router.post('/vidvip/authorize-export', authenticateUser, vidvipAuthorizeRateLimit, checkDeviceBan, creditController.authorizeVidvipExport);
router.post('/vidvip/confirm-export', authenticateUser, vidvipConfirmRateLimit, creditController.confirmVidvipExport);
router.post('/vidvip/release-export', authenticateUser, vidvipReleaseRateLimit, creditController.releaseVidvipExport);
router.post('/redeem', authenticateUser, redeemRateLimit, creditController.redeemKey);
router.post('/payment/submit-proof', authenticateUser, proofRateLimit, creditController.submitPaymentProof);
// 2026-12-25 bug fix: PWA Wallet Payments tab isi route ko call karta hai;
// route maujood na hone se public user ko raw "Route not found" dikhta tha.
const myProofsRateLimit = rateLimit({ windowMs: 60 * 1000, max: 30, message: 'Too many requests. Try again in a minute.' });
router.get('/payment/my-proofs', authenticateUser, myProofsRateLimit, creditController.getMyPaymentProofs);
// OWNER PACKAGES (2026-12-04): server-truth package list for the buy sheet
// (10 credits Rs 200 / 100 credits Rs 1000 / Unlimited lifetime Rs 4000).
// JWT like every credit route; static table read, generous bucket.
const plansRateLimit = rateLimit({ windowMs: 60 * 1000, max: 30, message: 'Too many requests. Try again in a minute.' });
router.get('/plans', authenticateUser, plansRateLimit, creditController.getPlans);
// Payment receive accounts: server env only, login required.
router.get('/payment/accounts', authenticateUser, plansRateLimit, creditController.getPaymentAccounts);
router.get('/support/contact', plansRateLimit, creditController.getSupportContact);


// DECEMBER SPECIAL (2026-12-10): campaign popup status (guest bhi) +
// daily free-credit claim (login lazmi, din mein ek baar, backend se).
const promoStatusRateLimit = rateLimit({ windowMs: 60 * 1000, max: 30, message: 'Too many requests. Try again in a minute.' });
const promoClaimRateLimit = rateLimit({ windowMs: 60 * 1000, max: 5, message: 'Too many claim attempts. Try again in a minute.' });
router.get('/promo/status', optionalAuthenticateUser, promoStatusRateLimit, promoController.getPromoStatus);
router.post('/promo/claim', authenticateUser, promoClaimRateLimit, promoController.claimPromo);

module.exports = router;

'use strict';

// v91 — shared plan-vocabulary mapping (BugHunter DB P0-1/P0-2, backend F8/F9).
//
// The User.proPlan enum is ['none','trial','monthly','yearly','lifetime'],
// but vouchers, payment proofs and admin calls speak the marketing
// vocabulary 'PRO' / 'VIP' / 'LIFETIME'. Assigning the raw vocabulary to
// user.proPlan used to throw a Mongoose ValidationError on EVERY default
// redeem / payment approval (500, voucher burned / proof stuck pending).
// Map first, assign second — never assign raw input to the enum.

const PRO_PLAN_ENUM = ['none', 'trial', 'monthly', 'yearly', 'lifetime'];

// PRO -> 'monthly' (a paid monthly plan), VIP -> 'yearly', LIFETIME -> 'lifetime'.
// Already-valid enum values pass through unchanged (case-insensitive).
function mapPlanToEnum(plan) {
    const p = String(plan || '').trim().toLowerCase();
    if (PRO_PLAN_ENUM.includes(p)) return p;
    if (p === 'pro') return 'monthly';
    if (p === 'vip') return 'yearly';
    if (p === 'lifetime' || p === 'life' || p === 'permanent') return 'lifetime';
    if (p === 'free' || p === '') return 'none'; // Free != Trial (2026-12-10): free ko trial label mat do
    return 'monthly'; // unknown paid vocabulary defaults to the paid monthly plan
}

function isValidProPlan(plan) {
    return PRO_PLAN_ENUM.includes(String(plan || '').trim().toLowerCase());
}

// OWNER PACKAGES (2026-12-04): the credit bundles (10 credits Rs 200,
// 100 credits Rs 1000) grant CREDITS ONLY — they are not subscription
// plans. Approving one must not silently set isPro/proPlan/tier/
// planExpiry (mapPlanToEnum would default the unknown vocabulary to
// 'monthly' — a silent over-grant, BugHunter P2 2026-12-04). The admin
// approve path checks this when no explicit setPlan was passed.
const CREDITS_ONLY_PACKAGES = ['CREDITS_10', 'CREDITS_100'];

function isCreditsOnlyPackage(plan) {
    return CREDITS_ONLY_PACKAGES.includes(String(plan || '').trim().toUpperCase());
}

module.exports = { mapPlanToEnum, isValidProPlan, PRO_PLAN_ENUM, CREDITS_ONLY_PACKAGES, isCreditsOnlyPackage };

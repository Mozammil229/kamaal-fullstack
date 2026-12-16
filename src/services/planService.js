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

// Credits CRITICAL/HIGH fix (2026-12-16): isPro alone is NOT entitlement —
// an expired monthly/yearly plan must stop unlocking Pro even though
// nobody flips isPro off at expiry. Lifetime never expires. Expiry
// sources, in order: planExpiryDate (Date), then a parseable date in
// the planExpiry string ('Lifetime'/''/unparseable = no date on record).
//
// MERGE reconciliation (2026-12-16, deploy + v148): the deploy-side
// effectivePremium rules also hold here so the two gates can never
// disagree — trial is NEVER premium (even with isPro=true), and a paid
// monthly/yearly/lifetime plan label is entitlement even if the isPro
// flag was left false; only plan 'none'/unknown falls back to the
// explicit admin isPro grant.
function isProActive(user, now = new Date()) {
    if (!user) return false;
    const plan = String(user.proPlan || '').trim().toLowerCase();
    if (plan === 'trial') return false;
    if (plan === 'lifetime') return true;
    if (String(user.planExpiry || '').trim().toLowerCase() === 'lifetime') return true;
    let expiry = null;
    if (user.planExpiryDate) {
        const d = new Date(user.planExpiryDate);
        if (!isNaN(d.getTime())) expiry = d;
    }
    if (!expiry) {
        const raw = String(user.planExpiry || '').trim();
        if (raw) {
            const d = new Date(raw);
            if (!isNaN(d.getTime())) expiry = d;
        }
    }
    if (expiry && expiry.getTime() <= now.getTime()) return false;
    if (plan === 'monthly' || plan === 'yearly') return true;
    return user.isPro === true;
}

module.exports = { mapPlanToEnum, isValidProPlan, isProActive, PRO_PLAN_ENUM, CREDITS_ONLY_PACKAGES, isCreditsOnlyPackage };

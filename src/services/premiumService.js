'use strict';

/**
 * Effective Premium entitlement — single server-side truth
 * (2026-12-09 security fix, user report: admin ne user ko TRIAL par
 * kiya, PWA trial dikha raha tha, lekin bari video patch ho gayi —
 * premium wale kaam credits/status dekh kar ho rahe thay).
 *
 * Root cause: `isPro` (boolean) aur `proPlan` (trial|monthly|...)
 * alag alag set hote thay. Admin "trial" set kare to proPlan='trial'
 * ho jata lekin isPro=true reh jata — har gate sirf isPro dekhta tha,
 * is liye trial user ko poora premium haq milta raha.
 *
 * Rules (user order):
 * - Trial = Premium NAHI. proPlan 'trial' ho to premium haq kabhi
 *   nahi, isPro flag jo bhi ho.
 * - Premium = active paid subscription: proPlan monthly/yearly/
 *   lifetime (expiry guzri na ho), ya admin ka explicit isPro grant
 *   jab plan 'none' ho (legacy grant, koi plan label nahi).
 * - Credits sirf patch ki qeemat hain (1 per successful patch) —
 *   credits honay se premium haq NAHI milta. Ye function credits
 *   ko dekhta hi nahi.
 * - Expiry guzar jaye (planExpiryDate past, lifetime ke siwa) to
 *   premium khatam, isPro flag jo bhi ho.
 */
function effectivePremium(user, now = Date.now()) {
    if (!user) return false;
    const plan = String(user.proPlan || 'none').trim().toLowerCase();
    if (plan === 'trial') return false;
    if (plan !== 'lifetime' && user.planExpiryDate) {
        const t = new Date(user.planExpiryDate).getTime();
        if (Number.isFinite(t) && t < now) return false;
    }
    if (plan === 'monthly' || plan === 'yearly' || plan === 'lifetime') return true;
    // plan 'none' (ya unknown): sirf explicit admin isPro grant.
    return user.isPro === true;
}

/** Display label consistent with entitlement: trial kabhi Premium nahi. */
function premiumLabel(user) {
    if (!user) return 'Free';
    const plan = String(user.proPlan || 'none').trim().toLowerCase();
    if (plan === 'trial') return 'Trial';
    if (!effectivePremium(user)) return 'Free';
    if (plan === 'lifetime') return 'Lifetime';
    if (plan === 'yearly') return 'Yearly';
    if (plan === 'monthly') return 'Monthly';
    return 'Pro';
}

/**
 * Plan grant fields — ek hi sach (2026-12-09 expiry fix, audit):
 * paid grant par purani expiry date saaf nahi hoti thi — expired user
 * dobara Premium khareede to planExpiryDate purani guzri date par
 * rehta aur effectivePremium band kar deta; monthly par expiry set
 * hi nahi hoti thi, hamesha chalta rehta. Har grant/plan-set yahin
 * se guzre: monthly = ab se 30 din, yearly = 365 din, lifetime =
 * expiry null, trial/none = premium band + expiry saaf.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
function planGrantFields(plan, now = Date.now()) {
    const p = String(plan || 'none').trim().toLowerCase();
    if (p === 'monthly' || p === 'yearly') {
        const expiry = new Date(now + (p === 'monthly' ? 30 : 365) * DAY_MS);
        return {
            isPro: true,
            proPlan: p,
            planExpiry: expiry.toISOString().slice(0, 10),
            planExpiryDate: expiry
        };
    }
    if (p === 'lifetime') {
        return { isPro: true, proPlan: 'lifetime', planExpiry: 'Lifetime', planExpiryDate: null };
    }
    return { isPro: false, proPlan: p === 'trial' ? 'trial' : 'none', planExpiry: '', planExpiryDate: null };
}

module.exports = { effectivePremium, premiumLabel, planGrantFields };

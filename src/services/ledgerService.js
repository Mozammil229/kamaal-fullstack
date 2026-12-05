const User = require('../models/User');
const Transaction = require('../models/Transaction');
const { computeSocialTag } = require('./socialTagService');

/**
 * Concurrency-Safe Credit Modification with Persistent Ledger Logging
 */
async function modifyCredits({ username, amount, type, description, adminUser, plan, planExpiry, promo, promoFirst, requireTransferable }) {
    if (!username) throw new Error('Username required for credit modification.');
    const delta = Number(amount);
    if (isNaN(delta) || delta === 0) throw new Error('Valid non-zero amount required.');

    // Concurrency-safe atomic findOneAndUpdate with check for sufficient balance on deduction
    const filter = { username };
    if (delta < 0) {
        filter.credits = { $gte: Math.abs(delta) };
        // F-2 fix (2026-12-05): transfers must fit inside the PURCHASED
        // (transferable) subset — credits minus promoCredits — ATOMICALLY.
        // The old path checked the subset on a stale read, so two
        // concurrent transfers could each pass and together eat into the
        // promo subset (total never went negative, subset invariant broke).
        // The $expr guard makes the subset check part of the same atomic
        // update: the loser of a race matches no document and throws
        // 'Insufficient credits' below.
        if (requireTransferable === true) {
            filter.$expr = {
                $gte: [
                    { $subtract: ['$credits', { $ifNull: ['$promoCredits', 0] }] },
                    Math.abs(delta)
                ]
            };
        }
    }

    // PHASE E: positive deltas also grow lifetime-earned (drives TAG badges).
    const inc = { credits: delta };
    if (delta > 0) inc.creditsEarned = delta;
    // R2 (2026-12-05): promo grants (referral rewards) also grow the
    // non-transferable subset. `credits` remains the total every existing
    // reader (incl. hold/commit) sees — those paths are byte-unchanged.
    if (delta > 0 && promo === true) inc.promoCredits = delta;
    const updatedUser = await User.findOneAndUpdate(
        filter,
        { $inc: inc },
        { new: true }
    );

    if (!updatedUser) {
        // User either doesn't exist or doesn't have sufficient balance
        const existing = await User.findOne({ username });
        if (!existing) throw new Error(`User '${username}' not found.`);
        throw new Error(`Insufficient credits. Current balance: ${existing.credits}`);
    }

    // R2 (2026-12-05): promo-first spend. On any deduction the promotional
    // subset shrinks first (promoCredits += delta, delta<0), floored at 0
    // and capped at the new total — one pipeline update keeps the
    // invariant 0 <= promoCredits <= credits. Best-effort like the tag
    // recompute below: the balance already moved atomically above.
    // EXCEPTION: credit transfers pass promoFirst:false — a transfer is
    // validated against the purchased (transferable) balance only, so the
    // promo subset must NOT shrink when purchased credits move out.
    if (delta < 0 && promoFirst !== false) {
        try {
            await User.updateOne({ _id: updatedUser._id }, [
                {
                    $set: {
                        promoCredits: {
                            $max: [0, { $min: [{ $add: [{ $ifNull: ['$promoCredits', 0] }, delta] }, '$credits'] }]
                        }
                    }
                }
            ]);
            const fresh = await User.findOne({ _id: updatedUser._id }).select('promoCredits').lean();
            if (fresh) updatedUser.promoCredits = fresh.promoCredits;
        } catch (e) {
            console.error('[ledger] promo-first adjust failed after balance move:', e.message);
        }
    }

    // PHASE E: recompute the TAG badge from lifetime-earned (best effort,
    // never fails the credit change).
    try {
        const freshTag = computeSocialTag(updatedUser.creditsEarned);
        if (freshTag !== updatedUser.tag) {
            await User.updateOne({ _id: updatedUser._id }, { $set: { tag: freshTag } });
            updatedUser.tag = freshTag;
        }
    } catch (_) { /* tag recompute is non-critical */ }

    // Record immutable audit transaction — BEST-EFFORT (v91, BugHunter
    // backend F7): the balance already moved atomically above. A ledger
    // failure must never 500 after the money moved (the old throw made the
    // client retry and double-deduct). The failure is logged for the audit.
    let tx = null;
    try {
        tx = await Transaction.create({
            username: updatedUser.username,
            type: type || (delta > 0 ? 'admin_grant' : 'usage_deduct'),
            creditsChange: delta,
            newBalance: updatedUser.credits,
            plan: plan || updatedUser.proPlan || '',
            planExpiry: planExpiry || updatedUser.planExpiry || '',
            description: description || `Credits changed by ${delta}`,
            adminUser: adminUser || 'System'
        });
    } catch (e) {
        console.error('[ledger] audit row failed after balance move:', e.message);
    }

    return { user: updatedUser, transaction: tx };
}

module.exports = {
    modifyCredits
};

const { applyClawback, sendJson, bearerAuthorized, ensureAffiliateReadyForPayout } = require("../lib/referral");
const { listDueCommissions, updateAffiliate, updateCommission, getAffiliateByCode } = require("../lib/supabase");
const { getStripe } = require("../lib/stripe-client");

async function payOne(stripe, commission) {
  const affiliate = commission.referral_affiliates || await getAffiliateByCode(commission.affiliate_code);
  const readiness = await ensureAffiliateReadyForPayout(stripe, affiliate, updateAffiliate);
  if (!readiness.ready) {
    return { id: commission.id, skipped: "affiliate_not_ready" };
  }

  const freshAffiliate = await getAffiliateByCode(readiness.affiliate.code);
  if (!freshAffiliate || !freshAffiliate.active || !freshAffiliate.stripe_account_id) {
    return { id: commission.id, skipped: "affiliate_not_ready" };
  }
  const clawback = applyClawback(commission.commission_amount_cents, freshAffiliate.clawback_balance_cents);
  let transferId = null;

  if (clawback.netTransferCents > 0) {
    const payload = {
      amount: clawback.netTransferCents,
      currency: "sgd",
      destination: freshAffiliate.stripe_account_id,
      metadata: {
        commission_id: commission.id,
        affiliate_code: freshAffiliate.code
      }
    };
    if (commission.stripe_charge_id) payload.source_transaction = commission.stripe_charge_id;
    const transfer = await stripe.transfers.create(payload, {
      idempotencyKey: "ref_transfer_" + commission.id
    });
    transferId = transfer.id;
  }

  if (clawback.clawbackAppliedCents > 0) {
    await updateAffiliate(freshAffiliate.code, {
      clawback_balance_cents: clawback.remainingClawbackCents
    });
  }

  const updated = await updateCommission(commission.id, {
    status: "transferred",
    clawback_applied_cents: clawback.clawbackAppliedCents,
    net_transfer_cents: clawback.netTransferCents,
    stripe_transfer_id: transferId,
    transferred_at: new Date().toISOString()
  }, "pending");

  if (!updated) return { id: commission.id, skipped: "already_processed" };
  return {
    id: commission.id,
    transferred: true,
    net_transfer_cents: clawback.netTransferCents,
    clawback_applied_cents: clawback.clawbackAppliedCents,
    stripe_transfer_id: transferId
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return sendJson(res, 405, { error: "Use GET or POST." });
  }

  if (!process.env.CRON_SECRET) {
    return sendJson(res, 503, { error: "Payouts are not connected yet." });
  }
  if (!bearerAuthorized(req, process.env.CRON_SECRET)) {
    return sendJson(res, 401, { error: "Unauthorized." });
  }
  if (!process.env.STRIPE_SECRET_KEY || !process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
    return sendJson(res, 503, { error: "Payouts are not connected yet." });
  }

  try {
    const stripe = getStripe();
    const due = await listDueCommissions(new Date().toISOString());
    const results = [];
    for (const commission of due) {
      try {
        results.push(await payOne(stripe, commission));
      } catch (err) {
        results.push({ id: commission.id, error: "transfer_failed" });
      }
    }
    return sendJson(res, 200, { ok: true, processed: results.length, results });
  } catch (err) {
    return sendJson(res, err.status || 500, { error: "Payout run failed." });
  }
};

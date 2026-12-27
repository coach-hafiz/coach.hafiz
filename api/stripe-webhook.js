const {
  COMMISSION_RATE_BPS,
  normalizeCode,
  commissionAmountCents,
  remainingCommissionCents,
  unlockAtFrom,
  isSelfReferral,
  isTrainingPlanPaymentLink,
  sendJson,
  readRawBody
} = require("../lib/referral");
const {
  getAffiliateByCode,
  getAffiliateByStripeAccount,
  updateAffiliate,
  insertCommission,
  getCommissionBySession,
  findCommissionByChargeOrIntent,
  updateCommission
} = require("../lib/supabase");
const { getStripe } = require("../lib/stripe-client");

function asId(value) {
  if (!value) return null;
  if (typeof value === "string") return value;
  return value.id || null;
}

async function loadPaymentLink(stripe, session) {
  const linkId = asId(session.payment_link);
  if (!linkId) return null;
  return stripe.paymentLinks.retrieve(linkId);
}

async function loadChargeIds(stripe, session) {
  const paymentIntentId = asId(session.payment_intent);
  let chargeId = null;
  if (paymentIntentId) {
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
    chargeId = asId(intent.latest_charge);
  }
  return { paymentIntentId, chargeId };
}

async function handleCheckoutPaid(stripe, session) {
  if (session.payment_status !== "paid") return { skipped: "unpaid" };
  const code = normalizeCode(session.client_reference_id);
  if (!code) return { skipped: "no_referral" };

  const existing = await getCommissionBySession(session.id);
  if (existing) return { skipped: "duplicate", id: existing.id };

  const paymentLink = await loadPaymentLink(stripe, session);
  if (!isTrainingPlanPaymentLink(paymentLink)) return { skipped: "not_training_plan" };

  const affiliate = await getAffiliateByCode(code);
  if (!affiliate || !affiliate.active) return { skipped: "unknown_or_inactive" };

  const buyerEmail = (session.customer_details && session.customer_details.email) || session.customer_email || null;
  const purchasedAt = session.created ? new Date(session.created * 1000) : new Date();
  const { paymentIntentId, chargeId } = await loadChargeIds(stripe, session);
  const gross = Number(session.amount_total) || 0;
  const selfReferral = isSelfReferral(buyerEmail, affiliate.email);

  const row = {
    affiliate_code: affiliate.code,
    stripe_checkout_session_id: session.id,
    stripe_payment_intent_id: paymentIntentId,
    stripe_charge_id: chargeId,
    buyer_email: buyerEmail,
    payment_link_id: paymentLink.id,
    gross_amount_cents: gross,
    commission_rate_bps: COMMISSION_RATE_BPS,
    commission_amount_cents: selfReferral ? 0 : commissionAmountCents(gross),
    refunded_gross_cents: 0,
    clawback_applied_cents: 0,
    net_transfer_cents: null,
    status: selfReferral ? "void" : "pending",
    purchased_at: purchasedAt.toISOString(),
    unlock_at: unlockAtFrom(purchasedAt).toISOString(),
    notes: selfReferral ? "Self-referral blocked" : null
  };

  const inserted = await insertCommission(row);
  return { inserted: !inserted.duplicate, voided: selfReferral, duplicate: inserted.duplicate };
}

async function reverseOrClawback(stripe, commission, amountCents, reason) {
  if (amountCents <= 0) return { reversed: 0, clawed: 0 };
  if (!commission.stripe_transfer_id) {
    const affiliate = await getAffiliateByCode(commission.affiliate_code);
    const next = (affiliate.clawback_balance_cents || 0) + amountCents;
    await updateAffiliate(commission.affiliate_code, { clawback_balance_cents: next });
    return { reversed: 0, clawed: amountCents };
  }
  try {
    const reversal = await stripe.transfers.createReversal(commission.stripe_transfer_id, {
      amount: amountCents,
      metadata: { commission_id: commission.id, reason: reason }
    });
    return { reversed: reversal.amount || amountCents, clawed: 0, reversal_id: reversal.id };
  } catch (err) {
    const affiliate = await getAffiliateByCode(commission.affiliate_code);
    const next = (affiliate.clawback_balance_cents || 0) + amountCents;
    await updateAffiliate(commission.affiliate_code, { clawback_balance_cents: next });
    return { reversed: 0, clawed: amountCents, error: err.message };
  }
}

async function handleRefundOrDispute(stripe, { chargeId, paymentIntentId, refundedGrossCents, full, reason }) {
  const commission = await findCommissionByChargeOrIntent(chargeId, paymentIntentId);
  if (!commission) return { skipped: "no_commission" };
  if (commission.status === "void") return { skipped: "void" };

  const gross = commission.gross_amount_cents || 0;
  const nextRefunded = full ? gross : Math.min(gross, Math.max(commission.refunded_gross_cents || 0, refundedGrossCents || 0));
  if (nextRefunded <= (commission.refunded_gross_cents || 0) && commission.status === "refunded") {
    return { skipped: "already_refunded" };
  }
  if (nextRefunded <= (commission.refunded_gross_cents || 0) && !full) {
    return { skipped: "no_new_refund" };
  }

  const previousCommission = commission.commission_amount_cents || 0;
  const nextCommission = remainingCommissionCents(gross, nextRefunded, commission.commission_rate_bps);
  const fullyRefunded = nextRefunded >= gross || nextCommission === 0;
  const patch = {
    refunded_gross_cents: nextRefunded,
    commission_amount_cents: nextCommission,
    stripe_charge_id: commission.stripe_charge_id || chargeId || null,
    stripe_payment_intent_id: commission.stripe_payment_intent_id || paymentIntentId || null
  };

  if (commission.status === "pending") {
    if (fullyRefunded) {
      patch.status = "refunded";
      patch.notes = reason;
    }
    await updateCommission(commission.id, patch);
    return { updated: true, status: patch.status || "pending" };
  }

  if (commission.status === "transferred") {
    const previousNet = commission.net_transfer_cents == null ? previousCommission : commission.net_transfer_cents;
    const remainingGross = Math.max(0, gross - nextRefunded);
    const targetNet = gross > 0 ? Math.round(previousNet * remainingGross / gross) : 0;
    const toReverse = Math.max(0, previousNet - targetNet);
    const reversal = await reverseOrClawback(stripe, commission, toReverse, reason);
    patch.net_transfer_cents = targetNet;
    if (fullyRefunded) patch.status = "refunded";
    const noteParts = [reason];
    if (reversal.clawed) noteParts.push("Clawback " + reversal.clawed + " cents");
    if (reversal.reversed) noteParts.push("Reversed " + reversal.reversed + " cents");
    patch.notes = noteParts.join(". ");
    await updateCommission(commission.id, patch);
    return { updated: true, reversal };
  }

  await updateCommission(commission.id, patch);
  return { updated: true };
}

async function handleAccountUpdated(account) {
  const transfersActive = account.capabilities && account.capabilities.transfers === "active";
  if (!transfersActive || account.payouts_enabled !== true) return { skipped: "not_ready" };
  const affiliate = await getAffiliateByStripeAccount(account.id);
  if (!affiliate) return { skipped: "unknown_account" };
  if (affiliate.onboarding_complete) return { skipped: "already_complete" };
  await updateAffiliate(affiliate.code, { onboarding_complete: true });
  return { updated: true, code: affiliate.code };
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return sendJson(res, 405, { error: "Use POST." });
  }

  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_WEBHOOK_SECRET || !process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY || !process.env.CRON_SECRET) {
    return sendJson(res, 503, { error: "Webhook is not connected yet." });
  }

  const stripe = getStripe();
  let event;
  try {
    const raw = await readRawBody(req);
    const signature = req.headers["stripe-signature"];
    event = stripe.webhooks.constructEvent(raw, signature, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return sendJson(res, 400, { error: "Invalid webhook signature." });
  }

  try {
    let result = { ignored: event.type };
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
      result = await handleCheckoutPaid(stripe, event.data.object);
    } else if (event.type === "charge.refunded") {
      const charge = event.data.object;
      result = await handleRefundOrDispute(stripe, {
        chargeId: charge.id,
        paymentIntentId: asId(charge.payment_intent),
        refundedGrossCents: charge.amount_refunded || 0,
        full: Boolean(charge.refunded) || (charge.amount_refunded || 0) >= (charge.amount || 0),
        reason: "Charge refunded"
      });
    } else if (event.type === "charge.dispute.created") {
      const dispute = event.data.object;
      result = await handleRefundOrDispute(stripe, {
        chargeId: asId(dispute.charge),
        paymentIntentId: asId(dispute.payment_intent),
        refundedGrossCents: dispute.amount || 0,
        full: true,
        reason: "Charge disputed"
      });
    } else if (event.type === "account.updated") {
      result = await handleAccountUpdated(event.data.object);
    }
    return sendJson(res, 200, { received: true, result });
  } catch (err) {
    return sendJson(res, 500, { error: "Webhook handler failed." });
  }
};

module.exports.config = {
  api: { bodyParser: false }
};

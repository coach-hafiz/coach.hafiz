const {
  normalizeCode,
  isValidCodeFormat,
  verifyOnboardHmac,
  parseQuery,
  requestOrigin
} = require("../lib/referral");
const { getAffiliateByCode, updateAffiliate } = require("../lib/supabase");
const { getStripe } = require("../lib/stripe-client");

function sendText(res, status, message) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(message);
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return sendText(res, 405, "Use GET.");
  }

  const query = parseQuery(req);
  const code = normalizeCode(query.code);
  const token = String(query.t || "");
  if (!process.env.CRON_SECRET || !process.env.STRIPE_SECRET_KEY || !process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
    return sendText(res, 503, "Referral onboarding is not connected yet.");
  }
  if (!code || !isValidCodeFormat(code) || !verifyOnboardHmac(code, token, process.env.CRON_SECRET)) {
    return sendText(res, 401, "This onboarding link is not valid.");
  }

  try {
    const affiliate = await getAffiliateByCode(code);
    if (!affiliate) return sendText(res, 404, "That referral code was not found.");

    const stripe = getStripe();
    let accountId = affiliate.stripe_account_id;
    if (!accountId) {
      const account = await stripe.accounts.create({
        type: "express",
        country: "SG",
        business_type: "individual",
        email: affiliate.email,
        capabilities: { transfers: { requested: true } },
        settings: { payouts: { schedule: { interval: "monthly", monthly_anchor: 1 } } },
        metadata: { affiliate_code: affiliate.code }
      });
      accountId = account.id;
      await updateAffiliate(affiliate.code, { stripe_account_id: accountId });
    }

    const origin = requestOrigin(req);
    const refreshUrl = origin + "/api/referral-onboard?code=" + encodeURIComponent(affiliate.code) +
      "&t=" + encodeURIComponent(token);
    const link = await stripe.accountLinks.create({
      account: accountId,
      refresh_url: refreshUrl,
      return_url: "https://coachhapace.com/?onboarding=complete",
      type: "account_onboarding"
    });

    res.statusCode = 302;
    res.setHeader("Location", link.url);
    res.setHeader("Cache-Control", "no-store");
    res.end();
  } catch (err) {
    return sendText(res, err.status || 502, "Could not start Stripe onboarding.");
  }
};

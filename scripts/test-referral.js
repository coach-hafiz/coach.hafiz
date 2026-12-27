const assert = require("assert");
const {
  commissionAmountCents,
  remainingCommissionCents,
  isSelfReferral,
  hmacForCode,
  verifyOnboardHmac,
  applyClawback,
  isTrainingPlanPaymentLink,
  isExcludedPaymentLink,
  isConnectedAccountReady,
  ensureAffiliateReadyForPayout
} = require("../lib/referral");
const {
  getAffiliateByCode,
  insertCommission,
  updateCommission,
  listDueCommissions
} = require("../lib/supabase");

let passed = 0;

async function test(name, fn) {
  await fn();
  passed += 1;
  console.log("ok  " + name);
}

async function run() {

await test("commission math is 19% of gross, rounded to the nearest cent", function () {
  assert.strictEqual(commissionAmountCents(39900), 7581);
  assert.strictEqual(commissionAmountCents(32900), 6251);
  assert.strictEqual(commissionAmountCents(25900), 4921);
  assert.strictEqual(commissionAmountCents(1), 0);
  assert.strictEqual(commissionAmountCents(3), 1);
  assert.strictEqual(Math.round(39900 * 1900 / 10000), 7581);
});

await test("remaining commission follows a proportional refund", function () {
  assert.strictEqual(remainingCommissionCents(39900, 0), 7581);
  assert.strictEqual(remainingCommissionCents(39900, 39900), 0);
  assert.strictEqual(remainingCommissionCents(39900, 19950), 3791);
});

await test("self-referral blocking is case-insensitive", function () {
  assert.strictEqual(isSelfReferral("Athlete@Example.com", "athlete@example.com"), true);
  assert.strictEqual(isSelfReferral("buyer@example.com", "athlete@example.com"), false);
  assert.strictEqual(isSelfReferral("", "athlete@example.com"), false);
});

await test("HMAC verification accepts the signed code and rejects tampering", function () {
  const secret = "test-cron-secret";
  const token = hmacForCode("afiq", secret);
  assert.strictEqual(token, hmacForCode("AFIQ", secret));
  assert.strictEqual(verifyOnboardHmac("AFIQ", token, secret), true);
  assert.strictEqual(verifyOnboardHmac("afiq", token.toUpperCase(), secret), true);
  assert.strictEqual(verifyOnboardHmac("AFIQ", token, "other-secret"), false);
  assert.strictEqual(verifyOnboardHmac("GREG", token, secret), false);
  assert.strictEqual(verifyOnboardHmac("AFIQ", "00", secret), false);
  assert.strictEqual(verifyOnboardHmac("AFIQ", "", secret), false);
});

await test("clawback is deducted before the net transfer", function () {
  assert.deepStrictEqual(applyClawback(7581, 1000), {
    clawbackAppliedCents: 1000,
    netTransferCents: 6581,
    remainingClawbackCents: 0
  });
  assert.deepStrictEqual(applyClawback(500, 1200), {
    clawbackAppliedCents: 500,
    netTransferCents: 0,
    remainingClawbackCents: 700
  });
  assert.deepStrictEqual(applyClawback(7581, 0), {
    clawbackAppliedCents: 0,
    netTransferCents: 7581,
    remainingClawbackCents: 0
  });
});

await test("training plan payment links are accepted and monthly or test links are skipped", function () {
  assert.strictEqual(isTrainingPlanPaymentLink({
    id: "plink_1UmrrwLwhpmyqEB8SX5irspI",
    url: "https://buy.stripe.com/aFabJ298vch32FmdvzfQI02"
  }), true);
  assert.strictEqual(isExcludedPaymentLink({
    id: "plink_1UmrsrLwhpmyqEB89IqCz5dV",
    url: "https://buy.stripe.com/dRm9AUfwT6WJfs8crvfQI0f",
    metadata: { plan_slug: "monthly" }
  }), true);
  assert.strictEqual(isTrainingPlanPaymentLink({
    id: "plink_1UmrsrLwhpmyqEB89IqCz5dV",
    url: "https://buy.stripe.com/dRm9AUfwT6WJfs8crvfQI0f"
  }), false);
  assert.strictEqual(isTrainingPlanPaymentLink({
    id: "plink_1UmRN6LwhpmyqEB8tckshags",
    url: "https://buy.stripe.com/7sY6oIgAX94Reo43UZfQI00"
  }), false);
});

await test("live Stripe account status marks Express onboarding complete and ready to pay", async function () {
  assert.strictEqual(isConnectedAccountReady({
    capabilities: { transfers: "active" },
    payouts_enabled: true
  }), true);
  assert.strictEqual(isConnectedAccountReady({
    capabilities: { transfers: "pending" },
    payouts_enabled: true
  }), false);
  assert.strictEqual(isConnectedAccountReady({
    capabilities: { transfers: "active" },
    payouts_enabled: false
  }), false);

  const updates = [];
  const retrieves = [];
  const stripe = {
    accounts: {
      retrieve: async function (accountId) {
        retrieves.push(accountId);
        return {
          id: accountId,
          capabilities: { transfers: "active" },
          payouts_enabled: true
        };
      }
    }
  };
  const affiliate = {
    code: "AFIQ",
    active: true,
    stripe_account_id: "acct_express_ready",
    onboarding_complete: false
  };

  const ready = await ensureAffiliateReadyForPayout(stripe, affiliate, async function (code, patch) {
    updates.push({ code, patch });
  });
  assert.deepStrictEqual(retrieves, ["acct_express_ready"]);
  assert.deepStrictEqual(updates, [{ code: "AFIQ", patch: { onboarding_complete: true } }]);
  assert.strictEqual(ready.ready, true);
  assert.strictEqual(ready.refreshed, true);
  assert.strictEqual(ready.affiliate.onboarding_complete, true);

  const incomplete = await ensureAffiliateReadyForPayout({
    accounts: {
      retrieve: async function () {
        return { capabilities: { transfers: "inactive" }, payouts_enabled: false };
      }
    }
  }, affiliate, async function () {
    throw new Error("should not update incomplete onboarding");
  });
  assert.strictEqual(incomplete.ready, false);
  assert.strictEqual(incomplete.refreshed, false);

  const alreadyComplete = await ensureAffiliateReadyForPayout({
    accounts: {
      retrieve: async function () {
        throw new Error("should not retrieve when onboarding_complete is already true");
      }
    }
  }, Object.assign({}, affiliate, { onboarding_complete: true }));
  assert.strictEqual(alreadyComplete.ready, true);
  assert.strictEqual(alreadyComplete.refreshed, false);
});

await test("server RPCs use the anon key and treat an empty insert result as a duplicate", async function () {
  const previous = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
    CRON_SECRET: process.env.CRON_SECRET,
    fetch: global.fetch
  };
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_ANON_KEY = "anon-test-key";
  process.env.CRON_SECRET = "cron-test-secret";

  const calls = [];
  global.fetch = async function (url, options) {
    const body = JSON.parse(options.body);
    calls.push({ url: String(url), headers: options.headers, body: body });
    if (String(url).endsWith("/rpc/referral_insert_commission")) {
      return { ok: true, status: 200, text: async function () { return "[]"; } };
    }
    if (String(url).endsWith("/rpc/referral_get_affiliate_by_code")) {
      return {
        ok: true,
        status: 200,
        text: async function () {
          return JSON.stringify([{ code: "AFIQ", active: true }]);
        }
      };
    }
    if (String(url).endsWith("/rpc/referral_update_commission")) {
      return { ok: true, status: 200, text: async function () { return "[]"; } };
    }
    if (String(url).endsWith("/rpc/referral_list_due_commissions")) {
      return {
        ok: true,
        status: 200,
        text: async function () {
          return JSON.stringify([{ id: "c1", referral_affiliates: { code: "AFIQ" } }]);
        }
      };
    }
    return { ok: false, status: 500, text: async function () { return "{}"; } };
  };

  try {
    const affiliate = await getAffiliateByCode("afiq");
    assert.strictEqual(affiliate.code, "AFIQ");
    const inserted = await insertCommission({ stripe_checkout_session_id: "cs_test" });
    assert.strictEqual(inserted.duplicate, true);
    assert.strictEqual(inserted.row, null);
    const updated = await updateCommission("commission-id", { status: "transferred" }, "pending");
    assert.strictEqual(updated, null);
    const due = await listDueCommissions("2026-12-27T00:00:00.000Z");
    assert.strictEqual(due[0].referral_affiliates.code, "AFIQ");

    assert.strictEqual(calls[0].url, "https://example.supabase.co/rest/v1/rpc/referral_get_affiliate_by_code");
    assert.strictEqual(calls[0].headers.apikey, "anon-test-key");
    assert.strictEqual(calls[0].headers.Authorization, "Bearer anon-test-key");
    assert.strictEqual(calls[0].body.p_secret, "cron-test-secret");
    assert.strictEqual(calls[0].body.p_code, "afiq");
    assert.strictEqual(calls[1].body.p_row.stripe_checkout_session_id, "cs_test");
    assert.strictEqual(calls[2].body.p_require_status, "pending");
    assert.strictEqual(calls[3].body.p_now, "2026-12-27T00:00:00.000Z");
  } finally {
    global.fetch = previous.fetch;
    if (previous.SUPABASE_URL == null) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previous.SUPABASE_URL;
    if (previous.SUPABASE_ANON_KEY == null) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = previous.SUPABASE_ANON_KEY;
    if (previous.CRON_SECRET == null) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previous.CRON_SECRET;
  }
});

console.log("\n" + passed + " tests passed");
}

run().catch(function (err) {
  console.error(err);
  process.exit(1);
});

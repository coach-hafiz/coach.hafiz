function supabaseUrl() {
  return String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
}

function headers(key, extra) {
  return Object.assign({
    apikey: key,
    Authorization: "Bearer " + key,
    "Content-Type": "application/json"
  }, extra || {});
}

async function supabaseFetch(path, options) {
  const url = supabaseUrl();
  if (!url) {
    const err = new Error("SUPABASE_URL is not set");
    err.status = 503;
    throw err;
  }
  const response = await fetch(url + path, options);
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (err) {
      data = text;
    }
  }
  return { ok: response.ok, status: response.status, data };
}

async function rpcValidateReferral(code) {
  const key = process.env.SUPABASE_ANON_KEY;
  if (!key) {
    const err = new Error("SUPABASE_ANON_KEY is not set");
    err.status = 503;
    throw err;
  }
  const result = await supabaseFetch("/rest/v1/rpc/validate_referral_code", {
    method: "POST",
    headers: headers(key),
    body: JSON.stringify({ p_code: code })
  });
  if (!result.ok) {
    const err = new Error("Referral lookup failed");
    err.status = 502;
    throw err;
  }
  const row = Array.isArray(result.data) ? result.data[0] : result.data;
  return {
    valid: Boolean(row && row.valid),
    code: row && row.valid ? row.code : null,
    athlete_first_name: row && row.valid ? row.athlete_first_name : null
  };
}

function serviceKey() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) {
    const err = new Error("SUPABASE_SERVICE_ROLE_KEY is not set");
    err.status = 503;
    throw err;
  }
  return key;
}

async function serviceRequest(path, options) {
  const key = serviceKey();
  const result = await supabaseFetch(path, Object.assign({}, options, {
    headers: headers(key, options && options.headers)
  }));
  return result;
}

async function getAffiliateByCode(code) {
  const result = await serviceRequest(
    "/rest/v1/referral_affiliates?code=eq." + encodeURIComponent(code) + "&select=*",
    { method: "GET" }
  );
  if (!result.ok) {
    const err = new Error("Affiliate lookup failed");
    err.status = 502;
    throw err;
  }
  return Array.isArray(result.data) ? result.data[0] || null : null;
}

async function getAffiliateByStripeAccount(accountId) {
  const result = await serviceRequest(
    "/rest/v1/referral_affiliates?stripe_account_id=eq." + encodeURIComponent(accountId) + "&select=*",
    { method: "GET" }
  );
  if (!result.ok) {
    const err = new Error("Affiliate lookup failed");
    err.status = 502;
    throw err;
  }
  return Array.isArray(result.data) ? result.data[0] || null : null;
}

async function updateAffiliate(code, patch) {
  const result = await serviceRequest(
    "/rest/v1/referral_affiliates?code=eq." + encodeURIComponent(code),
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(patch)
    }
  );
  if (!result.ok) {
    const err = new Error("Affiliate update failed");
    err.status = 502;
    throw err;
  }
  return Array.isArray(result.data) ? result.data[0] || null : result.data;
}

async function insertCommission(row) {
  const result = await serviceRequest(
    "/rest/v1/referral_commissions?on_conflict=stripe_checkout_session_id",
    {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
      body: JSON.stringify(row)
    }
  );
  if (result.status === 409) return { duplicate: true, row: null };
  if (!result.ok) {
    const err = new Error("Commission insert failed");
    err.status = 502;
    err.detail = result.data;
    throw err;
  }
  const inserted = Array.isArray(result.data) ? result.data[0] || null : result.data;
  return { duplicate: !inserted, row: inserted };
}

async function getCommissionBySession(sessionId) {
  const result = await serviceRequest(
    "/rest/v1/referral_commissions?stripe_checkout_session_id=eq." + encodeURIComponent(sessionId) + "&select=*",
    { method: "GET" }
  );
  if (!result.ok) {
    const err = new Error("Commission lookup failed");
    err.status = 502;
    throw err;
  }
  return Array.isArray(result.data) ? result.data[0] || null : null;
}

async function findCommissionByChargeOrIntent(chargeId, paymentIntentId) {
  const filters = [];
  if (chargeId) filters.push("stripe_charge_id.eq." + chargeId);
  if (paymentIntentId) filters.push("stripe_payment_intent_id.eq." + paymentIntentId);
  if (!filters.length) return null;
  const result = await serviceRequest(
    "/rest/v1/referral_commissions?or=(" + filters.join(",") + ")&select=*",
    { method: "GET" }
  );
  if (!result.ok) {
    const err = new Error("Commission lookup failed");
    err.status = 502;
    throw err;
  }
  return Array.isArray(result.data) ? result.data[0] || null : null;
}

async function updateCommission(id, patch, extraQuery) {
  const result = await serviceRequest(
    "/rest/v1/referral_commissions?id=eq." + encodeURIComponent(id) + (extraQuery || ""),
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(patch)
    }
  );
  if (!result.ok) {
    const err = new Error("Commission update failed");
    err.status = 502;
    throw err;
  }
  return Array.isArray(result.data) ? result.data[0] || null : result.data;
}

async function listDueCommissions(nowIso) {
  const result = await serviceRequest(
    "/rest/v1/referral_commissions?status=eq.pending&unlock_at=lte." + encodeURIComponent(nowIso) +
      "&select=*,referral_affiliates(*)&order=unlock_at.asc",
    { method: "GET" }
  );
  if (!result.ok) {
    const err = new Error("Due commission lookup failed");
    err.status = 502;
    throw err;
  }
  return Array.isArray(result.data) ? result.data : [];
}

module.exports = {
  rpcValidateReferral,
  getAffiliateByCode,
  getAffiliateByStripeAccount,
  updateAffiliate,
  insertCommission,
  getCommissionBySession,
  findCommissionByChargeOrIntent,
  updateCommission,
  listDueCommissions
};

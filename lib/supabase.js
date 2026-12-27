function supabaseUrl() {
  return String(process.env.SUPABASE_URL || "").replace(/\/$/, "");
}

function headers(key) {
  return {
    apikey: key,
    Authorization: "Bearer " + key,
    "Content-Type": "application/json"
  };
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

function anonKey() {
  const key = process.env.SUPABASE_ANON_KEY;
  if (!key) {
    const err = new Error("SUPABASE_ANON_KEY is not set");
    err.status = 503;
    throw err;
  }
  return key;
}

function cronSecret() {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    const err = new Error("CRON_SECRET is not set");
    err.status = 503;
    throw err;
  }
  return secret;
}

async function rpcValidateReferral(code) {
  const result = await supabaseFetch("/rest/v1/rpc/validate_referral_code", {
    method: "POST",
    headers: headers(anonKey()),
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

async function serverRpc(fn, args) {
  const result = await supabaseFetch("/rest/v1/rpc/" + fn, {
    method: "POST",
    headers: headers(anonKey()),
    body: JSON.stringify(Object.assign({ p_secret: cronSecret() }, args || {}))
  });
  if (!result.ok) {
    const err = new Error(fn + " failed");
    err.status = 502;
    err.detail = result.data;
    throw err;
  }
  return Array.isArray(result.data) ? result.data : [];
}

function firstRow(rows) {
  return rows[0] || null;
}

async function getAffiliateByCode(code) {
  return firstRow(await serverRpc("referral_get_affiliate_by_code", { p_code: code }));
}

async function getAffiliateByStripeAccount(accountId) {
  return firstRow(await serverRpc("referral_get_affiliate_by_stripe_account", {
    p_stripe_account_id: accountId
  }));
}

async function updateAffiliate(code, patch) {
  return firstRow(await serverRpc("referral_update_affiliate", {
    p_code: code,
    p_patch: patch
  }));
}

async function insertCommission(row) {
  const rows = await serverRpc("referral_insert_commission", { p_row: row });
  if (!rows.length) return { duplicate: true, row: null };
  return { duplicate: false, row: rows[0] };
}

async function getCommissionBySession(sessionId) {
  return firstRow(await serverRpc("referral_get_commission_by_session", {
    p_session_id: sessionId
  }));
}

async function findCommissionByChargeOrIntent(chargeId, paymentIntentId) {
  if (!chargeId && !paymentIntentId) return null;
  return firstRow(await serverRpc("referral_find_commission_by_charge_or_intent", {
    p_charge_id: chargeId || null,
    p_payment_intent_id: paymentIntentId || null
  }));
}

async function updateCommission(id, patch, requireStatus) {
  return firstRow(await serverRpc("referral_update_commission", {
    p_id: id,
    p_patch: patch,
    p_require_status: requireStatus == null ? null : requireStatus
  }));
}

async function listDueCommissions(nowIso) {
  return serverRpc("referral_list_due_commissions", { p_now: nowIso });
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

const { normalizeCode, isValidCodeFormat, sendJson, parseQuery } = require("../lib/referral");
const { rpcValidateReferral } = require("../lib/supabase");

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return sendJson(res, 405, { error: "Use GET." });
  }

  const code = normalizeCode(parseQuery(req).code);
  if (!code || !isValidCodeFormat(code)) {
    return sendJson(res, 200, { valid: false, code: null, athlete_first_name: null });
  }

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
    return sendJson(res, 503, { error: "Referral checks are not connected yet." });
  }

  try {
    const result = await rpcValidateReferral(code);
    return sendJson(res, 200, result);
  } catch (err) {
    return sendJson(res, err.status || 502, { error: "Could not check that referral code." });
  }
};

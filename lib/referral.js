const crypto = require("crypto");

const COMMISSION_RATE_BPS = 1900;
const UNLOCK_DAYS = 14;
const MONTHLY_PAYMENT_LINK_SLUG = "dRm9AUfwT6WJfs8crvfQI0f";
const TEST_PAYMENT_LINK_SLUG = "QI00";

const TRAINING_PLAN_PAYMENT_LINK_IDS = new Set([
  "plink_1UmrrvLwhpmyqEB89aE2tWPV",
  "plink_1UmrrwLwhpmyqEB8SX5irspI",
  "plink_1Umrs2LwhpmyqEB8cLh2CioG",
  "plink_1Umrs6LwhpmyqEB8f1oz3282",
  "plink_1UmrsDLwhpmyqEB8QmkNQxHT",
  "plink_1UmrsELwhpmyqEB8QrzjUvnO",
  "plink_1UmrsMLwhpmyqEB8AmBGvWYq",
  "plink_1UmrsOLwhpmyqEB8kB5ExIoj",
  "plink_1UmrsULwhpmyqEB86qnXIHzJ",
  "plink_1UmrsWLwhpmyqEB8cuoq1VzQ",
  "plink_1UmrscLwhpmyqEB8TPxL7E0t",
  "plink_1UmrsdLwhpmyqEB8WokBpQcQ",
  "plink_1UmrslLwhpmyqEB8xWprePzl",
  "plink_1UmrsmLwhpmyqEB8TtFSgrzE"
]);

const TRAINING_PLAN_URL_SLUGS = [
  "aFa14o1G3gxjeo49fjfQI01",
  "aFabJ298vch32FmdvzfQI02",
  "cNi28sacz0yleo40INfQI03",
  "9B628sbgD94R4Nu8bffQI04",
  "cNicN6bgD3KxcfW8bffQI05",
  "9B614ofwTa8V4Nu8bffQI06",
  "aFa14o5Wjftf0xe0INfQI07",
  "9B600kesP3KxbbSajnfQI08",
  "8x28wQ3Ob6WJ7ZGdvzfQI09",
  "9B66oIesPgxj5RygHLfQI0a",
  "fZueVe0BZgxj5Ry4Z3fQI0b",
  "aFa9AU0BZ6WJfs877bfQI0c",
  "14A8wQdoLbcZ4NucrvfQI0d",
  "bJe14o4Sf3Kx93K0INfQI0e"
];

function normalizeCode(value) {
  return String(value || "").trim().toUpperCase();
}

function isValidCodeFormat(code) {
  return /^[A-Z0-9_-]{2,40}$/.test(code);
}

function commissionAmountCents(grossAmountCents, rateBps) {
  const gross = Number(grossAmountCents) || 0;
  const rate = rateBps == null ? COMMISSION_RATE_BPS : Number(rateBps);
  return Math.round(gross * rate / 10000);
}

function remainingCommissionCents(grossAmountCents, refundedGrossCents, rateBps) {
  const remainingGross = Math.max(0, (Number(grossAmountCents) || 0) - (Number(refundedGrossCents) || 0));
  return commissionAmountCents(remainingGross, rateBps);
}

function unlockAtFrom(purchasedAt) {
  const start = purchasedAt instanceof Date ? purchasedAt : new Date(purchasedAt);
  return new Date(start.getTime() + UNLOCK_DAYS * 24 * 60 * 60 * 1000);
}

function emailsMatch(a, b) {
  const left = String(a || "").trim().toLowerCase();
  const right = String(b || "").trim().toLowerCase();
  return Boolean(left) && left === right;
}

function isSelfReferral(buyerEmail, affiliateEmail) {
  return emailsMatch(buyerEmail, affiliateEmail);
}

function applyClawback(commissionAmountCents, clawbackBalanceCents) {
  const commission = Math.max(0, Number(commissionAmountCents) || 0);
  const clawback = Math.max(0, Number(clawbackBalanceCents) || 0);
  const clawbackAppliedCents = Math.min(commission, clawback);
  return {
    clawbackAppliedCents,
    netTransferCents: commission - clawbackAppliedCents,
    remainingClawbackCents: clawback - clawbackAppliedCents
  };
}

function hmacForCode(code, secret) {
  return crypto.createHmac("sha256", String(secret || "")).update(normalizeCode(code)).digest("hex");
}

function verifyOnboardHmac(code, token, secret) {
  if (!secret || !token) return false;
  const expected = hmacForCode(code, secret);
  const given = String(token).trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(given) || given.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(given, "utf8"));
  } catch (err) {
    return false;
  }
}

function paymentLinkUrl(link) {
  if (!link) return "";
  if (typeof link === "string") return link;
  return String(link.url || "");
}

function isExcludedPaymentLink(link) {
  const url = paymentLinkUrl(link);
  const id = typeof link === "object" && link ? String(link.id || "") : String(link || "");
  if (url.includes(MONTHLY_PAYMENT_LINK_SLUG) || url.includes(TEST_PAYMENT_LINK_SLUG)) return true;
  if (id.includes(MONTHLY_PAYMENT_LINK_SLUG) || id.endsWith(TEST_PAYMENT_LINK_SLUG)) return true;
  const meta = typeof link === "object" && link ? link.metadata || {} : {};
  if (meta.plan_slug === "monthly" || meta.tier === "monthly") return true;
  return false;
}

function isTrainingPlanPaymentLink(link) {
  if (!link || isExcludedPaymentLink(link)) return false;
  const id = typeof link === "object" ? String(link.id || "") : String(link);
  if (TRAINING_PLAN_PAYMENT_LINK_IDS.has(id)) return true;
  const url = paymentLinkUrl(link);
  return TRAINING_PLAN_URL_SLUGS.some((slug) => url.includes(slug));
}

function isConnectedAccountReady(account) {
  return Boolean(
    account &&
    account.capabilities &&
    account.capabilities.transfers === "active" &&
    account.payouts_enabled === true
  );
}

async function ensureAffiliateReadyForPayout(stripe, affiliate, updateAffiliateFn) {
  if (!affiliate || !affiliate.active || !affiliate.stripe_account_id) {
    return { ready: false, affiliate: affiliate || null, refreshed: false };
  }
  if (affiliate.onboarding_complete) {
    return { ready: true, affiliate, refreshed: false };
  }

  const account = await stripe.accounts.retrieve(affiliate.stripe_account_id);
  if (!isConnectedAccountReady(account)) {
    return { ready: false, affiliate, refreshed: false, account };
  }

  if (typeof updateAffiliateFn === "function") {
    await updateAffiliateFn(affiliate.code, { onboarding_complete: true });
  }
  return {
    ready: true,
    affiliate: Object.assign({}, affiliate, { onboarding_complete: true }),
    refreshed: true,
    account
  };
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    if (Buffer.isBuffer(req.body)) {
      resolve(req.body);
      return;
    }
    if (typeof req.body === "string") {
      resolve(Buffer.from(req.body));
      return;
    }
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function bearerAuthorized(req, secret) {
  if (!secret) return false;
  const header = String(req.headers.authorization || "");
  const expected = "Bearer " + secret;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseQuery(req) {
  if (req.query && typeof req.query === "object") return req.query;
  try {
    const url = new URL(req.url, "http://localhost");
    return Object.fromEntries(url.searchParams.entries());
  } catch (err) {
    return {};
  }
}

function requestOrigin(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "coachhapace.com").split(",")[0].trim();
  return proto + "://" + host;
}

module.exports = {
  COMMISSION_RATE_BPS,
  UNLOCK_DAYS,
  MONTHLY_PAYMENT_LINK_SLUG,
  TEST_PAYMENT_LINK_SLUG,
  TRAINING_PLAN_PAYMENT_LINK_IDS,
  TRAINING_PLAN_URL_SLUGS,
  normalizeCode,
  isValidCodeFormat,
  commissionAmountCents,
  remainingCommissionCents,
  unlockAtFrom,
  emailsMatch,
  isSelfReferral,
  applyClawback,
  hmacForCode,
  verifyOnboardHmac,
  isExcludedPaymentLink,
  isTrainingPlanPaymentLink,
  isConnectedAccountReady,
  ensureAffiliateReadyForPayout,
  sendJson,
  readRawBody,
  bearerAuthorized,
  parseQuery,
  requestOrigin
};

const Busboy = require("busboy");
const crypto = require("crypto");

const AGREEMENT_VERSION = "2026-12-16";
const MAX_FILE = 10 * 1024 * 1024;
const MIME = {
  "application/pdf": ".pdf",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png"
};

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function todaySingapore() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function ageOn(dob, today) {
  const [y, m, d] = dob.split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  let age = ty - y;
  if (tm < m || (tm === m && td < d)) age -= 1;
  return age;
}

function normName(value) {
  return String(value || "").trim().replace(/\s+/g, " ");
}

function cleanKey(value) {
  const text = String(value || "").trim().toLowerCase();
  if (!text) return null;
  if (!/^[a-z0-9-]{1,40}$/.test(text)) return null;
  return text;
}

function parseForm(req) {
  return new Promise((resolve, reject) => {
    const fields = {};
    let file = null;
    const busboy = Busboy({
      headers: req.headers,
      limits: { files: 1, fileSize: MAX_FILE, fields: 40, fieldSize: 4000 }
    });
    busboy.on("field", (name, value) => {
      fields[name] = value;
    });
    busboy.on("file", (name, stream, info) => {
      if (name !== "clearance") {
        stream.resume();
        return;
      }
      const chunks = [];
      let truncated = false;
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("limit", () => {
        truncated = true;
      });
      stream.on("end", () => {
        file = {
          buffer: Buffer.concat(chunks),
          filename: info.filename || "",
          mime: String(info.mimeType || "").toLowerCase(),
          truncated
        };
      });
    });
    busboy.on("error", reject);
    busboy.on("finish", () => resolve({ fields, file }));
    req.pipe(busboy);
  });
}

function safeFilename(name, mime) {
  const base = String(name || "clearance")
    .split(/[/\\]/)
    .pop()
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 80);
  const ext = MIME[mime];
  if (/\.(pdf|jpe?g|png)$/i.test(base)) return base;
  return (base || "clearance") + ext;
}

async function uploadLetter(path, buffer, mime) {
  const url = process.env.SUPABASE_URL.replace(/\/$/, "");
  const key = process.env.SUPABASE_ANON_KEY;
  const response = await fetch(url + "/storage/v1/object/clearance-letters/" + path, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: "Bearer " + key,
      "Content-Type": mime === "image/jpg" ? "image/jpeg" : mime,
      "x-upsert": "false"
    },
    body: buffer
  });
  return response.status;
}

async function insertRow(row) {
  const url = process.env.SUPABASE_URL.replace(/\/$/, "");
  const key = process.env.SUPABASE_ANON_KEY;
  const response = await fetch(url + "/rest/v1/athlete_onboarding", {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
      Prefer: "return=minimal"
    },
    body: JSON.stringify(row)
  });
  return response.status;
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { error: "Use the form on the welcome page." });
  }

  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) {
        return send(res, 403, { error: "This form can only be sent from the Coach Ha.pace site." });
      }
    } catch (err) {
      return send(res, 400, { error: "Could not read that request." });
    }
  }

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
    return send(res, 503, { error: "The form is not connected yet. Email coach.hafiz@gmail.com and we will take it from there." });
  }

  let parsed;
  try {
    parsed = await parseForm(req);
  } catch (err) {
    return send(res, 400, { error: "Could not read the form. Try again, or email coach.hafiz@gmail.com." });
  }

  const fields = parsed.fields;
  const plan = cleanKey(fields.plan);
  const tier = cleanKey(fields.tier);
  if (plan === "monthly" || tier === "monthly") {
    return send(res, 400, { error: "Monthly coaching is for plan graduates and does not use this form." });
  }

  const fullName = normName(fields.full_name);
  const signature = normName(fields.typed_signature);
  const email = String(fields.email || "").trim().toLowerCase();
  const dob = String(fields.date_of_birth || "").trim();
  const signedDate = String(fields.signed_date || "").trim();
  const isAdult = fields.is_adult === "true";
  const accepted = fields.accepted === "true";

  if (!fullName || fullName.length > 200) {
    return send(res, 400, { error: "Enter your full name." });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) {
    return send(res, 400, { error: "Enter the email address you paid with." });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
    return send(res, 400, { error: "Enter your date of birth." });
  }

  const today = todaySingapore();
  const adultByDate = ageOn(dob, today) >= 18;
  if (!adultByDate || !isAdult) {
    return send(res, 400, {
      error: "Coaching is only for athletes aged 18 or older. If you are under 18, the plan will be cancelled before it starts and you will receive a full refund. Email coach.hafiz@gmail.com."
    });
  }
  if (!accepted) {
    return send(res, 400, { error: "Tick the box to accept the Athlete Agreement." });
  }
  if (signature.toLowerCase() !== fullName.toLowerCase()) {
    return send(res, 400, { error: "Type your full name as your signature. It must match the name above." });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(signedDate) || signedDate > today) {
    return send(res, 400, { error: "Enter today's date." });
  }

  const screening = {};
  let anyYes = false;
  for (let i = 1; i <= 14; i += 1) {
    const answer = String(fields["q" + i] || "").toLowerCase();
    if (answer !== "yes" && answer !== "no") {
      return send(res, 400, { error: "Answer yes or no to every health question." });
    }
    screening[String(i)] = answer;
    if (answer === "yes") anyYes = true;
  }
  const details = String(fields.details || "").trim();
  if (anyYes && details) screening.details = details.slice(0, 2000);

  let filePath = null;
  if (anyYes && parsed.file && parsed.file.buffer && parsed.file.buffer.length) {
    if (parsed.file.truncated || parsed.file.buffer.length > MAX_FILE) {
      return send(res, 400, { error: "That file is over 10 MB. Email it to coach.hafiz@gmail.com." });
    }
    const mime = parsed.file.mime === "image/jpg" ? "image/jpeg" : parsed.file.mime;
    if (!MIME[mime]) {
      return send(res, 400, { error: "Upload a PDF, JPG or PNG, or email it to coach.hafiz@gmail.com." });
    }
    filePath = crypto.randomUUID() + "/" + safeFilename(parsed.file.filename, mime);
    let uploadStatus;
    try {
      uploadStatus = await uploadLetter(filePath, parsed.file.buffer, mime);
    } catch (err) {
      return send(res, 502, { error: "The letter could not be saved. Email it to coach.hafiz@gmail.com." });
    }
    if (uploadStatus !== 200 && uploadStatus !== 201) {
      return send(res, 502, { error: "The letter could not be saved. Email it to coach.hafiz@gmail.com." });
    }
  }

  const row = {
    full_name: fullName,
    email: email,
    date_of_birth: dob,
    is_adult: true,
    plan: plan,
    tier: tier,
    screening: screening,
    any_yes: anyYes,
    agreement_version: AGREEMENT_VERSION,
    accepted: true,
    typed_signature: signature,
    clearance_status: anyYes ? "pending" : "not_required",
    clearance_file_path: filePath,
    user_agent: String(req.headers["user-agent"] || "").slice(0, 500) || null
  };

  let status;
  try {
    status = await insertRow(row);
  } catch (err) {
    return send(res, 502, { error: "The form could not be saved. Email coach.hafiz@gmail.com and we will take it from there." });
  }
  if (status !== 201 && status !== 204) {
    return send(res, 502, { error: "The form could not be saved. Email coach.hafiz@gmail.com and we will take it from there." });
  }

  return send(res, 201, {
    ok: true,
    clearance_status: row.clearance_status,
    uploaded: Boolean(filePath)
  });
};

module.exports.config = {
  api: { bodyParser: false }
};

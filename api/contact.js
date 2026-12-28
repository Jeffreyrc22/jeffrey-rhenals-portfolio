/* global process */
const RESEND_ENDPOINT = "https://api.resend.com/emails";
const DEFAULT_TO = "jeffreyrc20@gmail.com";
const DEFAULT_FROM = "Portfolio <onboarding@resend.dev>";
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT = 5;
const attempts = new Map();
const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

function isValidEmail(value) {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
}

function clientIp(req) {
  const forwarded = req.headers?.["x-forwarded-for"];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded || "";
  return first.split(",")[0].trim() || req.socket?.remoteAddress || "unknown";
}

function isRateLimited(ip) {
  const now = Date.now();
  const recent = (attempts.get(ip) || []).filter((time) => now - time < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT) {
    attempts.set(ip, recent);
    return true;
  }
  recent.push(now);
  attempts.set(ip, recent);
  if (attempts.size > 5000) {
    for (const [key, times] of attempts) {
      if (!times.some((time) => now - time < RATE_WINDOW_MS)) attempts.delete(key);
    }
  }
  return false;
}

async function readJson(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") {
      try {
        return JSON.parse(req.body);
      } catch {
        return null;
      }
    }
    if (typeof req.body === "object") return req.body;
  }
  let raw = "";
  try {
    for await (const chunk of req) {
      raw += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      if (raw.length > 20000) return null;
    }
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return sendJson(res, 405, { success: false, error: "method_not_allowed" });
  }

  const data = await readJson(req);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return sendJson(res, 400, { success: false, error: "invalid_body" });
  }
  if (String(data._honey || "").trim()) {
    return sendJson(res, 200, { success: true });
  }

  const name = String(data.name || "").replace(/[\r\n]+/g, " ").trim();
  const email = String(data.email || "").trim();
  const message = String(data.message || "").trim();
  if (
    !name ||
    name.length > 100 ||
    !isValidEmail(email) ||
    message.length < 10 ||
    message.length > 5000
  ) {
    return sendJson(res, 400, { success: false, error: "invalid_fields" });
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error("RESEND_API_KEY is not configured");
    return sendJson(res, 503, { success: false, error: "service_unavailable" });
  }
  if (isRateLimited(clientIp(req))) {
    return sendJson(res, 429, { success: false, error: "rate_limited" });
  }

  const to = (process.env.CONTACT_TO || DEFAULT_TO)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const from = process.env.CONTACT_FROM || DEFAULT_FROM;
  const subject = `Contacto desde el portafolio — ${name}`;
  const text = `Nombre: ${name}\nCorreo: ${email}\n\n${message}`;
  const html = `<p><strong>Nombre:</strong> ${escapeHtml(name)}</p><p><strong>Correo:</strong> ${escapeHtml(email)}</p><p>${escapeHtml(message).replace(/\n/g, "<br>")}</p>`;

  try {
    const response = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to, reply_to: email, subject, text, html }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.error("Resend rejected the message", response.status, detail.slice(0, 300));
      return sendJson(res, 502, { success: false, error: "send_failed" });
    }
    const result = await response.json().catch(() => null);
    if (!result || !result.id) {
      console.error("Resend returned an unexpected response");
      return sendJson(res, 502, { success: false, error: "send_failed" });
    }
    return sendJson(res, 200, { success: true });
  } catch (error) {
    console.error("Resend request failed", error instanceof Error ? error.message : "unknown");
    return sendJson(res, 502, { success: false, error: "send_failed" });
  }
}

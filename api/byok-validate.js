import { DEFAULT_GEMINI_MODEL, BYOK_MODEL_RE } from "../js/config.js";
import { authenticateRequest, sendJson } from "./_lib/auth.js";
import { extractByokHeaders } from "./_lib/byok.js";
import { consumeUidRateLimit } from "./_lib/quotas.js";

const MODELS_LIST_URL = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100";
const PREFERRED_ORDER = [
  DEFAULT_GEMINI_MODEL,
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.5-pro",
];

function classifyGoogleValidateError(status, message = "") {
  const m = String(message || "");
  if (/API_KEY_INVALID|API key not valid|invalid api key|expired/i.test(m) || status === 401) {
    return { status: 400, code: "INVALID_KEY", error: "That Gemini API key is invalid. Double-check the key copied from Google AI Studio." };
  }
  if (/location is not supported|User location|region|country/i.test(m)) {
    return { status: 400, code: "REGION_UNSUPPORTED", error: "Google Gemini API is not available in your key's billing/account region." };
  }
  if (status === 403 || /PERMISSION_DENIED|blocked|suspended|disabled/i.test(m)) {
    return { status: 403, code: "KEY_BLOCKED", error: "This Gemini API key is blocked or lacks Generative Language API access in Google AI Studio." };
  }
  if (status === 429) {
    return { status: 429, code: "RATE_LIMITED", error: "Your key hit Google's rate limit right now. Wait a moment and try testing again." };
  }
  return { status: 502, code: "UPSTREAM_ERROR", error: "Could not verify the key with Google right now. Please try again." };
}

export async function validateByokWithGoogle(req, { fetchFn = globalThis.fetch } = {}) {
  const byok = extractByokHeaders(req);
  if (!byok.hasKeyHeader) {
    return {
      status: 400,
      body: { ok: false, code: "MISSING_KEY_HEADER", error: "Enter a Gemini API key first." },
    };
  }
  if (!byok.keyValid) {
    return {
      status: 400,
      body: {
        ok: false,
        code: "INVALID_KEY_FORMAT",
        error: "That key format looks incomplete or invalid. Paste the full key from Google AI Studio without spaces or quotes.",
      },
    };
  }

  let upstream;
  let text = "";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    upstream = await fetchFn(MODELS_LIST_URL, {
      method: "GET",
      redirect: "error",
      signal: ctrl.signal,
      headers: {
        "x-goog-api-key": byok.userKey,
      },
    });
    text = (await upstream.text()).slice(0, 524288);
  } catch {
    return {
      status: 502,
      body: { ok: false, code: "NETWORK_ERROR", error: "Could not reach Google AI Studio to validate your key." },
    };
  } finally {
    clearTimeout(timer);
  }

  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!upstream.ok) {
    const mapped = classifyGoogleValidateError(upstream.status, parsed?.error?.message || "");
    return {
      status: mapped.status,
      body: { ok: false, code: mapped.code, error: mapped.error },
    };
  }

  const rawModels = Array.isArray(parsed?.models) ? parsed.models : [];
  const usable = [];
  const seen = new Set();

  for (const m of rawModels) {
    const methods = Array.isArray(m?.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
    if (!methods.includes("generateContent")) continue;
    const shortName = String(m?.name || "").replace(/^models\//, "").trim();
    if (!BYOK_MODEL_RE.test(shortName)) continue;
    if (seen.has(shortName)) continue;
    seen.add(shortName);
    usable.push({
      id: shortName,
      displayName: String(m?.displayName || shortName),
      isLite: /lite/i.test(shortName),
    });
  }

  if (usable.length === 0) {
    return {
      status: 400,
      body: {
        ok: false,
        code: "NO_MODELS",
        error: "No text-generation Gemini models are enabled for this API key.",
      },
    };
  }

  usable.sort((a, b) => {
    const ai = PREFERRED_ORDER.indexOf(a.id);
    const bi = PREFERRED_ORDER.indexOf(b.id);
    if (ai !== -1 || bi !== -1) {
      return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
    }
    return a.id.localeCompare(b.id);
  });

  const recommended =
    PREFERRED_ORDER.find((id) => usable.some((m) => m.id === id)) || usable[0].id;

  return {
    status: 200,
    body: {
      ok: true,
      models: usable,
      recommended,
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST", maxBodyBytes: 2048 });
  if (!auth.ok) return;

  const rl = await consumeUidRateLimit(auth.db, auth.uid, { scope: "byok_val", limit: 15, windowMs: 60_000 });
  if (!rl.allowed) {
    return sendJson(
      res,
      429,
      { ok: false, code: "RATE_LIMITED", error: "Too many key checks. Wait a moment and retry.", retryAfterSec: rl.retryAfterSec },
      { ...auth.corsHeaders, "Cache-Control": "no-store", "Retry-After": String(rl.retryAfterSec || 60) }
    );
  }

  const result = await validateByokWithGoogle(req);
  return sendJson(res, result.status, result.body, {
    ...auth.corsHeaders,
    "Cache-Control": "no-store",
  });
}

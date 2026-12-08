import { DEFAULT_GEMINI_MODEL, BYOK_MODEL_RE } from "../../js/config.js";

const GEMINI_ENDPOINT_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

function getEnvVar(name) {
  return globalThis.process?.env?.[name] || "";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripMarkdownFences(text) {
  const trimmed = String(text || "").trim();
  if (trimmed.startsWith("```")) {
    return trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  return trimmed;
}

function redactKeyFromText(text, secret) {
  const msg = String(text || "");
  if (!secret) return msg;
  return msg.split(secret).join("[REDACTED]");
}

export class GeminiError extends Error {
  constructor(message, statusCode = 500, { retryAfterSec = null, hardQuota = false, invalidKey = false } = {}) {
    super(message);
    this.name = "GeminiError";
    this.statusCode = statusCode;
    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      this.retryAfterSec = Math.ceil(retryAfterSec);
    }
    this.hardQuota = Boolean(hardQuota);
    this.invalidKey = Boolean(invalidKey);
  }
}

function extractRetryAfterSec(res, parsedBody) {
  const headerVal = Number(res?.headers?.get?.("retry-after"));
  if (Number.isFinite(headerVal) && headerVal > 0) return headerVal;

  const details = Array.isArray(parsedBody?.error?.details) ? parsedBody.error.details : [];
  for (const d of details) {
    const rawDelay = d?.retryDelay || d?.retry_delay;
    if (typeof rawDelay === "string") {
      const m = rawDelay.match(/(\d+(?:\.\d+)?)\s*s/i);
      if (m) return Number(m[1]);
    }
  }

  const msg = String(parsedBody?.error?.message || "");
  const msgMatch = msg.match(/retry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*s/i);
  if (msgMatch) return Number(msgMatch[1]);

  return null;
}

function isSchemaCompatibilityError(statusCode, msg = "") {
  if (statusCode !== 400) return false;
  return /(?:response_?schema|response_?mime_?type|controlled\s+generation|json\s+mode|structured\s+output)/i.test(
    String(msg)
  );
}

function isKeyRejectedError(statusCode, parsedBody) {
  if (statusCode === 401 || statusCode === 403) return true;
  if (statusCode !== 400) return false;
  const msg = String(parsedBody?.error?.message || "");
  const details = JSON.stringify(parsedBody?.error?.details || "");
  return /(?:API_KEY_INVALID|API key not valid|API key expired|PERMISSION_DENIED|invalid api key)/i.test(
    `${msg} ${details}`
  );
}

/**
 * Call Gemini generateContent API server-side with strict shared/byok isolation:
 * - shared mode reads ONLY server GEMINI_API_KEY and GEMINI_MODEL (ignores client key/model)
 * - byok mode uses ONLY opts.apiKey and validated opts.model (never falls back to shared key)
 */
export async function callGemini(prompt, schema, opts = {}) {
  const keyMode = opts.keyMode === "byok" ? "byok" : "shared";

  let apiKey = "";
  let model = DEFAULT_GEMINI_MODEL;

  if (keyMode === "byok") {
    apiKey = String(opts.apiKey || "").trim();
    if (!apiKey) {
      throw new GeminiError(
        "Your Gemini API key is missing for this BYOK session. Re-enter it in Profile -> AI Settings.",
        401,
        { invalidKey: true }
      );
    }
    const candidateModel = String(opts.model || DEFAULT_GEMINI_MODEL).trim();
    if (!BYOK_MODEL_RE.test(candidateModel)) {
      throw new GeminiError("Invalid Gemini model name.", 400);
    }
    model = candidateModel;
  } else {
    apiKey = String(getEnvVar("GEMINI_API_KEY") || "").trim();
    if (!apiKey) {
      throw new GeminiError("Server misconfiguration: GEMINI_API_KEY is not set.", 500);
    }
    const envModel = String(getEnvVar("GEMINI_MODEL") || "").trim();
    model = envModel && BYOK_MODEL_RE.test(envModel) ? envModel : DEFAULT_GEMINI_MODEL;
  }

  const url = `${GEMINI_ENDPOINT_BASE}/${encodeURIComponent(model)}:generateContent`;
  const maxRetries = typeof opts.maxRetries === "number" ? opts.maxRetries : 2;
  const timeoutMs = typeof opts.timeoutMs === "number" ? opts.timeoutMs : 22000;
  const deadlineMs = typeof opts.deadlineMs === "number" && opts.deadlineMs > 0 ? opts.deadlineMs : 0;
  const startedAt = Date.now();

  const buildPayload = ({ structured = true } = {}) => {
    const bodyPrompt = structured
      ? prompt
      : `${prompt}\n\nIMPORTANT: Return valid raw JSON only matching the requested structure (no markdown code fences).`;
    const p = {
      contents: [{ role: "user", parts: [{ text: bodyPrompt }] }],
      generationConfig: {
        temperature: typeof opts.temperature === "number" ? opts.temperature : 0.7,
        ...(structured
          ? {
              responseMimeType: "application/json",
              ...(schema ? { responseSchema: schema } : {}),
            }
          : {}),
      },
    };
    if (opts.systemInstruction) {
      p.systemInstruction = { parts: [{ text: opts.systemInstruction }] };
    }
    return p;
  };

  let useStructured = Boolean(schema || opts.forceJsonMime !== false);
  let didCompatDowngrade = false;
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const remainingMs = deadlineMs ? deadlineMs - (Date.now() - startedAt) : timeoutMs;
    if (attempt > 0 && deadlineMs && remainingMs <= 500) {
      break;
    }

    const effectiveTimeoutMs = deadlineMs ? Math.max(100, Math.min(timeoutMs, remainingMs)) : timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    try {
      let res;
      let rawBodyText = "";
      try {
        res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(buildPayload({ structured: useStructured })),
          signal: controller.signal,
        });
        rawBodyText = await res.text();
      } finally {
        clearTimeout(timer);
      }

      let parsedBody = null;
      if (rawBodyText) {
        try {
          parsedBody = JSON.parse(rawBodyText);
        } catch {
          parsedBody = null;
        }
      }

      if (res.status === 429 || res.status === 503) {
        const serverMsg = redactKeyFromText(parsedBody?.error?.message || "", apiKey);
        const parsedRetrySec = extractRetryAfterSec(res, parsedBody);
        const hardQuota =
          res.status === 429 &&
          (/\blimit:\s*0\b/i.test(serverMsg) || /RequestsPerDay|per_day/i.test(serverMsg));

        const rateMsg =
          keyMode === "byok"
            ? "Your key reached Google's rate limit. Wait a moment or choose another model."
            : hardQuota
            ? "Daily or project quota exhausted for the configured Gemini model. Please check Google AI Studio quota or try again later."
            : "The AI service is temporarily busy (rate limit reached). Please wait a moment and try again.";

        const retryErr = new GeminiError(
          res.status === 429 ? rateMsg : serverMsg || "The AI service is temporarily unavailable. Please try again shortly.",
          res.status,
          { retryAfterSec: parsedRetrySec, hardQuota }
        );

        if (hardQuota) {
          throw retryErr;
        }

        if (attempt < maxRetries && !(res.status === 429 && parsedRetrySec && parsedRetrySec > 4)) {
          const baseDelay =
            Number.isFinite(parsedRetrySec) && parsedRetrySec > 0
              ? Math.min(parsedRetrySec * 1000, 4000)
              : 800 * Math.pow(2, attempt);
          const jitter = Math.floor(Math.random() * 250);
          const delayMs = baseDelay + jitter;
          if (deadlineMs) {
            const remAfter = deadlineMs - (Date.now() - startedAt);
            if (remAfter <= delayMs + 1500) {
              throw retryErr;
            }
          }
          await sleep(delayMs);
          continue;
        }

        throw retryErr;
      }

      if (!res.ok) {
        const rawErrMsg = redactKeyFromText(parsedBody?.error?.message || "", apiKey);
        if (keyMode === "byok" && isKeyRejectedError(res.status, parsedBody)) {
          throw new GeminiError(
            "Your Gemini API key was rejected or blocked by Google. Check or update it in Profile -> AI Settings.",
            401,
            { invalidKey: true }
          );
        }

        if (keyMode === "byok" && !didCompatDowngrade && useStructured && isSchemaCompatibilityError(res.status, rawErrMsg)) {
          didCompatDowngrade = true;
          useStructured = false;
          attempt -= 1; // One free retry without structured schema
          continue;
        }

        if (keyMode === "byok" && (res.status === 400 || res.status === 404)) {
          throw new GeminiError(
            `Model "${model}" rejected this request. Please pick another model (such as gemini-3.5-flash-lite) in Profile -> AI Settings.`,
            res.status
          );
        }

        const msg = rawErrMsg || `AI generation failed (HTTP ${res.status}).`;
        throw new GeminiError(msg, res.status >= 400 && res.status < 500 ? res.status : 502);
      }

      const data = parsedBody || {};
      const parts = Array.isArray(data?.candidates?.[0]?.content?.parts)
        ? data.candidates[0].content.parts
        : [];
      const text = parts
        .filter((p) => !p?.thought)
        .map((p) => p?.text || "")
        .join("");

      if (!text) {
        throw new GeminiError("AI returned an empty response. Please try again.", 502);
      }

      const cleaned = stripMarkdownFences(text);
      try {
        return JSON.parse(cleaned);
      } catch {
        throw new GeminiError("AI returned malformed JSON. Please retry this batch.", 502);
      }
    } catch (err) {
      if (err instanceof GeminiError) {
        throw err;
      } else if (err?.name === "AbortError") {
        lastError = new GeminiError("AI request timed out. Please retry.", 504);
        if (deadlineMs && deadlineMs - (Date.now() - startedAt) < 2000) {
          break;
        }
      } else {
        lastError = new GeminiError(
          redactKeyFromText(err?.message || "Network error contacting AI service.", apiKey),
          502
        );
        if (attempt < maxRetries) {
          const delayMs = 700 * Math.pow(2, attempt);
          if (deadlineMs && deadlineMs - (Date.now() - startedAt) <= delayMs + 1500) {
            break;
          }
          await sleep(delayMs);
          continue;
        }
      }
    }
  }

  throw lastError || new GeminiError("AI generation failed after retries.", 502);
}

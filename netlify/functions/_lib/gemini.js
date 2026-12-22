const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_ENDPOINT_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

function getEnvVar(name) {
  try {
    const denoVal = globalThis.Deno?.env?.get?.(name);
    if (typeof denoVal === "string" && denoVal.length > 0) return denoVal;
  } catch {
    // ignore Deno permission/lookup issues
  }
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

export class GeminiError extends Error {
  constructor(message, statusCode = 500, { retryAfterSec = null, hardQuota = false } = {}) {
    super(message);
    this.name = "GeminiError";
    this.statusCode = statusCode;
    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      this.retryAfterSec = Math.ceil(retryAfterSec);
    }
    this.hardQuota = Boolean(hardQuota);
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

/**
 * Call Gemini generateContent API server-side with structured JSON output and 429 exponential backoff.
 * @param {string} prompt
 * @param {object} schema - Gemini responseSchema
 * @param {object} opts - { systemInstruction, temperature, model, maxRetries, timeoutMs, deadlineMs }
 */
export async function callGemini(prompt, schema, opts = {}) {
  const apiKey = String(opts.apiKey || getEnvVar("GEMINI_API_KEY") || "").trim();
  if (!apiKey) {
    throw new GeminiError("Server misconfiguration: GEMINI_API_KEY is not set.", 500);
  }

  const model = String(opts.model || getEnvVar("GEMINI_MODEL") || DEFAULT_GEMINI_MODEL).trim();
  const url = `${GEMINI_ENDPOINT_BASE}/${encodeURIComponent(model)}:generateContent`;
  const maxRetries = typeof opts.maxRetries === "number" ? opts.maxRetries : 2;
  const timeoutMs = typeof opts.timeoutMs === "number" ? opts.timeoutMs : 22000;
  const deadlineMs = typeof opts.deadlineMs === "number" && opts.deadlineMs > 0 ? opts.deadlineMs : 0;
  const startedAt = Date.now();

  const payload = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: typeof opts.temperature === "number" ? opts.temperature : 0.7,
      responseMimeType: "application/json",
      ...(schema ? { responseSchema: schema } : {}),
    },
  };

  if (opts.systemInstruction) {
    payload.systemInstruction = { parts: [{ text: opts.systemInstruction }] };
  }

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
          body: JSON.stringify(payload),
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
        const serverMsg = parsedBody?.error?.message || "";
        const parsedRetrySec = extractRetryAfterSec(res, parsedBody);
        const hardQuota =
          res.status === 429 &&
          (/\blimit:\s*0\b/i.test(serverMsg) || /RequestsPerDay|per_day/i.test(serverMsg));

        const retryErr = new GeminiError(
          res.status === 429
            ? hardQuota
              ? "Daily or project quota exhausted for the configured Gemini model. Please check Google AI Studio quota or try again later."
              : "The AI service is temporarily busy (rate limit reached). Please wait a moment and try again."
            : serverMsg || "The AI service is temporarily unavailable. Please try again shortly.",
          res.status,
          { retryAfterSec: parsedRetrySec, hardQuota }
        );

        if (hardQuota) {
          throw retryErr;
        }

        // Only wait-and-retry 429s inside this call when the asked wait fits briefly (<= 4s);
        // longer RPM cooldowns are returned cleanly with retryAfterSec so the client waits before a fresh call.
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
        const msg = parsedBody?.error?.message || `AI generation failed (HTTP ${res.status}).`;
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
        lastError = new GeminiError(err?.message || "Network error contacting AI service.", 502);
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

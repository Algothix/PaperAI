const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_ENDPOINT_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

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
  constructor(message, statusCode = 500) {
    super(message);
    this.name = "GeminiError";
    this.statusCode = statusCode;
  }
}

/**
 * Call Gemini generateContent API server-side with structured JSON output and 429 exponential backoff.
 * @param {string} prompt
 * @param {object} schema - Gemini responseSchema
 * @param {object} opts - { systemInstruction, temperature, model, maxRetries, timeoutMs, deadlineMs }
 */
export async function callGemini(prompt, schema, opts = {}) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    throw new GeminiError("Server misconfiguration: GEMINI_API_KEY is not set.", 500);
  }

  const model = (opts.model || process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim();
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

  if (opts.disableThinking !== false && /gemini-(?:2\.5|3)/i.test(model)) {
    payload.generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  if (opts.systemInstruction) {
    payload.systemInstruction = { parts: [{ text: opts.systemInstruction }] };
  }

  let lastError = null;
  let thinkingRetried = false;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const remainingMs = deadlineMs ? deadlineMs - (Date.now() - startedAt) : timeoutMs;
    if (attempt > 0 && deadlineMs && remainingMs <= 500) {
      break;
    }

    const effectiveTimeoutMs = deadlineMs ? Math.max(100, Math.min(timeoutMs, remainingMs)) : timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.status === 429 || res.status === 503) {
        let serverMsg = "";
        try {
          const errJson = await res.json();
          serverMsg = errJson?.error?.message || "";
        } catch {
          // ignore parse failure
        }

        const retryErr = new GeminiError(
          res.status === 429
            ? "The AI service is temporarily busy (rate limit reached). Please wait a moment and try again."
            : serverMsg || "The AI service is temporarily unavailable. Please try again shortly.",
          res.status
        );

        if (attempt < maxRetries) {
          const retryAfterSec = Number(res.headers.get("retry-after"));
          const baseDelay = Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 4000)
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
        let msg = `AI generation failed (HTTP ${res.status}).`;
        try {
          const errJson = await res.json();
          if (errJson?.error?.message) msg = errJson.error.message;
        } catch {
          // ignore parse failure
        }
        if (
          res.status === 400 &&
          !thinkingRetried &&
          payload.generationConfig.thinkingConfig &&
          /thinking/i.test(msg) &&
          (!deadlineMs || deadlineMs - (Date.now() - startedAt) > 1200)
        ) {
          thinkingRetried = true;
          delete payload.generationConfig.thinkingConfig;
          attempt -= 1;
          continue;
        }
        throw new GeminiError(msg, res.status >= 400 && res.status < 500 ? res.status : 502);
      }

      const data = await res.json();
      const text = (data?.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || "")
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
      clearTimeout(timer);
      if (err instanceof GeminiError) {
        lastError = err;
        if (err.statusCode !== 429 && err.statusCode !== 503) {
          throw err;
        }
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

import { DEFAULT_GEMINI_MODEL, BYOK_MODEL_RE } from "../../js/config.js";

const GEMINI_ENDPOINT_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const GROQ_CHAT_COMPLETIONS_URL = "https://api.groq.com/openai/v1/chat/completions";

// Default Groq chains used in shared mode (when GROQ_API_KEY is set).
// Generation calls (schema.properties.questions) route to GROQ_GEN_MODELS;
// lighter calls (verify-batch, classify-mistakes, chapter-summary) route to GROQ_LIGHT_MODELS.
const DEFAULT_GROQ_GEN_MODELS = [
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
];

const DEFAULT_GROQ_LIGHT_MODELS = [
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
];

// Fallback order used in shared mode when falling back to Gemini (or when GROQ_API_KEY is unset)
const DEFAULT_FALLBACK_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
];

const GROQ_MODEL_RE = /^[a-z0-9][a-z0-9._/-]{0,120}$/i;
const GROQ_REASONING_LEVELS = new Set(["low", "medium", "high"]);
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const GEMINI_FALLBACK_RESERVE_MS = 14000;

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

function parseJsonResponse(text) {
  const trimmed = stripMarkdownFences(text);
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to looser extraction
  }

  const fenced = String(text || "").match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // Fall through
    }
  }

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

function redactKeyFromText(text, secret) {
  let msg = String(text || "");
  if (Array.isArray(secret)) {
    for (const s of secret) {
      if (s) msg = msg.split(s).join("[REDACTED]");
    }
    return msg;
  }
  if (!secret) return msg;
  return msg.split(secret).join("[REDACTED]");
}

function resolveSharedGeminiModels() {
  const envModel = String(getEnvVar("GEMINI_MODEL") || "").trim();
  const primary = envModel && BYOK_MODEL_RE.test(envModel) ? envModel : DEFAULT_GEMINI_MODEL;

  const rawFallbacks = String(getEnvVar("GEMINI_FALLBACK_MODELS") || "").trim();
  const candidateFallbacks = rawFallbacks
    ? rawFallbacks.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_FALLBACK_MODELS;

  const seen = new Set([primary]);
  const models = [primary];

  for (const m of candidateFallbacks) {
    if (!seen.has(m) && BYOK_MODEL_RE.test(m)) {
      seen.add(m);
      models.push(m);
    }
  }
  return models;
}

function isGenerationCall(schema, opts = {}) {
  if (opts.task === "generate" || opts.task === "gen") return true;
  if (opts.task === "light" || opts.task === "verify") return false;
  return Boolean(schema && typeof schema === "object" && schema.properties?.questions);
}

function resolveGroqModels(schema, opts = {}) {
  if (Array.isArray(opts.models) && opts.models.length > 0) {
    const valid = opts.models.map((m) => String(m || "").trim()).filter((m) => GROQ_MODEL_RE.test(m));
    if (valid.length > 0) return [...new Set(valid)];
  }

  const isGen = isGenerationCall(schema, opts);
  const envRaw = isGen
    ? getEnvVar("GROQ_GEN_MODELS") || getEnvVar("GROQ_MODEL")
    : getEnvVar("GROQ_LIGHT_MODELS") || getEnvVar("GROQ_FALLBACK_MODELS");
  const defaults = isGen ? DEFAULT_GROQ_GEN_MODELS : DEFAULT_GROQ_LIGHT_MODELS;

  const candidates = String(envRaw || "").trim()
    ? String(envRaw).split(",").map((s) => s.trim()).filter(Boolean)
    : defaults;

  const seen = new Set();
  const models = [];
  for (const m of candidates) {
    if (!seen.has(m) && GROQ_MODEL_RE.test(m)) {
      seen.add(m);
      models.push(m);
    }
  }
  return models.length > 0 ? models : defaults.slice();
}

function resolveGroqReasoningEffort() {
  const raw = String(getEnvVar("GROQ_REASONING_EFFORT") || "low").trim().toLowerCase();
  return GROQ_REASONING_LEVELS.has(raw) ? raw : "low";
}

function resolveSharedProviderOrder(hasGroqKey, hasGeminiKey) {
  // Default: Groq first (qwen/qwen3.8-27b / gpt-oss) -> Gemini failover
  const raw = String(getEnvVar("AI_PROVIDER_ORDER") || "groq,gemini").trim().toLowerCase();
  const requested = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const order = [];
  const seen = new Set();

  for (const p of requested) {
    if (seen.has(p)) continue;
    if (p === "groq" && hasGroqKey) {
      seen.add(p);
      order.push("groq");
    } else if (p === "gemini" && hasGeminiKey) {
      seen.add(p);
      order.push("gemini");
    }
  }
  if (hasGroqKey && !seen.has("groq")) order.push("groq");
  if (hasGeminiKey && !seen.has("gemini")) order.push("gemini");
  return order;
}

function isGptOssModel(model) {
  return /^openai\/gpt-oss-/i.test(String(model || ""));
}

function isQwen3Model(model) {
  return /^qwen\/qwen3/i.test(String(model || ""));
}

/**
 * Convert legacy uppercase Gemini schemas (type: "OBJECT" | "ARRAY" | "STRING" | ...)
 * into lowercase standard JSON Schema expected by Groq structured outputs.
 */
function convertSchemaToJsonSchema(node) {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(convertSchemaToJsonSchema);

  const out = {};
  const isNullable = Boolean(node.nullable);

  for (const [k, v] of Object.entries(node)) {
    if (k === "nullable") continue;
    if (k === "type" && typeof v === "string") {
      const lower = v.toLowerCase();
      out.type = isNullable ? [lower, "null"] : lower;
    } else if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = convertSchemaToJsonSchema(pv);
      }
      out.properties = props;
    } else if (k === "items") {
      out.items = convertSchemaToJsonSchema(v);
    } else if (k === "enum" && Array.isArray(v)) {
      out.enum = v.slice();
    } else if (k === "required" && Array.isArray(v)) {
      out.required = v.slice();
    } else {
      out[k] = v;
    }
  }

  return out;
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

function isGroqSchemaError(statusCode, msg = "") {
  if (statusCode !== 400) return false;
  return /(?:json_schema|response_format|schema|json_validate_failed|failed to generate json|failed to validate json|did not match|does not match the expected schema|structured output)/i.test(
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

function emitTelemetry(opts, payload) {
  if (typeof opts?.onCallTelemetry !== "function") return;
  try {
    opts.onCallTelemetry(payload);
  } catch {
    // Telemetry must never break AI calls
  }
}

function isHighDemandOrRateError(statusCode, serverMsg = "") {
  if (statusCode === 429 || statusCode === 503) return true;
  return /high demand|overloaded|temporarily unavailable|try again later|rate limit/i.test(String(serverMsg));
}

async function runGroqProvider({
  prompt,
  schema,
  opts,
  apiKey,
  models,
  timeoutMs,
  startedAt,
  phaseDeadlineMs,
  hasNextProvider,
  secretsToRedact,
}) {
  const jsonSchema = schema ? convertSchemaToJsonSchema(schema) : null;
  const reasoningEffort = resolveGroqReasoningEffort();
  const baseTemp = typeof opts.temperature === "number" ? opts.temperature : 0.6;

  const buildPayload = (model, { useJsonSchema = Boolean(jsonSchema) } = {}) => {
    const messages = [];
    const sysParts = [];
    if (opts.systemInstruction) {
      sysParts.push(String(opts.systemInstruction));
    }
    if (!useJsonSchema) {
      sysParts.push(
        jsonSchema
          ? `IMPORTANT: Return valid raw JSON only matching this JSON Schema (no markdown fences):\n${JSON.stringify(jsonSchema)}`
          : "IMPORTANT: Return valid raw JSON only (no markdown fences)."
      );
    } else if (!/json/i.test(`${opts.systemInstruction || ""} ${prompt || ""}`)) {
      sysParts.push("Return valid JSON only.");
    }

    if (sysParts.length > 0) {
      messages.push({ role: "system", content: sysParts.join("\n\n") });
    }
    messages.push({ role: "user", content: String(prompt || "") });

    const payload = {
      model,
      messages,
      temperature: baseTemp,
      response_format:
        useJsonSchema && jsonSchema
          ? {
              type: "json_schema",
              json_schema: {
                name: "paper_ai_response",
                strict: false,
                schema: jsonSchema,
              },
            }
          : { type: "json_object" },
    };

    // Never send include_reasoning and reasoning_format together (mutually exclusive on Groq)
    if (isGptOssModel(model)) {
      payload.reasoning_effort = reasoningEffort;
      payload.include_reasoning = false;
    } else if (isQwen3Model(model)) {
      payload.reasoning_effort = reasoningEffort;
      payload.reasoning_format = "hidden";
    }

    if (typeof opts.maxOutputTokens === "number" && opts.maxOutputTokens > 0) {
      payload.max_completion_tokens = Math.floor(opts.maxOutputTokens);
    }

    return payload;
  };

  let lastError = null;
  let allHardQuota = true;

  for (let modelIdx = 0; modelIdx < models.length; modelIdx++) {
    const model = models[modelIdx];
    const hasNextModel = modelIdx < models.length - 1;

    if (phaseDeadlineMs && (modelIdx > 0 || hasNextProvider) && phaseDeadlineMs - (Date.now() - startedAt) < 2500) {
      break;
    }

    let useJsonSchema = Boolean(jsonSchema);
    let didDowngradeToJsonObject = false;

    for (let attempt = 0; attempt <= 1; attempt++) {
      const remNow = phaseDeadlineMs ? phaseDeadlineMs - (Date.now() - startedAt) : timeoutMs;
      if (phaseDeadlineMs && remNow <= 1500) {
        break;
      }

      const effectiveTimeoutMs = phaseDeadlineMs ? Math.max(100, Math.min(timeoutMs, remNow)) : timeoutMs;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

      let res;
      let rawBodyText = "";
      const callStartedAt = Date.now();
      try {
        res = await fetch(GROQ_CHAT_COMPLETIONS_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(buildPayload(model, { useJsonSchema })),
          signal: controller.signal,
        });
        rawBodyText = await res.text();
      } catch (netErr) {
        allHardQuota = false;
        const isAbort = netErr?.name === "AbortError";
        lastError = isAbort
          ? new GeminiError("AI request timed out. Please retry.", 504)
          : new GeminiError(
              redactKeyFromText(netErr?.message || "Network error contacting AI service.", secretsToRedact),
              502
            );
        if (hasNextModel || hasNextProvider) {
          emitTelemetry(opts, {
            provider: "groq",
            model,
            ok: false,
            statusCode: isAbort ? 504 : 502,
            latencyMs: Date.now() - callStartedAt,
            task: opts.task || (isGenerationCall(schema, opts) ? "generate" : "light"),
            errorMessage: isAbort ? "Request timed out" : "Network error",
          });
          console.warn(`[groq] ${model} ${isAbort ? "timed out" : "network error"}; failing over.`);
          break;
        }
        emitTelemetry(opts, {
          provider: "groq",
          model,
          ok: false,
          statusCode: isAbort ? 504 : 502,
          latencyMs: Date.now() - callStartedAt,
          task: opts.task || (isGenerationCall(schema, opts) ? "generate" : "light"),
          errorMessage: isAbort ? "Request timed out" : "Network error",
        });
        return { ok: false, error: lastError, allHardQuota };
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

      const serverMsg = redactKeyFromText(parsedBody?.error?.message || "", secretsToRedact);

      if (!res.ok) {
        emitTelemetry(opts, {
          provider: "groq",
          model,
          ok: false,
          statusCode: res.status,
          latencyMs: Date.now() - callStartedAt,
          task: opts.task || (isGenerationCall(schema, opts) ? "generate" : "light"),
          errorMessage: serverMsg || `HTTP ${res.status}`,
        });
        if (res.status === 401 || res.status === 403) {
          console.warn(`[groq] ${model} rejected GROQ_API_KEY (HTTP ${res.status}); skipping Groq.`);
          return {
            ok: false,
            authError: true,
            allHardQuota: false,
            error: new GeminiError(serverMsg || "Server GROQ_API_KEY was rejected or unauthorized.", res.status),
          };
        }

        // Schema mismatch or unsupported field -> retry once with json_object mode
        if (!didDowngradeToJsonObject && useJsonSchema && isGroqSchemaError(res.status, serverMsg)) {
          didDowngradeToJsonObject = true;
          useJsonSchema = false;
          attempt -= 1;
          console.warn(`[groq] ${model} schema rejected; retrying in json_object mode.`);
          continue;
        }

        if (TRANSIENT_STATUS.has(res.status) || isHighDemandOrRateError(res.status, serverMsg) || res.status === 413) {
          const parsedRetrySec = extractRetryAfterSec(res, parsedBody);
          const hardQuota =
            res.status === 429 &&
            /per day|TPD|RPD|tokens per day|requests per day/i.test(serverMsg);

          if (!hardQuota) {
            allHardQuota = false;
          }

          lastError = new GeminiError(
            hardQuota
              ? "Daily quota exhausted for the configured AI model. Please try again later."
              : res.status === 429
              ? "The AI service is temporarily busy (rate limit reached). Please wait a moment and try again."
              : res.status === 413
              ? "Prompt exceeded the AI token-per-minute limit. Try a smaller batch size."
              : "The AI service is currently experiencing high demand. Please try again shortly.",
            res.status === 413 ? 429 : res.status,
            { retryAfterSec: parsedRetrySec, hardQuota }
          );

          if (hardQuota || res.status === 413) {
            if (hasNextModel) {
              console.warn(`[groq] ${model} HTTP ${res.status} (${hardQuota ? "daily quota" : "token limit"}); failing over.`);
              break;
            }
            return { ok: false, error: lastError, allHardQuota };
          }

          if (attempt === 0 && !(res.status === 429 && parsedRetrySec && parsedRetrySec > 3)) {
            const delayMs = 600 + Math.floor(Math.random() * 250);
            if (!phaseDeadlineMs || phaseDeadlineMs - (Date.now() - startedAt) > delayMs + 2500) {
              await sleep(delayMs);
              continue;
            }
          }

          if (hasNextModel) {
            console.warn(`[groq] ${model} HTTP ${res.status}; failing over.`);
            break;
          }
          return { ok: false, error: lastError, allHardQuota };
        }

        if (res.status === 404 && hasNextModel) {
          if (!lastError) {
            lastError = new GeminiError(serverMsg || `Model "${model}" unavailable.`, 404);
          }
          console.warn(`[groq] ${model} returned 404; failing over.`);
          break;
        }

        allHardQuota = false;
        lastError = new GeminiError(
          serverMsg || `AI generation failed (HTTP ${res.status}).`,
          res.status >= 400 && res.status < 500 ? res.status : 502
        );
        if (hasNextModel) {
          console.warn(`[groq] ${model} HTTP ${res.status}; failing over.`);
          break;
        }
        return { ok: false, error: lastError, allHardQuota };
      }

      const choice = parsedBody?.choices?.[0];
      const finishReason = String(choice?.finish_reason || "");
      const rawContent = choice?.message?.content;
      const text = Array.isArray(rawContent)
        ? rawContent.map((c) => (typeof c === "string" ? c : c?.text || "")).join("")
        : String(rawContent || "");

      if (!text.trim()) {
        allHardQuota = false;
        lastError = new GeminiError(
          finishReason === "length"
            ? "AI response was cut off (length limit). Try a smaller batch size."
            : "AI returned an empty response. Please try again.",
          502
        );
        if (hasNextModel) {
          console.warn(`[groq] ${model} returned empty content (${finishReason || "none"}); failing over.`);
          break;
        }
        return { ok: false, error: lastError, allHardQuota };
      }

      const parsedJson = parseJsonResponse(text);
      if (parsedJson === null) {
        allHardQuota = false;
        lastError = new GeminiError("AI returned malformed JSON. Please retry this batch.", 502);
        if (!didDowngradeToJsonObject && useJsonSchema) {
          didDowngradeToJsonObject = true;
          useJsonSchema = false;
          attempt -= 1;
          console.warn(`[groq] ${model} returned malformed JSON; retrying in json_object mode.`);
          continue;
        }
        if (hasNextModel) {
          console.warn(`[groq] ${model} returned malformed JSON; failing over.`);
          break;
        }
        return { ok: false, error: lastError, allHardQuota };
      }

      if (typeof opts.onModelUsed === "function") {
        opts.onModelUsed(model, attempt, "groq");
      }
      const gUsage = parsedBody?.usage || {};
      emitTelemetry(opts, {
        provider: "groq",
        model,
        ok: true,
        statusCode: res.status,
        latencyMs: Date.now() - callStartedAt,
        promptTokens: Number.isFinite(Number(gUsage.prompt_tokens)) ? Number(gUsage.prompt_tokens) : null,
        completionTokens: Number.isFinite(Number(gUsage.completion_tokens)) ? Number(gUsage.completion_tokens) : null,
        task: opts.task || (isGenerationCall(schema, opts) ? "generate" : "light"),
      });
      console.info(`[groq] Succeeded via ${model} (attempt ${attempt + 1}).`);
      return { ok: true, data: parsedJson };
    }
  }

  return {
    ok: false,
    error: lastError || new GeminiError("AI generation failed after retries.", 502),
    allHardQuota,
  };
}

async function runGeminiProvider({
  prompt,
  schema,
  opts,
  keyMode,
  apiKey,
  models,
  maxRetries,
  timeoutMs,
  startedAt,
  phaseDeadlineMs,
  hasNextProvider,
  secretsToRedact,
}) {
  const buildPayload = (model, { structured = true } = {}) => {
    const bodyPrompt = structured
      ? prompt
      : `${prompt}\n\nIMPORTANT: Return valid raw JSON only matching the requested structure (no markdown code fences).`;

    const generationConfig = {
      ...(structured
        ? {
            responseMimeType: "application/json",
            ...(schema ? { responseSchema: schema } : {}),
          }
        : {}),
    };

    // Omit deprecated temperature on Gemini 3.5 Flash-Lite / 3.6–3.8 Flash models
    if (!/^gemini-(?:3\.5-flash-lite|3\.6-flash|3\.7-flash|3\.8-flash)/i.test(model)) {
      generationConfig.temperature = typeof opts.temperature === "number" ? opts.temperature : 0.7;
    }

    const p = {
      contents: [{ role: "user", parts: [{ text: bodyPrompt }] }],
      generationConfig,
    };
    if (opts.systemInstruction) {
      p.systemInstruction = { parts: [{ text: opts.systemInstruction }] };
    }
    return p;
  };

  let lastError = null;
  let allHardQuota = true;

  for (let modelIdx = 0; modelIdx < models.length; modelIdx++) {
    const model = models[modelIdx];
    const hasNextModel = keyMode === "shared" && modelIdx < models.length - 1;
    const url = `${GEMINI_ENDPOINT_BASE}/${encodeURIComponent(model)}:generateContent`;

    if (phaseDeadlineMs && (modelIdx > 0 || hasNextProvider) && phaseDeadlineMs - (Date.now() - startedAt) < 2500) {
      break;
    }

    let useStructured = Boolean(schema || opts.forceJsonMime !== false);
    let didCompatDowngrade = false;
    const retriesForModel = modelIdx === 0 ? maxRetries : Math.min(maxRetries, 1);

    for (let attempt = 0; attempt <= retriesForModel; attempt++) {
      const remainingMs = phaseDeadlineMs ? phaseDeadlineMs - (Date.now() - startedAt) : timeoutMs;
      if (attempt > 0 && phaseDeadlineMs && remainingMs <= 1500) {
        break;
      }

      const effectiveTimeoutMs = phaseDeadlineMs ? Math.max(100, Math.min(timeoutMs, remainingMs)) : timeoutMs;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

      let res;
      let rawBodyText = "";
      const callStartedAt = Date.now();
      try {
        res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(buildPayload(model, { structured: useStructured })),
          signal: controller.signal,
        });
        rawBodyText = await res.text();
      } catch (netErr) {
        allHardQuota = false;
        const isAbort = netErr?.name === "AbortError";
        lastError = isAbort
          ? new GeminiError("AI request timed out. Please retry.", 504)
          : new GeminiError(
              redactKeyFromText(netErr?.message || "Network error contacting AI service.", secretsToRedact),
              502
            );

        if (isAbort && (hasNextModel || hasNextProvider)) {
          emitTelemetry(opts, {
            provider: "gemini",
            model,
            ok: false,
            statusCode: 504,
            latencyMs: Date.now() - callStartedAt,
            task: opts.task || (isGenerationCall(schema, opts) ? "generate" : "light"),
            errorMessage: "Request timed out",
          });
          console.warn(`[gemini] ${model} timed out after ${effectiveTimeoutMs}ms; failing over.`);
          break;
        }
        if (attempt < retriesForModel) {
          const delayMs = 600 * Math.pow(2, attempt) + Math.floor(Math.random() * 200);
          if (phaseDeadlineMs && phaseDeadlineMs - (Date.now() - startedAt) <= delayMs + 2000) {
            if (hasNextModel || hasNextProvider) {
              console.warn(`[gemini] ${model} network error near deadline; failing over.`);
              break;
            }
            return { ok: false, error: lastError, allHardQuota };
          }
          await sleep(delayMs);
          continue;
        }
        if (hasNextModel) {
          console.warn(`[gemini] ${model} network error; failing over.`);
          break;
        }
        return { ok: false, error: lastError, allHardQuota };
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

      const serverMsg = redactKeyFromText(parsedBody?.error?.message || "", secretsToRedact);

      if (!res.ok && (TRANSIENT_STATUS.has(res.status) || isHighDemandOrRateError(res.status, serverMsg))) {
        emitTelemetry(opts, {
          provider: "gemini",
          model,
          ok: false,
          statusCode: res.status,
          latencyMs: Date.now() - callStartedAt,
          task: opts.task || (isGenerationCall(schema, opts) ? "generate" : "light"),
          errorMessage: serverMsg || `HTTP ${res.status}`,
        });
        const parsedRetrySec = extractRetryAfterSec(res, parsedBody);
        const hardQuota =
          res.status === 429 &&
          (/\blimit:\s*0\b/i.test(serverMsg) || /RequestsPerDay|per_day/i.test(serverMsg));

        if (!hardQuota) {
          allHardQuota = false;
        }

        const msg =
          keyMode === "byok" && res.status === 429
            ? "Your key reached Google's rate limit. Wait a moment or choose another model."
            : hardQuota
            ? "Daily or project quota exhausted for the configured Gemini model. Please check Google AI Studio quota or try again later."
            : res.status === 429
            ? "The AI service is temporarily busy (rate limit reached). Please wait a moment and try again."
            : "The AI service is currently experiencing high demand. Please try again shortly.";

        lastError = new GeminiError(msg, res.status, { retryAfterSec: parsedRetrySec, hardQuota });

        if (hardQuota) {
          if (hasNextModel) {
            console.warn(`[gemini] ${model} hit hard quota; failing over.`);
            break;
          }
          return { ok: false, error: lastError, allHardQuota };
        }

        const skipWaitForLongRetry = res.status === 429 && parsedRetrySec && parsedRetrySec > 4;
        if (attempt < retriesForModel && !skipWaitForLongRetry) {
          const baseDelay =
            Number.isFinite(parsedRetrySec) && parsedRetrySec > 0
              ? Math.min(parsedRetrySec * 1000, hasNextModel || hasNextProvider ? 1500 : 4000)
              : (hasNextModel || hasNextProvider ? 550 : 800) * Math.pow(2, attempt);
          const delayMs = baseDelay + Math.floor(Math.random() * 250);
          if (phaseDeadlineMs && phaseDeadlineMs - (Date.now() - startedAt) <= delayMs + 2000) {
            if (hasNextModel || hasNextProvider) {
              console.warn(`[gemini] ${model} HTTP ${res.status} near deadline; failing over.`);
              break;
            }
            return { ok: false, error: lastError, allHardQuota };
          }
          await sleep(delayMs);
          continue;
        }

        if (hasNextModel) {
          console.warn(`[gemini] ${model} HTTP ${res.status}; failing over.`);
          break;
        }
        return { ok: false, error: lastError, allHardQuota };
      }

      if (!res.ok) {
        emitTelemetry(opts, {
          provider: "gemini",
          model,
          ok: false,
          statusCode: res.status,
          latencyMs: Date.now() - callStartedAt,
          task: opts.task || (isGenerationCall(schema, opts) ? "generate" : "light"),
          errorMessage: serverMsg || `HTTP ${res.status}`,
        });
        if (isKeyRejectedError(res.status, parsedBody)) {
          if (keyMode === "byok") {
            return {
              ok: false,
              allHardQuota: false,
              error: new GeminiError(
                "Your Gemini API key was rejected or blocked by Google. Check or update it in Profile -> AI Settings.",
                401,
                { invalidKey: true }
              ),
            };
          }
          return {
            ok: false,
            authError: true,
            allHardQuota: false,
            error: new GeminiError(
              serverMsg || "Server Gemini API key was rejected or blocked.",
              res.status >= 400 && res.status < 500 ? res.status : 502
            ),
          };
        }

        if (!didCompatDowngrade && useStructured && isSchemaCompatibilityError(res.status, serverMsg)) {
          didCompatDowngrade = true;
          useStructured = false;
          attempt -= 1;
          continue;
        }

        if (keyMode === "shared" && res.status === 404) {
          if (hasNextModel) {
            if (!lastError) {
              lastError = new GeminiError(serverMsg || `Model "${model}" unavailable.`, 404);
            }
            console.warn(`[gemini] ${model} returned 404; failing over.`);
            break;
          }
          return {
            ok: false,
            allHardQuota: false,
            error: lastError || new GeminiError(serverMsg || `Model "${model}" unavailable.`, 404),
          };
        }

        if (keyMode === "byok" && (res.status === 400 || res.status === 404)) {
          return {
            ok: false,
            allHardQuota: false,
            error: new GeminiError(
              `Model "${model}" rejected this request. Please pick another model (such as gemini-3.5-flash-lite) in Profile -> AI Settings.`,
              res.status
            ),
          };
        }

        const msg = serverMsg || `AI generation failed (HTTP ${res.status}).`;
        return {
          ok: false,
          allHardQuota: false,
          error: new GeminiError(msg, res.status >= 400 && res.status < 500 ? res.status : 502),
        };
      }

      const data = parsedBody || {};
      const candidate = data?.candidates?.[0];
      const finishReason = String(candidate?.finishReason || "");
      const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
      const text = parts
        .filter((p) => !p?.thought)
        .map((p) => p?.text || "")
        .join("");

      if (!text) {
        allHardQuota = false;
        const emptyMsg =
          finishReason === "MAX_TOKENS"
            ? "AI response was cut off (MAX_TOKENS). Try a smaller batch size."
            : "AI returned an empty response. Please try again.";
        lastError = new GeminiError(emptyMsg, 502);

        if (hasNextModel) {
          console.warn(`[gemini] ${model} returned empty text (${finishReason || "none"}); failing over.`);
          break;
        }
        return { ok: false, error: lastError, allHardQuota };
      }

      const parsedJson = parseJsonResponse(text);
      if (parsedJson === null) {
        allHardQuota = false;
        lastError = new GeminiError("AI returned malformed JSON. Please retry this batch.", 502);
        if (attempt < retriesForModel && !hasNextModel) {
          if (phaseDeadlineMs && phaseDeadlineMs - (Date.now() - startedAt) <= 2000) {
            return { ok: false, error: lastError, allHardQuota };
          }
          await sleep(400);
          continue;
        }
        if (hasNextModel) {
          console.warn(`[gemini] ${model} returned malformed JSON; failing over.`);
          break;
        }
        return { ok: false, error: lastError, allHardQuota };
      }

      if (typeof opts.onModelUsed === "function") {
        opts.onModelUsed(model, attempt, "gemini");
      }
      const gmUsage = parsedBody?.usageMetadata || {};
      emitTelemetry(opts, {
        provider: "gemini",
        model,
        ok: true,
        statusCode: res.status,
        latencyMs: Date.now() - callStartedAt,
        promptTokens: Number.isFinite(Number(gmUsage.promptTokenCount)) ? Number(gmUsage.promptTokenCount) : null,
        completionTokens: Number.isFinite(Number(gmUsage.candidatesTokenCount)) ? Number(gmUsage.candidatesTokenCount) : null,
        task: opts.task || (isGenerationCall(schema, opts) ? "generate" : "light"),
      });
      if (modelIdx > 0) {
        console.info(`[gemini] Succeeded via fallback model ${model} (attempt ${attempt + 1}).`);
      }
      return { ok: true, data: parsedJson };
    }
  }

  return {
    ok: false,
    error: lastError || new GeminiError("AI generation failed after retries.", 502),
    allHardQuota,
  };
}

/**
 * Hybrid server-side AI adapter keeping existing exports (callGemini, GeminiError):
 * - byok mode: uses ONLY opts.apiKey + validated opts.model on Gemini (never touches shared keys or Groq)
 * - shared mode: uses Groq first (qwen/qwen3.8-27b -> gpt-oss-120b -> gpt-oss-20b for generation,
 *   gpt-oss-20b -> gpt-oss-120b for light calls) and fails over to Gemini (3.5-flash-lite -> 3.1-flash-lite -> 3.6 -> 3.8).
 */
export async function callGemini(prompt, schema, opts = {}) {
  const keyMode = opts.keyMode === "byok" ? "byok" : "shared";
  const maxRetries = typeof opts.maxRetries === "number" ? opts.maxRetries : 1;
  const timeoutMs = typeof opts.timeoutMs === "number" ? opts.timeoutMs : 18000;
  const deadlineMs = typeof opts.deadlineMs === "number" && opts.deadlineMs > 0 ? opts.deadlineMs : 0;
  const startedAt = Date.now();

  if (keyMode === "byok") {
    const apiKey = String(opts.apiKey || "").trim();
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

    const result = await runGeminiProvider({
      prompt,
      schema,
      opts,
      keyMode: "byok",
      apiKey,
      models: [candidateModel],
      maxRetries,
      timeoutMs,
      startedAt,
      phaseDeadlineMs: deadlineMs,
      hasNextProvider: false,
      secretsToRedact: [apiKey],
    });

    if (result.ok) return result.data;
    throw result.error;
  }

  // shared mode: Groq (primary) -> Gemini (failover), configurable via AI_PROVIDER_ORDER
  const groqApiKey = String(getEnvVar("GROQ_API_KEY") || "").trim();
  const geminiApiKey = String(getEnvVar("GEMINI_API_KEY") || "").trim();
  const providerOrder = resolveSharedProviderOrder(Boolean(groqApiKey), Boolean(geminiApiKey));

  if (providerOrder.length === 0) {
    throw new GeminiError("Server misconfiguration: GROQ_API_KEY or GEMINI_API_KEY is not set.", 500);
  }

  const secretsToRedact = [groqApiKey, geminiApiKey].filter(Boolean);
  const reserveMs =
    providerOrder.length > 1 && deadlineMs > 0
      ? Math.min(GEMINI_FALLBACK_RESERVE_MS, Math.floor(deadlineMs * 0.35))
      : 0;

  let lastRealError = null;
  let allHardQuota = true;

  for (let pIdx = 0; pIdx < providerOrder.length; pIdx++) {
    const provider = providerOrder[pIdx];
    const hasNextProvider = pIdx < providerOrder.length - 1;
    const phaseDeadlineMs = deadlineMs > 0 ? (hasNextProvider ? deadlineMs - reserveMs : deadlineMs) : 0;

    let res;
    if (provider === "groq") {
      res = await runGroqProvider({
        prompt,
        schema,
        opts,
        apiKey: groqApiKey,
        models: resolveGroqModels(schema, opts),
        timeoutMs,
        startedAt,
        phaseDeadlineMs,
        hasNextProvider,
        secretsToRedact,
      });
    } else {
      res = await runGeminiProvider({
        prompt,
        schema,
        opts,
        keyMode: "shared",
        apiKey: geminiApiKey,
        models: resolveSharedGeminiModels(),
        maxRetries,
        timeoutMs,
        startedAt,
        phaseDeadlineMs,
        hasNextProvider,
        secretsToRedact,
      });
    }

    if (res.ok) return res.data;

    if (!res.allHardQuota) {
      allHardQuota = false;
    }
    if (!(res.authError && lastRealError)) {
      lastRealError = res.error;
    }
    if (hasNextProvider) {
      console.warn(`[ai-failover] Provider "${provider}" failed; trying "${providerOrder[pIdx + 1]}".`);
    }
  }

  if (lastRealError) {
    if (allHardQuota && lastRealError.statusCode === 429 && !lastRealError.hardQuota) {
      throw new GeminiError(lastRealError.message, 429, {
        retryAfterSec: lastRealError.retryAfterSec,
        hardQuota: true,
      });
    }
    throw lastRealError;
  }

  throw new GeminiError("AI generation failed after retries.", 502);
}

/**
 * OpenAI-compatible Groq client for the Paper AI Pi engine.
 * - Strict JSON schema output (strict: true, additionalProperties: false)
 * - Constant system prompt prefix per exam for provider prompt caching
 * - Chunked question generation (max 5-6 questions per call) + partial-batch invocation cap
 * - Per-request AbortController wall-clock budget (42000ms default inside Vercel 60s)
 * - Exponential backoff + automatic failover:
 *   openai/gpt-oss-120b -> openai/gpt-oss-20b -> qwen/qwen3.8-27b
 * - reasoning_effort sent ONLY on gpt-oss models and stripped automatically on failover
 * - Mandatory PII sanitization via sanitizeForLlm() + assertNoPii() on every outbound call
 */

import * as privacy from "./privacy.js";
import { normalizeQuestionDoc } from "./schemas.js";
import { normalizeExamId } from "../shared/syllabus.js";

const { sanitizeForLlm, assertNoPii } = privacy;

export const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";

export const DEFAULT_PRIMARY_MODEL = "openai/gpt-oss-120b";
export const DEFAULT_FAST_MODEL = "openai/gpt-oss-20b";
export const DEFAULT_VERIFIER_MODEL = "qwen/qwen3.8-27b";
export const MAX_QUESTIONS_PER_CHUNK = 5;
export const DEFAULT_BUDGET_MS = 42000;
export const DEFAULT_CALL_TIMEOUT_MS = 15000;
export const DEFAULT_MAX_AI_PER_INVOCATION = 18;

const EXAM_CONTEXT_LINES = Object.freeze({
  jee_main: "Target exam: JEE Main (NTA) — Physics, Chemistry, Mathematics; MCQ_SINGLE (+4/-1) and NUMERICAL (+4/-1).",
  jee_advanced: "Target exam: JEE Advanced (IIT) — Physics, Chemistry, Mathematics; deep multi-concept problems, MCQ_SINGLE, MCQ_MULTIPLE, and NUMERICAL.",
  neet_ug: "Target exam: NEET UG (NTA) — NCERT-aligned Physics, Chemistry, Botany, Zoology; MCQ_SINGLE (+4/-1).",
  mht_cet: "Target exam: MHT-CET (Maharashtra State CET) — Physics, Chemistry, Mathematics/Biology; MCQ_SINGLE (no negative marking).",
});

const CONSTANT_SYSTEM_PREFIX_BASE = [
  "You are Paper AI Pi, an expert Indian competitive exam (JEE Main, JEE Advanced, NEET UG, MHT-CET) question engine.",
  "Follow NCERT and official exam syllabi strictly. Output valid LaTeX enclosed in balanced $...$ delimiters.",
  "Always return ONLY valid JSON conforming strictly to the supplied JSON Schema. Never include markdown fences or commentary.",
].join("\n");

export function getSystemPrefixForExam(examId = "") {
  const canonical = normalizeExamId(examId) || "";
  const examLine = EXAM_CONTEXT_LINES[canonical];
  return examLine ? `${CONSTANT_SYSTEM_PREFIX_BASE}\n${examLine}` : CONSTANT_SYSTEM_PREFIX_BASE;
}

export function supportsReasoningEffort(model) {
  return String(model || "").trim().toLowerCase().includes("gpt-oss");
}

export const GENERATED_QUESTIONS_SCHEMA = {
  name: "paper_ai_questions_batch",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["questions"],
    properties: {
      questions: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: [
            "stem",
            "questionType",
            "options",
            "answer",
            "numericTolerance",
            "solution",
            "hint",
            "difficulty",
            "conceptIds",
            "estimatedTimeSec",
          ],
          properties: {
            stem: { type: "string" },
            questionType: { type: "string", enum: ["MCQ_SINGLE", "MCQ_MULTIPLE", "NUMERICAL"] },
            options: { type: "array", items: { type: "string" } },
            answer: { type: "string" },
            numericTolerance: { type: "number" },
            solution: { type: "string" },
            hint: { type: "string" },
            difficulty: { type: "string", enum: ["easy", "medium", "hard"] },
            conceptIds: { type: "array", items: { type: "string" } },
            estimatedTimeSec: { type: "number" },
          },
        },
      },
    },
  },
};

export const INTERPRET_REQUEST_SCHEMA = {
  name: "paper_ai_interpret_request",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: [
      "examId",
      "subjectIds",
      "chapterIds",
      "questionTypes",
      "difficulty",
      "count",
      "mode",
      "needsClarification",
      "clarificationPrompt",
      "recommendation",
    ],
    properties: {
      examId: { type: "string" },
      subjectIds: { type: "array", items: { type: "string" } },
      chapterIds: { type: "array", items: { type: "string" } },
      questionTypes: {
        type: "array",
        items: { type: "string", enum: ["MCQ_SINGLE", "MCQ_MULTIPLE", "NUMERICAL"] },
      },
      difficulty: { type: "string", enum: ["easy", "medium", "hard", "mixed"] },
      count: { type: "number" },
      mode: {
        type: "string",
        enum: ["user_directed", "adaptive", "hybrid", "revision", "mistake_focused", "exam_simulation"],
      },
      needsClarification: { type: "boolean" },
      clarificationPrompt: { type: "string" },
      recommendation: { type: "string" },
    },
  },
};

export const BLIND_VERIFY_SCHEMA = {
  name: "paper_ai_blind_verification",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["results"],
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: [
            "index",
            "solvedAnswer",
            "isValid",
            "ambiguityFlag",
            "syllabusFit",
            "difficultyEstimate",
            "reason",
          ],
          properties: {
            index: { type: "number" },
            solvedAnswer: { type: "string" },
            isValid: { type: "boolean" },
            ambiguityFlag: { type: "boolean" },
            syllabusFit: { type: "boolean" },
            difficultyEstimate: { type: "string", enum: ["easy", "medium", "hard"] },
            reason: { type: "string" },
          },
        },
      },
    },
  },
};

export function getModelFailoverChain(preferredModel = null, env = process.env) {
  const primary = env.PI_PRIMARY_MODEL || DEFAULT_PRIMARY_MODEL;
  const fast = env.PI_FAST_MODEL || DEFAULT_FAST_MODEL;
  const verifier = env.PI_VERIFIER_MODEL || DEFAULT_VERIFIER_MODEL;
  const chain = [preferredModel, primary, fast, verifier].filter(Boolean);
  return [...new Set(chain)];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJsonContent(rawText) {
  const text = String(rawText || "").trim();
  if (!text) throw new Error("Groq returned empty content.");
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(text.slice(start, end + 1));
    }
    throw new Error("Groq response was not valid JSON.");
  }
}

function makeBudgetExceededError(message = "Groq request wall-clock budget exceeded.") {
  const err = new Error(message);
  err.status = 504;
  err.code = "GROQ_BUDGET_EXCEEDED";
  return err;
}

function toBlindItem(item, fallbackIdx) {
  if (typeof privacy.buildBlindVerificationItem === "function") {
    return privacy.buildBlindVerificationItem(item, fallbackIdx);
  }
  return {
    index: typeof item?.index === "number" ? item.index : fallbackIdx,
    questionType: String(item?.questionType || item?.type || "MCQ_SINGLE").toUpperCase(),
    stem: String(item?.stem ?? item?.question ?? ""),
    options: Array.isArray(item?.options)
      ? item.options.map((o) => (typeof o === "object" && o !== null ? String(o.text ?? o.label ?? "") : String(o ?? "")))
      : [],
  };
}

export async function callGroqJson({
  messages,
  schema,
  model = null,
  reasoningEffort = "low",
  temperature = 0.2,
  maxTokens = 4096,
  apiKey = process.env.GROQ_API_KEY,
  fetchImpl = globalThis.fetch,
  maxRetriesPerModel = 2,
  baseBackoffMs = 350,
  failoverModels = null,
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  budgetMs = DEFAULT_BUDGET_MS,
  deadlineMs = null,
  signal = null,
} = {}) {
  if (!apiKey) {
    const err = new Error("GROQ_API_KEY is not configured.");
    err.status = 500;
    err.code = "MISSING_GROQ_API_KEY";
    throw err;
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch implementation is unavailable.");
  }

  // Always strip PII before sending ANY payload to Groq
  const cleanMessages = sanitizeForLlm(messages || []);
  assertNoPii(cleanMessages);

  const effectiveBudgetMs = Number.isFinite(Number(budgetMs)) && Number(budgetMs) > 0
    ? Number(budgetMs)
    : DEFAULT_BUDGET_MS;
  const effectiveDeadlineMs = Number.isFinite(Number(deadlineMs)) && Number(deadlineMs) > 0
    ? Number(deadlineMs)
    : Date.now() + effectiveBudgetMs;
  const callTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : DEFAULT_CALL_TIMEOUT_MS;

  const models = Array.isArray(failoverModels) && failoverModels.length > 0
    ? [...new Set(failoverModels)]
    : getModelFailoverChain(model);

  let lastError = null;
  let all429 = true;

  for (let modelIdx = 0; modelIdx < models.length; modelIdx++) {
    const activeModel = models[modelIdx];
    const isLastModel = modelIdx === models.length - 1;
    let skipReasoningEffort = false;
    let useJsonObjectFallback = false;

    for (let attempt = 0; attempt <= maxRetriesPerModel; attempt++) {
      if (signal?.aborted) {
        throw makeBudgetExceededError("Groq request was aborted by caller.");
      }
      const remainingMs = effectiveDeadlineMs - Date.now();
      if (remainingMs <= 150) {
        throw lastError || makeBudgetExceededError();
      }

      const includeReasoningEffort = Boolean(reasoningEffort) && !skipReasoningEffort && supportsReasoningEffort(activeModel);
      const bodyPayload = sanitizeForLlm({
        model: activeModel,
        messages: cleanMessages,
        temperature,
        max_tokens: maxTokens,
        ...(schema && !useJsonObjectFallback
          ? {
              response_format: {
                type: "json_schema",
                json_schema: schema,
              },
            }
          : { response_format: { type: "json_object" } }),
        ...(includeReasoningEffort
          ? { reasoning_effort: reasoningEffort === "medium" ? "medium" : "low" }
          : {}),
      });

      assertNoPii(bodyPayload);

      const attemptTimeoutMs = Math.max(250, Math.min(callTimeoutMs, remainingMs));
      const controller = new AbortController();
      const onExternalAbort = () => controller.abort(signal.reason || new Error("Aborted"));
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(new Error("Groq call timed out")), attemptTimeoutMs);

      try {
        const res = await fetchImpl(GROQ_API_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(bodyPayload),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onExternalAbort);
        }

        if (res.status === 429) {
          lastError = Object.assign(new Error(`Groq 429 rate limited on ${activeModel}`), {
            status: 429,
            code: "GROQ_RATE_LIMITED",
            model: activeModel,
          });
          const backoff = Math.min(baseBackoffMs * Math.pow(2, attempt), Math.max(0, effectiveDeadlineMs - Date.now() - 250));
          if (attempt < maxRetriesPerModel && backoff > 20) {
            await sleep(backoff);
            continue;
          }
          // Break inner loop to immediately fail over to next model in chain
          break;
        }

        all429 = false;

        if (res.status >= 500) {
          lastError = Object.assign(new Error(`Groq server error ${res.status} on ${activeModel}`), {
            status: res.status,
            model: activeModel,
          });
          const backoff = Math.min(baseBackoffMs * Math.pow(2, attempt), Math.max(0, effectiveDeadlineMs - Date.now() - 250));
          if (attempt < maxRetriesPerModel && backoff > 20) {
            await sleep(backoff);
            continue;
          }
          break;
        }

        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          const err = new Error(`Groq API error ${res.status}: ${errText.slice(0, 240)}`);
          err.status = res.status;
          err.model = activeModel;
          err.detail = errText.slice(0, 240);
          lastError = err;

          if (res.status === 400) {
            const mentionsReasoning = /reasoning_effort/i.test(errText);
            const mentionsSchema = /json_schema|response_format|schema/i.test(errText);
            if (includeReasoningEffort && mentionsReasoning && attempt < maxRetriesPerModel) {
              skipReasoningEffort = true;
              continue;
            }
            if (schema && !useJsonObjectFallback && mentionsSchema && isLastModel && attempt < maxRetriesPerModel) {
              useJsonObjectFallback = true;
              continue;
            }
          }
          throw err;
        }

        const json = await res.json();
        const content = json?.choices?.[0]?.message?.content ?? "";
        const data = parseJsonContent(content);
        return {
          data,
          model: json?.model || activeModel,
          usage: json?.usage || null,
          failoverUsed: activeModel !== models[0],
        };
      } catch (err) {
        clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onExternalAbort);
        }

        if (err?.status === 429) {
          lastError = err;
          break;
        }
        if (err?.name === "AbortError" || controller.signal.aborted) {
          const abortErr = makeBudgetExceededError(
            signal?.aborted ? "Groq request aborted by caller." : `Groq call aborted after ${attemptTimeoutMs}ms on ${activeModel}.`
          );
          abortErr.model = activeModel;
          lastError = abortErr;
          all429 = false;
          if (signal?.aborted || effectiveDeadlineMs - Date.now() <= 200) {
            throw abortErr;
          }
          // Fail over to next model if wall-clock budget remains
          break;
        }

        all429 = false;
        lastError = err;
        if (err?.status && err.status >= 400 && err.status < 500 && err.status !== 408) {
          // 400/404 -> fail over cleanly to next model in chain
          if (err.status === 404 || err.status === 400) break;
          throw err;
        }
        const backoff = Math.min(baseBackoffMs * Math.pow(2, attempt), Math.max(0, effectiveDeadlineMs - Date.now() - 250));
        if (attempt < maxRetriesPerModel && backoff > 20) {
          await sleep(backoff);
          continue;
        }
      }
    }
  }

  if (lastError) {
    if (all429) lastError.allRateLimited = true;
    throw lastError;
  }
  throw new Error("All Groq models failed.");
}

export async function generateQuestionsWithGroq(spec = {}, opts = {}) {
  const requestedCount = Math.max(1, Math.min(200, Number(spec.count) || 5));
  const envCap = Number(process.env.PI_MAX_AI_PER_INVOCATION);
  const maxPerInvocation = Math.max(
    1,
    Math.min(
      60,
      Number(opts.maxPerInvocation ?? (Number.isFinite(envCap) && envCap > 0 ? envCap : DEFAULT_MAX_AI_PER_INVOCATION)) ||
        DEFAULT_MAX_AI_PER_INVOCATION
    )
  );
  const targetCount = Math.min(requestedCount, maxPerInvocation);
  const cappedByInvocation = requestedCount > targetCount;

  const chunkSize = Math.max(1, Math.min(6, Number(opts.chunkSize) || MAX_QUESTIONS_PER_CHUNK));
  const canonicalExam = normalizeExamId(spec.examId || "jee_main") || "jee_main";
  const model = opts.model || process.env.PI_PRIMARY_MODEL || DEFAULT_PRIMARY_MODEL;
  const reasoningEffort =
    opts.reasoningEffort ||
    (spec.difficulty === "hard" || canonicalExam === "jee_advanced" ? "medium" : "low");

  const budgetMs = Number.isFinite(Number(opts.budgetMs)) && Number(opts.budgetMs) > 0
    ? Number(opts.budgetMs)
    : DEFAULT_BUDGET_MS;
  const deadlineMs = Number.isFinite(Number(opts.deadlineMs)) && Number(opts.deadlineMs) > 0
    ? Number(opts.deadlineMs)
    : Date.now() + budgetMs;

  const systemPrompt = getSystemPrefixForExam(canonicalExam);
  const collected = [];
  const modelsUsed = new Set();
  const avoidStems = Array.isArray(opts.avoidStems) ? opts.avoidStems.slice(0, 20) : [];
  let partial = false;
  let budgetExceeded = false;

  for (let offset = 0; offset < targetCount; offset += chunkSize) {
    if (deadlineMs - Date.now() <= 400) {
      partial = collected.length < targetCount;
      budgetExceeded = true;
      break;
    }

    const batchCount = Math.min(chunkSize, targetCount - offset);
    const sanitizedSpec = sanitizeForLlm({
      examId: canonicalExam,
      subjectIds: spec.subjectIds || (spec.subjectId ? [spec.subjectId] : ["physics"]),
      chapterIds: spec.chapterIds || (spec.chapterId ? [spec.chapterId] : []),
      conceptIds: spec.conceptIds || [],
      questionTypes: spec.questionTypes || ["MCQ_SINGLE"],
      difficulty: spec.difficulty || "mixed",
      count: batchCount,
      chunkIndex: Math.floor(offset / chunkSize) + 1,
      avoidTopicsOrStems: avoidStems.slice(0, 12),
    });

    const userPrompt = [
      `Generate exactly ${batchCount} high-quality, original exam questions matching this JSON spec:`,
      JSON.stringify(sanitizedSpec),
      "Rules:",
      "- For MCQ_SINGLE and MCQ_MULTIPLE: provide exactly 4 distinct options and answer as option letter(s) like \"A\" or \"A,C\".",
      "- For NUMERICAL: set options to [] and answer as a clean numeric value/expression string.",
      "- Include a concise step-by-step LaTeX solution and a short hint.",
    ].join("\n");

    if (typeof opts.onProgress === "function") {
      opts.onProgress({
        step: "generating",
        chunkIndex: Math.floor(offset / chunkSize) + 1,
        generated: collected.length,
        target: targetCount,
      });
    }

    let resp;
    try {
      resp = await callGroqJson({
        ...opts,
        deadlineMs,
        model,
        reasoningEffort,
        temperature: opts.temperature ?? 0.35,
        schema: GENERATED_QUESTIONS_SCHEMA,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      });
    } catch (err) {
      if (collected.length > 0 && (err?.code === "GROQ_BUDGET_EXCEEDED" || err?.status === 429 || err?.status === 504)) {
        partial = true;
        budgetExceeded = err?.code === "GROQ_BUDGET_EXCEEDED" || err?.status === 504;
        break;
      }
      throw err;
    }

    modelsUsed.add(resp.model);
    const rawItems = Array.isArray(resp.data?.questions) ? resp.data.questions : [];
    for (const raw of rawItems) {
      const qType = String(raw?.questionType || "MCQ_SINGLE").toUpperCase();
      const cleanedRaw = qType === "NUMERICAL" ? { ...raw, options: [] } : raw;
      const normalized = normalizeQuestionDoc(cleanedRaw, {
        examId: canonicalExam,
        subjectId: sanitizedSpec.subjectIds[0] || "physics",
        chapterId: sanitizedSpec.chapterIds[0] || "general",
        difficulty: spec.difficulty === "mixed" ? "medium" : spec.difficulty || "medium",
        bankType: "ai_generated",
        publicationStatus: "draft",
        sourceType: "groq_ai",
        sourceName: resp.model,
      });
      if (normalized.questionType === "NUMERICAL") {
        normalized.options = [];
      }
      normalized.source.model = resp.model;
      collected.push(normalized);
      if (normalized.stem) avoidStems.push(normalized.stem.slice(0, 80));
    }
  }

  return {
    questions: collected.slice(0, targetCount),
    modelsUsed: [...modelsUsed],
    count: Math.min(collected.length, targetCount),
    requestedCount,
    maxPerInvocation,
    cappedByInvocation,
    partial: partial || cappedByInvocation,
    budgetExceeded,
  };
}

export async function interpretPromptWithGroq(promptText, context = {}, opts = {}) {
  const cleanInput = sanitizeForLlm({
    prompt: String(promptText || "").slice(0, 1500),
    explicitSelections: context.explicitSelections || {},
    availableExams: context.availableExams || ["jee_main", "jee_advanced", "neet_ug", "mht_cet"],
    availableSubjects: context.availableSubjects || undefined,
  });
  assertNoPii(cleanInput);

  const resp = await callGroqJson({
    ...opts,
    model: opts.model || process.env.PI_FAST_MODEL || DEFAULT_FAST_MODEL,
    reasoningEffort: "low",
    temperature: 0.1,
    schema: INTERPRET_REQUEST_SCHEMA,
    messages: [
      { role: "system", content: getSystemPrefixForExam(context.explicitSelections?.examId) },
      {
        role: "user",
        content: [
          "Parse the student's natural-language test request into a structured GenerationSpec.",
          "NEVER override any non-empty field present in explicitSelections.",
          "Set needsClarification=true only if exam or scope is genuinely ambiguous, and provide a concise clarificationPrompt (empty string if not needed) and recommendation.",
          JSON.stringify(cleanInput),
        ].join("\n"),
      },
    ],
  });

  return {
    spec: resp.data,
    model: resp.model,
    usage: resp.usage,
    failoverUsed: resp.failoverUsed,
  };
}

/**
 * Blind Qwen verifier. Strictly strips everything except index, questionType, stem, options.
 * NEVER sends answer, solution, hint, or metadata/PII to the verifier model.
 */
export async function blindVerifyWithQwen(items = [], opts = {}) {
  const safeBlindItems = (Array.isArray(items) ? items : []).map((it, fallbackIdx) =>
    toBlindItem(it, fallbackIdx)
  );

  if (safeBlindItems.length === 0) {
    return { results: [], model: opts.model || DEFAULT_VERIFIER_MODEL };
  }

  const sanitizedItems = sanitizeForLlm(safeBlindItems);
  assertNoPii(sanitizedItems);

  const verifierModel = opts.model || process.env.PI_VERIFIER_MODEL || DEFAULT_VERIFIER_MODEL;
  const resp = await callGroqJson({
    ...opts,
    model: verifierModel,
    failoverModels: [
      verifierModel,
      process.env.PI_FAST_MODEL || DEFAULT_FAST_MODEL,
      process.env.PI_PRIMARY_MODEL || DEFAULT_PRIMARY_MODEL,
    ],
    reasoningEffort: null,
    temperature: 0.0,
    schema: BLIND_VERIFY_SCHEMA,
    messages: [
      { role: "system", content: getSystemPrefixForExam(opts.examId) },
      {
        role: "user",
        content: [
          "Independently solve each question below without guessing.",
          "For each item, return: index, solvedAnswer (option letter(s) like \"A\" or \"A,C\" for MCQs, or numeric string for NUMERICAL), isValid (boolean), ambiguityFlag (boolean), syllabusFit (boolean), difficultyEstimate (easy|medium|hard), and a concise 1-2 sentence reason.",
          JSON.stringify({ questions: sanitizedItems }),
        ].join("\n"),
      },
    ],
  });

  const rawResults = Array.isArray(resp.data?.results) ? resp.data.results : [];
  const results = rawResults.map((r) => ({
    index: typeof r?.index === "number" ? r.index : Number(r?.index),
    solvedAnswer: r?.solvedAnswer !== undefined ? String(r.solvedAnswer) : r?.answer !== undefined ? String(r.answer) : "",
    isValid: typeof r?.isValid === "boolean" ? r.isValid : true,
    ambiguityFlag: Boolean(r?.ambiguityFlag),
    syllabusFit: typeof r?.syllabusFit === "boolean" ? r.syllabusFit : true,
    difficultyEstimate: ["easy", "medium", "hard"].includes(String(r?.difficultyEstimate || "").toLowerCase())
      ? String(r.difficultyEstimate).toLowerCase()
      : "medium",
    reason: String(r?.reason ?? r?.briefReasoning ?? ""),
  }));

  return {
    results,
    model: resp.model,
    usage: resp.usage,
    failoverUsed: resp.failoverUsed,
  };
}

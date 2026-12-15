import { authenticateRequest, sendJson } from "./_lib/auth.js";
import { isValidFirestoreDocId } from "./_lib/http.js";
import { callGemini, GeminiError } from "./_lib/gemini.js";
import { consumeGlobalGeminiBudget } from "./_lib/quotas.js";
import { stripSecretsFromValue } from "./_lib/exam-engine.js";
import { extractByokHeaders } from "./_lib/byok.js";
import { DEFAULT_GEMINI_MODEL } from "../js/config.js";
import { runWithIdempotency } from "./_lib/idempotency.js";
import {
  getSystemPrompt,
  getResponseSchema,
  getDefaultTemperature,
  buildGenerationPrompt,
  normalizeQuestions,
} from "./_lib/prompts.js";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function persistAndBuildResult(config, rawQuestions, batchIndex, batchRef, { blindMode = false } = {}) {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return {
      statusCode: 502,
      error: "AI didn't return any questions for this batch. Please try again.",
    };
  }

  const questions = normalizeQuestions(config.exam, rawQuestions, config);
  if (questions.length === 0) {
    return {
      statusCode: 502,
      error: "Generated questions could not be parsed. Please try again.",
    };
  }

  return batchRef
    .set({
      batchIndex,
      status: "generated",
      count: questions.length,
      questions,
      createdAt: Date.now(),
    })
    .then(() => ({
      statusCode: 200,
      data: {
        batchIndex,
        count: questions.length,
        questions: blindMode ? stripSecretsFromValue(questions) : questions,
      },
    }));
}

export async function runGenerateBatch(
  { db, uid, body = {}, headers = null, req = null, nowMs = Date.now() },
  { callGeminiFn = callGemini, consumeBudgetFn = consumeGlobalGeminiBudget } = {}
) {
  const sessionId = String(body?.sessionId || "").trim();
  const batchIndex = Number(body?.batchIndex);

  if (!isValidFirestoreDocId(sessionId) || !Number.isInteger(batchIndex) || batchIndex < 0) {
    return { status: 400, body: { error: "Valid sessionId and batchIndex are required." } };
  }

  return runWithIdempotency({
    db,
    collectionName: "idempotencyKeys",
    uid,
    route: "generate-batch",
    headers: headers || req?.headers || {},
    body,
    payloadForHash: { sessionId, batchIndex },
    nowMs,
    onReplayFn: async ({ body: cachedBody }) => {
      const sessSnap = await db.collection("sessions").doc(sessionId).get().catch(() => null);
      const bSnap = await db.collection("sessions").doc(sessionId).collection("batches").doc(String(batchIndex)).get().catch(() => null);
      const blindMode = Boolean(sessSnap?.data()?.blindMode);
      const qs = Array.isArray(bSnap?.data()?.questions) ? bSnap.data().questions : [];
      return {
        ...cachedBody,
        questions: blindMode ? stripSecretsFromValue(qs) : qs,
      };
    },
    executeFn: async () => {

  const sessionRef = db.collection("sessions").doc(sessionId);
  const batchRef = sessionRef.collection("batches").doc(String(batchIndex));
  let sessionSnap;
  let existingBatch;
  try {
    [sessionSnap, existingBatch] = await Promise.all([sessionRef.get(), batchRef.get()]);
  } catch (err) {
    console.error("Failed to read session:", err?.message || "unknown");
    return { status: 500, body: { error: "Failed to load test session." } };
  }

  if (!sessionSnap.exists) {
    return { status: 404, body: { error: "Test session not found." } };
  }

  const session = sessionSnap.data();
  if (session.uid !== uid) {
    return { status: 403, body: { error: "You do not have access to this test session." } };
  }

  if (nowMs - (Number(session.createdAt) || 0) > SESSION_TTL_MS) {
    return { status: 410, body: { error: "Test session expired. Please start a new test." } };
  }

  const batches = session.plan?.batches || [];
  const batchSpec = batches[batchIndex];
  if (!batchSpec) {
    return { status: 400, body: { error: "Invalid batch index for this session." } };
  }

  const blindMode = Boolean(session.blindMode);

  // Idempotency guard: prevent re-calling Gemini for an already generated batch
  if (existingBatch.exists) {
    const existingData = existingBatch.data();
    if (Array.isArray(existingData?.questions) && existingData.questions.length > 0) {
      return {
        status: 200,
        body: {
          batchIndex,
          count: existingData.questions.length,
          questions: blindMode ? stripSecretsFromValue(existingData.questions) : existingData.questions,
          cached: true,
        },
      };
    }
  }

  // Enforce strict keyMode separation (no shared fallback in byok; ignore headers in shared)
  const sessionKeyMode = session.keyMode === "byok" ? "byok" : "shared";
  const byok = extractByokHeaders(req);
  let geminiOpts;

  if (sessionKeyMode === "byok") {
    if (!byok.hasKeyHeader || !byok.keyValid) {
      return {
        status: 401,
        body: {
          invalidKey: true,
          code: "BYOK_KEY_MISSING",
          error: "Your Gemini API key header is missing or invalid for this BYOK session. Re-enter your key in Profile -> AI Settings.",
        },
      };
    }
    const chosenModel =
      byok.hasModelHeader && byok.modelValid
        ? byok.model
        : session.model || DEFAULT_GEMINI_MODEL;
    geminiOpts = {
      keyMode: "byok",
      apiKey: byok.userKey,
      model: chosenModel,
    };
  } else {
    const budget = await consumeBudgetFn(db, { units: 1, nowMs });
    if (!budget.allowed) {
      return {
        status: 503,
        body: {
          error: "Daily free-tier AI generation capacity reached. Please try again tomorrow or review due cards in Mistake Notebook.",
        },
      };
    }
    geminiOpts = { keyMode: "shared" };
  }

  const config = session.config;
  const prompt = buildGenerationPrompt(config, {
    ...batchSpec,
    batchIndex,
    totalBatches: batches.length,
  });
  const schema = getResponseSchema(config.exam);
  const systemInstruction = getSystemPrompt(config.exam);
  const temperature = getDefaultTemperature(config.exam);

  try {
    const parsed = await callGeminiFn(prompt, schema, {
      ...geminiOpts,
      systemInstruction,
      temperature,
      timeoutMs: 45000,
      maxRetries: 1,
      deadlineMs: 52000,
    });
    const saved = await persistAndBuildResult(config, parsed?.questions, batchIndex, batchRef, { blindMode });
    if (saved.statusCode >= 400) {
      return { status: saved.statusCode, body: { error: saved.error } };
    }
    return { status: 200, body: saved.data };
  } catch (err) {
    if (err instanceof GeminiError) {
      return {
        status: err.statusCode,
        body: {
          error: err.message,
          ...(err.invalidKey ? { invalidKey: true } : {}),
          ...(err.retryAfterSec ? { retryAfterSec: err.retryAfterSec } : {}),
          ...(err.hardQuota ? { hardQuota: true } : {}),
        },
      };
    }
    console.error("generate-batch error:", err?.message || "unknown");
    return { status: 500, body: { error: "Failed to generate questions. Please try again." } };
  }
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST" });
  if (!auth.ok) return;

  const { uid, db, body, corsHeaders } = auth;
  const out = await runGenerateBatch({ db, uid, body: body || {}, headers: req.headers || {}, req });
  return sendJson(res, out.status, out.body, corsHeaders);
}

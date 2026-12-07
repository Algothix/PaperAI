import { authenticateRequest, jsonResponse } from "./_lib/auth.js";
import { callGemini, GeminiError } from "./_lib/gemini.js";
import { consumeGlobalGeminiBudget } from "./_lib/quotas.js";
import {
  getSystemPrompt,
  getResponseSchema,
  getDefaultTemperature,
  buildGenerationPrompt,
  normalizeQuestions,
} from "./_lib/prompts.js";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const HANDLER_GEMINI_BUDGET_CUTOFF_MS = 7400;

export const handler = async (event) => {
  const handlerStartedAt = Date.now();
  const auth = await authenticateRequest(event, { allowedMethod: "POST" });
  if (!auth.ok) return auth.response;

  const { uid, db, corsHeaders } = auth;

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return jsonResponse(400, { error: "Invalid JSON request body." }, corsHeaders);
  }

  const sessionId = String(body.sessionId || "").trim();
  const batchIndex = Number(body.batchIndex);

  if (!sessionId || !Number.isInteger(batchIndex) || batchIndex < 0) {
    return jsonResponse(400, { error: "Valid sessionId and batchIndex are required." }, corsHeaders);
  }

  const sessionRef = db.collection("sessions").doc(sessionId);
  const batchRef = sessionRef.collection("batches").doc(String(batchIndex));
  let sessionSnap;
  let existingBatch;
  try {
    [sessionSnap, existingBatch] = await Promise.all([sessionRef.get(), batchRef.get()]);
  } catch (err) {
    console.error("Failed to read session:", err?.message || err);
    return jsonResponse(500, { error: "Failed to load test session." }, corsHeaders);
  }

  if (!sessionSnap.exists) {
    return jsonResponse(404, { error: "Test session not found." }, corsHeaders);
  }

  const session = sessionSnap.data();
  if (session.uid !== uid) {
    return jsonResponse(403, { error: "You do not have access to this test session." }, corsHeaders);
  }

  if (Date.now() - (Number(session.createdAt) || 0) > SESSION_TTL_MS) {
    return jsonResponse(410, { error: "Test session expired. Please start a new test." }, corsHeaders);
  }

  const batches = session.plan?.batches || [];
  const batchSpec = batches[batchIndex];
  if (!batchSpec) {
    return jsonResponse(400, { error: "Invalid batch index for this session." }, corsHeaders);
  }

  // Idempotency guard: prevent re-calling Gemini for an already generated batch
  if (existingBatch.exists) {
    const existingData = existingBatch.data();
    if (Array.isArray(existingData?.questions) && existingData.questions.length > 0) {
      return jsonResponse(
        200,
        {
          batchIndex,
          count: existingData.questions.length,
          questions: existingData.questions,
          cached: true,
        },
        corsHeaders
      );
    }
  }

  const config = session.config;
  const budget = await consumeGlobalGeminiBudget(db, { units: 1 });
  if (!budget.allowed) {
    return jsonResponse(
      503,
      { error: "Daily free-tier AI generation capacity reached. Please try again tomorrow or review due cards in Mistake Notebook." },
      corsHeaders
    );
  }

  const prompt = buildGenerationPrompt(config, {
    ...batchSpec,
    batchIndex,
    totalBatches: batches.length,
  });

  const geminiDeadlineMs = HANDLER_GEMINI_BUDGET_CUTOFF_MS - (Date.now() - handlerStartedAt);
  if (geminiDeadlineMs < 1500) {
    return jsonResponse(
      503,
      { error: "Server is warming up. Please retry this batch." },
      corsHeaders
    );
  }

  try {
    const parsed = await callGemini(prompt, getResponseSchema(config.exam), {
      systemInstruction: getSystemPrompt(config.exam),
      temperature: getDefaultTemperature(config.exam),
      timeoutMs: geminiDeadlineMs,
      maxRetries: 0,
      deadlineMs: geminiDeadlineMs,
    });

    const rawQuestions = parsed?.questions;
    if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
      return jsonResponse(
        502,
        { error: "AI didn't return any questions for this batch. Please try again." },
        corsHeaders
      );
    }

    const questions = normalizeQuestions(config.exam, rawQuestions, config);
    if (questions.length === 0) {
      return jsonResponse(
        502,
        { error: "Generated questions could not be parsed. Please try again." },
        corsHeaders
      );
    }

    await batchRef.set({
      batchIndex,
      status: "generated",
      count: questions.length,
      questions,
      createdAt: Date.now(),
    });

    return jsonResponse(
      200,
      {
        batchIndex,
        count: questions.length,
        questions,
      },
      corsHeaders
    );
  } catch (err) {
    if (err instanceof GeminiError) {
      return jsonResponse(err.statusCode, { error: err.message }, corsHeaders);
    }
    console.error("Batch generation failed:", err?.message || err);
    return jsonResponse(500, { error: "Failed to generate questions. Please try again." }, corsHeaders);
  }
};

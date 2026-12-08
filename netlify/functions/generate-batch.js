import { authenticateRequest, jsonResponse } from "./_lib/auth.js";
import { callGemini } from "./_lib/gemini.js";
import { consumeGlobalGeminiBudget } from "./_lib/quotas.js";
import { createNdjsonStreamResponse, requestToEvent, toWebResponse } from "./_lib/stream.js";
import { stripSecretsFromValue } from "./_lib/exam-engine.js";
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

export default async function generateBatch(req) {
  const event = await requestToEvent(req);
  const auth = await authenticateRequest(event, { allowedMethod: "POST" });
  if (!auth.ok) return toWebResponse(auth.response);

  const { uid, db, corsHeaders } = auth;

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return toWebResponse(jsonResponse(400, { error: "Invalid JSON request body." }, corsHeaders));
  }

  const action = String(body.action || "").trim();
  const sessionId = String(body.sessionId || "").trim();
  const batchIndex = Number(body.batchIndex);

  if (!sessionId || !Number.isInteger(batchIndex) || batchIndex < 0) {
    return toWebResponse(jsonResponse(400, { error: "Valid sessionId and batchIndex are required." }, corsHeaders));
  }

  const sessionRef = db.collection("sessions").doc(sessionId);
  const batchRef = sessionRef.collection("batches").doc(String(batchIndex));
  let sessionSnap;
  let existingBatch;
  try {
    [sessionSnap, existingBatch] = await Promise.all([sessionRef.get(), batchRef.get()]);
  } catch (err) {
    console.error("Failed to read session:", err?.message || err);
    return toWebResponse(jsonResponse(500, { error: "Failed to load test session." }, corsHeaders));
  }

  if (!sessionSnap.exists) {
    return toWebResponse(jsonResponse(404, { error: "Test session not found." }, corsHeaders));
  }

  const session = sessionSnap.data();
  if (session.uid !== uid) {
    return toWebResponse(jsonResponse(403, { error: "You do not have access to this test session." }, corsHeaders));
  }

  if (Date.now() - (Number(session.createdAt) || 0) > SESSION_TTL_MS) {
    return toWebResponse(jsonResponse(410, { error: "Test session expired. Please start a new test." }, corsHeaders));
  }

  const batches = session.plan?.batches || [];
  const batchSpec = batches[batchIndex];
  if (!batchSpec) {
    return toWebResponse(jsonResponse(400, { error: "Invalid batch index for this session." }, corsHeaders));
  }

  const blindMode = Boolean(session.blindMode);

  // Idempotency guard: prevent re-calling Gemini for an already generated batch
  if (existingBatch.exists) {
    const existingData = existingBatch.data();
    if (Array.isArray(existingData?.questions) && existingData.questions.length > 0) {
      const cachedResult = {
        batchIndex,
        count: existingData.questions.length,
        questions: blindMode ? stripSecretsFromValue(existingData.questions) : existingData.questions,
        cached: true,
      };
      if (action === "prepare") {
        return toWebResponse(jsonResponse(200, { cached: true, data: cachedResult }, corsHeaders));
      }
      return toWebResponse(jsonResponse(200, cachedResult, corsHeaders));
    }
  }

  const config = session.config;

  if (action === "save") {
    const saved = await persistAndBuildResult(config, body.parsed?.questions, batchIndex, batchRef, { blindMode });
    if (saved.statusCode >= 400) {
      return toWebResponse(jsonResponse(saved.statusCode, { error: saved.error }, corsHeaders));
    }
    return toWebResponse(jsonResponse(200, saved.data, corsHeaders));
  }

  const budget = await consumeGlobalGeminiBudget(db, { units: 1 });
  if (!budget.allowed) {
    return toWebResponse(
      jsonResponse(
        503,
        { error: "Daily free-tier AI generation capacity reached. Please try again tomorrow or review due cards in Mistake Notebook." },
        corsHeaders
      )
    );
  }

  const prompt = buildGenerationPrompt(config, {
    ...batchSpec,
    batchIndex,
    totalBatches: batches.length,
  });
  const schema = getResponseSchema(config.exam);
  const systemInstruction = getSystemPrompt(config.exam);
  const temperature = getDefaultTemperature(config.exam);

  if (action === "prepare") {
    return toWebResponse(
      jsonResponse(
        200,
        {
          cached: false,
          prompt,
          schema,
          systemInstruction,
          temperature,
        },
        corsHeaders
      )
    );
  }

  return createNdjsonStreamResponse({
    corsHeaders,
    fallbackErrorMessage: "Failed to generate questions. Please try again.",
    run: async () => {
      const parsed = await callGemini(prompt, schema, {
        systemInstruction,
        temperature,
        timeoutMs: 24000,
        maxRetries: 0,
        deadlineMs: 25000,
      });
      return persistAndBuildResult(config, parsed?.questions, batchIndex, batchRef, { blindMode });
    },
  });
}

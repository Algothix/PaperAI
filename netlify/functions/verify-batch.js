import { authenticateRequest, jsonResponse } from "./_lib/auth.js";
import { callGemini } from "./_lib/gemini.js";
import { createNdjsonStreamResponse, requestToEvent, toWebResponse } from "./_lib/stream.js";
import {
  VERIFY_RESPONSE_SCHEMA,
  getVerifySystemPrompt,
  buildVerificationPrompt,
  answersMatch,
} from "./_lib/prompts.js";
import {
  hashQuestion,
  saveVerifiedQuestions,
  appendSeenIds,
  recordVerificationStats,
} from "./_lib/bank.js";
import { stripSecretsFromValue } from "./_lib/exam-engine.js";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

async function persistVerifiedResult({ db, uid, config, rawQuestions, verifyRes, batchIndex, batchRef, blindMode = false }) {
  const results = Array.isArray(verifyRes?.results) ? verifyRes.results : [];
  const byIndex = new Map();
  for (const r of results) {
    if (Number.isInteger(r?.index)) {
      byIndex.set(r.index, r);
    }
  }

  const accepted = [];
  const seenHashes = new Set();
  let rejectedCount = 0;

  rawQuestions.forEach((q, idx) => {
    const verdictObj = byIndex.get(idx);
    const isAccepted =
      verdictObj &&
      verdictObj.verdict === "accept" &&
      answersMatch(q, verdictObj.solvedAnswer);

    if (!isAccepted) {
      rejectedCount += 1;
      return;
    }

    const bankId = hashQuestion(q.question);
    if (seenHashes.has(bankId)) return;
    seenHashes.add(bankId);

    accepted.push({
      ...q,
      bankId,
      verified: true,
      fromBank: false,
    });
  });

  const writeOps = [
    recordVerificationStats(db, {
      checked: rawQuestions.length,
      accepted: accepted.length,
      rejected: rejectedCount,
    }),
    batchRef.set(
      {
        status: "verified",
        verifiedQuestions: accepted,
        acceptedCount: accepted.length,
        rejectedCount,
        totalChecked: rawQuestions.length,
        verifiedAt: Date.now(),
      },
      { merge: true }
    ),
  ];

  if (accepted.length > 0) {
    writeOps.push(
      saveVerifiedQuestions(db, accepted, config),
      appendSeenIds(
        db,
        uid,
        accepted.map((q) => q.bankId)
      )
    );
  }

  await Promise.all(writeOps);

  return {
    statusCode: 200,
    data: {
      batchIndex,
      count: accepted.length,
      questions: blindMode ? stripSecretsFromValue(accepted) : accepted,
      acceptedCount: accepted.length,
      rejectedCount,
      totalChecked: rawQuestions.length,
    },
  };
}

export default async function verifyBatch(req) {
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
  let batchSnap;
  try {
    [sessionSnap, batchSnap] = await Promise.all([sessionRef.get(), batchRef.get()]);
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

  if (!batchSnap.exists) {
    return toWebResponse(jsonResponse(404, { error: "Batch has not been generated yet." }, corsHeaders));
  }

  const blindMode = Boolean(session.blindMode);
  const batchData = batchSnap.data() || {};
  if (batchData.status === "verified" && Array.isArray(batchData.verifiedQuestions)) {
    const cachedResult = {
      batchIndex,
      count: batchData.verifiedQuestions.length,
      questions: blindMode
        ? stripSecretsFromValue(batchData.verifiedQuestions)
        : batchData.verifiedQuestions,
      acceptedCount: batchData.acceptedCount ?? batchData.verifiedQuestions.length,
      rejectedCount: batchData.rejectedCount ?? 0,
      totalChecked: batchData.totalChecked ?? batchData.verifiedQuestions.length,
      cached: true,
    };
    if (action === "prepare") {
      return toWebResponse(jsonResponse(200, { cached: true, data: cachedResult }, corsHeaders));
    }
    return toWebResponse(jsonResponse(200, cachedResult, corsHeaders));
  }

  const rawQuestions = Array.isArray(batchData.questions) ? batchData.questions : [];
  if (rawQuestions.length === 0) {
    return toWebResponse(jsonResponse(400, { error: "Batch has no candidate questions to verify." }, corsHeaders));
  }

  const config = session.config || {};

  if (action === "save") {
    const saved = await persistVerifiedResult({
      db,
      uid,
      config,
      rawQuestions,
      verifyRes: body.parsed,
      batchIndex,
      batchRef,
      blindMode,
    });
    return toWebResponse(jsonResponse(saved.statusCode, saved.data, corsHeaders));
  }

  const prompt = buildVerificationPrompt(config, rawQuestions);
  const systemInstruction = getVerifySystemPrompt(config.exam);
  const schema = VERIFY_RESPONSE_SCHEMA;
  const temperature = 0.1;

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
    fallbackErrorMessage: "Failed to verify questions.",
    run: async () => {
      const verifyRes = await callGemini(prompt, schema, {
        systemInstruction,
        temperature,
        timeoutMs: 24000,
        maxRetries: 0,
        deadlineMs: 25000,
      });
      return persistVerifiedResult({
        db,
        uid,
        config,
        rawQuestions,
        verifyRes,
        batchIndex,
        batchRef,
        blindMode,
      });
    },
  });
}

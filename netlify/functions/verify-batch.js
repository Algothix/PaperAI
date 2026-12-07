import { authenticateRequest, jsonResponse } from "./_lib/auth.js";
import { callGemini, GeminiError } from "./_lib/gemini.js";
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
  let batchSnap;
  try {
    [sessionSnap, batchSnap] = await Promise.all([sessionRef.get(), batchRef.get()]);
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

  if (!batchSnap.exists) {
    return jsonResponse(404, { error: "Batch has not been generated yet." }, corsHeaders);
  }

  const batchData = batchSnap.data() || {};
  if (batchData.status === "verified" && Array.isArray(batchData.verifiedQuestions)) {
    return jsonResponse(
      200,
      {
        batchIndex,
        count: batchData.verifiedQuestions.length,
        questions: batchData.verifiedQuestions,
        acceptedCount: batchData.acceptedCount ?? batchData.verifiedQuestions.length,
        rejectedCount: batchData.rejectedCount ?? 0,
        totalChecked: batchData.totalChecked ?? batchData.verifiedQuestions.length,
        cached: true,
      },
      corsHeaders
    );
  }

  const rawQuestions = Array.isArray(batchData.questions) ? batchData.questions : [];
  if (rawQuestions.length === 0) {
    return jsonResponse(400, { error: "Batch has no candidate questions to verify." }, corsHeaders);
  }

  const config = session.config || {};

  const geminiDeadlineMs = HANDLER_GEMINI_BUDGET_CUTOFF_MS - (Date.now() - handlerStartedAt);
  if (geminiDeadlineMs < 1500) {
    return jsonResponse(
      503,
      { error: "Server is warming up. Please retry verification." },
      corsHeaders
    );
  }

  try {
    const verifyRes = await callGemini(
      buildVerificationPrompt(config, rawQuestions),
      VERIFY_RESPONSE_SCHEMA,
      {
        systemInstruction: getVerifySystemPrompt(config.exam),
        temperature: 0.1,
        timeoutMs: geminiDeadlineMs,
        maxRetries: 0,
        deadlineMs: geminiDeadlineMs,
      }
    );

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

    return jsonResponse(
      200,
      {
        batchIndex,
        count: accepted.length,
        questions: accepted,
        acceptedCount: accepted.length,
        rejectedCount,
        totalChecked: rawQuestions.length,
      },
      corsHeaders
    );
  } catch (err) {
    if (err instanceof GeminiError) {
      return jsonResponse(err.statusCode, { error: err.message }, corsHeaders);
    }
    console.error("Batch verification failed:", err?.message || err);
    return jsonResponse(500, { error: "Failed to verify questions." }, corsHeaders);
  }
};

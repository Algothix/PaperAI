import { authenticateRequest, sendJson } from "./_lib/auth.js";
import { callGemini, GeminiError } from "./_lib/gemini.js";
import { recordAiCallStat, recordSystemEvent } from "./_lib/telemetry.js";
import { extractByokHeaders } from "./_lib/byok.js";
import { BYOK_WRITES_TO_BANK, DEFAULT_GEMINI_MODEL } from "../js/config.js";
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
import { runWithIdempotency, sanitizeOutcomeForStorage } from "./_lib/idempotency.js";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function parseResultIndex(rawIdx) {
  if (Number.isInteger(rawIdx)) return rawIdx;
  if (typeof rawIdx === "string" && /^\d+$/.test(rawIdx.trim())) {
    return Number(rawIdx.trim());
  }
  return -1;
}

function sanitizeVerifyOutcomeForCache(bodyObj) {
  const clean = sanitizeOutcomeForStorage(bodyObj);
  if (clean && typeof clean === "object" && !Array.isArray(clean)) {
    // Questions are reloaded fresh from sessions/{id}/batches/{idx} in onReplayFn
    delete clean.questions;
  }
  return clean;
}

async function persistVerifiedResult({
  db,
  uid,
  config,
  rawQuestions,
  verifyRes,
  batchIndex,
  batchRef,
  blindMode = false,
  writeToBank = true,
  saveVerifiedFn = saveVerifiedQuestions,
  appendSeenIdsFn = appendSeenIds,
  recordStatsFn = recordVerificationStats,
}) {
  const results = Array.isArray(verifyRes?.results) ? verifyRes.results : [];
  const byIndex = new Map();
  for (const r of results) {
    const idx = parseResultIndex(r?.index);
    if (idx >= 0 && idx < rawQuestions.length && !byIndex.has(idx)) {
      byIndex.set(idx, r);
    }
  }

  // Guard against empty/malformed verifier output marking an entire valid batch as rejected permanently
  if (rawQuestions.length > 0 && byIndex.size === 0) {
    return {
      statusCode: 502,
      data: {
        error: "AI verifier returned incomplete results. Please retry this batch.",
      },
    };
  }

  const accepted = [];
  const seenHashes = new Set();
  let rejectedCount = 0;

  rawQuestions.forEach((q, idx) => {
    const verdictObj = byIndex.get(idx);
    const verdictStr = String(verdictObj?.verdict || "").trim().toLowerCase();
    const isAccepted =
      Boolean(verdictObj) &&
      verdictStr === "accept" &&
      answersMatch(q, verdictObj.solvedAnswer);

    if (!isAccepted) {
      rejectedCount += 1;
      return;
    }

    const bankId = hashQuestion(q.question);
    if (seenHashes.has(bankId)) {
      rejectedCount += 1;
      return;
    }
    seenHashes.add(bankId);

    accepted.push({
      ...q,
      bankId,
      verified: true,
      fromBank: false,
    });
  });

  // Authoritative session batch write must succeed first
  await batchRef.set(
    {
      status: "verified",
      verifiedQuestions: accepted,
      acceptedCount: accepted.length,
      rejectedCount,
      totalChecked: rawQuestions.length,
      verifiedAt: Date.now(),
    },
    { merge: true }
  );

  // Secondary bank/stats writes are non-fatal so transient contention does not break the student's batch
  if (writeToBank) {
    const secondaryOps = [
      Promise.resolve().then(() =>
        recordStatsFn(db, {
          checked: rawQuestions.length,
          accepted: accepted.length,
          rejected: rejectedCount,
        })
      ),
    ];
    if (accepted.length > 0) {
      secondaryOps.push(
        Promise.resolve().then(() => saveVerifiedFn(db, accepted, config)),
        Promise.resolve().then(() =>
          appendSeenIdsFn(
            db,
            uid,
            accepted.map((q) => q.bankId)
          )
        )
      );
    }
    const settled = await Promise.allSettled(secondaryOps);
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        console.warn("verify-batch secondary write failed:", outcome.reason?.message || "unknown");
      }
    }
  }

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

export async function runVerifyBatch(
  { db, uid, body = {}, headers = null, req = null, nowMs = Date.now(), byokWritesToBank = BYOK_WRITES_TO_BANK },
  {
    callGeminiFn = callGemini,
    saveVerifiedFn = saveVerifiedQuestions,
    appendSeenIdsFn = appendSeenIds,
    recordStatsFn = recordVerificationStats,
  } = {}
) {
  const sessionId = String(body?.sessionId || "").trim();
  const batchIndex = Number(body?.batchIndex);

  if (!sessionId || sessionId.length > 128 || sessionId.includes("/") || sessionId.includes("\\") || sessionId.includes("..") || !Number.isInteger(batchIndex) || batchIndex < 0) {
    return { status: 400, body: { error: "Valid sessionId and batchIndex are required." } };
  }

  return runWithIdempotency({
    db,
    collectionName: "idempotencyKeys",
    uid,
    route: "verify-batch",
    headers: headers || req?.headers || {},
    body,
    payloadForHash: { sessionId, batchIndex },
    nowMs,
    sanitizeResultFn: sanitizeVerifyOutcomeForCache,
    onReplayFn: async ({ status, body: cachedBody }) => {
      if (status < 200 || status >= 300) {
        return { status, body: { ...cachedBody, idempotentReplay: true } };
      }
      const sessRef = db.collection("sessions").doc(sessionId);
      const bRef = sessRef.collection("batches").doc(String(batchIndex));
      const [sessSnap, bSnap] = await Promise.all([
        sessRef.get().catch(() => null),
        bRef.get().catch(() => null),
      ]);
      if (!sessSnap?.exists) {
        return { status: 404, body: { error: "Test session not found." } };
      }
      if (sessSnap.data()?.uid !== uid) {
        return { status: 403, body: { error: "You do not have access to this test session." } };
      }
      const blindMode = Boolean(sessSnap.data()?.blindMode);
      const qs = Array.isArray(bSnap?.data()?.verifiedQuestions) ? bSnap.data().verifiedQuestions : [];
      return {
        ...cachedBody,
        questions: blindMode ? stripSecretsFromValue(qs) : qs,
      };
    },
    executeFn: async () => {
      const sessionRef = db.collection("sessions").doc(sessionId);
      const batchRef = sessionRef.collection("batches").doc(String(batchIndex));
      let sessionSnap;
      let batchSnap;
      try {
        [sessionSnap, batchSnap] = await Promise.all([sessionRef.get(), batchRef.get()]);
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

      if (!batchSnap.exists) {
        return { status: 404, body: { error: "Batch has not been generated yet." } };
      }

      const blindMode = Boolean(session.blindMode);
      const batchData = batchSnap.data() || {};
      if (batchData.status === "verified" && Array.isArray(batchData.verifiedQuestions)) {
        return {
          status: 200,
          body: {
            batchIndex,
            count: batchData.verifiedQuestions.length,
            questions: blindMode
              ? stripSecretsFromValue(batchData.verifiedQuestions)
              : batchData.verifiedQuestions,
            acceptedCount: batchData.acceptedCount ?? batchData.verifiedQuestions.length,
            rejectedCount: batchData.rejectedCount ?? 0,
            totalChecked: batchData.totalChecked ?? batchData.verifiedQuestions.length,
            cached: true,
          },
        };
      }

      const rawQuestions = Array.isArray(batchData.questions) ? batchData.questions : [];
      if (rawQuestions.length === 0) {
        return { status: 400, body: { error: "Batch has no candidate questions to verify." } };
      }

      const sessionKeyMode = session.keyMode === "byok" ? "byok" : "shared";
      const byok = extractByokHeaders(req || { headers: headers || {} });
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
        geminiOpts = { keyMode: "shared" };
      }

      const config = session.config || {};
      const prompt = buildVerificationPrompt(config, rawQuestions);
      const systemInstruction = getVerifySystemPrompt(config.exam, config);
      const writeToBank = sessionKeyMode === "shared" || Boolean(byokWritesToBank);

      try {
        // 18s per-attempt cap leaves ~34s for fallback models inside the 52s batch deadline
        const verifyRes = await callGeminiFn(prompt, VERIFY_RESPONSE_SCHEMA, {
          ...geminiOpts,
          systemInstruction,
          temperature: 0.1,
          timeoutMs: 18000,
          maxRetries: 1,
          deadlineMs: 52000,
          task: "verify",
          onCallTelemetry: (info) => {
            if (sessionKeyMode === "shared") {
              recordAiCallStat(db, info).catch(() => {});
              if (!info.ok && (info.statusCode === 429 || info.statusCode >= 500)) {
                recordSystemEvent(db, {
                  category: "ai",
                  severity: info.statusCode === 429 ? "warn" : "error",
                  route: "/api/verify-batch",
                  message: `${info.provider}/${info.model} HTTP ${info.statusCode}: ${info.errorMessage || "verify failed"}`,
                }).catch(() => {});
              }
            }
          },
        });
        const out = await persistVerifiedResult({
          db,
          uid,
          config,
          rawQuestions,
          verifyRes,
          batchIndex,
          batchRef,
          blindMode,
          writeToBank,
          saveVerifiedFn,
          appendSeenIdsFn,
          recordStatsFn,
        });
        return { status: out.statusCode, body: out.data };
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
        console.error("verify-batch error:", err?.message || "unknown");
        return { status: 500, body: { error: "Failed to verify questions." } };
      }
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST" });
  if (!auth.ok) return;

  const { uid, db, body, corsHeaders } = auth;
  const out = await runVerifyBatch({ db, uid, body: body || {}, headers: req.headers || {}, req });
  return sendJson(res, out.status, out.body, corsHeaders);
}

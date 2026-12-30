import { authenticateRequest, sendJson } from "./_lib/auth.js";
import { isValidFirestoreDocId } from "./_lib/http.js";
import { callGemini, GeminiError } from "./_lib/gemini.js";
import { recordAiCallStat, recordSystemEvent } from "./_lib/telemetry.js";
import { consumeGlobalGeminiBudget, refundGlobalGeminiBudget } from "./_lib/quotas.js";
import { getIstDateKey } from "./_lib/rewards.js";
import { stripSecretsFromValue } from "./_lib/exam-engine.js";
import { extractByokHeaders } from "./_lib/byok.js";
import { DEFAULT_GEMINI_MODEL, QUOTA_LIMIT, QUOTA_WINDOW_MS } from "../js/config.js";
import { runWithIdempotency, sanitizeOutcomeForStorage } from "./_lib/idempotency.js";
import {
  getSystemPrompt,
  getResponseSchema,
  getDefaultTemperature,
  buildGenerationPrompt,
  normalizeQuestions,
} from "./_lib/prompts.js";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
function sanitizeGenerateOutcomeForCache(bodyObj) {
  const clean = sanitizeOutcomeForStorage(bodyObj);
  if (clean && typeof clean === "object" && !Array.isArray(clean)) {
    // Questions are reloaded fresh from sessions/{id}/batches/{idx} in onReplayFn
    delete clean.questions;
  }
  return clean;
}

const STUDENT_TEST_QUOTA_KEY =
  String(globalThis.process?.env?.STUDENT_TEST_QUOTA_KEY || "aiTests").trim() || "aiTests";

function hasValidQuestions(data) {
  return (
    Boolean(data) &&
    (!data.status || data.status === "generated") &&
    Array.isArray(data.questions) &&
    data.questions.length > 0
  );
}

/**
 * Atomically saves the batch AND charges 1 student test credit ONLY when:
 * - sessionKeyMode === "shared" (BYOK never consumes student shared quota)
 * - every batch in session.plan.batches has valid generated questions
 * - session.quotaCharged is not already true (prevents double-charging on retries/parallel calls)
 */
async function commitBatchAndChargeIfComplete(
  db,
  { uid, sessionRef, batchRef, batchIndex, questions, blindMode, sessionKeyMode, nowMs }
) {
  const userRef = db.collection("users").doc(uid);
  const quotaRef = userRef.collection("private").doc("quotas");
  const todayKey = getIstDateKey(nowMs);

  return db.runTransaction(async (tx) => {
    const sessSnap = await tx.get(sessionRef);
    if (!sessSnap.exists) {
      return { statusCode: 404, error: "Test session not found." };
    }

    const sessData = sessSnap.data() || {};
    const txBatches = Array.isArray(sessData.plan?.batches) ? sessData.plan.batches : [];
    if (!txBatches[batchIndex]) {
      return { statusCode: 400, error: "Invalid batch index for this session." };
    }

    // Firestore requires all reads before any writes inside a transaction
    const batchRefs = txBatches.map((_, idx) => sessionRef.collection("batches").doc(String(idx)));
    const allBatchSnaps = await Promise.all(batchRefs.map((ref) => tx.get(ref)));
    const [quotaSnap, userSnap] = sessionKeyMode === "shared"
      ? await Promise.all([tx.get(quotaRef), tx.get(userRef)])
      : [null, null];

    const currentSnap = allBatchSnaps[batchIndex];
    const alreadySaved = currentSnap?.exists && hasValidQuestions(currentSnap.data());
    const finalQuestions = alreadySaved ? currentSnap.data().questions : questions;

    if (!alreadySaved) {
      tx.set(batchRef, {
        batchIndex,
        status: "generated",
        count: finalQuestions.length,
        questions: finalQuestions,
        createdAt: nowMs,
      });
    }

    const allBatchesComplete = allBatchSnaps.every((snap, idx) =>
      idx === batchIndex ? true : snap?.exists && hasValidQuestions(snap.data())
    );

    let quotaChargedNow = false;
    let testsUsedToday = null;
    let testCountUsed = null;

    if (allBatchesComplete) {
      if (sessionKeyMode === "shared" && !sessData.quotaCharged) {
        const prevUser = userSnap?.exists ? userSnap.data() || {} : {};
        const prevFirst = Number(prevUser.firstTestTimestamp);
        const inWindow = Number.isFinite(prevFirst) && prevFirst > 0 && nowMs - prevFirst <= QUOTA_WINDOW_MS;
        const nextTestCount = (inWindow ? Math.max(0, Number(prevUser.testCount) || 0) : 0) + 1;
        const firstTestTimestamp = inWindow ? prevFirst : nowMs;

        tx.set(
          userRef,
          {
            testCount: nextTestCount,
            firstTestTimestamp,
            lastGeneratedAt: nowMs,
          },
          { merge: true }
        );

        const prevQuota = quotaSnap?.exists ? quotaSnap.data() || {} : {};
        const entry = prevQuota[STUDENT_TEST_QUOTA_KEY] || {};
        const usedToday = entry.date === todayKey ? Math.max(0, Number(entry.count) || 0) : 0;
        const nextCount = usedToday + 1;

        tx.set(
          quotaRef,
          {
            [STUDENT_TEST_QUOTA_KEY]: {
              date: todayKey,
              count: nextCount,
              updatedAt: nowMs,
            },
          },
          { merge: true }
        );

        tx.set(
          sessionRef,
          {
            status: "ready",
            quotaCharged: true,
            quotaChargedAt: nowMs,
            completedAt: nowMs,
          },
          { merge: true }
        );

        quotaChargedNow = true;
        testsUsedToday = nextCount;
        testCountUsed = Math.min(QUOTA_LIMIT, nextTestCount);
      } else if (sessData.status !== "ready") {
        tx.set(
          sessionRef,
          {
            status: "ready",
            completedAt: nowMs,
          },
          { merge: true }
        );
      }
    }

    return {
      statusCode: 200,
      data: {
        batchIndex,
        count: finalQuestions.length,
        questions: blindMode ? stripSecretsFromValue(finalQuestions) : finalQuestions,
        allBatchesComplete,
        quotaCharged: Boolean(sessData.quotaCharged || quotaChargedNow),
        ...(testsUsedToday !== null ? { testsUsedToday } : {}),
        ...(testCountUsed !== null ? { testCountUsed } : {}),
        ...(alreadySaved ? { cached: true } : {}),
      },
    };
  });
}

export async function runGenerateBatch(
  { db, uid, body = {}, headers = null, req = null, nowMs = Date.now() },
  {
    callGeminiFn = callGemini,
    consumeBudgetFn = consumeGlobalGeminiBudget,
    refundBudgetFn = refundGlobalGeminiBudget,
  } = {}
) {
  const sessionId = String(body?.sessionId || "").trim();
  const rawBatchIndex = body?.batchIndex;
  const batchIndex =
    typeof rawBatchIndex === "number"
      ? rawBatchIndex
      : typeof rawBatchIndex === "string" && rawBatchIndex.trim() !== ""
        ? Number(rawBatchIndex)
        : NaN;

  if (!isValidFirestoreDocId(sessionId) || !Number.isInteger(batchIndex) || batchIndex < 0) {
    return { status: 400, body: { error: "Valid sessionId and batchIndex are required." } };
  }

  const effectiveHeaders = headers || req?.headers || {};
  const reqForHeaders = req?.headers ? req : { ...(req || {}), headers: effectiveHeaders };

  return runWithIdempotency({
    db,
    collectionName: "idempotencyKeys",
    uid,
    route: "generate-batch",
    headers: effectiveHeaders,
    body,
    payloadForHash: { sessionId, batchIndex },
    nowMs,
    sanitizeResultFn: sanitizeGenerateOutcomeForCache,
    onReplayFn: async ({ status, body: cachedBody }) => {
      if (status < 200 || status >= 300) {
        return { status, body: { ...cachedBody, idempotentReplay: true } };
      }
      const sessSnap = await db.collection("sessions").doc(sessionId).get().catch(() => null);
      if (!sessSnap?.exists || sessSnap.data()?.uid !== uid) {
        return cachedBody;
      }
      const bSnap = await db
        .collection("sessions")
        .doc(sessionId)
        .collection("batches")
        .doc(String(batchIndex))
        .get()
        .catch(() => null);
      if (!bSnap?.exists) {
        return cachedBody;
      }
      const blindMode = Boolean(sessSnap.data()?.blindMode);
      const qs = Array.isArray(bSnap.data()?.questions) ? bSnap.data().questions : [];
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
      const byok = extractByokHeaders(reqForHeaders);
      let geminiOpts;
      let budgetReserved = false;
      let reservedDateKey = null;

      if (sessionKeyMode === "byok") {
        if (!byok.hasKeyHeader || !byok.keyValid) {
          return {
            status: 401,
            body: {
              invalidKey: true,
              code: "BYOK_KEY_MISSING",
              error:
                "Your Gemini API key header is missing or invalid for this BYOK session. Re-enter your key in Profile -> AI Settings.",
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

      const refundIfReserved = async () => {
        if (!budgetReserved || typeof refundBudgetFn !== "function") return;
        budgetReserved = false;
        await refundBudgetFn(db, { units: 1, nowMs, dateKey: reservedDateKey }).catch(() => {});
      };

      // Build prompt/schema BEFORE reserving global AI budget so prompt bugs return clean JSON 500 without leaking quota
      const config = session.config;
      if (!config || typeof config !== "object") {
        return { status: 400, body: { error: "Test session configuration is missing or invalid." } };
      }

      let prompt;
      let schema;
      let systemInstruction;
      let temperature;
      try {
        prompt = buildGenerationPrompt(config, {
          ...batchSpec,
          batchIndex,
          totalBatches: batches.length,
        });
        schema = getResponseSchema(config.exam, config);
        systemInstruction = getSystemPrompt(config.exam, config);
        temperature = getDefaultTemperature(config.exam);
      } catch (err) {
        console.error("generate-batch prompt build error:", err?.stack || err?.message || "unknown");
        return {
          status: 500,
          body: { error: "Failed to prepare question batch. Please try again." },
        };
      }

      if (sessionKeyMode === "shared") {
        const budget = await consumeBudgetFn(db, { units: 1, nowMs });
        if (!budget.allowed) {
          return {
            status: 503,
            body: {
              error:
                "Daily free-tier AI generation capacity reached. Please try again tomorrow or review due cards in Mistake Notebook.",
            },
          };
        }
        budgetReserved = true;
        reservedDateKey = budget.date || null;
      }

      try {
        const parsed = await callGeminiFn(prompt, schema, {
          ...geminiOpts,
          systemInstruction,
          temperature,
          timeoutMs: 18000,
          maxRetries: 1,
          deadlineMs: 55000,
          task: "generate",
          onCallTelemetry: (info) => {
            if (sessionKeyMode === "shared") {
              recordAiCallStat(db, info).catch(() => {});
              if (!info.ok && (info.statusCode === 429 || info.statusCode >= 500)) {
                recordSystemEvent(db, {
                  category: "ai",
                  severity: info.statusCode === 429 ? "warn" : "error",
                  route: "/api/generate-batch",
                  message: `${info.provider}/${info.model} HTTP ${info.statusCode}: ${info.errorMessage || "call failed"}`,
                }).catch(() => {});
              }
            }
          },
        });

        const rawQuestions = parsed?.questions;
        if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
          await refundIfReserved();
          return {
            status: 502,
            body: { error: "AI didn't return any questions for this batch. Please try again." },
          };
        }

        const questions = normalizeQuestions(config.exam, rawQuestions, config);
        if (questions.length === 0) {
          await refundIfReserved();
          return {
            status: 502,
            body: { error: "Generated questions could not be parsed. Please try again." },
          };
        }

        const saved = await commitBatchAndChargeIfComplete(db, {
          uid,
          sessionRef,
          batchRef,
          batchIndex,
          questions,
          blindMode,
          sessionKeyMode,
          nowMs,
        });

        if (saved.statusCode >= 400) {
          await refundIfReserved();
          return { status: saved.statusCode, body: { error: saved.error } };
        }
        return { status: 200, body: saved.data };
      } catch (err) {
        await refundIfReserved();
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
        console.error("generate-batch error:", err?.stack || err?.message || "unknown");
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

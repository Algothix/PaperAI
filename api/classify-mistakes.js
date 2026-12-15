import { authenticateRequest, sendJson } from "./_lib/auth.js";
import { callGemini, GeminiError } from "./_lib/gemini.js";
import { consumeUserDailyFeatureQuota, consumeGlobalGeminiBudget } from "./_lib/quotas.js";
import { extractByokHeaders } from "./_lib/byok.js";
import { DEFAULT_GEMINI_MODEL } from "../js/config.js";
import { runWithIdempotency } from "./_lib/idempotency.js";

const VALID_TAGS = new Set(["concept", "calculation", "silly"]);
const MAX_ITEMS_PER_CALL = 15;
const DAILY_CLASSIFY_LIMIT = 10;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

export const CLASSIFY_MISTAKES_SCHEMA = {
  type: "OBJECT",
  properties: {
    classifications: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: { type: "STRING" },
          tag: { type: "STRING", enum: ["concept", "calculation", "silly"] },
          rationale: { type: "STRING" },
        },
        required: ["id", "tag", "rationale"],
      },
    },
  },
  required: ["classifications"],
};

export function getClassifySystemPrompt() {
  return (
    "You are an expert Indian competitive-exam (JEE / NEET / MHT-CET) diagnostic tutor. " +
    "Classify each wrong answer into exactly one category:\n" +
    '- "concept": misunderstanding of underlying principle, formula, theorem, or NCERT fact.\n' +
    '- "calculation": correct concept/approach likely known, but arithmetic, sign, unit conversion, or algebra slip.\n' +
    '- "silly": rushed answer (often very low time spent or option misread / bubbling slip) despite trivial recall.\n' +
    "Give a crisp 6-14 word rationale per item. Return valid JSON matching the schema only."
  );
}

export function buildClassifyPrompt(items = []) {
  const compact = items.map((m) => ({
    id: String(m.id),
    subject: String(m.subject || ""),
    topic: String(m.topic || ""),
    type: String(m.type || "MCQ_SINGLE"),
    timeSec: Math.max(0, Math.round(Number(m.timeSec) || 0)),
    given: String(m.given || ""),
    correctAnswer: String(m.correctAnswer || ""),
    question: String(m.question || "").slice(0, 480),
    explanation: String(m.explanation || "").slice(0, 260),
  }));
  return `Classify why the student got these ${compact.length} exam questions wrong:\n${JSON.stringify(compact)}`;
}

export async function classifyItemsWithDeps({
  db,
  uid,
  items,
  sessionId = "",
  idempotencyKey = "",
  headers = null,
  req = null,
  geminiFn = callGemini,
  nowMs = Date.now(),
}) {
  const sanitized = (Array.isArray(items) ? items : [])
    .filter((it) => it && SAFE_ID_RE.test(String(it.id || "")))
    .slice(0, MAX_ITEMS_PER_CALL);

  if (sanitized.length === 0) {
    return { status: 400, body: { error: "Provide 1 to 15 valid mistake items with id." } };
  }

  const runCore = async () => {

  const byok = extractByokHeaders(req);
  let keyMode = byok.hasKeyHeader ? "byok" : "shared";
  let sessionModel = byok.hasModelHeader && byok.modelValid ? byok.model : DEFAULT_GEMINI_MODEL;

  // When linked to an exam/generation session, lock keyMode to that session (no shared fallback on byok; ignore headers on shared)
  const cleanSessionId = String(sessionId || "").trim();
  if (cleanSessionId && db) {
    const sessSnap = await db.collection("sessions").doc(cleanSessionId).get().catch(() => null);
    if (sessSnap && sessSnap.exists) {
      const sData = sessSnap.data() || {};
      if (sData.uid === uid) {
        keyMode = sData.keyMode === "byok" ? "byok" : "shared";
        if (keyMode === "byok") {
          sessionModel = (byok.hasModelHeader && byok.modelValid ? byok.model : "") || sData.model || DEFAULT_GEMINI_MODEL;
        }
      }
    }
  }

  let geminiOpts = { keyMode: "shared" };
  if (keyMode === "byok") {
    if (!byok.hasKeyHeader || !byok.keyValid) {
      return {
        status: 401,
        body: {
          invalidKey: true,
          code: "BYOK_KEY_MISSING",
          error: "Your Gemini API key header is missing or invalid for this BYOK session.",
        },
      };
    }
    geminiOpts = { keyMode: "byok", apiKey: byok.userKey, model: sessionModel };
  } else if (db && uid) {
    const quota = await consumeUserDailyFeatureQuota(db, uid, "classifyMistakes", DAILY_CLASSIFY_LIMIT, nowMs);
    if (!quota.allowed) {
      return { status: 429, body: { error: "Daily AI mistake-tagging limit reached (10/day). Try again tomorrow." } };
    }
    const budget = await consumeGlobalGeminiBudget(db, { units: 1, nowMs });
    if (!budget.allowed) {
      return { status: 503, body: { error: "AI tagging service daily capacity reached. Manual tags still work." } };
    }
  }

  const aiResult = await geminiFn(buildClassifyPrompt(sanitized), CLASSIFY_MISTAKES_SCHEMA, {
    ...geminiOpts,
    systemInstruction: getClassifySystemPrompt(),
    temperature: 0.2,
    maxRetries: 2,
    timeoutMs: 18000,
  });

  const rawList = Array.isArray(aiResult?.classifications) ? aiResult.classifications : [];
  const allowedIds = new Set(sanitized.map((s) => String(s.id)));
  const updates = [];

  for (const row of rawList) {
    const id = String(row?.id || "").trim();
    const tag = String(row?.tag || "").trim().toLowerCase();
    if (!allowedIds.has(id) || !VALID_TAGS.has(tag)) continue;
    updates.push({
      id,
      tag,
      tagSource: "ai",
      aiRationale: String(row?.rationale || "").trim().slice(0, 200),
      classifiedAt: nowMs,
    });
  }

  if (updates.length > 0 && db && uid) {
    const batch = db.batch();
    const mistakesCol = db.collection("users").doc(uid).collection("mistakes");
    for (const u of updates) {
      batch.set(
        mistakesCol.doc(u.id),
        {
          tag: u.tag,
          tagSource: u.tagSource,
          aiRationale: u.aiRationale,
          classifiedAt: u.classifiedAt,
        },
        { merge: true }
      );
    }
    await batch.commit();
  }

  return {
    status: 200,
    body: {
      ok: true,
      classifiedCount: updates.length,
      results: updates,
    },
  };
  };

  if (!db || !uid) {
    return runCore();
  }

  return runWithIdempotency({
    db,
    collectionName: "idempotencyKeys",
    uid,
    route: "classify-mistakes",
    headers: headers || req?.headers || {},
    body: { idempotencyKey },
    payloadForHash: {
      sessionId: String(sessionId || "").trim(),
      itemIds: sanitized.map((s) => String(s.id)),
    },
    nowMs,
    executeFn: runCore,
  });
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST" });
  if (!auth.ok) return;

  const { uid, db, body, corsHeaders } = auth;
  try {
    const out = await classifyItemsWithDeps({
      db,
      uid,
      items: body?.items,
      sessionId: body?.sessionId || "",
      idempotencyKey: body?.idempotencyKey || "",
      headers: req.headers || {},
      req,
    });
    return sendJson(res, out.status, out.body, corsHeaders);
  } catch (err) {
    const status = err instanceof GeminiError ? err.statusCode : 500;
    console.error("classify-mistakes error:", err?.message || "unknown");
    return sendJson(
      res,
      status,
      {
        error: err?.message || "Failed to classify mistakes.",
        ...(err instanceof GeminiError && err.invalidKey ? { invalidKey: true } : {}),
      },
      corsHeaders
    );
  }
}

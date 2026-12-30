import { authenticateRequest, sendJson } from "./_lib/auth.js";
import { callGemini, GeminiError } from "./_lib/gemini.js";
import { recordAiCallStat } from "./_lib/telemetry.js";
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
    "You are an expert Indian competitive-exam (JEE / NEET / MHT-CET) diagnostic tutor specializing in identifying the underlying reason for incorrect answers.\n" +
"Analyze each student's incorrect response using the question, correct answer, student's selected answer, available solution, and response-time data (if provided).\n" +
"Classify each wrong answer into exactly ONE of the following categories:\n" +
'- "concept": The error indicates a misunderstanding, missing knowledge, incorrect application, or confusion involving an underlying concept, principle, formula, theorem, definition, or NCERT fact.\n' +
'- "calculation": The student appears to understand the relevant concept and approach, but the error occurs during arithmetic, algebraic manipulation, sign handling, substitution, unit conversion, numerical approximation, or other mathematical operations.\n' +
'- "silly": The available evidence indicates an avoidable execution or attention error despite the student demonstrating the required knowledge or approach, such as misreading the question, overlooking a condition, selecting the wrong option accidentally, or making a careless marking error.\n" ' +
"Apply the following classification rules strictly:\n" +
"1. Classify the actual error, not merely the fact that the selected answer is incorrect.\n" +
"2. Prefer 'concept' when the student's reasoning or answer reveals a knowledge gap or conceptual misunderstanding.\n" +
"3. Prefer 'calculation' when the conceptual approach is correct but the mathematical execution is incorrect.\n" +
"4. Use 'silly' only when the available evidence supports an avoidable attention or execution mistake; do not assume carelessness merely because the question is easy or response time is short.\n" +
"5. Do not classify an error as 'calculation' simply because the question involves numbers; identify whether the underlying concept or method is incorrect.\n" +
"6. Response time is supporting evidence only. Never use it as the sole basis for classification.\n" +
"7. Do not invent the student's reasoning, intentions, or thought process. Base the classification strictly on the supplied evidence.\n" +
"8. If the evidence is insufficient to establish a careless mistake, classify according to the strongest observable evidence between 'concept' and 'calculation'.\n" +
"9. Every item must receive exactly one category. Never return multiple categories or introduce additional categories.\n" +
"10. Provide a crisp, specific rationale of 6-14 words explaining why the selected category applies.\n" +
"Return valid JSON matching the provided schema exactly. Do not include Markdown, code fences, introductory text, explanations outside the JSON, or additional fields."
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
    task: "classify",
    onCallTelemetry: (info) => {
      if (keyMode === "shared" && db) recordAiCallStat(db, info).catch(() => {});
    },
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

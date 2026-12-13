/**
 * POST /api/teacher/teacher-generate
 * Generates an editable AI draft question batch for an approved teacher.
 * - Uses teacher's BYOK Gemini key + model when X-User-Gemini-Key is provided (never falls back to shared key)
 * - Otherwise enforces TEACHER_AI_DRAFT_LIMIT (10 drafts per 6 hours) in teacherDraftQuotas/{uid}
 *   plus global Gemini budget protection, without touching student quotas or writing to questionBank.
 */
import { authenticateTeacher, sendJson } from "../_lib/teacher-auth.js";
import {
  TEACHER_COLLECTIONS,
  TEACHER_ALLOWED_EXAMS,
  TEACHER_AI_DRAFT_LIMIT,
  TEACHER_AI_DRAFT_WINDOW_MS,
} from "../_lib/teacher-config.js";
import { cleanPlainText, hasRejectedMarkupOrUrl } from "../_lib/teacher-validators.js";
import { sanitizeDraftQuestion } from "../_lib/teacher-questions.js";
import { callGemini, GeminiError } from "../../_lib/gemini.js";
import { extractByokHeaders } from "../../_lib/byok.js";
import { consumeGlobalGeminiBudget } from "../../_lib/quotas.js";
import {
  getSystemPrompt,
  getResponseSchema,
  getDefaultTemperature,
  buildGenerationPrompt,
  normalizeQuestions,
  VERIFY_RESPONSE_SCHEMA,
  getVerifySystemPrompt,
  buildVerificationPrompt,
  answersMatch,
} from "../../_lib/prompts.js";

const EXAM_SET = new Set(TEACHER_ALLOWED_EXAMS);
const INJECTION_RE = /(?:ignore\s+(?:all\s+)?previous|system\s+prompt|you\s+are\s+now|disregard\s+(?:rules|instructions)|return\s+json|```|<script|<\/)/i;
const VALID_DIFFICULTIES = new Set(["Easy", "Moderate", "Hard", "Mixed"]);

function sanitizeTopicsInput(rawTopicsBySubject = {}) {
  if (!rawTopicsBySubject || typeof rawTopicsBySubject !== "object" || Array.isArray(rawTopicsBySubject)) {
    return { ok: false, error: "Select at least one syllabus topic before generating." };
  }

  const cleanTopicsBySubject = {};
  let total = 0;

  for (const [rawSubj, list] of Object.entries(rawTopicsBySubject)) {
    const subj = cleanPlainText(rawSubj, { maxLen: 40 });
    if (!subj || !Array.isArray(list)) continue;
    if (INJECTION_RE.test(subj) || hasRejectedMarkupOrUrl(subj)) {
      return { ok: false, error: "Invalid subject name detected." };
    }

    const items = [];
    for (const rawItem of list.slice(0, 60)) {
      const topic = cleanPlainText(rawItem, { maxLen: 100 });
      if (!topic) continue;
      if (INJECTION_RE.test(topic) || hasRejectedMarkupOrUrl(topic)) {
        return { ok: false, error: "Invalid topic text detected." };
      }
      if (!items.includes(topic)) {
        items.push(topic);
        total += 1;
      }
      if (total >= 120) break;
    }
    if (items.length > 0) {
      cleanTopicsBySubject[subj] = items;
    }
  }

  if (total === 0) {
    return { ok: false, error: "Select at least one valid syllabus topic before generating." };
  }

  return { ok: true, topicsBySubject: cleanTopicsBySubject, totalTopics: total };
}

function normalizeSubjectCounts(rawCounts, subjects = [], totalCount = 10) {
  if (!rawCounts || typeof rawCounts !== "object" || Array.isArray(rawCounts)) {
    return null;
  }
  const out = {};
  let sum = 0;
  for (const s of subjects) {
    const n = Math.max(0, Math.min(20, Math.floor(Number(rawCounts[s]) || 0)));
    if (n > 0) {
      out[s] = n;
      sum += n;
    }
  }
  return sum === totalCount && sum > 0 ? out : null;
}

async function consumeTeacherDraftQuota(db, uid, nowMs = Date.now()) {
  const ref = db.collection(TEACHER_COLLECTIONS.DRAFT_QUOTAS).doc(uid);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() || {} : {};
    const prevReset = Number(data.resetAtMs) || 0;
    const windowExpired = !prevReset || nowMs >= prevReset;
    const used = windowExpired ? 0 : Math.max(0, Number(data.used) || 0);
    const resetAtMs = windowExpired ? nowMs + TEACHER_AI_DRAFT_WINDOW_MS : prevReset;

    if (used >= TEACHER_AI_DRAFT_LIMIT) {
      return {
        allowed: false,
        used,
        limit: TEACHER_AI_DRAFT_LIMIT,
        remaining: 0,
        resetAtMs,
        retryAfterSec: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
      };
    }

    const nextUsed = used + 1;
    tx.set(
      ref,
      {
        uid,
        used: nextUsed,
        limit: TEACHER_AI_DRAFT_LIMIT,
        resetAtMs,
        updatedAt: new Date(nowMs).toISOString(),
      },
      { merge: true }
    );

    return {
      allowed: true,
      used: nextUsed,
      limit: TEACHER_AI_DRAFT_LIMIT,
      remaining: Math.max(0, TEACHER_AI_DRAFT_LIMIT - nextUsed),
      resetAtMs,
    };
  });
}

function redactSecret(text, secret) {
  const s = String(text || "AI generation failed.");
  if (!secret) return s;
  return s.split(secret).join("[REDACTED]");
}

export async function runTeacherGenerate({
  db,
  uid,
  headers = {},
  body = {},
  nowMs = Date.now(),
  generateFn = callGemini,
  consumeGlobalBudgetFn = consumeGlobalGeminiBudget,
} = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, body: { error: "Invalid request payload." } };
  }

  const exam = String(body.exam || "jee").trim().toLowerCase();
  if (!EXAM_SET.has(exam)) {
    return { status: 400, body: { error: "Choose JEE, NEET, or MHT-CET." } };
  }

  const paper = exam === "jee" && String(body.paper || "").trim().toLowerCase() === "advanced" ? "advanced" : "main";
  const classRaw = String(body.classLevel || "both").trim().toLowerCase();
  const classStd = classRaw === "11" ? "11" : classRaw === "12" ? "12" : "both";

  const topicRes = sanitizeTopicsInput(body.topicsBySubject);
  if (!topicRes.ok) {
    return { status: 400, body: { error: topicRes.error } };
  }

  const requestedCount = Math.floor(Number(body.count ?? 10));
  if (!Number.isFinite(requestedCount) || requestedCount < 1 || requestedCount > 20) {
    return { status: 400, body: { error: "Generate between 1 and 20 questions per batch." } };
  }

  const rawDiff = cleanPlainText(body.difficulty || "Mixed", { maxLen: 24 });
  const difficulty = VALID_DIFFICULTIES.has(rawDiff) ? rawDiff : "Mixed";
  const difficultyPrompt =
    difficulty === "Mixed"
      ? "Balanced mix (~30% Easy, ~50% Moderate, ~20% Hard)"
      : difficulty;

  const byok = extractByokHeaders({ headers });
  const keyMode = byok.hasKeyHeader ? "byok" : "shared";

  if (keyMode === "byok") {
    if (!byok.keyValid) {
      return {
        status: 401,
        body: {
          code: "INVALID_BYOK_KEY",
          error: "Your Gemini API key format is invalid. Check it in Profile -> AI Settings.",
        },
      };
    }
    if (byok.hasModelHeader && !byok.modelValid) {
      return {
        status: 400,
        body: { error: "Selected Gemini model identifier is invalid." },
      };
    }
  } else {
    const quota = await consumeTeacherDraftQuota(db, uid, nowMs);
    if (!quota.allowed) {
      return {
        status: 429,
        body: {
          code: "TEACHER_DRAFT_QUOTA_EXCEEDED",
          error: `Shared AI draft limit reached (${TEACHER_AI_DRAFT_LIMIT} batches per 6 hours). Add your own Gemini key in Profile or write questions manually.`,
          quota,
        },
      };
    }

    const globalBudget = await consumeGlobalBudgetFn(db, { units: 1, nowMs });
    if (!globalBudget?.allowed) {
      return {
        status: 429,
        body: {
          code: "GLOBAL_BUDGET_REACHED",
          error: "Paper AI's shared daily Gemini limit has been reached. Try again later or use your own Gemini key in Profile.",
        },
      };
    }
  }

  const subjects = Object.keys(topicRes.topicsBySubject);
  const subjectCounts = normalizeSubjectCounts(body.subjectCounts, subjects, requestedCount);

  const genConfig = {
    exam,
    paper,
    classStd,
    subjects,
    topicsBySubject: topicRes.topicsBySubject,
    difficulty: difficultyPrompt,
  };

  const batchSpec = {
    count: requestedCount,
    batchIndex: Math.max(0, Math.floor(Number(body.batchIndex) || 0)),
    totalBatches: Math.max(1, Math.min(10, Math.floor(Number(body.totalBatches) || 1))),
    subjectCounts,
  };

  const genOpts = {
    keyMode,
    apiKey: keyMode === "byok" ? byok.userKey : undefined,
    model: keyMode === "byok" ? byok.model : undefined,
    systemInstruction: getSystemPrompt(exam),
    temperature: getDefaultTemperature(exam),
    timeoutMs: 32000,
    maxRetries: 2,
  };

  let generated;
  try {
    const prompt = buildGenerationPrompt(genConfig, batchSpec);
    generated = await generateFn(prompt, getResponseSchema(exam), genOpts);
  } catch (err) {
    const status = err instanceof GeminiError ? err.statusCode : 502;
    const msg = redactSecret(err?.message || "Failed to generate questions with Gemini.", keyMode === "byok" ? byok.userKey : "");
    return {
      status,
      body: {
        error: msg,
        ...(err?.invalidKey ? { code: "INVALID_BYOK_KEY" } : {}),
      },
    };
  }

  const rawQuestions = Array.isArray(generated?.questions) ? generated.questions : [];
  const normalized = normalizeQuestions(exam, rawQuestions, genConfig);

  if (normalized.length === 0) {
    return {
      status: 502,
      body: { error: "Gemini did not return any valid questions for the selected topics. Try again." },
    };
  }

  // Blind-solve verification pass (accept -> ai_verified, otherwise editable draft marked edited)
  const verifiedIndexes = new Set();
  try {
    const verifyPrompt = buildVerificationPrompt(genConfig, normalized);
    const verRes = await generateFn(verifyPrompt, VERIFY_RESPONSE_SCHEMA, {
      ...genOpts,
      systemInstruction: getVerifySystemPrompt(exam),
      temperature: 0.1,
      timeoutMs: 18000,
      maxRetries: 1,
    });
    const results = Array.isArray(verRes?.results) ? verRes.results : [];
    for (const item of results) {
      const idx = Number(item?.index);
      if (
        Number.isInteger(idx) &&
        idx >= 0 &&
        idx < normalized.length &&
        String(item?.verdict || "").toLowerCase() === "accept" &&
        answersMatch(normalized[idx], item?.solvedAnswer)
      ) {
        verifiedIndexes.add(idx);
      }
    }
  } catch {
    // Verification timeout/error must not lose the teacher's generated draft; leave unverified as edited.
  }

  const startOrder = Math.max(0, Math.floor(Number(body.startOrder) || 0));
  const sanitizedQuestions = normalized.map((q, idx) => {
    const isVerified = verifiedIndexes.has(idx);
    return sanitizeDraftQuestion(
      {
        ...q,
        origin: isVerified ? "ai_verified" : "edited",
        verified: isVerified,
      },
      startOrder + idx
    );
  });

  return {
    status: 200,
    body: {
      ok: true,
      keyMode,
      verifiedCount: sanitizedQuestions.filter((q) => q.verified).length,
      questions: sanitizedQuestions,
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateTeacher(req, res, { allowedMethod: "POST" });
  if (!auth.ok) return;

  const { db, uid, body, corsHeaders } = auth;
  const out = await runTeacherGenerate({
    db,
    uid,
    headers: req.headers || {},
    body: body || {},
  });
  return sendJson(res, out.status, out.body, {
    ...corsHeaders,
    "Cache-Control": "no-store",
  });
}

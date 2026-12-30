import crypto from "node:crypto";
import { authenticateRequest, sendJson } from "../_lib/auth.js";
import {
  readSeenIds,
  appendSeenIds,
  queryBankQuestions,
  markBankQuestionsServed,
} from "../_lib/bank.js";
import { EXAM_CONFIG, SYLLABUS } from "../../js/exam-config.js";
import {
  DEFAULT_GEMINI_MODEL,
  BYOK_MODEL_RE,
  HOURLY_BYOK_SESSION_CAP,
  QUOTA_LIMIT,
  QUOTA_WINDOW_MS,
  BANK_FIRST_SHARE,
} from "../../js/config.js";
import { stripSecretsFromValue } from "../_lib/exam-engine.js";
import { extractByokHeaders, enforceHourlySessionCap } from "../_lib/byok.js";
import { runWithIdempotency } from "../_lib/idempotency.js";
import { recordActivityEvent } from "../_lib/telemetry.js";
import { resolveBankKey, resolvePaperPart, getMarksScheme } from "../_lib/exam-patterns.js";

const INJECTION_RE = /(?:ignore\s+(?:all\s+)?previous|system\s+prompt|you\s+are\s+now|disregard\s+(?:rules|instructions)|return\s+json|```|<script|<\/)/i;

export function sanitizeTopicLabel(raw) {
  const rawStr = String(raw || "");
  if (INJECTION_RE.test(rawStr)) return "";
  const clean = rawStr
    .replace(/[\r\n\t<>`{}[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  if (clean.length < 2) return "";
  return clean;
}

export function sanitizeSubjectsForExam(exam, rawSubjects = {}, group = "") {
  const examMeta = EXAM_CONFIG[exam] || {};
  const groupKey = String(group || "").toUpperCase();
  const groupSubjects = examMeta.subjectsByGroup?.[groupKey];
  const fallbackGroupUnion = examMeta.subjectsByGroup
    ? Object.values(examMeta.subjectsByGroup).flat()
    : [];
  const allowedSubjects = new Set(
    Array.isArray(groupSubjects) && groupSubjects.length > 0
      ? groupSubjects
      : Array.isArray(examMeta.subjects) && examMeta.subjects.length > 0
      ? examMeta.subjects
      : fallbackGroupUnion
  );
  const syllabusForExam = SYLLABUS[exam] || {};
  const canonicalTopicsBySubj = new Map();
  for (const clsObj of Object.values(syllabusForExam)) {
    for (const [subj, list] of Object.entries(clsObj || {})) {
      if (!canonicalTopicsBySubj.has(subj)) canonicalTopicsBySubj.set(subj, new Map());
      const m = canonicalTopicsBySubj.get(subj);
      for (const t of Array.isArray(list) ? list : []) {
        m.set(String(t).toLowerCase(), t);
      }
    }
  }

  const out = {};
  let totalCount = 0;
  for (const [rawSubj, list] of Object.entries(rawSubjects || {})) {
    const subj = rawSubj === "Mathematics" ? "Maths" : rawSubj;
    if (!allowedSubjects.has(subj) || !Array.isArray(list)) continue;
    const subjCanon = canonicalTopicsBySubj.get(subj);
    const cleaned = [];
    for (const rawTopic of list.slice(0, 40)) {
      const clean = sanitizeTopicLabel(rawTopic);
      if (!clean) continue;
      // Normalize to canonical syllabus name when matched, otherwise keep safe sanitized string
      const canonical = subjCanon?.get(clean.toLowerCase()) || clean;
      if (!cleaned.includes(canonical)) {
        cleaned.push(canonical);
        totalCount += 1;
      }
      if (totalCount >= 60) break;
    }
    if (cleaned.length > 0) {
      out[subj] = [...new Set([...(out[subj] || []), ...cleaned])];
    }
  }
  return { subjects: out, totalSelectedTopics: totalCount };
}

class QuotaExceededError extends Error {
  constructor(message, resetAt, used) {
    super(message);
    this.name = "QuotaExceededError";
    this.resetAt = resetAt;
    this.used = used;
  }
}

export function computeSubjectTotals(config) {
  const { exam, group, numQuestions, subjects } = config;
  const selectedSubjects = Object.entries(subjects || {})
    .filter(([, topics]) => Array.isArray(topics) && topics.length > 0)
    .map(([name]) => name);

  const subjectTotals = {};
  if (exam === "mhtcet" && numQuestions === 150) {
    const order = group === "PCM" ? ["Physics", "Chemistry", "Maths"] : ["Physics", "Chemistry", "Biology"];
    order.forEach((s) => {
      subjectTotals[s] = 50;
    });
  } else {
    const base = Math.floor(numQuestions / selectedSubjects.length);
    let rem = numQuestions % selectedSubjects.length;
    selectedSubjects.forEach((s) => {
      subjectTotals[s] = base + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
    });
  }
  return subjectTotals;
}

export function computeBankSubjectCaps(numQuestions, subjectTotals = {}, share = BANK_FIRST_SHARE) {
  const total = Math.max(0, Number(numQuestions) || 0);
  const clampedShare = Math.max(0, Math.min(1, Number(share) || 0));
  const cap = Math.max(0, Math.min(total, Math.floor(total * clampedShare)));
  if (cap === 0 || total === 0) return { cap: 0, subjectCaps: {} };

  const entries = Object.entries(subjectTotals || {}).filter(([, n]) => Number(n) > 0);
  if (entries.length === 0) return { cap, subjectCaps: {} };

  const subjectCaps = {};
  let allocated = 0;
  for (const [subj, rawTarget] of entries) {
    const target = Number(rawTarget) || 0;
    const portion = Math.min(target, Math.floor((target / total) * cap));
    subjectCaps[subj] = portion;
    allocated += portion;
  }

  let rem = cap - allocated;
  let guard = 0;
  while (rem > 0 && guard < entries.length * 4) {
    const [subj, rawTarget] = entries[guard % entries.length];
    if (subjectCaps[subj] < (Number(rawTarget) || 0)) {
      subjectCaps[subj] += 1;
      rem -= 1;
    }
    guard += 1;
  }
  return { cap, subjectCaps };
}

export function buildBatchPlan(config, bankQuestions = []) {
  const numQuestions = Number(config.numQuestions) || 0;
  const subjectTotals = computeSubjectTotals(config);

  // Subtract bank questions from target per subject
  const remaining = { ...subjectTotals };
  for (const bq of bankQuestions) {
    if (remaining[bq.subject] > 0) {
      remaining[bq.subject] -= 1;
    }
  }

  const generateCount = Math.max(
    0,
    Object.values(remaining).reduce((sum, n) => sum + Math.max(0, n), 0)
  );

  const batches = [];
  if (generateCount > 0) {
    const nonZero = {};
    Object.entries(remaining).forEach(([s, n]) => {
      if (n > 0) nonZero[s] = n;
    });
    batches.push({
      batchIndex: 0,
      count: generateCount,
      subjectCounts: nonZero,
    });
  }

  return {
    totalQuestions: numQuestions,
    bankCount: bankQuestions.length,
    generateCount,
    totalBatches: batches.length,
    batches,
  };
}

export async function enforceOrReadQuota(db, uid, email = "", { chargeQuota = true, now = Date.now() } = {}) {
  const userRef = db.collection("users").doc(uid);

  if (!chargeQuota) {
    const snap = await userRef.get();
    const data = snap.exists ? snap.data() || {} : {};
    const prevFirst = Number(data.firstTestTimestamp);
    const inWindow = Number.isFinite(prevFirst) && prevFirst > 0 && now - prevFirst <= QUOTA_WINDOW_MS;
    const rawUsed = inWindow ? Math.max(0, Number(data.testCount) || 0) : 0;
    const used = Math.min(QUOTA_LIMIT, rawUsed);
    const firstTestTimestamp = inWindow ? prevFirst : now;
    return {
      used,
      rawUsed,
      limit: QUOTA_LIMIT,
      remaining: Math.max(0, QUOTA_LIMIT - rawUsed),
      resetAt: firstTestTimestamp + QUOTA_WINDOW_MS,
      charged: false,
    };
  }

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);

    let testCount = 0;
    let firstTestTimestamp = now;

    if (snap.exists) {
      const data = snap.data() || {};
      const prevFirst = Number(data.firstTestTimestamp);
      if (Number.isFinite(prevFirst) && prevFirst > 0 && now - prevFirst <= QUOTA_WINDOW_MS) {
        firstTestTimestamp = prevFirst;
        testCount = Math.max(0, Number(data.testCount) || 0);
      } else {
        testCount = 0;
        firstTestTimestamp = now;
      }
    }

    if (testCount >= QUOTA_LIMIT) {
      const resetAt = firstTestTimestamp + QUOTA_WINDOW_MS;
      const remainingMs = Math.max(0, resetAt - now);
      const hours = Math.floor(remainingMs / (1000 * 60 * 60));
      const mins = Math.ceil((remainingMs % (1000 * 60 * 60)) / (1000 * 60));
      throw new QuotaExceededError(
        `You have used your ${QUOTA_LIMIT} tests for now (resets in ${hours}h ${mins}m). Revise your mistakes or try Most Missed Questions while you wait.`,
        resetAt,
        Math.min(QUOTA_LIMIT, testCount)
      );
    }

    const nextCount = testCount + 1;
    tx.set(
      userRef,
      {
        testCount: nextCount,
        firstTestTimestamp,
        lastGeneratedAt: now,
        email: email || "",
      },
      { merge: true }
    );

    return {
      used: Math.min(QUOTA_LIMIT, nextCount),
      rawUsed: nextCount,
      limit: QUOTA_LIMIT,
      remaining: Math.max(0, QUOTA_LIMIT - nextCount),
      resetAt: firstTestTimestamp + QUOTA_WINDOW_MS,
      charged: true,
    };
  });
}

async function queryUserMistakesForDaily(db, uid, { exam, selectedSubjects = [], limit = 5, excludeIds = new Set() } = {}) {
  try {
    const snap = await db.collection("users").doc(uid).collection("mistakes").limit(40).get();
    const rows = [];
    const allowedSubj = new Set(selectedSubjects.map((s) => String(s).toLowerCase()));
    snap.forEach((docSnap) => {
      const d = docSnap.data() || {};
      if (d.resolved === true) return;
      if (d.exam && String(d.exam).toLowerCase() !== exam) return;
      if (!d.question || !Array.isArray(d.options) || d.options.length < 2) return;
      if (allowedSubj.size > 0 && d.subject && !allowedSubj.has(String(d.subject).toLowerCase())) return;
      const bankId = String(d.bankId || docSnap.id || "");
      if (excludeIds.has(bankId)) return;
      rows.push({
        bankId,
        subject: d.subject || selectedSubjects[0] || "Physics",
        topic: d.topic || "Mixed Revision",
        type: d.type || "MCQ_SINGLE",
        difficulty: d.difficulty || "Moderate",
        question: d.question,
        options: d.options,
        correctAnswer: d.correctAnswer ?? "",
        explanation: d.explanation || "",
        verified: true,
        fromMistakes: true,
        nextReviewAt: Number(d.nextReviewAt) || 0,
      });
    });
    rows.sort((a, b) => a.nextReviewAt - b.nextReviewAt);
    return rows.slice(0, limit);
  } catch {
    return [];
  }
}

export async function runSessionStart(
  { db, uid, email = "", body = {}, headers = null, req = null, now = Date.now() },
  {
    readSeenIdsFn = readSeenIds,
    appendSeenIdsFn = appendSeenIds,
    queryBankQuestionsFn = queryBankQuestions,
    markBankQuestionsServedFn = markBankQuestionsServed,
    enforceHourlyCapFn = enforceHourlySessionCap,
  } = {}
) {
  const exam = String(body.exam || "").toLowerCase();
  if (!["jee", "neet", "mhtcet"].includes(exam)) {
    return { status: 400, body: { error: "Invalid exam type." } };
  }

  const byok = extractByokHeaders(req);
  if (byok.hasKeyHeader && !byok.keyValid) {
    return { status: 400, body: { error: "Invalid Gemini API key header format." } };
  }
  const keyMode = byok.hasKeyHeader && byok.keyValid ? "byok" : "shared";
  if (keyMode === "byok" && byok.hasModelHeader && !byok.modelValid) {
    return { status: 400, body: { error: "Invalid Gemini model name." } };
  }
  const envSharedModel = String(process.env.GEMINI_MODEL || "").trim();
  const resolvedSharedModel =
    envSharedModel && BYOK_MODEL_RE.test(envSharedModel) ? envSharedModel : DEFAULT_GEMINI_MODEL;
  const sessionModel =
    keyMode === "byok" ? byok.model || DEFAULT_GEMINI_MODEL : resolvedSharedModel;

  const numQuestions = Number(body.numQuestions);
  if (!Number.isInteger(numQuestions) || numQuestions < 1 || numQuestions > 180) {
    return { status: 400, body: { error: "Question count must be an integer between 1 and 180." } };
  }

  const rawSubjects = body.subjects && typeof body.subjects === "object" ? body.subjects : {};
  const { subjects, totalSelectedTopics } = sanitizeSubjectsForExam(exam, rawSubjects, body.group);
  if (totalSelectedTopics === 0) {
    return { status: 400, body: { error: "Select at least one valid syllabus topic before generating a test." } };
  }

  const safeDifficulty = sanitizeTopicLabel(body.difficulty || "Moderate") || "Moderate";
  const allowedSubjSet = new Set(Object.keys(subjects));

  const mode =
    body.mode === "weak"
      ? "weak"
      : body.mode === "revision"
      ? "revision"
      : body.mode === "daily"
      ? "daily"
      : "normal";
  const adaptiveTargets =
    (mode === "weak" || mode === "daily") && Array.isArray(body.adaptiveTargets)
      ? body.adaptiveTargets
          .slice(0, 20)
          .filter((t) => t && allowedSubjSet.has(String(t.subject)) && sanitizeTopicLabel(t.topic))
          .map((t) => ({
            subject: String(t.subject),
            topic: sanitizeTopicLabel(t.topic),
            count: Math.max(1, Math.min(50, Number(t.count) || 1)),
            bucket: t.bucket === "reinforce" ? "reinforce" : "weak",
          }))
      : [];

  const resolvedPaper = exam === "jee" ? (body.paper === "advanced" ? "advanced" : "main") : null;
  const resolvedBankKey = resolveBankKey({ exam, paper: resolvedPaper });
  const resolvedPaperPart = resolvedBankKey === "jee_advanced" ? resolvePaperPart({ paperPart: body.paperPart }) : null;
  const config = {
    exam,
    paper: resolvedPaper,
    ...(exam === "jee" ? { bankKey: resolvedBankKey, marksScheme: getMarksScheme(resolvedBankKey) } : {}),
    ...(resolvedPaperPart ? { paperPart: resolvedPaperPart } : {}),
    classStd: body.classStd ? sanitizeTopicLabel(body.classStd).slice(0, 30) : body.class ? sanitizeTopicLabel(body.class).slice(0, 30) : "",
    group: body.group === "PCB" ? "PCB" : body.group === "PCM" ? "PCM" : null,
    subjects,
    numQuestions,
    difficulty: safeDifficulty,
    mode,
    ...(adaptiveTargets.length > 0 ? { adaptiveTargets } : {}),
  };

  const selectedSubjects = Object.entries(subjects)
    .filter(([, list]) => Array.isArray(list) && list.length > 0)
    .map(([name]) => name);
  const selectedTopics = Object.values(subjects)
    .flat()
    .filter(Boolean);
  const subjectTotals = computeSubjectTotals(config);

  return runWithIdempotency({
    db,
    collectionName: "idempotencyKeys",
    uid,
    route: "session-start",
    headers: headers || req?.headers || {},
    body,
    payloadForHash: { config, keyMode, sessionModel },
    nowMs: now,
    onReplayFn: async ({ body: cachedBody }) => {
      const sid = String(cachedBody?.sessionId || "").trim();
      if (!sid) return cachedBody;
      const snap = await db.collection("sessions").doc(sid).get().catch(() => null);
      if (!snap || !snap.exists) return cachedBody;
      const doc = snap.data() || {};
      const qs = Array.isArray(doc.bankQuestions) ? doc.bankQuestions : [];
      return {
        ...cachedBody,
        bankQuestions: doc.blindMode ? stripSecretsFromValue(qs) : qs,
      };
    },
    executeFn: async () => {
      if (keyMode === "byok") {
        try {
          const hourly = await enforceHourlyCapFn(db, uid, { cap: HOURLY_BYOK_SESSION_CAP, nowMs: now });
          if (!hourly.allowed) {
        return {
          status: 429,
          body: {
            code: "HOURLY_SESSION_CAP",
            error: `Hourly session cap reached (${HOURLY_BYOK_SESSION_CAP} tests/hour) to protect free hosting. Please wait a bit before starting another test.`,
            resetAt: hourly.resetAt,
          },
        };
      }
    } catch (err) {
      console.error("Hourly cap check failed:", err?.message || "unknown");
      return {
        status: 503,
        body: { error: "Unable to verify session limit right now. Please try again shortly." },
      };
    }
  }

  let quotaSummary;
  let bankQuestions = [];
  let plan;

  if (mode === "daily") {
    // Daily challenge pulls mistakes + verified bank first, charging quota only if AI generation is needed
    const seenIds = await readSeenIdsFn(db, uid);
    const mistakeQuestions = await queryUserMistakesForDaily(db, uid, {
      exam,
      selectedSubjects,
      limit: numQuestions,
      excludeIds: new Set(),
    });
    const combinedIds = new Set(seenIds);
    mistakeQuestions.forEach((m) => combinedIds.add(m.bankId));

    const remainingNeeded = Math.max(0, numQuestions - mistakeQuestions.length);
    const extraBank =
      remainingNeeded > 0
        ? await queryBankQuestionsFn(db, {
            exam,
            classStd: config.classStd,
            subjects: selectedSubjects,
            topics: selectedTopics,
            difficulty: config.difficulty,
            limit: remainingNeeded,
            excludeIds: combinedIds,
            subjectTotals,
          })
        : [];

    bankQuestions = [...mistakeQuestions, ...extraBank].slice(0, numQuestions);
    plan = buildBatchPlan(config, bankQuestions);

    try {
      // Read-only check here; generate-batch.js charges users/{uid}.testCount atomically only once all batches succeed.
      quotaSummary = await enforceOrReadQuota(db, uid, email, {
        chargeQuota: false,
        now,
      });
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        return {
          status: 429,
          body: {
            error: err.message,
            quota: { used: err.used, limit: QUOTA_LIMIT, remaining: 0, resetAt: err.resetAt },
          },
        };
      }
      return {
        status: 503,
        body: { error: "Unable to verify generation quota right now. Please try again shortly." },
      };
    }
  } else {
    // Standard / Weak mode: read-only server-time quota check (actual charge happens once in generate-batch.js upon completion)
    try {
      quotaSummary = await enforceOrReadQuota(db, uid, email, { chargeQuota: false, now });
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        return {
          status: 429,
          body: {
            error: err.message,
            quota: { used: err.used, limit: QUOTA_LIMIT, remaining: 0, resetAt: err.resetAt },
          },
        };
      }
      console.error("Quota transaction failed (failing closed):", err?.message || err);
      return {
        status: 503,
        body: { error: "Unable to verify generation quota right now. Please try again shortly." },
      };
    }

    const seenIds = await readSeenIdsFn(db, uid);
    const { cap: bankCap, subjectCaps: bankSubjectCaps } = computeBankSubjectCaps(
      numQuestions,
      subjectTotals,
      BANK_FIRST_SHARE
    );
    bankQuestions =
      bankCap > 0
        ? (
            await queryBankQuestionsFn(db, {
              exam,
              paper: config.paper,
              bankKey: resolvedBankKey,
              classStd: config.classStd,
              subjects: selectedSubjects,
              topics: selectedTopics,
              difficulty: config.difficulty,
              limit: bankCap,
              excludeIds: seenIds,
              subjectTotals: bankSubjectCaps,
            })
          ).slice(0, bankCap)
        : [];
    plan = buildBatchPlan(config, bankQuestions);
  }

  const servedRealBankIds = bankQuestions.filter((q) => !q.fromMistakes && q.bankId).map((q) => q.bankId);
  if (servedRealBankIds.length > 0) {
    await Promise.all([
      appendSeenIdsFn(db, uid, servedRealBankIds),
      markBankQuestionsServedFn(db, servedRealBankIds),
    ]);
  }

  const blindMode = Boolean(
    body.blindMode === true ||
      String(body.examMode || "").toLowerCase() === "strict" ||
      String(body.examMode || "").toLowerCase() === "simulator"
  );
  const isBankOnlyReady = plan.generateCount === 0 && bankQuestions.length > 0;
  if (isBankOnlyReady) {
    // 100% bank-served paper skips generate-batch, so read/verify quota without burning live AI budget
    quotaSummary = {
      ...quotaSummary,
      servedFromBank: true,
    };
  }
  const sessionId = crypto.randomUUID();
  try {
    await db.collection("sessions").doc(sessionId).set({
      uid,
      createdAt: now,
      status: isBankOnlyReady ? "ready" : "active",
      blindMode,
      keyMode,
      model: sessionModel,
      config,
      plan,
      bankQuestions,
      bankIds: servedRealBankIds,
      ...(isBankOnlyReady ? { completedAt: now, servedFromBank: true } : {}),
    });
  } catch (err) {
    console.error("Failed to persist session:", err?.message || err);
    return { status: 500, body: { error: "Could not initialize test session." } };
  }

  recordActivityEvent(db, { uid, type: "test_generated", exam, sessionId, nowMs: now }).catch(() => {});

  return {
    status: 200,
    body: {
      sessionId,
      keyMode,
      model: sessionModel,
      quota: {
        ...quotaSummary,
        keyMode,
      },
      bankQuestions: blindMode ? stripSecretsFromValue(bankQuestions) : bankQuestions,
      plan,
    },
  };
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST" });
  if (!auth.ok) return;

  const { uid, email, db, body, corsHeaders } = auth;
  const out = await runSessionStart({ db, uid, email, body: body || {}, headers: req.headers || {}, req });
  return sendJson(res, out.status, out.body, corsHeaders);
}

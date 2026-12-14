import { authenticateTeacher, sendJson } from "../_lib/teacher-auth.js";
import {
  TEACHER_COLLECTIONS,
  TEACHER_TEST_STATUSES,
  TEACHER_ALLOWED_EXAMS,
  TEACHER_ACCESS_MODES,
  TEACHER_MAX_ACTIVE_TESTS,
  TEACHER_WEEKLY_TEST_LIMIT,
  TEACHER_MAX_QUESTIONS_PER_TEST,
  TEACHER_MIN_DURATION_MIN,
  TEACHER_MAX_DURATION_MIN,
  TEACHER_DEFAULT_TIMEZONE,
} from "../_lib/teacher-config.js";
import { consumeTeacherWeeklyQuota, readTeacherWeeklyQuota } from "../_lib/teacher-weekly-quota.js";
import { cleanPlainText, hasRejectedMarkupOrUrl } from "../_lib/teacher-validators.js";
import {
  SAFE_TEST_ID_RE,
  countTeacherOwnedTests,
  formatTeacherTestSummary,
  generateTestId,
  computeResultsReleaseAt,
} from "../_lib/teacher-tests.js";
import { sanitizeDraftQuestion } from "../_lib/teacher-questions.js";
import { sanitizeMarkingScheme, computeMaxMarksForQuestions } from "../_lib/teacher-scoring.js";

const VALID_METHODS = new Set(["manual", "ai"]);
const VALID_CLASSES = new Set(["11", "12", "both"]);
const EXAM_SET = new Set(TEACHER_ALLOWED_EXAMS);
const ACCESS_SET = new Set(Object.values(TEACHER_ACCESS_MODES));

function sanitizeTopicsBySubject(raw = {}) {
  const out = {};
  let total = 0;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { topicsBySubject: out, topics: [], topicsCount: 0 };
  }
  const flat = [];
  for (const [rawSubj, list] of Object.entries(raw)) {
    const subj = cleanPlainText(rawSubj, { maxLen: 40 });
    if (!subj || !Array.isArray(list)) continue;
    const cleaned = [];
    for (const item of list.slice(0, 60)) {
      const t = cleanPlainText(item, { maxLen: 100 });
      if (t && !hasRejectedMarkupOrUrl(t) && !cleaned.includes(t)) {
        cleaned.push(t);
        flat.push(`${subj}: ${t}`);
        total += 1;
      }
      if (total >= 120) break;
    }
    if (cleaned.length > 0) out[subj] = cleaned;
  }
  return { topicsBySubject: out, topics: flat, topicsCount: total };
}

export async function runTeacherDraftSave({ db, uid, body = {}, nowMs = Date.now() } = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const rawTestId = String(body?.testId || "").trim();
  const isNew = !rawTestId;
  if (!isNew && !SAFE_TEST_ID_RE.test(rawTestId)) {
    return { status: 400, body: { error: "Invalid testId format." } };
  }

  let testRef;
  let existingDoc = null;
  let existingQById = new Map();

  let createdQuota = null;
  if (isNew) {
    const activeCount = await countTeacherOwnedTests(db, uid);
    if (activeCount >= TEACHER_MAX_ACTIVE_TESTS) {
      return {
        status: 429,
        body: { error: `Maximum ${TEACHER_MAX_ACTIVE_TESTS} active tests reached. Archive or delete an old test first.` },
      };
    }
    const weeklyQuota = await consumeTeacherWeeklyQuota(db, uid, "test_create", nowMs);
    if (!weeklyQuota.allowed) {
      return {
        status: 429,
        body: {
          code: "TEACHER_WEEKLY_TEST_LIMIT_EXCEEDED",
          error: `Weekly limit reached (${TEACHER_WEEKLY_TEST_LIMIT} tests per week). You can still edit existing drafts or wait until next week.`,
          quota: weeklyQuota,
        },
      };
    }
    createdQuota = weeklyQuota;
    const newId = generateTestId();
    testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(newId);
  } else {
    testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(rawTestId);
    const snap = await testRef.get();
    if (!snap.exists) {
      return { status: 404, body: { error: "Draft test not found." } };
    }
    existingDoc = snap.data() || {};
    if (existingDoc.ownerUid !== uid) {
      return { status: 403, body: { error: "You do not have permission to edit this test." } };
    }
    if (Number(existingDoc.counts?.started) > 0) {
      return {
        status: 409,
        body: {
          code: "TEST_LOCKED_AFTER_ATTEMPTS",
          error: "Editing is locked once students have started this test. Use Duplicate to create a new editable copy.",
        },
      };
    }
    const qSnap = await testRef.collection("questions").limit(TEACHER_MAX_QUESTIONS_PER_TEST + 20).get().catch(() => null);
    for (const qd of qSnap?.docs || []) {
      existingQById.set(qd.id, qd.data() || {});
    }
  }

  const exam = String(body?.exam || existingDoc?.exam || "jee").trim().toLowerCase();
  if (!EXAM_SET.has(exam)) {
    return { status: 400, body: { error: "Invalid exam. Supported: jee, neet, mhtcet." } };
  }

  const paper = exam === "jee" ? (body?.paper === "advanced" ? "advanced" : "main") : null;
  const group = exam === "mhtcet" ? (body?.group === "PCB" ? "PCB" : "PCM") : null;
  const rawCls = String(body?.classLevel || existingDoc?.classLevel || "12").trim().toLowerCase();
  const classLevel = VALID_CLASSES.has(rawCls) ? rawCls : "12";

  const rawMethod = String(body?.method || existingDoc?.method || "manual").trim().toLowerCase();
  const method = VALID_METHODS.has(rawMethod) ? rawMethod : "manual";

  const title = cleanPlainText(body?.title ?? existingDoc?.title ?? "Untitled Mock Test", { maxLen: 120 }) || "Untitled Mock Test";
  const instructions = cleanPlainText(body?.instructions ?? existingDoc?.settings?.instructions ?? "", {
    maxLen: 2000,
    singleLine: false,
  });

  const rawDurMin = Number(body?.durationMin ?? Math.round((Number(existingDoc?.settings?.durationSec) || 3600) / 60));
  const durationMin = Number.isFinite(rawDurMin)
    ? Math.max(TEACHER_MIN_DURATION_MIN, Math.min(TEACHER_MAX_DURATION_MIN, Math.round(rawDurMin)))
    : 60;
  const durationSec = durationMin * 60;

  const { topicsBySubject, topics, topicsCount } =
    body?.topicsBySubject !== undefined
      ? sanitizeTopicsBySubject(body.topicsBySubject)
      : {
          topicsBySubject: existingDoc?.topicsBySubject || {},
          topics: existingDoc?.topics || [],
          topicsCount: Number(existingDoc?.topicsCount) || 0,
        };

  const marking = sanitizeMarkingScheme(body?.marking ?? existingDoc?.marking ?? {}, exam, paper || "main");

  const rawQuestions = Array.isArray(body?.questions) ? body.questions : null;
  let finalQuestions = [];
  if (rawQuestions !== null) {
    if (rawQuestions.length > TEACHER_MAX_QUESTIONS_PER_TEST) {
      return { status: 400, body: { error: `Maximum ${TEACHER_MAX_QUESTIONS_PER_TEST} questions allowed per test.` } };
    }
    finalQuestions = rawQuestions.map((q, idx) => sanitizeDraftQuestion(q, idx, existingQById.get(q?.id) || null));
  } else {
    finalQuestions = [...existingQById.values()].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  }

  const maxMarks = computeMaxMarksForQuestions(finalQuestions, marking, exam);

  const rawAccess = String(body?.accessMode || existingDoc?.accessMode || TEACHER_ACCESS_MODES.OPEN).trim().toLowerCase();
  const accessMode = ACCESS_SET.has(rawAccess) ? rawAccess : TEACHER_ACCESS_MODES.OPEN;

  const incomingWin = body?.window && typeof body.window === "object" ? body.window : existingDoc?.window || null;
  let draftWindow = null;
  if (incomingWin) {
    const opensAt = Number(incomingWin.opensAt) || null;
    const closesAt = Number(incomingWin.closesAt) || null;
    const hardStop = Boolean(incomingWin.hardStop);
    const tz = cleanPlainText(incomingWin.tz || TEACHER_DEFAULT_TIMEZONE, { maxLen: 64 }) || TEACHER_DEFAULT_TIMEZONE;
    draftWindow = {
      opensAt,
      closesAt,
      hardStop,
      resultsReleaseAt: closesAt ? computeResultsReleaseAt({ closesAt, durationSec, hardStop }) : null,
      tz,
    };
  }

  const requestedExamMode = String(body?.examMode || existingDoc?.settings?.examMode || "strict").toLowerCase();
  const examMode = requestedExamMode === "simulator" ? "simulator" : "strict";
  const releaseAnswerKey =
    typeof body?.releaseAnswerKey === "boolean"
      ? body.releaseAnswerKey
      : existingDoc?.settings?.releaseAnswerKey !== false;

  const testPayload = {
    ownerUid: uid,
    title,
    exam,
    paper,
    group,
    classLevel,
    topics,
    topicsBySubject,
    topicsCount,
    method,
    status: existingDoc?.status || TEACHER_TEST_STATUSES.DRAFT,
    settings: {
      durationSec,
      durationMin,
      instructions,
      shuffle: true,
      releaseAnswerKey,
      examMode,
    },
    marking,
    window: draftWindow,
    accessMode,
    shareCode: existingDoc?.shareCode || "",
    linkEnabled: Boolean(existingDoc?.linkEnabled),
    questionCount: finalQuestions.length,
    maxMarks,
    saveToBank: Boolean(body?.saveToBank ?? existingDoc?.saveToBank),
    bankConsentAt: existingDoc?.bankConsentAt || null,
    counts: existingDoc?.counts || { started: 0, submitted: 0, scorePctSum: 0 },
    createdAt: existingDoc?.createdAt || nowMs,
    updatedAt: nowMs,
    publishedAt: existingDoc?.publishedAt || null,
  };

  const batch = typeof db.batch === "function" ? db.batch() : null;
  const newIds = new Set(finalQuestions.map((q) => q.id));

  if (batch) {
    batch.set(testRef, testPayload, { merge: true });
    if (rawQuestions !== null) {
      for (const oldId of existingQById.keys()) {
        if (!newIds.has(oldId)) {
          batch.delete(testRef.collection("questions").doc(oldId));
        }
      }
      for (const q of finalQuestions) {
        batch.set(testRef.collection("questions").doc(q.id), { ...q, updatedAt: nowMs });
      }
    }
    await batch.commit();
  } else {
    await testRef.set(testPayload, { merge: true });
    if (rawQuestions !== null) {
      for (const oldId of existingQById.keys()) {
        if (!newIds.has(oldId)) {
          await testRef.collection("questions").doc(oldId).delete().catch(() => {});
        }
      }
      await Promise.all(
        finalQuestions.map((q) => testRef.collection("questions").doc(q.id).set({ ...q, updatedAt: nowMs }))
      );
    }
  }

  const quotaSnapshot = await readTeacherWeeklyQuota(db, uid, nowMs);
  return {
    status: 200,
    body: {
      ok: true,
      test: formatTeacherTestSummary(testRef.id, testPayload, nowMs),
      questions: finalQuestions,
      quota: quotaSnapshot,
      ...(createdQuota ? { createdQuota } : {}),
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateTeacher(req, res, {
    allowedMethod: "POST",
    maxBodyBytes: 1024 * 1024,
  });
  if (!auth.ok) return;

  const { db, uid, body, corsHeaders } = auth;
  const out = await runTeacherDraftSave({ db, uid, body: body || {} });
  return sendJson(res, out.status, out.body, corsHeaders);
}

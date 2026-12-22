/**
 * Server-side Pi exam session lifecycle:
 * - Creates exam_sessions/{sessionId} with stripped questions (NO answer keys)
 * - Stores answerKeyMap & solutionsMap in admin-SDK-only exam_sessions_private/{sessionId}
 * - Provides getPiExamSession (strips keys for active strict/simulator sessions)
 * - Provides recordSessionViolation (server-side Strict/Simulator proctoring log)
 * - Submits inside a Firestore transaction (active -> submitted) to block double-submit
 * - Grades strictly against exam_sessions_private/{sessionId} via lib/shared/marking.js
 * - Syncs users/{uid}/attempts/{sessionId}, users/{uid}/mastery/{conceptOrChapterId},
 *   questions|question_variants stats + accuracyRate, and legacy users/{uid} fields
 */

import { randomUUID } from "node:crypto";
import { scorePiExam } from "../shared/marking.js";
import { normalizeExamId, getExamMetadata, toLegacyExamKey } from "../shared/syllabus.js";
import { applyAttemptToMastery } from "./bkt.js";

const DEFAULT_GRACE_SEC = 20;

function shuffleCopy(arr = []) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function stripAnswerKey(questions = []) {
  return (Array.isArray(questions) ? questions : []).map((q) => {
    const copy = { ...q };
    delete copy.answer;
    delete copy.correctAnswer;
    delete copy.solution;
    delete copy.explanation;
    delete copy.hint;
    delete copy.numericTolerance;
    return copy;
  });
}

function buildPrivateSessionMaps(questions = []) {
  const answerKeyMap = {};
  const solutionsMap = {};
  questions.forEach((q, idx) => {
    const key = q.id || String(idx);
    answerKeyMap[key] = {
      id: q.id || key,
      index: idx,
      questionType: String(q.questionType || q.type || "MCQ_SINGLE").toUpperCase(),
      answer: q.answer ?? q.correctAnswer ?? "",
      numericTolerance: Number.isFinite(Number(q.numericTolerance)) ? Number(q.numericTolerance) : 0.05,
      subjectId: q.subjectId || "",
      chapterId: q.chapterId || "",
      conceptIds: Array.isArray(q.conceptIds) ? q.conceptIds : [],
    };
    solutionsMap[key] = {
      id: q.id || key,
      index: idx,
      solution: String(q.solution ?? q.explanation ?? ""),
      hint: String(q.hint ?? ""),
    };
  });
  return { answerKeyMap, solutionsMap };
}

function mergePrivateDataIntoQuestions(questions = [], privateData = null) {
  const answerKeyMap = privateData?.answerKeyMap || {};
  const solutionsMap = privateData?.solutionsMap || {};
  return (Array.isArray(questions) ? questions : []).map((q, idx) => {
    const key = q?.id || String(idx);
    const keyEntry = answerKeyMap[key] || answerKeyMap[String(idx)] || null;
    const solEntry = solutionsMap[key] || solutionsMap[String(idx)] || null;
    return {
      ...q,
      ...(keyEntry
        ? {
            questionType: keyEntry.questionType || q.questionType,
            answer: keyEntry.answer,
            numericTolerance: keyEntry.numericTolerance,
          }
        : {}),
      ...(solEntry
        ? {
            solution: solEntry.solution,
            hint: solEntry.hint,
          }
        : {}),
    };
  });
}

export async function createPiExamSession(db, opts = {}) {
  const {
    uid = "",
    examId = "jee_main",
    examMode = "strict",
    learningMode = "hybrid",
    questions = [],
    durationMin = null,
    shuffle = true,
    title = "",
    sourceBreakdown = { bank: 0, ai: 0 },
    nowMs = Date.now(),
  } = opts;

  const canonicalExam = normalizeExamId(examId) || "jee_main";
  const examMeta = getExamMetadata(canonicalExam);
  const orderedQuestions = shuffle ? shuffleCopy(questions) : [...questions];
  const strippedQuestions = stripAnswerKey(orderedQuestions);
  const sessionId = opts.sessionId || `pi_${randomUUID().replace(/-/g, "").slice(0, 20)}`;

  const computedDurationMin =
    Number.isFinite(Number(durationMin)) && Number(durationMin) > 0
      ? Number(durationMin)
      : Math.max(5, Math.min(240, orderedQuestions.length * 2 || examMeta?.defaultDurationMin || 60));

  const durationSec = Math.round(computedDurationMin * 60);
  const startedAt = new Date(nowMs).toISOString();
  const expiresAtMs = nowMs + durationSec * 1000;
  const expiresAt = new Date(expiresAtMs).toISOString();
  const isStrictLike = examMode === "strict" || examMode === "simulator";

  const { answerKeyMap, solutionsMap } = buildPrivateSessionMaps(orderedQuestions);

  // Public/session metadata document NEVER contains answerKeyMap or solutions
  const sessionDoc = {
    id: sessionId,
    uid,
    examId: canonicalExam,
    examMode,
    learningMode,
    title: title || `${examMeta?.name || "Pi"} ${examMode === "simulator" ? "Simulator" : "Test"}`,
    status: "active",
    questionCount: orderedQuestions.length,
    durationSec,
    startedAt,
    expiresAt,
    expiresAtMs,
    sourceBreakdown,
    questions: strippedQuestions,
    violations: [],
    violationCount: 0,
    createdAt: startedAt,
    updatedAt: startedAt,
  };

  const privateDoc = {
    sessionId,
    uid,
    examId: canonicalExam,
    examMode,
    answerKeyMap,
    solutionsMap,
    createdAt: startedAt,
    updatedAt: startedAt,
  };

  if (db) {
    await Promise.all([
      db.collection("exam_sessions").doc(sessionId).set(sessionDoc),
      db.collection("exam_sessions_private").doc(sessionId).set(privateDoc),
    ]);
  }

  const clientQuestions = isStrictLike ? strippedQuestions : orderedQuestions;

  return {
    sessionId,
    examId: canonicalExam,
    examMode,
    learningMode,
    title: sessionDoc.title,
    status: "active",
    questionCount: orderedQuestions.length,
    durationSec,
    startedAt,
    expiresAt,
    sourceBreakdown,
    questions: clientQuestions,
  };
}

export async function getPiExamSession(db, { sessionId, uid } = {}) {
  if (!db || !sessionId || !uid) {
    return { ok: false, status: 400, error: "Missing sessionId or uid." };
  }

  const sid = String(sessionId).trim();
  const sessionSnap = await db.collection("exam_sessions").doc(sid).get();
  if (!sessionSnap?.exists) {
    return { ok: false, status: 404, error: "Exam session not found." };
  }

  const session = sessionSnap.data() || {};
  if (session.uid && session.uid !== uid) {
    return { ok: false, status: 403, error: "You do not have access to this exam session." };
  }

  const isStrictLike = session.examMode === "strict" || session.examMode === "simulator";
  const isSubmitted = session.status === "submitted";

  let questions = stripAnswerKey(session.questions || []);
  if (!isStrictLike || isSubmitted) {
    try {
      const privSnap = await db.collection("exam_sessions_private").doc(sid).get();
      if (privSnap?.exists) {
        questions = mergePrivateDataIntoQuestions(session.questions || [], privSnap.data());
      } else if (!isStrictLike && Array.isArray(session.questions)) {
        questions = session.questions;
      }
    } catch {
      // Fallback to stripped questions if private read fails
    }
  }

  const safeSession = { ...session };
  delete safeSession.answerKeyMap;
  delete safeSession.solutionsMap;

  return {
    ok: true,
    status: 200,
    session: {
      ...safeSession,
      sessionId: sid,
      questions,
    },
  };
}

export async function recordSessionViolation(
  db,
  { sessionId, uid, type = "tab_switch", detail = "", nowMs = Date.now() } = {}
) {
  if (!db || !sessionId || !uid) {
    return { ok: false, status: 400, error: "Missing required violation fields." };
  }

  const sid = String(sessionId).trim();
  const sessionRef = db.collection("exam_sessions").doc(sid);
  const atIso = new Date(nowMs).toISOString();
  const event = {
    type: String(type || "tab_switch").trim().slice(0, 64) || "tab_switch",
    detail: String(detail || "").trim().slice(0, 240),
    at: atIso,
    ts: nowMs,
  };

  const applyViolation = (session) => {
    if (!session) {
      return { ok: false, status: 404, error: "Exam session not found." };
    }
    if (session.uid && session.uid !== uid) {
      return { ok: false, status: 403, error: "You do not have access to this exam session." };
    }
    if (session.status !== "active") {
      return { ok: false, status: 409, error: "Exam session is no longer active." };
    }

    const prevViolations = Array.isArray(session.violations) ? session.violations : [];
    const nextViolations = [...prevViolations, event].slice(-100);
    const nextCount = Math.max(Number(session.violationCount) || 0, prevViolations.length) + 1;

    return {
      ok: true,
      patch: {
        violations: nextViolations,
        violationCount: nextCount,
        updatedAt: atIso,
      },
      violationCount: nextCount,
    };
  };

  if (typeof db.runTransaction === "function") {
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionRef);
      if (!snap?.exists) {
        return { ok: false, status: 404, error: "Exam session not found." };
      }
      const res = applyViolation(snap.data() || {});
      if (!res.ok) return res;
      tx.set(sessionRef, res.patch, { merge: true });
      return {
        ok: true,
        status: 200,
        sessionId: sid,
        violation: event,
        violationCount: res.violationCount,
      };
    });
  }

  const snap = await sessionRef.get();
  if (!snap?.exists) {
    return { ok: false, status: 404, error: "Exam session not found." };
  }
  const res = applyViolation(snap.data() || {});
  if (!res.ok) return res;
  await sessionRef.set(res.patch, { merge: true });
  return {
    ok: true,
    status: 200,
    sessionId: sid,
    violation: event,
    violationCount: res.violationCount,
  };
}

function evaluateIntegrity({ session, answers, timeByQuestionSec, nowMs }) {
  const flags = [];
  const expiresAtMs = Number(session.expiresAtMs) || Date.parse(session.expiresAt || "") || 0;
  const graceMs = DEFAULT_GRACE_SEC * 1000;
  if (expiresAtMs > 0 && nowMs > expiresAtMs + graceMs) {
    flags.push("submitted_after_expiry");
  }

  // Strictly use server-recorded violations from exam_sessions/{sessionId}
  const serverViolations = Array.isArray(session.violations) ? session.violations : [];
  const totalViolations = Math.max(Number(session.violationCount) || 0, serverViolations.length);
  if (totalViolations >= 3) {
    flags.push("excessive_focus_violations");
  }

  const answeredCount = Object.values(answers || {}).filter(
    (v) => v !== null && v !== undefined && String(v).trim() !== ""
  ).length;
  if (timeByQuestionSec && typeof timeByQuestionSec === "object" && answeredCount >= 4) {
    const fastCount = Object.values(timeByQuestionSec).filter((s) => Number(s) > 0 && Number(s) < 5).length;
    if (fastCount / answeredCount >= 0.5) {
      flags.push("suspicious_fast_answers");
    }
  }

  return {
    flagged: flags.length > 0,
    flags,
    violationCount: totalViolations,
  };
}

async function updateQuestionDocStats(db, questionId, { isCorrect, isSkipped, timeSec, nowIso }) {
  const qid = String(questionId);
  for (const colName of ["questions", "question_variants"]) {
    const qRef = db.collection(colName).doc(qid);
    try {
      const qSnap = await qRef.get();
      if (!qSnap?.exists) continue;
      const data = qSnap.data() || {};
      const prevStats = data.stats || {};
      const nextAttempted = (Number(prevStats.attempted) || 0) + (isSkipped ? 0 : 1);
      const nextCorrect = (Number(prevStats.correct) || 0) + (isCorrect ? 1 : 0);
      const nextWrong = (Number(prevStats.wrong) || 0) + (!isCorrect && !isSkipped ? 1 : 0);
      const nextSkipped = (Number(prevStats.skipped) || 0) + (isSkipped ? 1 : 0);
      const nextTotalTime = (Number(prevStats.totalTimeSec) || 0) + (isSkipped ? 0 : Math.round(timeSec));
      const accuracyRate = nextAttempted > 0 ? Number(((nextCorrect / nextAttempted) * 100).toFixed(2)) : null;

      await qRef.set(
        {
          stats: {
            ...prevStats,
            served: Math.max(Number(prevStats.served) || 0, nextAttempted + nextSkipped),
            attempted: nextAttempted,
            correct: nextCorrect,
            wrong: nextWrong,
            skipped: nextSkipped,
            totalTimeSec: nextTotalTime,
            avgTimeSec: nextAttempted > 0 ? Math.round(nextTotalTime / nextAttempted) : 0,
          },
          accuracyRate,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      return true;
    } catch {
      // Non-fatal if question stats update fails
    }
  }
  return false;
}

export async function submitPiExamSession(db, opts = {}) {
  const {
    sessionId,
    uid,
    answers = {},
    timeByQuestionSec = {},
    nowMs = Date.now(),
    graceSec = DEFAULT_GRACE_SEC,
  } = opts;

  if (!db || !sessionId || !uid) {
    return { ok: false, status: 400, error: "Missing required submission fields." };
  }

  const sid = String(sessionId).trim();
  const sessionRef = db.collection("exam_sessions").doc(sid);
  const privateRef = db.collection("exam_sessions_private").doc(sid);
  const nowIso = new Date(nowMs).toISOString();

  const processSubmission = (session, privateData) => {
    if (!session) {
      return { ok: false, status: 404, error: "Exam session not found." };
    }
    if (session.uid && session.uid !== uid) {
      return { ok: false, status: 403, error: "You do not have access to this exam session." };
    }
    if (session.status !== "active") {
      return {
        ok: false,
        status: 409,
        error: "Exam session has already been submitted.",
        result: session.result || null,
      };
    }

    const expiresAtMs = Number(session.expiresAtMs) || Date.parse(session.expiresAt || "") || 0;
    const expired = expiresAtMs > 0 && nowMs > expiresAtMs + graceSec * 1000;

    // Grade strictly against exam_sessions_private answerKeyMap (fallback to session doc only if mock lacks private doc)
    const fallbackPrivate = privateData || (session.answerKeyMap ? { answerKeyMap: session.answerKeyMap } : null);
    const gradingQuestions = fallbackPrivate
      ? mergePrivateDataIntoQuestions(session.questions || [], fallbackPrivate)
      : Array.isArray(session.questions)
      ? session.questions
      : [];

    const grading = scorePiExam(session.examId, gradingQuestions, answers);
    const integrity = evaluateIntegrity({ session, answers, timeByQuestionSec, nowMs });

    const resultSummary = {
      sessionId: sid,
      examId: session.examId,
      examMode: session.examMode,
      learningMode: session.learningMode,
      title: session.title || "",
      ...grading,
      expired,
      integrity,
      submittedAt: nowIso,
    };

    const sessionPatch = {
      status: "submitted",
      submittedAt: nowIso,
      answers,
      result: resultSummary,
      integrity,
      expired,
      updatedAt: nowIso,
    };

    return {
      ok: true,
      session,
      sessionPatch,
      gradingQuestions,
      grading,
      resultSummary,
    };
  };

  let txOutcome;
  if (typeof db.runTransaction === "function") {
    txOutcome = await db.runTransaction(async (tx) => {
      const [snap, privSnap] = await Promise.all([tx.get(sessionRef), tx.get(privateRef)]);
      if (!snap?.exists) {
        return { ok: false, status: 404, error: "Exam session not found." };
      }
      const outcome = processSubmission(snap.data() || {}, privSnap?.exists ? privSnap.data() : null);
      if (!outcome.ok) return outcome;
      tx.set(sessionRef, outcome.sessionPatch, { merge: true });
      return outcome;
    });
  } else {
    const [snap, privSnap] = await Promise.all([sessionRef.get(), privateRef.get().catch(() => null)]);
    if (!snap?.exists) {
      return { ok: false, status: 404, error: "Exam session not found." };
    }
    txOutcome = processSubmission(snap.data() || {}, privSnap?.exists ? privSnap.data() : null);
    if (!txOutcome.ok) return txOutcome;
    await sessionRef.set(txOutcome.sessionPatch, { merge: true });
  }

  if (!txOutcome.ok) {
    return txOutcome;
  }

  const { session, gradingQuestions, grading, resultSummary } = txOutcome;

  // Compute total time spent
  let totalTimeSpentSeconds = 0;
  if (timeByQuestionSec && typeof timeByQuestionSec === "object") {
    for (const v of Object.values(timeByQuestionSec)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) totalTimeSpentSeconds += Math.round(n);
    }
  }
  if (totalTimeSpentSeconds <= 0 && session.startedAt) {
    const startedMs = Date.parse(session.startedAt);
    if (Number.isFinite(startedMs) && nowMs > startedMs) {
      totalTimeSpentSeconds = Math.min(
        Number(session.durationSec) || 10800,
        Math.max(1, Math.round((nowMs - startedMs) / 1000))
      );
    }
  }

  // Sync attempts, BKT mastery, and question/variant stats
  const userRef = db.collection("users").doc(uid);
  const attemptsCol = userRef.collection("attempts");
  const masteryCol = userRef.collection("mastery");

  const attemptItems = [];
  for (const item of grading.perQuestion) {
    const q = gradingQuestions[item.index] || {};
    const qTime = Math.max(0, Math.round(Number(timeByQuestionSec[item.questionId] ?? timeByQuestionSec[item.index] ?? 0) || 0));
    const isCorrect = item.result === "correct";
    const isSkipped = item.result === "skipped";

    attemptItems.push({
      questionId: item.questionId || "",
      subjectId: q.subjectId || "",
      chapterId: q.chapterId || "",
      conceptIds: item.conceptIds || [],
      questionType: item.questionType,
      given: item.given,
      correctAnswer: item.correctAnswer,
      result: item.result,
      isCorrect,
      marks: item.marks,
      maxMarks: item.maxMarks,
      timeSec: qTime,
    });

    // Update BKT mastery for each linked concept (or fallback to chapterId)
    const masteryTargets =
      Array.isArray(item.conceptIds) && item.conceptIds.length > 0
        ? item.conceptIds
        : q.chapterId
        ? [q.chapterId]
        : [];

    for (const cid of masteryTargets) {
      const mRef = masteryCol.doc(String(cid));
      const mSnap = await mRef.get();
      const prevMastery = mSnap?.exists ? mSnap.data() : null;
      const updated = applyAttemptToMastery(prevMastery, {
        conceptId: String(cid),
        chapterId: q.chapterId || "",
        subjectId: q.subjectId || "",
        examId: session.examId,
        isCorrect,
        result: item.result,
        timeSec: qTime,
        attemptedAt: nowIso,
      });
      await mRef.set(updated, { merge: true });
    }

    // Update question or variant stats + flat accuracyRate
    if (item.questionId && !String(item.questionId).startsWith("ephemeral_")) {
      await updateQuestionDocStats(db, item.questionId, {
        isCorrect,
        isSkipped,
        timeSec: qTime,
        nowIso,
      });
    }
  }

  const legacyExamKey = toLegacyExamKey(session.examId);
  const attemptDocPayload = {
    sessionId: sid,
    examId: session.examId,
    exam: legacyExamKey,
    examMode: session.examMode,
    learningMode: session.learningMode,
    title: session.title || "",
    score: grading.score,
    maxMarks: grading.maxMarks,
    scorePct: grading.scorePct,
    accuracy: grading.accuracy,
    correct: grading.correct,
    wrong: grading.wrong,
    incorrect: grading.wrong,
    skipped: grading.skipped,
    attempted: grading.attempted,
    totalQuestions: grading.totalQuestions,
    durationSec: totalTimeSpentSeconds,
    subjectBreakdown: grading.subjectBreakdown,
    questions: attemptItems,
    attemptedAt: nowIso,
    date: nowIso,
    timestamp: nowMs,
    engine: "pi",
  };

  if (typeof attemptsCol.doc === "function") {
    await attemptsCol.doc(sid).set(attemptDocPayload, { merge: true });
  } else if (typeof attemptsCol.add === "function") {
    await attemptsCol.add(attemptDocPayload);
  }

  // Sync legacy users/{uid}.stats, topicAnalytics, and testHistory (max 20)
  const userSnap = await userRef.get();
  const userData = userSnap?.exists ? userSnap.data() || {} : {};
  const prevStats = userData.stats || {};
  const prevTests = Number(prevStats.testsTaken ?? prevStats.totalTests) || 0;
  const prevQuestions = Number(prevStats.questionsAttempted ?? prevStats.totalAttempted) || 0;
  const prevCorrect = Number(prevStats.correct ?? prevStats.totalCorrect) || 0;

  const prevLegacyExamStats = prevStats[legacyExamKey] || {
    testsCompleted: 0,
    totalQuestionsAttempted: 0,
    totalCorrect: 0,
    totalTimeSpentSeconds: 0,
    totalQuestions: 0,
  };

  const nextLegacyExamStats = {
    testsCompleted: (Number(prevLegacyExamStats.testsCompleted) || 0) + 1,
    totalQuestionsAttempted: (Number(prevLegacyExamStats.totalQuestionsAttempted) || 0) + grading.attempted,
    totalCorrect: (Number(prevLegacyExamStats.totalCorrect) || 0) + grading.correct,
    totalTimeSpentSeconds: (Number(prevLegacyExamStats.totalTimeSpentSeconds) || 0) + totalTimeSpentSeconds,
    totalQuestions: (Number(prevLegacyExamStats.totalQuestions) || 0) + grading.totalQuestions,
  };

  const nextStats = {
    ...prevStats,
    [legacyExamKey]: nextLegacyExamStats,
    testsTaken: prevTests + 1,
    totalTests: prevTests + 1,
    questionsAttempted: prevQuestions + grading.attempted,
    totalAttempted: prevQuestions + grading.attempted,
    correct: prevCorrect + grading.correct,
    totalCorrect: prevCorrect + grading.correct,
    lastScorePct: grading.scorePct,
    lastTestAt: nowIso,
  };

  const nextTopicAnalytics = { ...(userData.topicAnalytics || {}) };
  for (const item of grading.perQuestion) {
    const q = gradingQuestions[item.index] || {};
    const subj = item.subject || q.subjectId || "Physics";
    const topic = q.chapterId || q.topic || "general";
    const topicKey = `${subj}_${topic}`.replace(/[^a-zA-Z0-9_]/g, "_");
    const prevTopic = nextTopicAnalytics[topicKey] || {
      subject: subj,
      topic,
      attempted: 0,
      correct: 0,
      timeSpentSec: 0,
      exam: legacyExamKey,
    };
    const qTime = Math.max(
      0,
      Math.round(Number(timeByQuestionSec[item.questionId] ?? timeByQuestionSec[item.index] ?? 0) || 0)
    );
    if (item.result !== "skipped") {
      nextTopicAnalytics[topicKey] = {
        ...prevTopic,
        subject: prevTopic.subject || subj,
        topic: prevTopic.topic || topic,
        exam: prevTopic.exam || legacyExamKey,
        attempted: (Number(prevTopic.attempted) || 0) + 1,
        correct: (Number(prevTopic.correct) || 0) + (item.result === "correct" ? 1 : 0),
        timeSpentSec: (Number(prevTopic.timeSpentSec) || 0) + qTime,
      };
    }
  }

  const prevHistory = Array.isArray(userData.testHistory) ? userData.testHistory : [];
  const historyEntry = {
    id: sid,
    sessionId: sid,
    exam: legacyExamKey,
    examId: session.examId,
    title: session.title || "",
    mode: session.examMode,
    score: grading.score,
    maxMarks: grading.maxMarks,
    scorePct: grading.scorePct,
    accuracy: grading.accuracy,
    correct: grading.correct,
    wrong: grading.wrong,
    incorrect: grading.wrong,
    skipped: grading.skipped,
    attempted: grading.attempted,
    totalQuestions: grading.totalQuestions,
    timeSpentSeconds: totalTimeSpentSeconds,
    date: nowIso,
    timestamp: nowMs,
    engine: "pi",
  };

  await userRef.set(
    {
      stats: nextStats,
      topicAnalytics: nextTopicAnalytics,
      testHistory: [historyEntry, ...prevHistory].slice(0, 20),
      updatedAt: nowIso,
    },
    { merge: true }
  );

  return {
    ok: true,
    status: 200,
    result: resultSummary,
    reviewQuestions: gradingQuestions,
  };
}

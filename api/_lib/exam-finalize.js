/**
 * Shared Server-Authoritative Exam Finalizer (exam-submit, exam-sync expiry, stale exam-start recovery).
 * Grades strictly against server-only examKeys/{sessionId}, updates stats/coverage/bank/mistakes/rewards,
 * evaluates integrity flags, clears meta/activeExam, and is idempotent on repeat calls.
 */
import { scoreTest, normalizeSubjectName } from "../../js/scoring.js";
import { getExamBenchmarkSecPerQ } from "../../js/exam-config.js";
import { getChapterWeightageLevel } from "../../js/syllabus.js";
import {
  EXAM_GRACE_SEC,
  MISS_WEIGHTS,
  TOP_Q_MIN_ATTEMPTS,
  CHAPTER_WEIGHTAGE_SCORES,
  VIOLATION_MAX_STRIKES,
} from "../../js/config.js";
import { awardTestRewards } from "./rewards.js";
import { recordActivityEvent } from "./telemetry.js";
import { resolveBankKey, computePaperScore, getMarksScheme } from "./exam-patterns.js";
import { resolveMistakeDocId, inferAutoMistakeTag } from "../../js/srs.js";
import {
  sanitizeAnswersMap,
  sanitizeMarkedMap,
  mergePerQuestionTimeSec,
  mergeViolations,
  evaluateIntegrityFlags,
  computeUpdatedCoverageDoc,
} from "./exam-engine.js";

export function getScoreBucketIndex(scorePct) {
  const clamped = Math.max(0, Math.min(100, Number(scorePct) || 0));
  return Math.min(19, Math.floor(clamped / 5));
}

/**
 * Recompute missScore and eligibility for Most Missed Questions on questionBank docs.
 */
export async function updateBankStatsBatch(db, examKey, items = []) {
  if (!db || !Array.isArray(items) || items.length === 0) return 0;

  const validItems = items.filter((it) => it && it.bankId && /^[a-f0-9]{40}$/i.test(String(it.bankId).trim()));
  if (validItems.length === 0) return 0;

  const dedupById = new Map();
  for (const it of validItems) {
    const id = String(it.bankId).trim();
    if (!dedupById.has(id)) dedupById.set(id, it);
  }

  const uniqueIds = [...dedupById.keys()].slice(0, 180);
  const refs = uniqueIds.map((id) => db.collection("questionBank").doc(id));

  let existingDocs = [];
  try {
    if (typeof db.getAll === "function") {
      existingDocs = await db.getAll(...refs);
    } else {
      existingDocs = await Promise.all(refs.map((r) => r.get()));
    }
  } catch {
    existingDocs = [];
  }

  const existingById = new Map();
  for (const snap of existingDocs) {
    if (snap && snap.exists) {
      existingById.set(snap.id, snap.data() || {});
    }
  }

  const batch = typeof db.batch === "function" ? db.batch() : null;
  let updatedCount = 0;

  for (const bankId of uniqueIds) {
    const item = dedupById.get(bankId);
    const ref = db.collection("questionBank").doc(bankId);
    const prevDoc = existingById.get(bankId) || {};
    const prevStats = prevDoc.stats || {};

    const isSkipped = item.result === "skipped";
    const isCorrect = item.result === "correct";
    const isWrong = item.result === "wrong";
    const timeSec = Math.max(0, Math.min(3600, Math.round(Number(item.timeSec) || 0)));

    const prevServed = Math.max(0, Number(prevStats.served) || 0);
    const nextAttempted = Math.max(0, Number(prevStats.attempted) || 0) + (isSkipped ? 0 : 1);
    const nextCorrect = Math.max(0, Number(prevStats.correct) || 0) + (isCorrect ? 1 : 0);
    const nextSkipped = Math.max(0, Number(prevStats.skipped) || 0) + (isSkipped ? 1 : 0);
    const nextTotalTimeSec = Math.max(0, Number(prevStats.totalTimeSec) || 0) + (isSkipped ? 0 : timeSec);
    const nextWrong = Math.max(0, nextAttempted - nextCorrect + (isWrong && nextAttempted === 0 ? 1 : 0));

    const missRate = nextAttempted > 0 ? Math.max(0, Math.min(1, nextWrong / nextAttempted)) : 0;
    const denominatorServed = Math.max(prevServed, nextAttempted + nextSkipped, 1);
    const skipRate = Math.max(0, Math.min(1, nextSkipped / denominatorServed));
    const tier = getChapterWeightageLevel(
      prevDoc.exam || examKey,
      prevDoc.subject || item.subject,
      prevDoc.topic || item.topic
    );
    const wScore = CHAPTER_WEIGHTAGE_SCORES[tier] ?? 0.6;
    const missScore = Number(
      (
        MISS_WEIGHTS.missRate * missRate +
        MISS_WEIGHTS.skipRate * skipRate +
        MISS_WEIGHTS.weightage * wScore
      ).toFixed(4)
    );
    const eligible = nextAttempted >= TOP_Q_MIN_ATTEMPTS;

    const payload = {
      missScore,
      eligible,
      chapterWeightage: tier,
      stats: {
        ...prevStats,
        served: denominatorServed,
        attempted: nextAttempted,
        correct: nextCorrect,
        skipped: nextSkipped,
        totalTimeSec: nextTotalTimeSec,
        avgTimeSec: nextAttempted > 0 ? Math.round(nextTotalTimeSec / nextAttempted) : 0,
      },
    };

    if (batch) {
      batch.set(ref, payload, { merge: true });
    } else {
      await ref.set(payload, { merge: true });
    }
    updatedCount += 1;
  }

  if (batch && updatedCount > 0) {
    await batch.commit();
  }
  return updatedCount;
}

/**
 * Grade & finalize a Strict or Simulator exam session transactionally / idempotently.
 */
export async function finalizeExamSession({
  db,
  sessionId,
  uid,
  displayName = "",
  tz = null,
  incomingAnswers = null,
  incomingMarked = null,
  incomingTimeSec = null,
  incomingViolations = null,
  autoSubmitted = false,
  autoReason = "",
  nowMs = Date.now(),
  awardRewardsFn = awardTestRewards,
}) {
  if (!db || !sessionId || !uid) {
    return { statusCode: 500, body: { error: "Service unavailable." } };
  }

  const sessionRef = db.collection("examSessions").doc(sessionId);
  const keyRef = db.collection("examKeys").doc(sessionId);
  const activeExamRef = db.collection("users").doc(uid).collection("meta").doc("activeExam");

  let claimOutcome = null;
  if (typeof db.runTransaction === "function") {
    claimOutcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(sessionRef);
      if (!snap.exists) return { action: "not_found" };
      const data = snap.data() || {};
      if (data.uid !== uid) return { action: "forbidden" };
      if (data.status === "submitted" || data.status === "auto_submitted") {
        return { action: "already_done", data };
      }
      if (data.status === "submitting" && nowMs - (Number(data.submittingStartedAt) || 0) < 15000) {
        return { action: "in_flight", data };
      }
      tx.set(sessionRef, { status: "submitting", submittingStartedAt: nowMs }, { merge: true });
      return { action: "proceed", data };
    });
  } else {
    const snap = await sessionRef.get();
    if (!snap.exists) claimOutcome = { action: "not_found" };
    else {
      const data = snap.data() || {};
      if (data.uid !== uid) claimOutcome = { action: "forbidden" };
      else if (data.status === "submitted" || data.status === "auto_submitted") {
        claimOutcome = { action: "already_done", data };
      } else {
        await sessionRef.set({ status: "submitting", submittingStartedAt: nowMs }, { merge: true });
        claimOutcome = { action: "proceed", data };
      }
    }
  }

  if (claimOutcome.action === "not_found") {
    return { statusCode: 404, body: { error: "Exam session not found." } };
  }
  if (claimOutcome.action === "forbidden") {
    return { statusCode: 403, body: { error: "You do not have access to this exam session." } };
  }
  if (claimOutcome.action === "already_done") {
    return {
      statusCode: 200,
      body: {
        ...(claimOutcome.data.resultPayload || {}),
        ok: true,
        idempotent: true,
        status: claimOutcome.data.status,
        sessionId,
      },
    };
  }
  if (claimOutcome.action === "in_flight") {
    return { statusCode: 409, body: { error: "Submission is already being graded. Please wait a moment." } };
  }

  const keySnap = await keyRef.get();
  const sessionData = claimOutcome.data;

  if (!keySnap.exists) {
    return { statusCode: 500, body: { error: "Exam answer key is missing for this session." } };
  }

  const keyData = keySnap.data() || {};
  const publicQuestions = Array.isArray(sessionData.questions) ? sessionData.questions : [];
  const keyEntries = Array.isArray(keyData.keys) ? keyData.keys : [];
  const maxQ = publicQuestions.length;

  const deadlineMs = Number(sessionData.deadline) || nowMs;
  const graceDeadlineMs = deadlineMs + EXAM_GRACE_SEC * 1000;
  const beyondGrace = nowMs > graceDeadlineMs;

  // After deadline + grace, ONLY use last server-autosaved answers & timings
  const finalAnswers = beyondGrace
    ? sanitizeAnswersMap(sessionData.answers || {}, maxQ)
    : sanitizeAnswersMap({ ...(sessionData.answers || {}), ...(incomingAnswers || {}) }, maxQ);

  const finalMarked = beyondGrace
    ? sanitizeMarkedMap(sessionData.markedForReview || {}, maxQ)
    : sanitizeMarkedMap({ ...(sessionData.markedForReview || {}), ...(incomingMarked || {}) }, maxQ);

  const finalTimeSecMap = beyondGrace
    ? mergePerQuestionTimeSec(sessionData.perQuestionTimeSec || {}, {}, maxQ)
    : mergePerQuestionTimeSec(sessionData.perQuestionTimeSec || {}, incomingTimeSec || {}, maxQ);

  const finalViolations = mergeViolations(sessionData.violations || {}, incomingViolations || {}, nowMs);
  const strikeTriggered = (finalViolations.total || 0) >= VIOLATION_MAX_STRIKES;

  const isAutoSubmit = Boolean(autoSubmitted || beyondGrace || strikeTriggered);
  const finalStatus = isAutoSubmit ? "auto_submitted" : "submitted";
  const finalReason = beyondGrace
    ? autoReason || "time_expired"
    : strikeTriggered && !autoReason
    ? "violations_limit"
    : autoReason || "";

  const examKey = String(sessionData.exam || "jee").toLowerCase();
  const paper = sessionData.paper || null;
  const group = sessionData.group || null;
  const totalDurationSec = Number(sessionData.totalDurationSec) || 3600;
  const startAtMs = Number(sessionData.startAt) || nowMs;
  const elapsedMs = Math.max(1000, Math.min((totalDurationSec + EXAM_GRACE_SEC) * 1000, nowMs - startAtMs));
  const timeSpentSeconds = Math.max(1, Math.round(elapsedMs / 1000));

  // Reassemble full questions with server keys for grading via shared js/scoring.js
  const questionsWithKeys = publicQuestions.map((pq, idx) => {
    const k = keyEntries[idx] || {};
    return {
      ...pq,
      correctAnswer: k.correctAnswer ?? "",
      originalCorrectAnswer: k.originalCorrectAnswer ?? k.correctAnswer ?? "",
      explanation: k.explanation || "",
      difficulty: pq.difficulty || k.difficulty || "Moderate",
    };
  });

  const baseScoreResult = scoreTest(examKey, questionsWithKeys, finalAnswers, { paper, group });
  const resolvedBankKey = resolveBankKey({
    exam: examKey,
    paper,
    bankKey: sessionData.bankKey || sessionData.config?.bankKey,
  });
  const isJeeSplit = resolvedBankKey === "jee_main" || resolvedBankKey === "jee_advanced";
  const authScore = isJeeSplit
    ? computePaperScore(questionsWithKeys, finalAnswers, resolvedBankKey)
    : null;

  const scoreResult = authScore
    ? {
        ...baseScoreResult,
        // Authoritative backend marks/counts for JEE Main vs JEE Advanced
        score: authScore.totalMarks,
        totalMarks: authScore.totalMarks,
        maxMarks: authScore.maxMarks,
        negativeMarksLost: authScore.negativeMarksLost,
        correct: authScore.correct + authScore.partial,
        wrong: authScore.incorrect,
        incorrect: authScore.incorrect,
        skipped: authScore.unattempted,
        unattempted: authScore.unattempted,
        attempted: authScore.attempted,
        accuracy: authScore.accuracy,
        scorePct: authScore.scorePct,
        perQuestion: authScore.perQuestion,
        // Additive metadata fields (existing UI ignores unknown fields safely)
        bankKey: resolvedBankKey,
        marksScheme: authScore.marksScheme,
        markingScheme: authScore.marksScheme,
        partialCount: authScore.partial,
        sectionBreakdown: authScore.perSection,
      }
    : {
        ...baseScoreResult,
        bankKey: resolvedBankKey,
        marksScheme: getMarksScheme(resolvedBankKey),
        markingScheme: getMarksScheme(resolvedBankKey),
        partialCount: 0,
      };

  const integrity = evaluateIntegrityFlags({
    scoreResult,
    perQuestionTimeSec: finalTimeSecMap,
    violations: finalViolations,
    elapsedMs,
    heartbeatCount: Number(sessionData.heartbeatCount) || 1,
  });

  const perQByIndex = new Map();
  for (const pq of scoreResult.perQuestion || []) {
    perQByIndex.set(Number(pq.index), pq);
  }

  const benchmarkSecPerQ = getExamBenchmarkSecPerQ(examKey, maxQ, totalDurationSec);
  const dateIso = new Date(nowMs).toISOString();

  // Build attempt record matching existing UI/Progress/Mistake schemas
  const attemptQuestions = questionsWithKeys.map((q, idx) => {
    const pq = perQByIndex.get(idx) || {};
    const timeSec = Math.max(0, Math.round(Number(finalTimeSecMap[String(idx)]) || 0));
    const record = {
      bankId: q.bankId || null,
      subject: pq.subject || q.subject || "",
      topic: pq.topic || q.topic || "",
      type: pq.type || q.type || "MCQ_SINGLE",
      difficulty: pq.difficulty || q.difficulty || "Moderate",
      given: finalAnswers[String(idx)] != null ? String(finalAnswers[String(idx)]) : "",
      correctAnswer: q.correctAnswer ?? "",
      result: pq.result || "skipped",
      marks: Number(pq.marks) || 0,
      timeSec,
      markedForReview: Boolean(finalMarked[String(idx)]),
    };
    if (!q.bankId) {
      record.question = q.question || "";
      record.options = Array.isArray(q.options) ? q.options : [];
      record.explanation = q.explanation || "";
    }
    return record;
  });

  const compactBreakdown = {};
  for (const [subj, s] of Object.entries(scoreResult.subjectBreakdown || {})) {
    if (s.total > 0) {
      compactBreakdown[subj] = {
        total: Number(s.total) || 0,
        attempted: Number(s.attempted) || 0,
        correct: Number(s.correct) || 0,
        incorrect: Number(s.incorrect ?? s.wrong ?? 0),
        marks: Number(s.marks) || 0,
        maxMarks: Number(s.maxMarks) || 0,
        ...(scoreResult.subjectPercentiles?.[subj] != null
          ? { estimatedPercentile: scoreResult.subjectPercentiles[subj] }
          : {}),
      };
    }
  }

  const solutions = questionsWithKeys.map((q, idx) => {
    const pq = perQByIndex.get(idx) || {};
    return {
      index: idx,
      bankId: q.bankId || null,
      subject: q.subject || "",
      topic: q.topic || "",
      type: q.type || "MCQ_SINGLE",
      difficulty: q.difficulty || "Moderate",
      question: q.question || "",
      options: Array.isArray(q.options) ? q.options : [],
      given: finalAnswers[String(idx)] ?? "",
      correctAnswer: q.correctAnswer ?? "",
      explanation: q.explanation || "",
      result: pq.result || "skipped",
      marks: Number(pq.marks) || 0,
      maxMarks: Number(pq.maxMarks) || 0,
      negativeMarks: Number(pq.negativeMarks) || 0,
      timeSec: Math.max(0, Math.round(Number(finalTimeSecMap[String(idx)]) || 0)),
      markedForReview: Boolean(finalMarked[String(idx)]),
      verified: Boolean(q.verified),
    };
  });

  // Persist user attempt + stats + topicAnalytics + coverage + mistakes
  const userRef = db.collection("users").doc(uid);
  const attemptRef = userRef.collection("attempts").doc(sessionId);
  const coverageRef = userRef.collection("profile").doc("coverage");

  const [userSnap, coverageSnap] = await Promise.all([
    userRef.get().catch(() => null),
    coverageRef.get().catch(() => null),
  ]);

  const userData = userSnap && userSnap.exists ? userSnap.data() || {} : {};
  const prevCoverage = coverageSnap && coverageSnap.exists ? coverageSnap.data() || {} : {};

  const currentStats = userData.stats?.[examKey] || {
    testsCompleted: 0,
    totalQuestionsAttempted: 0,
    totalCorrect: 0,
    totalTimeSpentSeconds: 0,
    totalQuestions: 0,
  };

  const updatedExamStats = {
    testsCompleted: (Number(currentStats.testsCompleted) || 0) + 1,
    totalQuestionsAttempted:
      (Number(currentStats.totalQuestionsAttempted) || 0) + (Number(scoreResult.attempted) || 0),
    totalCorrect: (Number(currentStats.totalCorrect) || 0) + (Number(scoreResult.correct) || 0),
    totalTimeSpentSeconds:
      (Number(currentStats.totalTimeSpentSeconds) || 0) + timeSpentSeconds,
    totalQuestions: (Number(currentStats.totalQuestions) || 0) + (Number(scoreResult.totalQuestions) || maxQ),
  };

  const existingTopics = { ...(userData.topicAnalytics || {}) };
  for (const aq of attemptQuestions) {
    const topicKey = `${aq.subject}_${aq.topic}`.replace(/[^a-zA-Z0-9_]/g, "_");
    if (!existingTopics[topicKey]) {
      existingTopics[topicKey] = {
        subject: aq.subject,
        topic: aq.topic,
        attempted: 0,
        correct: 0,
        exam: examKey,
      };
    }
    if (aq.result !== "skipped") {
      existingTopics[topicKey].attempted = (Number(existingTopics[topicKey].attempted) || 0) + 1;
      if (aq.result === "correct") {
        existingTopics[topicKey].correct = (Number(existingTopics[topicKey].correct) || 0) + 1;
      }
    }
  }

  let history = Array.isArray(userData.testHistory) ? [...userData.testHistory] : [];
  history = history.filter((h) => h?.attemptId !== sessionId && h?.id !== sessionId);
  history.unshift({
    id: sessionId,
    attemptId: sessionId,
    exam: examKey,
    examMode: sessionData.mode || "strict",
    timestamp: nowMs,
    date: dateIso,
    score: Number(scoreResult.score) || 0,
    maxMarks: Number(scoreResult.maxMarks) || 0,
    negativeMarksLost: Number(scoreResult.negativeMarksLost) || 0,
    accuracy: Number(scoreResult.accuracy) || 0,
    percentile: integrity.holdLeagueXp ? null : scoreResult.percentileEst ?? null,
    rankEst: integrity.holdLeagueXp ? null : scoreResult.rankEst ?? null,
    correct: Number(scoreResult.correct) || 0,
    incorrect: Number(scoreResult.incorrect ?? scoreResult.wrong ?? 0),
    skipped: Number(scoreResult.skipped) || 0,
    attempted: Number(scoreResult.attempted) || 0,
    totalQuestions: Number(scoreResult.totalQuestions) || maxQ,
    timeSpentSeconds,
    benchmarkSecPerQ,
    difficulty: sessionData.difficulty || "",
    paperType: sessionData.paper || "",
    classStd: sessionData.classStd || "",
    keyMode: sessionData.keyMode === "byok" ? "byok" : "shared",
    model: sessionData.model || null,
    subjects: Object.keys(compactBreakdown),
    subjectBreakdown: compactBreakdown,
    integrityStatus: integrity.integrityStatus,
    questions: solutions.map((s) => ({
      bankId: s.bankId,
      subject: s.subject,
      topic: s.topic,
      type: s.type,
      question: s.question,
      options: s.options,
      correctAnswer: s.correctAnswer,
      explanation: s.explanation,
      difficulty: s.difficulty,
      studentAnswer: s.given,
      timeSec: s.timeSec,
    })),
  });
  if (history.length > 20) history = history.slice(0, 20);

  const attemptPayload = {
    exam: examKey,
    examMode: sessionData.mode || "strict",
    paper: paper || null,
    group: group || null,
    paperType: sessionData.paper || "",
    classStd: sessionData.classStd || "",
    difficulty: sessionData.difficulty || "",
    mode: sessionData.generationMode || sessionData.mode || "strict",
    keyMode: sessionData.keyMode === "byok" ? "byok" : "shared",
    model: sessionData.model || null,
    date: dateIso,
    timestamp: nowMs,
    durationSec: timeSpentSeconds,
    allocatedSec: totalDurationSec,
    benchmarkSecPerQ,
    score: Number(scoreResult.score) || 0,
    maxMarks: Number(scoreResult.maxMarks) || 0,
    negativeMarksLost: Number(scoreResult.negativeMarksLost) || 0,
    accuracy: Number(scoreResult.accuracy) || 0,
    percentileEst: integrity.holdLeagueXp ? null : scoreResult.percentileEst ?? null,
    rankEst: integrity.holdLeagueXp ? null : scoreResult.rankEst ?? null,
    correct: Number(scoreResult.correct) || 0,
    incorrect: Number(scoreResult.incorrect ?? scoreResult.wrong ?? 0),
    skipped: Number(scoreResult.skipped) || 0,
    attempted: Number(scoreResult.attempted) || 0,
    totalQuestions: Number(scoreResult.totalQuestions) || maxQ,
    subjectBreakdown: compactBreakdown,
    integrityStatus: integrity.integrityStatus,
    submissionNote: isAutoSubmit ? `Auto-submitted (${finalReason || "policy"})` : "",
    questions: attemptQuestions,
  };

  const nextCoverage = computeUpdatedCoverageDoc(prevCoverage, examKey, attemptQuestions, nowMs);

  // Rewards (held neutrally as "verification_pending" if flagged for hold)
  let rewards = null;
  if (!integrity.holdLeagueXp) {
    try {
      const totalTimeFromTracker = Object.values(finalTimeSecMap).reduce((s, n) => s + (Number(n) || 0), 0);
      const avgSecPerQ =
        scoreResult.attempted > 0
          ? Math.round((totalTimeFromTracker > 0 ? totalTimeFromTracker : timeSpentSeconds) / scoreResult.attempted)
          : 0;
      rewards = await awardRewardsFn(db, uid, {
        displayName,
        examKey,
        totalQuestions: maxQ,
        attempted: scoreResult.attempted,
        correctCount: scoreResult.correct,
        accuracy: scoreResult.accuracy,
        avgSecPerQ,
        benchmarkSecPerQ,
        mode: sessionData.generationMode === "daily" ? "daily" : sessionData.generationMode === "weak" ? "weak" : "normal",
        tz,
        nowMs,
      });
    } catch (err) {
      console.warn("Could not award strict exam rewards:", err?.message || err);
    }
  } else {
    rewards = {
      held: true,
      status: "verification_pending",
      message: "Verification pending — XP and league points will unlock after review.",
      xpAwarded: 0,
    };
  }

  // Update global exam stats histogram (skipped when held)
  if (!integrity.holdLeagueXp) {
    try {
      const statsRef = db.collection("stats").doc(examKey);
      const bucketIdx = getScoreBucketIndex(scoreResult.accuracy);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(statsRef);
        const data = snap.exists ? snap.data() || {} : {};
        const buckets =
          Array.isArray(data.buckets) && data.buckets.length === 20
            ? data.buckets.map((n) => Number(n) || 0)
            : new Array(20).fill(0);
        buckets[bucketIdx] += 1;
        tx.set(
          statsRef,
          { totalAttempts: (Number(data.totalAttempts) || 0) + 1, buckets, updatedAt: nowMs },
          { merge: true }
        );
      });
    } catch (err) {
      console.warn("Stats histogram update warning:", err?.message || err);
    }
  }

  // Build result payload returned to client & cached on examSessions for idempotent re-fetch
  const resultPayload = {
    ok: true,
    idempotent: false,
    status: finalStatus,
    autoSubmitted: isAutoSubmit,
    autoReason: finalReason,
    beyondGrace,
    sessionId,
    exam: examKey,
    bankKey: resolvedBankKey,
    marksScheme: scoreResult.marksScheme,
    partialCount: scoreResult.partialCount || 0,
    ...(authScore ? { sectionBreakdown: authScore.perSection } : {}),
    mode: sessionData.mode || "strict",
    timeSpentSeconds,
    allocatedSec: totalDurationSec,
    scoreResult: {
      ...scoreResult,
      percentileEst: integrity.holdLeagueXp ? null : scoreResult.percentileEst,
      rankEst: integrity.holdLeagueXp ? null : scoreResult.rankEst,
    },
    solutions,
    integrity: {
      status: integrity.integrityStatus,
      flags: integrity.flags,
      holdLeagueXp: integrity.holdLeagueXp,
      message:
        integrity.integrityStatus === "verification_pending"
          ? "Verification pending — score recorded, rewards awaiting quick check."
          : "",
    },
    rewards,
  };

  // Upsert wrong answers into Mistake Notebook (resolve async IDs & preserve custom tags/counts)
  const wrongEntries = [];
  const seenMistakeIds = new Set();
  for (let idx = 0; idx < attemptQuestions.length; idx++) {
    const aq = attemptQuestions[idx];
    if (aq.result !== "wrong") continue;
    const orig = questionsWithKeys[idx] || {};
    const mId = await resolveMistakeDocId(
      { bankId: aq.bankId || orig.bankId, question: orig.question || "" },
      examKey
    );
    if (!mId || typeof mId !== "string" || seenMistakeIds.has(mId)) continue;
    seenMistakeIds.add(mId);
    wrongEntries.push({ mId, aq, orig });
  }

  const existingMistakeById = new Map();
  if (wrongEntries.length > 0) {
    const mRefs = wrongEntries.map((e) => userRef.collection("mistakes").doc(e.mId));
    try {
      const snaps =
        typeof db.getAll === "function"
          ? await db.getAll(...mRefs)
          : await Promise.all(mRefs.map((r) => r.get()));
      for (const snap of snaps || []) {
        if (snap && snap.exists) existingMistakeById.set(snap.id, snap.data() || {});
      }
    } catch {
      // Non-fatal: proceed with default initial counts/tags
    }
  }

  // Persist user writes + session + activeExam release + mistakes + integrity audit
  const writePromises = [
    attemptRef.set(attemptPayload),
    userRef.set(
      {
        stats: { [examKey]: updatedExamStats },
        topicAnalytics: existingTopics,
        testHistory: history,
      },
      { merge: true }
    ),
    coverageRef.set(nextCoverage),
    sessionRef.set(
      {
        status: finalStatus,
        submittedAt: nowMs,
        autoReason: finalReason,
        answers: finalAnswers,
        markedForReview: finalMarked,
        perQuestionTimeSec: finalTimeSecMap,
        violations: finalViolations,
        integrityFlags: integrity.flags,
        integrityStatus: integrity.integrityStatus,
        resultPayload,
      },
      { merge: true }
    ),
    activeExamRef.set(
      {
        status: "completed",
        sessionId,
        completedAt: nowMs,
      },
      { merge: true }
    ),
    updateBankStatsBatch(
      db,
      examKey,
      attemptQuestions.map((aq) => ({
        bankId: aq.bankId,
        subject: aq.subject,
        topic: aq.topic,
        result: aq.result,
        timeSec: aq.timeSec,
      }))
    ),
  ];

  const mistakeBatch = typeof db.batch === "function" ? db.batch() : null;
  let mistakeCount = 0;
  for (const { mId, aq, orig } of wrongEntries) {
    const ref = userRef.collection("mistakes").doc(mId);
    const prev = existingMistakeById.get(mId) || {};
    const keepUserTag = prev.tagSource === "user" && prev.tag;
    const autoTag = inferAutoMistakeTag({
      timeSec: aq.timeSec,
      benchmarkSecPerQ,
      type: aq.type,
      given: aq.given,
      correctAnswer: orig.correctAnswer ?? "",
    });
    const mPayload = {
      bankId: aq.bankId || mId,
      exam: examKey,
      paper: paper || null,
      group: group || null,
      subject: aq.subject,
      topic: aq.topic,
      type: aq.type,
      difficulty: aq.difficulty,
      question: String(orig.question || "").slice(0, 8000),
      options: Array.isArray(orig.options) ? orig.options : [],
      correctAnswer: orig.correctAnswer ?? "",
      explanation: orig.explanation || "",
      lastGiven: aq.given || "",
      lastWrongAnswer: aq.given || "",
      lastAttemptId: sessionId,
      attemptId: sessionId,
      wrongCount: (Number(prev.wrongCount) || 0) + 1,
      resolved: false,
      box: 0,
      nextReviewAt: nowMs,
      lastWrongAt: nowMs,
      updatedAt: nowMs,
      tag: keepUserTag ? prev.tag : autoTag,
      tagSource: keepUserTag ? "user" : "auto",
    };
    if (mistakeBatch) {
      mistakeBatch.set(ref, mPayload, { merge: true });
    } else {
      writePromises.push(ref.set(mPayload, { merge: true }));
    }
    mistakeCount += 1;
  }
  if (mistakeBatch && mistakeCount > 0) {
    writePromises.push(mistakeBatch.commit());
  }

  // Write integrityAudit record if any flags triggered
  if (integrity.flags.length > 0) {
    writePromises.push(
      db
        .collection("integrityAudit")
        .doc(sessionId)
        .set({
          sessionId,
          uid,
          exam: examKey,
          mode: sessionData.mode || "strict",
          integrityStatus: integrity.integrityStatus,
          flags: integrity.flags,
          holdLeagueXp: integrity.holdLeagueXp,
          score: Number(scoreResult.score) || 0,
          maxMarks: Number(scoreResult.maxMarks) || 0,
          accuracy: Number(scoreResult.accuracy) || 0,
          metrics: integrity.metrics,
          violations: {
            total: finalViolations.total,
            tabSwitch: finalViolations.tabSwitch,
            fullscreenExit: finalViolations.fullscreenExit,
            blur: finalViolations.blur,
            pasteAttempt: finalViolations.pasteAttempt,
            shortcut: finalViolations.shortcut,
          },
          submittedAt: nowMs,
          reviewDecision: integrity.holdLeagueXp ? "pending" : "info",
        })
    );
  }

  await Promise.all(writePromises);
  recordActivityEvent(db, { uid, type: "test_submitted", exam: examKey, sessionId, nowMs }).catch(() => {});
  recordActivityEvent(db, { uid, type: "test_completed", exam: examKey, sessionId, nowMs }).catch(() => {});
  return { statusCode: 200, body: resultPayload };
}

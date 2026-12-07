/**
 * Shared test attempt persistence:
 * 1. Writes compact per-question records into users/{uid}/attempts/{attemptId}
 * 2. Updates backward-compatible users/{uid} (stats, topicAnalytics, testHistory summary)
 * 3. Fires best-effort /api/submit-attempt for global percentile histogram & bank stats
 */
import { db, doc, getDoc, setDoc, collection, writeBatch, increment } from "./firebase-init.js";
import { apiPost } from "./api.js";
import { getExamBenchmarkSecPerQ } from "./exam-config.js";
import { detectBrowserTimeZone } from "./gamification-config.js";
import { resolveMistakeDocId, inferAutoMistakeTag } from "./srs.js";

/**
 * Persist a completed test attempt cleanly without exceeding Firestore document limits.
 */
export async function persistTestAttempt({
  user,
  examKey,
  paper = null,
  group = null,
  mode = "normal",
  classStd = "",
  difficulty = "",
  paperType = "",
  result,
  questions = [],
  answers = {},
  timeRecords = [],
  timeSpentSeconds = 0,
  allocatedTimeSec = 0,
  submissionNote = "",
  onRewards = null,
}) {
  if (!user || !result) return null;

  const uid = user.uid;
  const now = Date.now();
  const dateIso = new Date(now).toISOString();
  const attemptRef = doc(collection(db, "users", uid, "attempts"));
  const attemptId = attemptRef.id;

  const benchmarkSecPerQ = getExamBenchmarkSecPerQ(examKey, questions.length, allocatedTimeSec);

  const timeByIndex = new Map();
  if (Array.isArray(timeRecords)) {
    for (const tr of timeRecords) {
      if (tr && tr.index != null) timeByIndex.set(Number(tr.index), tr);
    }
  }

  const perQByIndex = new Map();
  if (Array.isArray(result.perQuestion)) {
    for (const pq of result.perQuestion) {
      if (pq && pq.index != null) perQByIndex.set(Number(pq.index), pq);
    }
  }

  // Compact question records for users/{uid}/attempts/{attemptId}
  const attemptQuestions = questions.map((q, idx) => {
    const pq = perQByIndex.get(idx) || {};
    const tr = timeByIndex.get(idx) || {};
    const bankId = q.bankId || null;
    const record = {
      bankId,
      subject: pq.subject || q.subject || "",
      topic: pq.topic || q.topic || "",
      type: pq.type || q.type || "MCQ_SINGLE",
      difficulty: pq.difficulty || q.difficulty || "",
      given: answers[idx] != null ? String(answers[idx]) : "",
      correctAnswer: q.correctAnswer ?? "",
      result: pq.result || "skipped",
      marks: Number(pq.marks) || 0,
      timeSec: Math.max(0, Math.round(Number(tr.timeSec) || 0)),
      visits: Number(tr.visits) || 0,
      answerChanges: Number(tr.answerChanges) || 0,
      firstAnswerSec: tr.firstAnswerSec ?? null,
    };
    // Per schema rules: store full question snapshot only when bankId is missing
    if (!bankId) {
      record.question = q.question || "";
      record.options = Array.isArray(q.options) ? q.options : [];
      record.explanation = q.explanation || "";
    }
    return record;
  });

  // Compact history questions for backward compatibility in legacy viewers
  const historyQuestions = questions.map((q, idx) => ({
    bankId: q.bankId || null,
    subject: q.subject || "",
    topic: q.topic || "",
    type: q.type || "MCQ_SINGLE",
    question: q.question || "",
    options: Array.isArray(q.options) ? q.options : [],
    correctAnswer: q.correctAnswer ?? "",
    explanation: q.explanation || "",
    difficulty: q.difficulty || "",
    studentAnswer: answers[idx] != null ? String(answers[idx]) : "",
    timeSec: Math.max(0, Math.round(Number(timeByIndex.get(idx)?.timeSec) || 0)),
  }));

  const compactBreakdown = {};
  Object.entries(result.subjectBreakdown || {}).forEach(([subj, s]) => {
    if (s.total > 0) {
      compactBreakdown[subj] = {
        total: Number(s.total) || 0,
        attempted: Number(s.attempted) || 0,
        correct: Number(s.correct) || 0,
        incorrect: Number(s.incorrect ?? s.wrong ?? 0),
        marks: Number(s.marks) || 0,
        maxMarks: Number(s.maxMarks) || 0,
        ...(result.subjectPercentiles?.[subj] != null ? { estimatedPercentile: result.subjectPercentiles[subj] } : {}),
      };
    }
  });

  // 1. Write detailed attempt to subcollection users/{uid}/attempts/{attemptId}
  try {
    await setDoc(attemptRef, {
      exam: examKey,
      paper: paper || null,
      group: group || null,
      paperType: paperType || "",
      classStd: classStd || "",
      difficulty: difficulty || "",
      mode: mode || "normal",
      date: dateIso,
      timestamp: now,
      durationSec: Math.max(1, Math.round(timeSpentSeconds)),
      allocatedSec: Math.max(0, Math.round(allocatedTimeSec)),
      benchmarkSecPerQ,
      score: result.score,
      maxMarks: result.maxMarks,
      negativeMarksLost: result.negativeMarksLost,
      accuracy: result.accuracy,
      percentileEst: result.percentileEst,
      rankEst: result.rankEst,
      correct: result.correct,
      incorrect: result.wrong,
      skipped: result.skipped,
      attempted: result.attempted,
      totalQuestions: result.totalQuestions,
      subjectBreakdown: compactBreakdown,
      submissionNote: submissionNote || "",
      questions: attemptQuestions,
    });
  } catch (err) {
    console.error("Failed to write attempt subcollection doc:", err);
  }

  // 2. Update users/{uid} aggregate stats, topicAnalytics, and capped testHistory
  const userRef = doc(db, "users", uid);
  try {
    const snap = await getDoc(userRef);
    const data = snap.exists() ? snap.data() || {} : {};
    const currentStats = data.stats?.[examKey] || {
      testsCompleted: 0,
      totalQuestionsAttempted: 0,
      totalCorrect: 0,
      totalTimeSpentSeconds: 0,
      totalQuestions: 0,
    };

    const updatedExamStats = {
      testsCompleted: (Number(currentStats.testsCompleted) || 0) + 1,
      totalQuestionsAttempted: (Number(currentStats.totalQuestionsAttempted) || 0) + result.attempted,
      totalCorrect: (Number(currentStats.totalCorrect) || 0) + result.correct,
      totalTimeSpentSeconds: (Number(currentStats.totalTimeSpentSeconds) || 0) + timeSpentSeconds,
      totalQuestions: (Number(currentStats.totalQuestions) || 0) + result.totalQuestions,
    };

    const existingTopics = { ...(data.topicAnalytics || {}) };
    attemptQuestions.forEach((aq) => {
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
        existingTopics[topicKey].attempted += 1;
        if (aq.result === "correct") existingTopics[topicKey].correct += 1;
      }
    });

    let history = Array.isArray(data.testHistory) ? [...data.testHistory] : [];
    const historyEntry = {
      id: attemptId,
      attemptId,
      exam: examKey,
      timestamp: now,
      date: dateIso,
      score: result.score,
      maxMarks: result.maxMarks,
      negativeMarksLost: result.negativeMarksLost,
      accuracy: result.accuracy,
      percentile: result.percentileEst,
      rankEst: result.rankEst,
      correct: result.correct,
      incorrect: result.wrong,
      skipped: result.skipped,
      attempted: result.attempted,
      totalQuestions: result.totalQuestions,
      timeSpentSeconds,
      benchmarkSecPerQ,
      difficulty: difficulty || "",
      paperType: paperType || "",
      classStd: classStd || "",
      subjects: Object.keys(compactBreakdown),
      subjectBreakdown: compactBreakdown,
      submissionNote: submissionNote || "",
      questions: historyQuestions,
    };
    history.unshift(historyEntry);
    if (history.length > 20) history = history.slice(0, 20);

    await setDoc(
      userRef,
      {
        stats: { [examKey]: updatedExamStats },
        topicAnalytics: existingTopics,
        testHistory: history,
      },
      { merge: true }
    );
  } catch (err) {
    console.error("Failed to update user stats/history:", err);
  }

  // 3. Upsert wrong questions into users/{uid}/mistakes/{bankId} via single writeBatch (0 extra reads)
  try {
    const wrongEntries = [];
    for (let idx = 0; idx < attemptQuestions.length; idx++) {
      const aq = attemptQuestions[idx];
      if (aq.result !== "wrong") continue;
      const orig = questions[idx] || {};
      const docId = await resolveMistakeDocId({ bankId: aq.bankId, question: orig.question || aq.question || "" }, examKey);
      const autoTag = inferAutoMistakeTag({
        timeSec: aq.timeSec,
        benchmarkSecPerQ,
        answerChanges: aq.answerChanges,
        type: aq.type,
        given: aq.given,
        correctAnswer: orig.correctAnswer ?? aq.correctAnswer ?? "",
      });
      wrongEntries.push({ docId, aq, orig, autoTag });
    }

    if (wrongEntries.length > 0) {
      const batch = writeBatch(db);
      for (const { docId, aq, orig, autoTag } of wrongEntries) {
        const mistakeRef = doc(db, "users", uid, "mistakes", docId);
        batch.set(
          mistakeRef,
          {
            bankId: docId,
            exam: examKey,
            paper: paper || null,
            group: group || null,
            subject: aq.subject || orig.subject || "",
            topic: aq.topic || orig.topic || "",
            type: aq.type || orig.type || "MCQ_SINGLE",
            difficulty: aq.difficulty || orig.difficulty || "",
            question: orig.question || aq.question || "",
            options: Array.isArray(orig.options) ? orig.options : [],
            correctAnswer: orig.correctAnswer ?? aq.correctAnswer ?? "",
            explanation: orig.explanation || aq.explanation || "",
            lastGiven: aq.given || "",
            tag: autoTag,
            tagSource: "auto",
            wrongCount: increment(1),
            lastWrongAt: now,
            lastAttemptId: attemptId,
            resolved: false,
            box: 0,
            nextReviewAt: now,
          },
          { merge: true }
        );
      }
      await batch.commit();
    }
  } catch (err) {
    console.warn("Failed to log mistakes batch:", err?.message || err);
  }

  // 4. Best-effort submit-attempt API for community histogram, questionBank item stats & XP/badges
  try {
    const avgSecPerQ =
      result.attempted > 0 ? Math.round(Math.max(1, timeSpentSeconds) / result.attempted) : 0;
    const submitRes = await apiPost("/api/submit-attempt", {
      exam: examKey,
      scorePct: result.scorePct,
      totalQuestions: result.totalQuestions,
      attempted: result.attempted,
      correct: result.correct,
      accuracy: result.accuracy,
      avgSecPerQ,
      benchmarkSecPerQ,
      mode: mode || "normal",
      tz: detectBrowserTimeZone(),
      items: attemptQuestions.map((aq) => ({
        bankId: aq.bankId,
        result: aq.result,
        timeSec: aq.timeSec,
      })),
    });
    if (submitRes?.rewards && typeof onRewards === "function") {
      onRewards(submitRes.rewards);
    }
  } catch (err) {
    console.warn("submit-attempt best-effort call skipped:", err?.message || err);
  }

  return attemptId;
}

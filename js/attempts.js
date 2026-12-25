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
 * Recursively strip undefined properties and NaN/Infinity numbers so Firestore setDoc never rejects.
 */
function sanitizeForFirestore(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (Array.isArray(value)) {
    return value.map((item) => {
      const clean = sanitizeForFirestore(item);
      return clean === undefined ? null : clean;
    });
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      const clean = sanitizeForFirestore(v);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return value;
}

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

  // 1 & 2. Persist subcollection attempt + read user doc in parallel so updates complete quickly
  let savedAttempt = false;
  let savedUserStats = false;
  let saveError = "";
  const userRef = doc(db, "users", uid);

  const attemptPayload = sanitizeForFirestore({
    exam: examKey,
    paper: paper || null,
    group: group || null,
    paperType: paperType || "",
    classStd: classStd || "",
    difficulty: difficulty || "",
    mode: mode || "normal",
    date: dateIso,
    timestamp: now,
    durationSec: Math.max(1, Math.round(Number(timeSpentSeconds) || 0)),
    allocatedSec: Math.max(0, Math.round(Number(allocatedTimeSec) || 0)),
    benchmarkSecPerQ,
    score: Number(result.score) || 0,
    maxMarks: Number(result.maxMarks) || 0,
    negativeMarksLost: Number(result.negativeMarksLost) || 0,
    accuracy: Number(result.accuracy) || 0,
    percentileEst: result.percentileEst ?? null,
    rankEst: result.rankEst ?? null,
    correct: Number(result.correct) || 0,
    incorrect: Number(result.incorrect ?? result.wrong ?? 0),
    skipped: Number(result.skipped) || 0,
    attempted: Number(result.attempted) || 0,
    totalQuestions: Number(result.totalQuestions) || questions.length,
    subjectBreakdown: compactBreakdown,
    submissionNote: submissionNote || "",
    questions: attemptQuestions,
  });

  const [attemptWriteRes, userReadRes] = await Promise.allSettled([
    setDoc(attemptRef, attemptPayload),
    getDoc(userRef),
  ]);

  if (attemptWriteRes.status === "fulfilled") {
    savedAttempt = true;
  } else {
    const errMsg = attemptWriteRes.reason?.message || String(attemptWriteRes.reason || "Unknown error");
    saveError = errMsg;
    console.error("Failed to write attempt subcollection doc:", attemptWriteRes.reason);
  }

  try {
    const snap = userReadRes.status === "fulfilled" ? userReadRes.value : await getDoc(userRef);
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
      totalQuestionsAttempted: (Number(currentStats.totalQuestionsAttempted) || 0) + (Number(result.attempted) || 0),
      totalCorrect: (Number(currentStats.totalCorrect) || 0) + (Number(result.correct) || 0),
      totalTimeSpentSeconds: (Number(currentStats.totalTimeSpentSeconds) || 0) + (Number(timeSpentSeconds) || 0),
      totalQuestions: (Number(currentStats.totalQuestions) || 0) + (Number(result.totalQuestions) || questions.length),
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
        existingTopics[topicKey].attempted = (Number(existingTopics[topicKey].attempted) || 0) + 1;
        if (aq.result === "correct") {
          existingTopics[topicKey].correct = (Number(existingTopics[topicKey].correct) || 0) + 1;
        }
      }
    });

    let history = Array.isArray(data.testHistory) ? [...data.testHistory] : [];
    const historyEntry = {
      id: attemptId,
      attemptId,
      exam: examKey,
      timestamp: now,
      date: dateIso,
      score: Number(result.score) || 0,
      maxMarks: Number(result.maxMarks) || 0,
      negativeMarksLost: Number(result.negativeMarksLost) || 0,
      accuracy: Number(result.accuracy) || 0,
      percentile: result.percentileEst ?? null,
      rankEst: result.rankEst ?? null,
      correct: Number(result.correct) || 0,
      incorrect: Number(result.incorrect ?? result.wrong ?? 0),
      skipped: Number(result.skipped) || 0,
      attempted: Number(result.attempted) || 0,
      totalQuestions: Number(result.totalQuestions) || questions.length,
      timeSpentSeconds: Number(timeSpentSeconds) || 0,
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
      sanitizeForFirestore({
        stats: { [examKey]: updatedExamStats },
        topicAnalytics: existingTopics,
        testHistory: history,
      }),
      { merge: true }
    );
    savedUserStats = true;
  } catch (err) {
    saveError = saveError || err?.message || String(err);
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

  return { attemptId, savedAttempt, savedUserStats, saveError };
}

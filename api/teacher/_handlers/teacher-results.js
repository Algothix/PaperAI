/**
 * GET & POST /api/teacher/teacher-results
 * Owner-only results overview, paginated ranked student table, private teacher notes,
 * single-result deletion, and aggregate class-level question/subject/topic analytics.
 * Note: Student per-question answers are never stored; analytics come exclusively from stats/summary.
 */
import { authenticateTeacher, sendJson } from "../_lib/teacher-auth.js";
import { cleanPlainText } from "../_lib/teacher-validators.js";
import { SAFE_TEST_ID_RE, formatTeacherTestSummary } from "../_lib/teacher-tests.js";
import { TEACHER_COLLECTIONS, TEACHER_MAX_ATTEMPTS_PER_TEST } from "../_lib/teacher-config.js";
import { runTeacherWithIdempotency } from "../_lib/teacher-idempotency.js";

function sortResults(list, sortKey = "score_desc") {
  const arr = [...list];
  if (sortKey === "score_asc") {
    return arr.sort((a, b) => a.score - b.score || a.timeTakenSec - b.timeTakenSec);
  }
  if (sortKey === "name") {
    return arr.sort((a, b) => a.name.localeCompare(b.name));
  }
  if (sortKey === "submitted") {
    return arr.sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0));
  }
  // default: score_desc (matches rank)
  return arr.sort((a, b) => b.score - a.score || a.timeTakenSec - b.timeTakenSec);
}

export async function runTeacherResults({
  db,
  uid,
  method = "GET",
  headers = {},
  query = {},
  body = {},
  nowMs = Date.now(),
} = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const testId = String(method === "GET" ? query?.testId : body?.testId || "").trim();
  if (!SAFE_TEST_ID_RE.test(testId)) {
    return { status: 400, body: { error: "Valid testId is required." } };
  }

  const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
  const [testSnap, paperSnap, statsSnap] = await Promise.all([
    testRef.get(),
    db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId).get(),
    testRef.collection("stats").doc("summary").get(),
  ]);

  if (!testSnap.exists) {
    return { status: 404, body: { error: "Test not found." } };
  }

  const testDoc = testSnap.data() || {};
  if (testDoc.ownerUid !== uid) {
    return { status: 403, body: { error: "You do not have permission to view results for this test." } };
  }

  // Handle POST actions: save_note, delete_result
  if (method === "POST") {
    const action = String(body?.action || "").trim().toLowerCase();
    const emailHash = String(body?.emailHash || "").trim();
    if (!/^[a-f0-9]{64}$/i.test(emailHash)) {
      return { status: 400, body: { error: "Valid student emailHash is required." } };
    }

    return runTeacherWithIdempotency({
      db,
      uid,
      route: `teacher-results:${action || "post"}`,
      headers,
      body,
      payloadForHash: body,
      nowMs,
      executeFn: async () => {
        const resultRef = testRef.collection("results").doc(emailHash);
        const resSnap = await resultRef.get();
        if (!resSnap.exists) {
          return { status: 404, body: { error: "Student result not found." } };
        }

        if (action === "save_note") {
          const stripped = String(body?.note || "").replace(/<[^>]*>/g, "");
          const teacherNote = cleanPlainText(stripped, { maxLen: 500, singleLine: false });
          await resultRef.set({ teacherNote, noteUpdatedAt: nowMs }, { merge: true });
          return { status: 200, body: { ok: true, action: "save_note", emailHash, teacherNote } };
        }

        if (action === "delete_result") {
          if (body?.confirm !== true) {
            return { status: 400, body: { error: "Confirmation is required to delete a student result." } };
          }

          const rData = resSnap.data() || {};
          const statsRef = testRef.collection("stats").doc("summary");

          // Clean up pointer and tombstone lookup entries matching { testId, emailHash }
          const examKeysSnap = await db
            .collection(TEACHER_COLLECTIONS.EXAM_KEYS)
            .where("emailHash", "==", emailHash)
            .limit(20)
            .get()
            .catch(() => null);

          const keyDeletes = [];
          for (const kd of examKeysSnap?.docs || []) {
            const kData = kd.data() || {};
            if (kData.testId === testId) {
              keyDeletes.push(db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(kd.id).delete().catch(() => {}));
            }
          }
          if (rData.resultTokenHash) {
            keyDeletes.push(
              db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`resptr_${rData.resultTokenHash}`).delete().catch(() => {})
            );
          }

          const txDel = await db.runTransaction(async (tx) => {
            const [freshResSnap, tSnap, sSnap] = await Promise.all([
              tx.get(resultRef),
              tx.get(testRef),
              tx.get(statsRef),
            ]);
            if (!freshResSnap.exists) return { notFound: true };
            const freshR = freshResSnap.data() || {};
            const tData = tSnap.exists ? tSnap.data() || {} : {};
            const prevCounts = tData.counts || {};
            const nextSub = Math.max(0, (Number(prevCounts.submitted) || 0) - 1);
            const nextSumPct = Math.max(0, Number(((Number(prevCounts.scorePctSum) || 0) - (Number(freshR.scorePct) || 0)).toFixed(2)));

            tx.delete(resultRef);
            tx.set(
              testRef,
              {
                counts: {
                  ...prevCounts,
                  submitted: nextSub,
                  scorePctSum: nextSub === 0 ? 0 : nextSumPct,
                },
                updatedAt: nowMs,
              },
              { merge: true }
            );

            if (sSnap.exists) {
              const sData = sSnap.data() || {};
              const nextAtt = Math.max(0, (Number(sData.attempts) || 0) - 1);
              const hist = Array.isArray(sData.histogram) && sData.histogram.length === 20
                ? [...sData.histogram]
                : new Array(20).fill(0);
              const pct = Math.max(0, Math.min(100, Number(freshR.scorePct) || 0));
              const bIdx = Math.min(19, Math.floor(pct / 5));
              hist[bIdx] = Math.max(0, (hist[bIdx] || 0) - 1);

              tx.set(
                statsRef,
                {
                  attempts: nextAtt,
                  scoreSum: nextAtt === 0 ? 0 : Number(((Number(sData.scoreSum) || 0) - (Number(freshR.score) || 0)).toFixed(2)),
                  totalTimeSec: Math.max(0, (Number(sData.totalTimeSec) || 0) - (Number(freshR.timeTakenSec) || 0)),
                  histogram: hist,
                  updatedAt: nowMs,
                },
                { merge: true }
              );
            }
            return { notFound: false };
          });

          if (txDel?.notFound) {
            return { status: 404, body: { error: "Student result not found." } };
          }
          await Promise.all(keyDeletes);
          return { status: 200, body: { ok: true, action: "delete_result", emailHash } };
        }

        return { status: 400, body: { error: "Invalid action. Supported: save_note, delete_result." } };
      },
    });
  }

  // GET: load results & aggregate analytics
  const resSnap = await testRef.collection("results").limit(TEACHER_MAX_ATTEMPTS_PER_TEST + 20).get();
  const rawDocs = (resSnap?.docs || []).map((d) => ({
    emailHash: d.id,
    ...(d.data() || {}),
  }));

  // Compute dense-competition ranks & percentiles across all submitted students
  const scores = rawDocs.map((r) => Number(r.score ?? 0));
  const totalAttempts = rawDocs.length;
  const startedCount = Math.max(totalAttempts, Number(testDoc.counts?.started) || 0);
  const completionRatePct = startedCount > 0 ? Number(((totalAttempts / startedCount) * 100).toFixed(1)) : 0;

  let highestScore = null;
  let lowestScore = null;
  let totalScore = 0;
  let totalTime = 0;

  const enriched = rawDocs.map((r) => {
    const myScore = Number(r.score ?? 0);
    if (highestScore === null || myScore > highestScore) highestScore = myScore;
    if (lowestScore === null || myScore < lowestScore) lowestScore = myScore;
    totalScore += myScore;
    totalTime += Number(r.timeTakenSec) || 0;

    const strictlyHigher = scores.filter((s) => s > myScore).length;
    const lessOrEqual = scores.filter((s) => s <= myScore).length;
    const attempted = (Number(r.correct) || 0) + (Number(r.wrong) || 0);
    const accuracy = attempted > 0 ? Number((((Number(r.correct) || 0) / attempted) * 100).toFixed(1)) : 0;

    return {
      emailHash: r.emailHash,
      name: r.name || "Student",
      email: r.email || "",
      score: myScore,
      maxMarks: Number(r.maxMarks) || Number(testDoc.maxMarks) || 0,
      scorePct: Number(r.scorePct) || 0,
      accuracy,
      correct: Number(r.correct) || 0,
      wrong: Number(r.wrong) || 0,
      unattempted: Number(r.unattempted) || 0,
      subjectMarks: r.subjectMarks || {},
      timeTakenSec: Number(r.timeTakenSec) || 0,
      violationCounts: r.violationCounts || { total: 0 },
      integrityLabel: r.integrityLabel || "verified",
      possibleDuplicate: Boolean(r.possibleDuplicate),
      submittedAt: r.submittedAt || null,
      teacherNote: r.teacherNote || "",
      rank: strictlyHigher + 1,
      percentile: totalAttempts > 0 ? Number(((lessOrEqual / totalAttempts) * 100).toFixed(1)) : 0,
    };
  });

  // Search filter
  const search = String(query?.search || "").trim().toLowerCase();
  const filtered = search
    ? enriched.filter(
        (r) =>
          String(r.name || "").toLowerCase().includes(search) ||
          String(r.email || "").toLowerCase().includes(search)
      )
    : enriched;

  const sortKey = String(query?.sort || "score_desc").toLowerCase();
  const sorted = sortResults(filtered, sortKey);

  // Pagination
  const pageSize = Math.max(1, Math.min(300, Math.floor(Number(query?.limit) || 50)));
  const totalFiltered = sorted.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  const page = Math.max(1, Math.min(totalPages, Math.floor(Number(query?.page) || 1)));
  const pagedResults = sorted.slice((page - 1) * pageSize, page * pageSize);

  // Build aggregate question + subject + topic analytics
  const statsData = statsSnap?.exists ? statsSnap.data() || {} : {};
  const qStatsMap = statsData.questions || {};
  const paper = paperSnap?.exists ? paperSnap.data() || {} : {};
  const paperQuestions = Array.isArray(paper.questions) ? paper.questions : [];

  const subjectAgg = {};
  const topicAgg = {};

  const questionAnalytics = paperQuestions.map((pq, idx) => {
    const qId = pq.qId || `q_${idx}`;
    const qs = qStatsMap[qId] || { correct: 0, wrong: 0, skipped: 0, totalTimeSec: 0, optionCounts: {} };
    const correct = Math.max(0, Number(qs.correct) || 0);
    const wrong = Math.max(0, Number(qs.wrong) || 0);
    const skipped = Math.max(0, Number(qs.skipped) || 0);
    const total = correct + wrong + skipped;
    const attempted = correct + wrong;

    const correctPct = total > 0 ? Number(((correct / total) * 100).toFixed(1)) : 0;
    const skippedPct = total > 0 ? Number(((skipped / total) * 100).toFixed(1)) : 0;
    const avgTimeSec = attempted > 0 ? Math.round((Number(qs.totalTimeSec) || 0) / attempted) : 0;
    const mostMissed = total >= 1 && correctPct < 40;

    const subj = pq.subject || "Physics";
    if (!subjectAgg[subj]) subjectAgg[subj] = { subject: subj, questions: 0, correct: 0, wrong: 0, skipped: 0 };
    subjectAgg[subj].questions += 1;
    subjectAgg[subj].correct += correct;
    subjectAgg[subj].wrong += wrong;
    subjectAgg[subj].skipped += skipped;

    const topicKey = `${subj}::${pq.topic || "General"}`;
    if (!topicAgg[topicKey]) {
      topicAgg[topicKey] = { subject: subj, topic: pq.topic || "General", questions: 0, correct: 0, wrong: 0, skipped: 0 };
    }
    topicAgg[topicKey].questions += 1;
    topicAgg[topicKey].correct += correct;
    topicAgg[topicKey].wrong += wrong;
    topicAgg[topicKey].skipped += skipped;

    return {
      index: idx,
      qId,
      subject: subj,
      topic: pq.topic || "General",
      type: pq.type || "MCQ_SINGLE",
      difficulty: pq.difficulty || "Moderate",
      questionPreview: String(pq.question || "").slice(0, 140),
      correctAnswer: pq.correctAnswer || "",
      correct,
      wrong,
      skipped,
      total,
      correctPct,
      skippedPct,
      avgTimeSec,
      mostMissed,
      optionCounts: qs.optionCounts || {},
    };
  });

  const subjects = Object.values(subjectAgg).map((s) => {
    const t = s.correct + s.wrong + s.skipped;
    return { ...s, accuracyPct: s.correct + s.wrong > 0 ? Number(((s.correct / (s.correct + s.wrong)) * 100).toFixed(1)) : 0, totalAnswers: t };
  });

  const topics = Object.values(topicAgg).map((t) => {
    const att = t.correct + t.wrong;
    return { ...t, accuracyPct: att > 0 ? Number(((t.correct / att) * 100).toFixed(1)) : 0 };
  });

  const summaryTest = formatTeacherTestSummary(testId, testDoc, nowMs);

  return {
    status: 200,
    body: {
      ok: true,
      test: summaryTest,
      overview: {
        attempts: totalAttempts,
        started: startedCount,
        completionRatePct,
        maxMarks: Number(testDoc.maxMarks) || Number(paper.maxMarks) || 0,
        averageScore: totalAttempts > 0 ? Number((totalScore / totalAttempts).toFixed(2)) : null,
        highestScore,
        lowestScore,
        avgTimeSec: totalAttempts > 0 ? Math.round(totalTime / totalAttempts) : null,
        resultsReleaseAt: summaryTest.resultsReleaseAt,
      },
      analytics: {
        histogram: Array.isArray(statsData.histogram) && statsData.histogram.length === 20 ? statsData.histogram : new Array(20).fill(0),
        questions: questionAnalytics,
        subjects,
        topics,
      },
      pagination: {
        page,
        pageSize,
        totalFiltered,
        totalPages,
      },
      topPerformers: sortResults(enriched, "score_desc").slice(0, 5),
      results: pagedResults,
    },
  };
}

export default async function handler(req, res) {
  const method = String(req.method || "").toUpperCase();
  if (method !== "GET" && method !== "POST") {
    return sendJson(res, 405, { error: "Method Not Allowed." });
  }
  const auth = await authenticateTeacher(req, res, { allowedMethod: method, maxBodyBytes: 16 * 1024 });
  if (!auth.ok) return;

  const { db, uid, query, body, corsHeaders } = auth;
  const out = await runTeacherResults({
    db,
    uid,
    method,
    headers: req.headers || {},
    query: query || {},
    body: body || {},
    nowMs: Date.now(),
  });
  return sendJson(res, out.status, out.body, {
    ...corsHeaders,
    "Cache-Control": "no-store",
  });
}

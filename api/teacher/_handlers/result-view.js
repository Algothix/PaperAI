/**
 * GET /api/teacher/result-view?k=<resultToken>
 * Public delayed-result view endpoint:
 * - Returns ONLY release countdown metadata before resultsReleaseAt (NEVER leaks score or answer key early)
 * - After resultsReleaseAt, returns candidate's score summary, subject marks, rank/percentile,
 *   and (if permitted by teacher settings.releaseAnswerKey) the full questions + solutions.
 */
import { checkMethodAndCors, readJsonBody, sendJson } from "../../_lib/http.js";
import { getFirebaseAdmin } from "../../_lib/auth.js";
import { hashClientIp } from "../_lib/teacher-auth.js";
import { enforceTeacherRateLimit } from "../_lib/teacher-rate-limit.js";
import { TEACHER_COLLECTIONS, TEACHER_RATE_LIMITS } from "../_lib/teacher-config.js";
import { resultTokenHash } from "../_lib/teacher-attempts.js";

export async function runResultView({
  db,
  query = {},
  body = {},
  ipHash = "unknown",
  nowMs = Date.now(),
  rateLimitFn = enforceTeacherRateLimit,
} = {}) {
  if (!db) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const rl = await rateLimitFn(db, {
    scope: "t_res",
    keyMaterial: ipHash,
    limit: TEACHER_RATE_LIMITS.RESULT_VIEW_PER_MIN,
    windowMs: 60_000,
    nowMs,
  });
  if (!rl.allowed) {
    return { status: 429, body: { error: "Too many result lookups. Try again shortly.", retryAfterSec: rl.retryAfterSec } };
  }

  const rawToken = String(body?.k || query?.k || "").trim();
  if (!rawToken || rawToken.length < 16) {
    return { status: 404, body: { error: "Result link not found or expired." } };
  }

  const resHash = resultTokenHash(rawToken);
  const ptrSnap = await db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`resptr_${resHash}`).get();
  if (!ptrSnap.exists) {
    return { status: 404, body: { error: "Result link not found or expired." } };
  }

  const ptr = ptrSnap.data() || {};
  const testId = ptr.testId;
  const emailHash = ptr.emailHash;
  if (!testId || !emailHash) {
    return { status: 404, body: { error: "Result link not found or expired." } };
  }

  const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
  const [paperSnap, resultSnap] = await Promise.all([
    db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId).get(),
    testRef.collection("results").doc(emailHash).get(),
  ]);

  if (!resultSnap.exists) {
    return { status: 404, body: { error: "Result has been deleted or reset by the teacher." } };
  }

  const paper = paperSnap.exists ? paperSnap.data() || {} : {};
  const resultDoc = resultSnap.data() || {};
  const resultsReleaseAt = Number(paper.window?.resultsReleaseAt || ptr.resultsReleaseAt) || 0;

  if (!resultsReleaseAt || nowMs < resultsReleaseAt) {
    return {
      status: 200,
      body: {
        ok: true,
        released: false,
        title: paper.title || "Mock Test",
        exam: paper.exam || "jee",
        teacherName: paper.teacherName || "Educator",
        submittedAt: resultDoc.submittedAt || null,
        resultsReleaseAt,
        serverNowMs: nowMs,
      },
    };
  }

  // Compute rank & percentile cleanly among all submitted candidates (no private peer fields exposed)
  const allSnap = await testRef.collection("results").limit(320).get();
  const scores = (allSnap?.docs || []).map((d) => Number(d.data()?.score ?? 0));
  const totalCandidates = scores.length || 1;
  const myScore = Number(resultDoc.score ?? 0);
  const strictlyHigher = scores.filter((s) => s > myScore).length;
  const lessOrEqual = scores.filter((s) => s <= myScore).length;
  const rank = strictlyHigher + 1;
  const percentile = Number(((lessOrEqual / totalCandidates) * 100).toFixed(1));

  const attempted = (Number(resultDoc.correct) || 0) + (Number(resultDoc.wrong) || 0);
  const accuracy = attempted > 0 ? Number((((Number(resultDoc.correct) || 0) / attempted) * 100).toFixed(1)) : 0;

  const releaseKeyAllowed = paper.settings?.releaseAnswerKey !== false;
  const answerKey = releaseKeyAllowed
    ? (Array.isArray(paper.questions) ? paper.questions : []).map((q, idx) => ({
        index: idx,
        subject: q.subject,
        topic: q.topic,
        type: q.type,
        difficulty: q.difficulty,
        question: q.question,
        options: Array.isArray(q.options) ? q.options : [],
        correctAnswer: q.correctAnswer,
        explanation: q.explanation || "",
        marksOverride: q.marksOverride ?? null,
      }))
    : null;

  return {
    status: 200,
    body: {
      ok: true,
      released: true,
      title: paper.title || "Mock Test",
      exam: paper.exam || "jee",
      teacherName: paper.teacherName || "Educator",
      teacherInstitute: paper.teacherInstitute || "",
      submittedAt: resultDoc.submittedAt || null,
      resultsReleaseAt,
      serverNowMs: nowMs,
      releaseAnswerKey: releaseKeyAllowed,
      result: {
        name: resultDoc.name || "Student",
        score: myScore,
        maxMarks: Number(resultDoc.maxMarks) || 0,
        scorePct: Number(resultDoc.scorePct) || 0,
        correct: Number(resultDoc.correct) || 0,
        wrong: Number(resultDoc.wrong) || 0,
        unattempted: Number(resultDoc.unattempted) || 0,
        accuracy,
        timeTakenSec: Number(resultDoc.timeTakenSec) || 0,
        subjectMarks: resultDoc.subjectMarks || {},
        rank,
        percentile,
        totalCandidates,
      },
      answerKey,
    },
  };
}

export default async function handler(req, res) {
  const gate = checkMethodAndCors(req, res, { allowedMethods: ["GET", "POST"], cacheControl: "no-store" });
  if (!gate.ok) return;

  const parsed = gate.method === "POST" ? await readJsonBody(req, { maxBodyBytes: 4096 }) : { ok: true, body: {} };
  if (!parsed.ok) {
    return sendJson(res, parsed.status, { error: parsed.error }, gate.corsHeaders);
  }

  const { db } = getFirebaseAdmin();
  const out = await runResultView({
    db,
    query: req.query || gate.query || {},
    body: parsed.body || {},
    ipHash: hashClientIp(req),
    nowMs: Date.now(),
  });
  return sendJson(res, out.status, out.body, {
    ...gate.corsHeaders,
    "Cache-Control": "no-store",
    ...(out.status === 429 && out.body?.retryAfterSec ? { "Retry-After": String(out.body.retryAfterSec) } : {}),
  });
}

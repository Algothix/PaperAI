/**
 * GET /api/teacher/teacher-export-data
 * Separate GDPR/privacy data export function for Teacher Platform user records.
 * Returns only the authenticated user's own teacher profile, tests, draft questions,
 * anonymized invite counts, bank submissions, and reset audit history.
 * Strips all server-only hashes (pinHash, inviteHash, resultTokenHash).
 */
import { authenticateRequest, sendJson } from "../_lib/teacher-auth.js";
import { TEACHER_COLLECTIONS, TEACHER_MAX_QUESTIONS_PER_TEST } from "../_lib/teacher-config.js";

function stripTestSecrets(id, d = {}) {
  return {
    testId: id,
    title: d.title || "Untitled Test",
    exam: d.exam || "",
    paper: d.paper || null,
    classLevel: d.classLevel || "",
    topicsBySubject: d.topicsBySubject || {},
    method: d.method || "manual",
    status: d.status || "draft",
    shareCode: d.shareCode || null,
    linkEnabled: Boolean(d.linkEnabled),
    accessMode: d.accessMode || "open",
    hasPin: Boolean(d.pinConfig?.hasPin),
    pinDeadlineAt: d.pinConfig?.deadlineAt || null,
    settings: d.settings || {},
    marking: d.marking || {},
    window: d.window || {},
    counts: d.counts || {},
    maxMarks: d.maxMarks || 0,
    questionCount: d.questionCount || 0,
    saveToBank: Boolean(d.saveToBank),
    createdAt: d.createdAt || null,
    updatedAt: d.updatedAt || null,
    publishedAt: d.publishedAt || null,
  };
}

export async function runTeacherExportData({ db, uid, query = {}, nowMs = Date.now() } = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  // Prevent targeting another user's uid
  const targetUid = String(query?.targetUid || query?.uid || "").trim();
  if (targetUid && targetUid !== uid) {
    return { status: 403, body: { error: "Forbidden: cannot export another educator's data." } };
  }

  const [teacherSnap, quotaSnap, testsSnap, bankSnap, auditSnap] = await Promise.all([
    db.collection(TEACHER_COLLECTIONS.TEACHERS).doc(uid).get().catch(() => null),
    db.collection(TEACHER_COLLECTIONS.DRAFT_QUOTAS).doc(uid).get().catch(() => null),
    db.collection(TEACHER_COLLECTIONS.TESTS).where("ownerUid", "==", uid).limit(200).get().catch(() => null),
    db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).where("ownerUid", "==", uid).limit(250).get().catch(() => null),
    db.collection(TEACHER_COLLECTIONS.RESET_AUDIT).where("ownerUid", "==", uid).limit(200).get().catch(() => null),
  ]);

  const tests = [];
  for (const td of testsSnap?.docs || []) {
    const testData = td.data() || {};
    const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(td.id);
    const [qSnap, resSnap] = await Promise.all([
      testRef.collection("questions").limit(TEACHER_MAX_QUESTIONS_PER_TEST + 10).get().catch(() => null),
      testRef.collection("results").limit(320).get().catch(() => null),
    ]);

    const questions = (qSnap?.docs || []).map((qd) => {
      const q = qd.data() || {};
      return {
        id: qd.id,
        order: q.order ?? 0,
        subject: q.subject || "",
        topic: q.topic || "",
        type: q.type || "MCQ_SINGLE",
        difficulty: q.difficulty || "Moderate",
        question: q.question || "",
        options: Array.isArray(q.options) ? q.options : [],
        correctAnswer: q.correctAnswer || "",
        explanation: q.explanation || "",
        marksOverride: q.marksOverride ?? null,
        origin: q.origin || "manual",
      };
    });

    const results = (resSnap?.docs || []).map((rd) => {
      const r = rd.data() || {};
      return {
        name: r.name || "",
        email: r.email || "",
        score: r.score ?? 0,
        maxMarks: r.maxMarks ?? 0,
        scorePct: r.scorePct ?? 0,
        correct: r.correct ?? 0,
        wrong: r.wrong ?? 0,
        unattempted: r.unattempted ?? 0,
        timeTakenSec: r.timeTakenSec ?? 0,
        integrityLabel: r.integrityLabel || "verified",
        submittedAt: r.submittedAt || null,
        teacherNote: r.teacherNote || "",
      };
    });

    tests.push({
      ...stripTestSecrets(td.id, testData),
      questions,
      results,
    });
  }

  const bankSubmissions = (bankSnap?.docs || []).map((bd) => {
    const b = bd.data() || {};
    return {
      subId: bd.id,
      testId: b.testId || "",
      status: b.status || "",
      verificationStatus: b.verificationStatus || "",
      bankQuestionId: b.bankQuestionId || null,
      snapshot: b.snapshot || {},
      createdAt: b.createdAt || null,
    };
  });

  const resetAudits = (auditSnap?.docs || []).map((ad) => {
    const a = ad.data() || {};
    return {
      auditId: ad.id,
      testId: a.testId || "",
      studentName: a.studentName || "",
      reason: a.reason || "",
      createdAt: a.createdAt || a.at || null,
    };
  });

  return {
    status: 200,
    body: {
      ok: true,
      exportedAt: new Date(nowMs).toISOString(),
      teacherProfile: teacherSnap?.exists ? teacherSnap.data() : null,
      draftQuota: quotaSnap?.exists ? quotaSnap.data() : null,
      tests,
      bankSubmissions,
      resetAudits,
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "GET" });
  if (!auth.ok) return;

  const out = await runTeacherExportData({
    db: auth.db,
    uid: auth.uid,
    query: auth.query || {},
    nowMs: Date.now(),
  });
  return sendJson(res, out.status, out.body, {
    ...auth.corsHeaders,
    "Cache-Control": "no-store",
  });
}

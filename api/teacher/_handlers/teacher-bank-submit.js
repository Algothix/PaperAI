/**
 * GET & POST /api/teacher/teacher-bank-submit
 * Allows an approved teacher to:
 *  - GET: view status of their own bank question submissions (optionally filtered by ?testId=...)
 *  - POST action="submit": submit questions from an owned test into bankSubmissions/{id} after explicit consent
 *  - POST action="withdraw": withdraw a pending/unapproved submission before admin approval
 *  - POST action="request_removal": request admin removal after a question has already been approved
 */
import { authenticateTeacher, sendJson } from "../_lib/teacher-auth.js";
import { TEACHER_COLLECTIONS, TEACHER_MAX_QUESTIONS_PER_TEST } from "../_lib/teacher-config.js";
import { SAFE_TEST_ID_RE } from "../_lib/teacher-tests.js";
import { cleanPlainText, hasRejectedMarkupOrUrl } from "../_lib/teacher-validators.js";
import { sanitizeDraftQuestion } from "../_lib/teacher-questions.js";
import {
  BANK_SUBMISSION_STATUSES,
  queueBankSubmissionsForTest,
} from "../_lib/teacher-bank.js";
import { extractByokHeaders } from "../../_lib/byok.js";
import { runTeacherWithIdempotency } from "../_lib/teacher-idempotency.js";

const SAFE_SUB_ID_RE = /^bsub_[a-f0-9]{12,32}$/;

function sanitizeTeacherSubmissionRow(id, d = {}) {
  const snap = d.snapshot || {};
  return {
    subId: id,
    testId: d.testId || "",
    testTitle: d.testTitle || "Untitled Test",
    questionHash: d.questionHash || "",
    status: d.status || BANK_SUBMISSION_STATUSES.PENDING_VERIFICATION,
    verificationStatus: d.verificationStatus || "pending",
    verificationReason: d.verificationReason || "",
    reviewNote: d.reviewNote || "",
    removalRequested: Boolean(d.removalRequested),
    removalReason: d.removalReason || "",
    bankQuestionId: d.bankQuestionId || null,
    snapshotPreview: {
      exam: snap.exam || "jee",
      subject: snap.subject || "Physics",
      topic: snap.topic || "General",
      type: snap.type || "MCQ_SINGLE",
      difficulty: snap.difficulty || "Moderate",
      question: String(snap.question || "").slice(0, 220),
    },
    createdAt: d.createdAt || null,
    updatedAt: d.updatedAt || null,
  };
}

export async function runTeacherBankSubmit({
  db,
  uid,
  method = "GET",
  headers = {},
  query = {},
  body = {},
  nowMs = Date.now(),
  verifyFn = null,
} = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  if (method === "GET") {
    const testId = String(query?.testId || "").trim();
    if (testId && !SAFE_TEST_ID_RE.test(testId)) {
      return { status: 400, body: { error: "Invalid testId parameter." } };
    }

    // Single-field ownerUid equality query (zero composite index required)
    const snap = await db
      .collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS)
      .where("ownerUid", "==", uid)
      .limit(250)
      .get();

    let rows = (snap?.docs || []).map((d) => sanitizeTeacherSubmissionRow(d.id, d.data() || {}));
    if (testId) {
      rows = rows.filter((r) => r.testId === testId);
    }
    rows.sort((a, b) => (Number(b.updatedAt || b.createdAt) || 0) - (Number(a.updatedAt || a.createdAt) || 0));

    const counts = {
      total: rows.length,
      pendingReview: rows.filter((r) => r.status === BANK_SUBMISSION_STATUSES.PENDING_REVIEW).length,
      pendingVerification: rows.filter((r) => r.status === BANK_SUBMISSION_STATUSES.PENDING_VERIFICATION).length,
      rejectedVerification: rows.filter((r) => r.status === BANK_SUBMISSION_STATUSES.REJECTED_VERIFICATION).length,
      approved: rows.filter((r) => r.status === BANK_SUBMISSION_STATUSES.APPROVED).length,
      rejected: rows.filter((r) => r.status === BANK_SUBMISSION_STATUSES.REJECTED).length,
      withdrawn: rows.filter((r) => r.status === BANK_SUBMISSION_STATUSES.WITHDRAWN).length,
    };

    return { status: 200, body: { ok: true, counts, submissions: rows } };
  }

  const action = String(body?.action || "").trim().toLowerCase();

  return runTeacherWithIdempotency({
    db,
    uid,
    route: `teacher-bank-submit:${action || "post"}`,
    headers,
    body,
    payloadForHash: body,
    nowMs,
    executeFn: async () => {

  if (action === "submit") {
    const testId = String(body?.testId || "").trim();
    if (!SAFE_TEST_ID_RE.test(testId)) {
      return { status: 400, body: { error: "Valid testId is required." } };
    }
    if (body?.bankConsent !== true) {
      return {
        status: 400,
        body: {
          error:
            "Tick the consent statement: 'I wrote these questions or have the right to share them, and I allow Paper AI to use them in tests for other students.'",
        },
      };
    }

    const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
    const [testSnap, qSnap] = await Promise.all([
      testRef.get(),
      testRef.collection("questions").limit(TEACHER_MAX_QUESTIONS_PER_TEST + 20).get(),
    ]);
    if (!testSnap.exists) {
      return { status: 404, body: { error: "Test not found." } };
    }
    const testDoc = testSnap.data() || {};
    if (testDoc.ownerUid !== uid) {
      return { status: 403, body: { error: "You do not have permission to submit this test." } };
    }

    const rawQuestions = (qSnap?.docs || [])
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
      .map((q, idx) => sanitizeDraftQuestion(q, idx, q));

    if (rawQuestions.length === 0) {
      return { status: 400, body: { error: "Add at least one question before submitting to the question bank." } };
    }

    const byok = extractByokHeaders({ headers });
    const summary = await queueBankSubmissionsForTest({
      db,
      uid,
      testId,
      testDoc,
      questions: rawQuestions,
      consentAt: testDoc.bankConsentAt || nowMs,
      nowMs,
      verifyFn,
      byok: byok?.hasKeyHeader && byok?.keyValid ? byok : null,
    });

    await testRef.set(
      { saveToBank: true, bankConsentAt: testDoc.bankConsentAt || nowMs, updatedAt: nowMs },
      { merge: true }
    );

    return { status: 200, body: { ok: true, action: "submit", summary } };
  }

  if (action === "withdraw") {
    const subId = String(body?.subId || "").trim();
    if (!SAFE_SUB_ID_RE.test(subId)) {
      return { status: 400, body: { error: "Valid submission ID is required." } };
    }
    const subRef = db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).doc(subId);
    const snap = await subRef.get();
    if (!snap.exists) {
      return { status: 404, body: { error: "Submission not found." } };
    }
    const sub = snap.data() || {};
    if (sub.ownerUid !== uid) {
      return { status: 403, body: { error: "You do not own this submission." } };
    }
    if (sub.status === BANK_SUBMISSION_STATUSES.APPROVED) {
      return {
        status: 409,
        body: {
          code: "ALREADY_APPROVED_REQUEST_REMOVAL",
          error: "This question is already approved in the bank. Request admin removal instead.",
        },
      };
    }

    await subRef.set(
      {
        status: BANK_SUBMISSION_STATUSES.WITHDRAWN,
        withdrawnAt: nowMs,
        updatedAt: nowMs,
      },
      { merge: true }
    );
    return { status: 200, body: { ok: true, action: "withdraw", subId, status: BANK_SUBMISSION_STATUSES.WITHDRAWN } };
  }

  if (action === "request_removal") {
    const subId = String(body?.subId || "").trim();
    if (!SAFE_SUB_ID_RE.test(subId)) {
      return { status: 400, body: { error: "Valid submission ID is required." } };
    }
    const rawReason = String(body?.reason || "").replace(/<[^>]*>/g, "");
    const reason = cleanPlainText(rawReason, { maxLen: 240 });
    if (hasRejectedMarkupOrUrl(reason)) {
      return { status: 400, body: { error: "Removal reason cannot contain URLs or HTML tags." } };
    }

    const subRef = db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).doc(subId);
    const snap = await subRef.get();
    if (!snap.exists) {
      return { status: 404, body: { error: "Submission not found." } };
    }
    const sub = snap.data() || {};
    if (sub.ownerUid !== uid) {
      return { status: 403, body: { error: "You do not own this submission." } };
    }
    if (sub.status !== BANK_SUBMISSION_STATUSES.APPROVED) {
      return { status: 400, body: { error: "Only approved questions require an admin removal request." } };
    }

    await subRef.set(
      {
        removalRequested: true,
        removalReason: reason || "Requested by question author.",
        removalRequestedAt: nowMs,
        updatedAt: nowMs,
      },
      { merge: true }
    );
    return { status: 200, body: { ok: true, action: "request_removal", subId } };
  }

  return { status: 400, body: { error: "Unsupported action. Use submit, withdraw, or request_removal." } };
    },
  });
}

export default async function handler(req, res) {
  const method = String(req.method || "").toUpperCase();
  if (method !== "GET" && method !== "POST") {
    return sendJson(res, 405, { error: "Method Not Allowed." });
  }
  const auth = await authenticateTeacher(req, res, { allowedMethod: method, maxBodyBytes: 32 * 1024 });
  if (!auth.ok) return;

  const { db, uid, query, body, corsHeaders } = auth;
  const out = await runTeacherBankSubmit({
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

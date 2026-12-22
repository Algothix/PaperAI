/**
 * POST /api/teacher/teacher-exam-submit
 * Idempotent final submission endpoint authenticated by Attempt Token + rising sequence number.
 * - Rejects unknown/forged question keys and out-of-order replays
 * - Ignores client answers if past server deadline + grace (uses last server-accepted sync state)
 * - Grades strictly on server, deletes transient session + keys, sets HttpOnly lock cookie
 * - Returns ZERO score, ZERO correct/wrong counts, and ZERO answers before resultsReleaseAt
 */
import { checkMethodAndCors, readJsonBody, sendJson } from "../../_lib/http.js";
import { getFirebaseAdmin } from "../../_lib/auth.js";
import { buildHttpOnlyCookieHeader, hashClientIp, timingSafeHashEqual, verifyCookieCsrf } from "../_lib/teacher-auth.js";
import { enforceTeacherRateLimit } from "../_lib/teacher-rate-limit.js";
import { mergePerQuestionTimeSec } from "../../_lib/exam-engine.js";
import {
  TEACHER_COLLECTIONS,
  TEACHER_EXAM_GRACE_SEC,
  TEACHER_RATE_LIMITS,
  TEACHER_RESULT_RETENTION_DAYS,
} from "../_lib/teacher-config.js";
import {
  attemptTokenHash,
  extractAttemptToken,
  finalizeTeacherAttempt,
  testCookieName,
  validateAndNormalizeAttemptAnswers,
} from "../_lib/teacher-attempts.js";
import { isValidSafeDocId } from "../_lib/teacher-validators.js";

export async function runTeacherExamSubmit({
  db,
  attemptToken = "",
  body = {},
  ipHash = "unknown",
  nowMs = Date.now(),
  rateLimitFn = enforceTeacherRateLimit,
} = {}) {
  if (!db) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const sessionId = String(body?.sessionId || "").trim();
  const testId = String(body?.testId || "").trim();
  const reqSeq = Math.floor(Number(body?.seq));

  if (!sessionId || !testId || !attemptToken) {
    return { status: 401, body: { error: "Missing session or attempt credentials." } };
  }
  if (!isValidSafeDocId(sessionId) || !isValidSafeDocId(testId)) {
    return { status: 400, body: { error: "Invalid session or test identifier." } };
  }
  if (!Number.isInteger(reqSeq) || reqSeq < 1) {
    return { status: 400, body: { error: "Valid rising sequence number is required." } };
  }

  const rl = await rateLimitFn(db, {
    scope: "t_sub",
    keyMaterial: `${ipHash}:${sessionId}`,
    limit: TEACHER_RATE_LIMITS.EXAM_SYNC_PER_MIN,
    windowMs: 60_000,
    nowMs,
  });
  if (!rl.allowed) {
    return { status: 429, body: { error: "Rate limit exceeded. Retry shortly.", retryAfterSec: rl.retryAfterSec } };
  }

  const tokenHash = attemptTokenHash(attemptToken);

  // Idempotent return if this attempt token already finalized
  const tombSnap = await db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`tomb_${tokenHash}`).get();
  if (tombSnap.exists) {
    const td = tombSnap.data() || {};
    return {
      status: 200,
      body: {
        ok: true,
        submitted: true,
        alreadySubmitted: true,
        submittedAt: td.submittedAt || nowMs,
        resultsReleaseAt: td.resultsReleaseAt || null,
      },
    };
  }

  const sessRef = db.collection(TEACHER_COLLECTIONS.EXAM_SESSIONS).doc(sessionId);
  const keyRef = db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(sessionId);
  const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
  const [sessSnap, keySnap, testSnap] = await Promise.all([
    sessRef.get(),
    keyRef.get(),
    testRef.get().catch(() => null),
  ]);

  if (!sessSnap.exists) {
    return { status: 404, body: { error: "Exam session not found or expired." } };
  }

  const sessionDoc = sessSnap.data() || {};
  if (sessionDoc.testId !== testId || !timingSafeHashEqual(tokenHash, sessionDoc.attemptTokenHash || "")) {
    return { status: 403, body: { error: "Invalid attempt credentials." } };
  }

  const ansCheck = validateAndNormalizeAttemptAnswers(body.answers, sessionDoc);
  if (!ansCheck.ok) {
    return { status: 400, body: { error: ansCheck.error } };
  }

  // Atomically claim rising seq in a transaction before finalizing so concurrent replay submits fail 409
  const seqTx = await db.runTransaction(async (tx) => {
    const curSnap = await tx.get(sessRef);
    if (!curSnap.exists) {
      return { ok: false, status: 404, body: { error: "Exam session not found or expired." } };
    }
    const curDoc = curSnap.data() || {};
    if (reqSeq <= (Number(curDoc.lastSeq) || 0)) {
      return {
        ok: false,
        status: 409,
        body: { code: "STALE_SEQUENCE", error: "Out-of-order or replayed submit request rejected." },
      };
    }
    tx.set(sessRef, { lastSeq: reqSeq, updatedAt: nowMs }, { merge: true });
    return { ok: true, doc: curDoc };
  });
  if (!seqTx.ok) {
    return { status: seqTx.status, body: seqTx.body };
  }
  const latestSessionDoc = seqTx.doc || sessionDoc;

  const testDoc = testSnap?.exists ? testSnap.data() || {} : null;
  const testRevokedOrClosed = Boolean(
    testDoc &&
      (testDoc.status === "closed" || testDoc.status === "archived" || testDoc.linkEnabled === false)
  );

  const deadlineAt = Number(latestSessionDoc.deadlineAt) || 0;
  const graceMs = TEACHER_EXAM_GRACE_SEC * 1000;
  const pastDeadline = (deadlineAt > 0 && nowMs > deadlineAt + graceMs) || testRevokedOrClosed;

  // Reject client answers sent past server deadline + grace or after teacher closed test (use last server-synced answers only)
  const finalAnswers = pastDeadline ? latestSessionDoc.answers || {} : ansCheck.answers;
  const mergedTime = mergePerQuestionTimeSec(
    latestSessionDoc.perQuestionTimeSec || {},
    pastDeadline ? {} : body.perQuestionTimeSec || {},
    Math.max(200, Number(latestSessionDoc.questionCount) || 180)
  );

  const keyDoc = keySnap.exists ? keySnap.data() || {} : { entries: [], marking: {}, exam: "jee" };
  const fin = await finalizeTeacherAttempt(db, {
    testId,
    sessionId,
    sessionDoc: latestSessionDoc,
    keyDoc,
    candidateAnswers: finalAnswers,
    timeSecMap: mergedTime,
    violationsDelta: body.violations || null,
    nowMs,
  });

  const cookieHeader = buildHttpOnlyCookieHeader(testCookieName(testId), attemptToken, {
    maxAgeSec: TEACHER_RESULT_RETENTION_DAYS * 86400,
    path: "/api/teacher",
    secure: true,
  });

  return {
    status: 200,
    headers: { "Set-Cookie": cookieHeader },
    body: {
      ok: true,
      submitted: true,
      lateFinalized: pastDeadline,
      submittedAt: fin.submittedAt,
      resultsReleaseAt: fin.resultsReleaseAt,
      resultToken: fin.resultToken,
    },
  };
}

export default async function handler(req, res) {
  const gate = checkMethodAndCors(req, res, { allowedMethod: "POST", cacheControl: "no-store" });
  if (!gate.ok) return;

  const csrf = verifyCookieCsrf(req);
  if (!csrf.ok) {
    return sendJson(res, csrf.status, { error: csrf.error }, gate.corsHeaders);
  }

  const parsed = await readJsonBody(req, { maxBodyBytes: 64 * 1024 });
  if (!parsed.ok) {
    return sendJson(res, parsed.status, { error: parsed.error }, gate.corsHeaders);
  }

  const body = parsed.body || {};
  const { db } = getFirebaseAdmin();
  const out = await runTeacherExamSubmit({
    db,
    attemptToken: extractAttemptToken(req, body.testId),
    body,
    ipHash: hashClientIp(req),
    nowMs: Date.now(),
  });

  const headers = {
    ...gate.corsHeaders,
    "Cache-Control": "no-store",
    ...(out.status === 429 && out.body?.retryAfterSec ? { "Retry-After": String(out.body.retryAfterSec) } : {}),
    ...(out.headers || {}),
  };
  return sendJson(res, out.status, out.body, headers);
}

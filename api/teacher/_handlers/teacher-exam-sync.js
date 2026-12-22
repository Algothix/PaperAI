/**
 * POST /api/teacher/teacher-exam-sync
 * Attempt-token authenticated periodic heartbeat & progress sync:
 * - Enforces monotonically rising sequence numbers (`seq > session.lastSeq`, rejects replays/out-of-order with 409)
 * - Validates answer keys strictly against opaque question IDs in this attempt
 * - Enforces server-side heartbeat gap violations and server timer + 3-strike auto-submit
 * - Returns ZERO answers, solutions, or marks
 */
import { checkMethodAndCors, readJsonBody, sendJson } from "../../_lib/http.js";
import { getFirebaseAdmin } from "../../_lib/auth.js";
import { hashClientIp, timingSafeHashEqual, verifyCookieCsrf } from "../_lib/teacher-auth.js";
import { enforceTeacherRateLimit } from "../_lib/teacher-rate-limit.js";
import { mergePerQuestionTimeSec, mergeViolations, sanitizeMarkedMap } from "../../_lib/exam-engine.js";
import {
  TEACHER_COLLECTIONS,
  TEACHER_EXAM_GRACE_SEC,
  TEACHER_RATE_LIMITS,
  TEACHER_VIOLATION_MAX_STRIKES,
} from "../_lib/teacher-config.js";
import { attemptTokenHash, extractAttemptToken, finalizeTeacherAttempt, validateAndNormalizeAttemptAnswers, computeExpectedHeartbeatAnomalies } from "../_lib/teacher-attempts.js";
import { isValidSafeDocId } from "../_lib/teacher-validators.js";

export async function runTeacherExamSync({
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
    scope: "t_sync",
    keyMaterial: `${ipHash}:${sessionId}`,
    limit: TEACHER_RATE_LIMITS.EXAM_SYNC_PER_MIN,
    windowMs: 60_000,
    nowMs,
  });
  if (!rl.allowed) {
    return { status: 429, body: { error: "Sync rate limit reached.", retryAfterSec: rl.retryAfterSec } };
  }

  const tokenHash = attemptTokenHash(attemptToken);
  const tombSnap = await db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`tomb_${tokenHash}`).get();
  if (tombSnap.exists) {
    const td = tombSnap.data() || {};
    return {
      status: 200,
      body: {
        ok: true,
        autoSubmitted: true,
        reason: "already_finalized",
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
    return { status: 404, body: { error: "Active exam session not found." } };
  }
  const sessionDoc = sessSnap.data() || {};
  if (sessionDoc.testId !== testId || !timingSafeHashEqual(tokenHash, sessionDoc.attemptTokenHash || "")) {
    return { status: 403, body: { error: "Invalid attempt token." } };
  }

  const testDoc = testSnap?.exists ? testSnap.data() || {} : null;
  const testRevokedOrClosed = Boolean(
    testDoc &&
      (testDoc.status === "closed" || testDoc.status === "archived" || testDoc.linkEnabled === false)
  );

  // Enforce monotonically rising sequence numbers to defeat replay/reordered syncs
  if (reqSeq <= (Number(sessionDoc.lastSeq) || 0)) {
    return {
      status: 409,
      body: { code: "STALE_SEQUENCE", error: "Out-of-order or replayed sync sequence rejected." },
    };
  }

  const ansCheck = validateAndNormalizeAttemptAnswers(body.answers, sessionDoc);
  if (!ansCheck.ok) {
    return { status: 400, body: { error: ansCheck.error } };
  }

  const graceMs = TEACHER_EXAM_GRACE_SEC * 1000;
  const deadlineAt = Number(sessionDoc.deadlineAt) || 0;
  const pastDeadline = (deadlineAt > 0 && nowMs > deadlineAt + graceMs) || testRevokedOrClosed;

  // Check missing heartbeat anomaly strictly from server timestamps
  const missed = computeExpectedHeartbeatAnomalies(sessionDoc.lastHeartbeatAt, nowMs);
  const nextAnomalies = (Number(sessionDoc.heartbeatAnomalies) || 0) + missed;

  const incomingViolations = body.violations && typeof body.violations === "object" ? { ...body.violations } : {};
  let nextViolations = mergeViolations(sessionDoc.violations || {}, incomingViolations, nowMs);
  if (missed > 0) {
    nextViolations = mergeViolations(
      nextViolations,
      { blur: 1 },
      nowMs
    );
  }

  const nextTime = mergePerQuestionTimeSec(
    sessionDoc.perQuestionTimeSec || {},
    body.perQuestionTimeSec || {},
    Math.max(200, Number(sessionDoc.questionCount) || 180)
  );
  const nextMarked =
    body.marked !== undefined
      ? sanitizeMarkedMap(body.marked, Math.max(200, Number(sessionDoc.questionCount) || 180))
      : sessionDoc.marked || {};

  // Server-authoritative finalization if time expired OR violation limit reached
  if (pastDeadline || nextViolations.total >= TEACHER_VIOLATION_MAX_STRIKES) {
    const keyDoc = keySnap.exists ? keySnap.data() || {} : { entries: [], marking: {}, exam: "jee" };
    // CRITICAL zero-trust rule: if past deadline + grace, ignore late incoming client answers!
    const answersToGrade = pastDeadline ? sessionDoc.answers || {} : ansCheck.answers;
    const fin = await finalizeTeacherAttempt(db, {
      testId,
      sessionId,
      sessionDoc: {
        ...sessionDoc,
        heartbeatAnomalies: nextAnomalies,
        violations: nextViolations,
      },
      keyDoc,
      candidateAnswers: answersToGrade,
      timeSecMap: nextTime,
      nowMs,
    });

    return {
      status: 200,
      body: {
        ok: true,
        autoSubmitted: true,
        reason: pastDeadline ? "time_expired" : "max_violations",
        submittedAt: fin.submittedAt,
        resultsReleaseAt: fin.resultsReleaseAt,
        resultToken: fin.resultToken,
      },
    };
  }

  const txRes = await db.runTransaction(async (tx) => {
    const curSnap = await tx.get(sessRef);
    if (!curSnap.exists) {
      return { ok: false, status: 404, body: { error: "Active exam session not found." } };
    }
    const curDoc = curSnap.data() || {};
    if (reqSeq <= (Number(curDoc.lastSeq) || 0)) {
      return {
        ok: false,
        status: 409,
        body: { code: "STALE_SEQUENCE", error: "Out-of-order or replayed sync sequence rejected." },
      };
    }
    tx.set(
      sessRef,
      {
        lastSeq: reqSeq,
        lastHeartbeatAt: nowMs,
        heartbeatAnomalies: nextAnomalies,
        answers: body.answers !== undefined ? ansCheck.answers : curDoc.answers || {},
        marked: nextMarked,
        perQuestionTimeSec: nextTime,
        violations: nextViolations,
        updatedAt: nowMs,
      },
      { merge: true }
    );
    return { ok: true };
  });

  if (!txRes.ok) {
    return { status: txRes.status, body: txRes.body };
  }

  return {
    status: 200,
    body: {
      ok: true,
      autoSubmitted: false,
      seq: reqSeq,
      serverNowMs: nowMs,
      deadlineAt,
      remainingSec: Math.max(1, Math.ceil((deadlineAt - nowMs) / 1000)),
      violations: {
        total: nextViolations.total,
        maxStrikes: TEACHER_VIOLATION_MAX_STRIKES,
      },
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
  const out = await runTeacherExamSync({
    db,
    attemptToken: extractAttemptToken(req, body.testId),
    body,
    ipHash: hashClientIp(req),
    nowMs: Date.now(),
  });
  return sendJson(res, out.status, out.body, {
    ...gate.corsHeaders,
    "Cache-Control": "no-store",
    ...(out.status === 429 && out.body?.retryAfterSec ? { "Retry-After": String(out.body.retryAfterSec) } : {}),
  });
}

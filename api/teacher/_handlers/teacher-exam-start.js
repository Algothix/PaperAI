/**
 * POST /api/teacher/teacher-exam-start
 * Public guest endpoint starting (or resuming) a strict exam attempt:
 * - Enforces shareCode validity, teacher approval, window bounds, attempt cap, Turnstile, and access mode (invite / live PIN)
 * - Enforces single attempt per normalized email AND per HttpOnly device cookie
 * - Sets HttpOnly, Secure, SameSite=Lax cookie + strips all answers/solutions/canonical IDs from response
 */
import { checkMethodAndCors, readJsonBody, sendJson } from "../../_lib/http.js";
import { getFirebaseAdmin } from "../../_lib/auth.js";
import {
  buildHttpOnlyCookieHeader,
  generateOpaqueToken,
  getClientIpAddress,
  hashClientIp,
  timingSafeHashEqual,
  verifyCookieCsrf,
} from "../_lib/teacher-auth.js";
import { runTeacherWithIdempotency } from "../_lib/teacher-idempotency.js";
import {
  checkProgressiveAuthFailureLock,
  enforceTeacherRateLimit,
  recordAuthFailureDelay,
} from "../_lib/teacher-rate-limit.js";
import {
  cleanPlainText,
  hasMixedScriptConfusable,
  hasRejectedMarkupOrUrl,
  isValidEmail,
  normalizeEmail,
} from "../_lib/teacher-validators.js";
import {
  TEACHER_ACCESS_MODES,
  TEACHER_COLLECTIONS,
  TEACHER_EXAM_GRACE_SEC,
  TEACHER_MAX_ATTEMPTS_PER_TEST,
  TEACHER_RATE_LIMITS,
  TEACHER_RESULT_RETENTION_DAYS,
  TEACHER_SYNC_INTERVAL_SEC,
} from "../_lib/teacher-config.js";
import { hashInviteCode, hashLivePin, normalizeInviteCode, verifyLivePinHash } from "../_lib/teacher-invites.js";
import {
  attemptTokenHash,
  buildOpaqueAttemptPaper,
  emailResultDocId,
  extractCookieTokenForTest,
  finalizeTeacherAttempt,
  resolvePublishedTestByCode,
  testCookieName,
  verifyTurnstileIfEnabled,
} from "../_lib/teacher-attempts.js";

const ALLOWED_FIELDS = new Set([
  "code",
  "name",
  "email",
  "inviteCode",
  "pin",
  "turnstileToken",
  "acceptedNotice",
  "idempotencyKey",
]);

function formatResumePayload(sessionId, sessionDoc, paper, nowMs) {
  const remainingSec = Math.max(1, Math.ceil((Number(sessionDoc.deadlineAt) - nowMs) / 1000));
  return {
    ok: true,
    resumed: true,
    session: {
      sessionId,
      testId: sessionDoc.testId,
      title: paper.title || "Mock Test",
      exam: paper.exam || "jee",
      startedAt: sessionDoc.startedAt,
      deadlineAt: sessionDoc.deadlineAt,
      serverNowMs: nowMs,
      remainingSec,
      seq: Number(sessionDoc.lastSeq) || 0,
      watermark: sessionDoc.watermark || { label: "Student", code: "EXAM" },
      examMode: paper.settings?.examMode || "strict",
      syncIntervalSec: TEACHER_SYNC_INTERVAL_SEC,
      answers: sessionDoc.answers || {},
      marked: sessionDoc.marked || {},
      perQuestionTimeSec: sessionDoc.perQuestionTimeSec || {},
      violations: sessionDoc.violations || { total: 0 },
      questions: sessionDoc.publicQuestions || [],
    },
  };
}

export async function runTeacherExamStart({
  db,
  body = {},
  cookieTokenForTestFn = null,
  ipHash = "unknown",
  rawIp = "",
  nowMs = Date.now(),
  rateLimitFn = enforceTeacherRateLimit,
  turnstileFn = verifyTurnstileIfEnabled,
} = {}) {
  if (!db) {
    return { status: 500, body: { error: "Service unavailable." } };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, body: { error: "Invalid request payload." } };
  }
  for (const k of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(k)) {
      return { status: 400, body: { error: `Unknown field rejected: ${k}` } };
    }
  }

  const rl = await rateLimitFn(db, {
    scope: "t_start",
    keyMaterial: ipHash,
    limit: TEACHER_RATE_LIMITS.EXAM_START_PER_MIN,
    windowMs: 60_000,
    nowMs,
  });
  if (!rl.allowed) {
    return {
      status: 429,
      body: { error: "Too many start attempts. Please wait a moment and try again.", retryAfterSec: rl.retryAfterSec },
    };
  }

  const resolved = await resolvePublishedTestByCode(db, body.code);
  if (!resolved) {
    return { status: 404, body: { error: "Test link not found or unavailable." } };
  }

  const { testId, paper, testDoc } = resolved;
  const opensAt = Number(paper.window?.opensAt) || 0;
  const closesAt = Number(paper.window?.closesAt) || 0;
  const hardStop = Boolean(paper.window?.hardStop);
  const durationSec = Math.max(60, Number(paper.settings?.durationSec) || 3600);
  const resultsReleaseAt = Number(paper.window?.resultsReleaseAt || testDoc.window?.resultsReleaseAt) || closesAt;

  // 1. Always inspect HttpOnly device cookie FIRST (cannot bypass with new name/email)
  const existingCookieToken = typeof cookieTokenForTestFn === "function" ? cookieTokenForTestFn(testId) : "";
  if (existingCookieToken) {
    const existingHash = attemptTokenHash(existingCookieToken);
    const tombSnap = await db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`tomb_${existingHash}`).get();
    if (tombSnap.exists) {
      return {
        status: 409,
        body: {
          code: "ALREADY_ATTEMPTED",
          error: "This device has already submitted an attempt for this test.",
          resultsReleaseAt: tombSnap.data()?.resultsReleaseAt || resultsReleaseAt,
        },
      };
    }

    const activeSnap = await db
      .collection(TEACHER_COLLECTIONS.EXAM_SESSIONS)
      .where("attemptTokenHash", "==", existingHash)
      .limit(1)
      .get()
      .catch(() => null);

    if (activeSnap?.docs?.length > 0) {
      const sDoc = activeSnap.docs[0];
      const sess = sDoc.data() || {};
      if (sess.testId === testId) {
        if (nowMs > Number(sess.deadlineAt) + TEACHER_EXAM_GRACE_SEC * 1000) {
          const keySnap = await db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(sDoc.id).get();
          await finalizeTeacherAttempt(db, {
            testId,
            sessionId: sDoc.id,
            sessionDoc: sess,
            keyDoc: keySnap.exists ? keySnap.data() || {} : { entries: [], marking: paper.marking, exam: paper.exam },
            nowMs,
          });
          return {
            status: 409,
            body: {
              code: "ALREADY_ATTEMPTED",
              error: "Your previous session time expired and was finalized.",
              resultsReleaseAt,
            },
          };
        }

        if (paper.status === "closed") {
          return { status: 403, body: { error: "This test has been closed by the teacher." } };
        }
        return {
          status: 200,
          body: formatResumePayload(sDoc.id, sess, paper, nowMs),
        };
      }
    }
  }

  // 2. Window & consent checks for new start
  if (opensAt > 0 && nowMs < opensAt) {
    return { status: 403, body: { code: "NOT_OPEN_YET", error: "This test has not opened yet." } };
  }
  if (paper.status === "closed" || (closesAt > 0 && nowMs > closesAt)) {
    return { status: 403, body: { code: "TEST_CLOSED", error: "This test window has closed." } };
  }
  if (body.acceptedNotice !== true) {
    return { status: 400, body: { error: "Accept the data privacy notice and strict exam rules to continue." } };
  }

  const tsRes = await turnstileFn(body.turnstileToken, rawIp);
  if (!tsRes.ok) {
    return { status: 403, body: { error: tsRes.error || "Bot verification failed." } };
  }

  // 3. Access mode verification (PIN + single-use Invite)
  const accessMode = paper.accessMode || TEACHER_ACCESS_MODES.OPEN;
  const requiresPin = accessMode === TEACHER_ACCESS_MODES.PIN || accessMode === TEACHER_ACCESS_MODES.INVITE_PIN;
  const requiresInvite = accessMode === TEACHER_ACCESS_MODES.INVITE || accessMode === TEACHER_ACCESS_MODES.INVITE_PIN;

  if (requiresPin || requiresInvite) {
    const failLock = await checkProgressiveAuthFailureLock(db, {
      scope: "t_pinfail",
      keyMaterial: `${testId}:${ipHash}`,
      nowMs,
    });
    if (!failLock.allowed) {
      return {
        status: 429,
        body: {
          code: "PIN_RETRY_DELAY",
          error: `Too many incorrect attempts. Try again in ${failLock.retryAfterSec}s.`,
          retryAfterSec: failLock.retryAfterSec,
        },
      };
    }
  }

  if (requiresPin) {
    if (paper.pinDeadlineAt && nowMs > Number(paper.pinDeadlineAt)) {
      return { status: 403, body: { code: "PIN_EXPIRED", error: "The Live PIN deadline for this test has passed." } };
    }
    if (!verifyLivePinHash(body.pin, paper.pinHash || "")) {
      const failDelay = await recordAuthFailureDelay(db, {
        scope: "t_pinfail",
        keyMaterial: `${testId}:${ipHash}`,
        nowMs,
      });
      return {
        status: 403,
        body: {
          code: "INVALID_PIN",
          error: "Incorrect Live Classroom PIN.",
          ...(failDelay.retryAfterSec ? { retryAfterSec: failDelay.retryAfterSec } : {}),
        },
      };
    }
  }

  let matchedInviteDoc = null;
  if (requiresInvite) {
    const cleanInv = normalizeInviteCode(body.inviteCode);
    if (!cleanInv) {
      return { status: 403, body: { code: "INVITE_REQUIRED", error: "A valid single-use invite code is required for this test." } };
    }
    const invHash = hashInviteCode(cleanInv);
    const invSnap = await db
      .collection(TEACHER_COLLECTIONS.INVITES)
      .where("inviteHash", "==", invHash)
      .limit(2)
      .get();
    const invDocSnap = (invSnap?.docs || []).find((d) => d.data()?.testId === testId);
    if (!invDocSnap) {
      await recordAuthFailureDelay(db, {
        scope: "t_pinfail",
        keyMaterial: `${testId}:${ipHash}`,
        nowMs,
      });
      return { status: 403, body: { code: "INVALID_INVITE", error: "Invite code is invalid for this test." } };
    }
    const invData = invDocSnap.data() || {};
    if (invData.status !== "active") {
      await recordAuthFailureDelay(db, {
        scope: "t_pinfail",
        keyMaterial: `${testId}:${ipHash}`,
        nowMs,
      });
      return { status: 403, body: { code: "INVITE_UNAVAILABLE", error: "This invite code has already been used or revoked." } };
    }
    matchedInviteDoc = { ref: db.collection(TEACHER_COLLECTIONS.INVITES).doc(invDocSnap.id), id: invDocSnap.id, data: invData };
  }

  // 4. Student name & email validation (invite prefills name & optional email)
  const guestName = cleanPlainText(matchedInviteDoc?.data?.studentName || body.name || "", { maxLen: 80 });
  if (guestName.length < 2 || hasRejectedMarkupOrUrl(guestName) || hasMixedScriptConfusable(guestName)) {
    return { status: 400, body: { error: "Enter your full name (2–80 plain-text characters)." } };
  }

  const typedEmail = normalizeEmail(body.email || matchedInviteDoc?.data?.studentEmail || "");
  let guestEmail = "";
  if (requiresInvite && !typedEmail && matchedInviteDoc) {
    // Email is optional when invite is bound directly to a named student; isolate emailHash per inviteId
    guestEmail = `invite-${matchedInviteDoc.id}@guest.local`;
  } else {
    if (!isValidEmail(typedEmail)) {
      return { status: 400, body: { error: "Enter a valid email address." } };
    }
    guestEmail = typedEmail;
  }

  const eHash = emailResultDocId(guestEmail);
  const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
  const existingResultSnap = await testRef.collection("results").doc(eHash).get();
  if (existingResultSnap.exists) {
    return {
      status: 409,
      body: {
        code: "ALREADY_ATTEMPTED",
        error: "An attempt with this email has already been submitted.",
        resultsReleaseAt,
      },
    };
  }

  // Check active sessions for same emailHash (prevents parallel multi-tab race)
  const activeEmailSess = await db
    .collection(TEACHER_COLLECTIONS.EXAM_SESSIONS)
    .where("emailHash", "==", eHash)
    .limit(5)
    .get()
    .catch(() => null);
  const runningSameEmail = (activeEmailSess?.docs || []).find((d) => d.data()?.testId === testId);
  if (runningSameEmail) {
    const rsData = runningSameEmail.data() || {};
    if (nowMs <= Number(rsData.deadlineAt) + TEACHER_EXAM_GRACE_SEC * 1000) {
      return {
        status: 409,
        body: {
          code: "ATTEMPT_IN_PROGRESS",
          error: "An attempt for this email is already in progress on this or another browser. Ask your teacher to reset if your browser was lost.",
        },
      };
    }
  }

  // 5. Mint session, opaque IDs, attempt token & HttpOnly cookie
  const sessionId = `tes_${generateOpaqueToken(16)}`;
  const rawAttemptToken = generateOpaqueToken(24);
  const attHash = attemptTokenHash(rawAttemptToken);

  const built = buildOpaqueAttemptPaper({
    paper,
    sessionId,
    guestName,
    guestEmail,
  });

  const computedEnd = nowMs + durationSec * 1000;
  const deadlineAt = hardStop && closesAt > 0 ? Math.min(closesAt, computedEnd) : computedEnd;
  const sessionExpireAt = deadlineAt + 60 * 60 * 1000;

  const sessionDoc = {
    sessionId,
    testId,
    emailHash: eHash,
    guestName,
    guestEmail,
    attemptTokenHash: attHash,
    startedAt: nowMs,
    deadlineAt,
    resultsReleaseAt,
    questionCount: built.publicQuestions.length,
    qIndexByOpaqueId: built.qIndexByOpaqueId,
    lastSeq: 0,
    lastHeartbeatAt: nowMs,
    heartbeatAnomalies: 0,
    answers: {},
    marked: {},
    perQuestionTimeSec: {},
    violations: { total: 0, tabSwitch: 0, fullscreenExit: 0, blur: 0, pasteAttempt: 0, shortcut: 0, history: [] },
    watermark: built.watermark,
    publicQuestions: built.publicQuestions,
    expireAt: sessionExpireAt,
  };

  const keyDoc = {
    sessionId,
    testId,
    exam: paper.exam || "jee",
    marking: paper.marking || {},
    entries: built.keyEntries,
    expireAt: sessionExpireAt,
  };

  const txOut = await db.runTransaction(async (tx) => {
    const resultRef = testRef.collection("results").doc(eHash);
    const lockRef = db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`lock_${testId}_${eHash}`);
    const [tSnap, existingResTx, lockSnap] = await Promise.all([
      tx.get(testRef),
      tx.get(resultRef),
      tx.get(lockRef),
    ]);
    if (existingResTx.exists) {
      return {
        ok: false,
        status: 409,
        code: "ALREADY_ATTEMPTED",
        resultsReleaseAt,
        error: "An attempt with this email has already been submitted.",
      };
    }
    if (lockSnap.exists && nowMs <= Number(lockSnap.data()?.expireAt || 0)) {
      return {
        ok: false,
        status: 409,
        code: "ATTEMPT_IN_PROGRESS",
        error: "An attempt for this email is already in progress on this or another browser. Ask your teacher to reset if your browser was lost.",
      };
    }
    const tData = tSnap.exists ? tSnap.data() || {} : {};
    const prevStarted = Math.max(0, Number(tData.counts?.started) || 0);
    if (prevStarted >= TEACHER_MAX_ATTEMPTS_PER_TEST) {
      return { ok: false, status: 403, error: `Maximum ${TEACHER_MAX_ATTEMPTS_PER_TEST} attempts reached for this test.` };
    }

    if (matchedInviteDoc) {
      const invSnap = await tx.get(matchedInviteDoc.ref);
      if (!invSnap.exists || invSnap.data()?.status !== "active") {
        return { ok: false, status: 403, error: "This invite code has already been used or revoked." };
      }
      tx.set(matchedInviteDoc.ref, { status: "consumed", usedAt: nowMs }, { merge: true });
    }

    tx.set(lockRef, {
      isAttemptLock: true,
      testId,
      emailHash: eHash,
      sessionId,
      expireAt: sessionExpireAt,
    });
    tx.set(db.collection(TEACHER_COLLECTIONS.EXAM_SESSIONS).doc(sessionId), sessionDoc);
    tx.set(db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(sessionId), keyDoc);
    tx.set(
      testRef,
      {
        counts: {
          ...(tData.counts || {}),
          started: prevStarted + 1,
        },
        updatedAt: nowMs,
      },
      { merge: true }
    );
    return { ok: true };
  });

  if (!txOut.ok) {
    return {
      status: txOut.status,
      body: {
        ...(txOut.code ? { code: txOut.code } : {}),
        ...(txOut.resultsReleaseAt !== undefined ? { resultsReleaseAt: txOut.resultsReleaseAt } : {}),
        error: txOut.error,
      },
    };
  }

  const cookieHeader = buildHttpOnlyCookieHeader(testCookieName(testId), rawAttemptToken, {
    maxAgeSec: TEACHER_RESULT_RETENTION_DAYS * 86400,
    path: "/api/teacher",
    secure: true,
  });

  return {
    status: 200,
    headers: { "Set-Cookie": cookieHeader },
    body: {
      ok: true,
      resumed: false,
      session: {
        sessionId,
        testId,
        title: paper.title || "Mock Test",
        exam: paper.exam || "jee",
        startedAt: nowMs,
        deadlineAt,
        serverNowMs: nowMs,
        remainingSec: Math.max(1, Math.ceil((deadlineAt - nowMs) / 1000)),
        seq: 0,
        watermark: built.watermark,
        examMode: paper.settings?.examMode || "strict",
        syncIntervalSec: TEACHER_SYNC_INTERVAL_SEC,
        answers: {},
        marked: {},
        perQuestionTimeSec: {},
        violations: { total: 0 },
        questions: built.publicQuestions,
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

  const parsed = await readJsonBody(req, { maxBodyBytes: 16 * 1024 });
  if (!parsed.ok) {
    return sendJson(res, parsed.status, { error: parsed.error }, gate.corsHeaders);
  }

  const { db } = getFirebaseAdmin();
  const ipHash = hashClientIp(req);
  const rawIp = getClientIpAddress(req);
  const startFn = () =>
    runTeacherExamStart({
      db,
      body: parsed.body || {},
      cookieTokenForTestFn: (testId) => extractCookieTokenForTest(req, testId),
      ipHash,
      rawIp,
      nowMs: Date.now(),
    });
  const out = parsed.body?.idempotencyKey
    ? await runTeacherWithIdempotency({
        db,
        uid: `guest_${ipHash}`,
        route: "teacher-exam-start",
        headers: req.headers || {},
        body: parsed.body || {},
        payloadForHash: {
          code: parsed.body?.code || "",
          email: parsed.body?.email || "",
          inviteCode: parsed.body?.inviteCode || "",
        },
        executeFn: startFn,
      })
    : await startFn();

  const headers = {
    ...gate.corsHeaders,
    "Cache-Control": "no-store",
    ...(out.status === 429 && out.body?.retryAfterSec ? { "Retry-After": String(out.body.retryAfterSec) } : {}),
    ...(out.headers || {}),
  };
  return sendJson(res, out.status, out.body, headers);
}

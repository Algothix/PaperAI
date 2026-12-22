/**
 * GET /api/teacher/test-join?code=<shareCode>&i=<inviteCode>
 * Public endpoint returning non-secret test metadata & server-authoritative join state.
 * Uniform 404 for unknown/disabled/suspended links; inspects HttpOnly device cookie to enforce single-attempt lock.
 */
import { checkMethodAndCors, sendJson } from "../../_lib/http.js";
import { getFirebaseAdmin } from "../../_lib/auth.js";
import { hashClientIp } from "../_lib/teacher-auth.js";
import { enforceTeacherRateLimit } from "../_lib/teacher-rate-limit.js";
import {
  TEACHER_ACCESS_MODES,
  TEACHER_COLLECTIONS,
  TEACHER_EXAM_GRACE_SEC,
  TEACHER_MAX_ATTEMPTS_PER_TEST,
  TEACHER_RATE_LIMITS,
  TEACHER_TURNSTILE_ENABLED,
  isTurnstileRequired,
} from "../_lib/teacher-config.js";
import { hashInviteCode, normalizeInviteCode } from "../_lib/teacher-invites.js";
import {
  attemptTokenHash,
  extractCookieTokenForTest,
  finalizeTeacherAttempt,
  resolvePublishedTestByCode,
} from "../_lib/teacher-attempts.js";

function buildSafeTestPreview(testId, paper, testDoc) {
  return {
    testId,
    title: paper.title || testDoc.title || "Strict Mock Test",
    exam: paper.exam || testDoc.exam || "jee",
    classLevel: paper.classLevel || testDoc.classLevel || "12",
    teacherName: paper.teacherName || "Educator",
    teacherInstitute: paper.teacherInstitute || "",
    durationMin: Math.round((Number(paper.settings?.durationSec) || 3600) / 60),
    questionCount: Number(paper.questionCount) || 0,
    maxMarks: Number(paper.maxMarks) || 0,
    instructions: paper.settings?.instructions || "",
    examMode: paper.settings?.examMode || "strict",
    opensAt: Number(paper.window?.opensAt) || 0,
    closesAt: Number(paper.window?.closesAt) || 0,
    hardStop: Boolean(paper.window?.hardStop),
    resultsReleaseAt: Number(paper.window?.resultsReleaseAt || testDoc.window?.resultsReleaseAt) || 0,
    accessMode: paper.accessMode || TEACHER_ACCESS_MODES.OPEN,
    turnstileEnabled: Boolean(TEACHER_TURNSTILE_ENABLED && isTurnstileRequired()),
    pinDeadlineAt: paper.pinDeadlineAt || null,
  };
}

export async function runTestJoin({
  db,
  query = {},
  cookieTokenForTestFn = null,
  ipHash = "unknown",
  nowMs = Date.now(),
  rateLimitFn = enforceTeacherRateLimit,
} = {}) {
  if (!db) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const rl = await rateLimitFn(db, {
    scope: "t_join",
    keyMaterial: ipHash,
    limit: TEACHER_RATE_LIMITS.JOIN_PER_MIN,
    windowMs: 60_000,
    nowMs,
  });
  if (!rl.allowed) {
    return {
      status: 429,
      body: { error: "Too many requests from this network. Wait a moment and retry.", retryAfterSec: rl.retryAfterSec },
    };
  }

  const resolved = await resolvePublishedTestByCode(db, query?.code);
  if (!resolved) {
    return { status: 404, body: { error: "Test link not found or unavailable." } };
  }

  const { testId, paper, testDoc } = resolved;
  const preview = buildSafeTestPreview(testId, paper, testDoc);
  const opensAt = preview.opensAt;
  const closesAt = preview.closesAt;

  // 1. Check HttpOnly device cookie token first (server always wins over local storage)
  const rawCookieTok = typeof cookieTokenForTestFn === "function" ? cookieTokenForTestFn(testId) : "";
  if (rawCookieTok) {
    const attHash = attemptTokenHash(rawCookieTok);
    const tombSnap = await db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`tomb_${attHash}`).get();
    if (tombSnap.exists) {
      return {
        status: 200,
        body: {
          ok: true,
          state: "already_submitted",
          serverNowMs: nowMs,
          test: preview,
          resultsReleaseAt: tombSnap.data()?.resultsReleaseAt || preview.resultsReleaseAt,
        },
      };
    }

    const activeSessSnap = await db
      .collection(TEACHER_COLLECTIONS.EXAM_SESSIONS)
      .where("attemptTokenHash", "==", attHash)
      .limit(1)
      .get()
      .catch(() => null);

    if (activeSessSnap?.docs?.length > 0) {
      const sDoc = activeSessSnap.docs[0];
      const sess = sDoc.data() || {};
      if (sess.testId === testId) {
        const deadlineAt = Number(sess.deadlineAt) || 0;
        const graceMs = TEACHER_EXAM_GRACE_SEC * 1000;
        if (deadlineAt > 0 && nowMs > deadlineAt + graceMs) {
          const keySnap = await db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(sDoc.id).get();
          const fin = await finalizeTeacherAttempt(db, {
            testId,
            sessionId: sDoc.id,
            sessionDoc: sess,
            keyDoc: keySnap.exists ? keySnap.data() || {} : { entries: [], marking: paper.marking, exam: paper.exam },
            nowMs,
          });
          return {
            status: 200,
            body: {
              ok: true,
              state: "already_submitted",
              serverNowMs: nowMs,
              test: preview,
              resultsReleaseAt: fin.resultsReleaseAt || preview.resultsReleaseAt,
            },
          };
        }

        if (paper.status !== "closed") {
          return {
            status: 200,
            body: {
              ok: true,
              state: "resumable",
              serverNowMs: nowMs,
              remainingSec: Math.max(1, Math.ceil((deadlineAt - nowMs) / 1000)),
              test: preview,
            },
          };
        }
      }
    }
  }

  // 2. Window & capacity checks
  if (opensAt > 0 && nowMs < opensAt) {
    return {
      status: 200,
      body: { ok: true, state: "not_open_yet", serverNowMs: nowMs, test: preview },
    };
  }

  if (paper.status === "closed" || (closesAt > 0 && nowMs > closesAt)) {
    return {
      status: 200,
      body: {
        ok: true,
        state: "closed",
        resultsAvailable: preview.resultsReleaseAt > 0 && nowMs >= preview.resultsReleaseAt,
        serverNowMs: nowMs,
        test: preview,
      },
    };
  }

  if (Number(testDoc.counts?.started || 0) >= TEACHER_MAX_ATTEMPTS_PER_TEST) {
    return {
      status: 200,
      body: { ok: true, state: "full", serverNowMs: nowMs, test: preview },
    };
  }

  // 3. Optional invite prefill (non-secret: studentName + valid status only)
  const accessMode = preview.accessMode;
  const requiresInvite = accessMode === TEACHER_ACCESS_MODES.INVITE || accessMode === TEACHER_ACCESS_MODES.INVITE_PIN;
  const requiresPin = accessMode === TEACHER_ACCESS_MODES.PIN || accessMode === TEACHER_ACCESS_MODES.INVITE_PIN;

  let inviteStatus = null;
  let prefilledName = "";
  let inviteHasEmail = false;
  const rawInv = normalizeInviteCode(query?.i || "");
  if (rawInv) {
    const invHash = hashInviteCode(rawInv);
    const invSnap = await db
      .collection(TEACHER_COLLECTIONS.INVITES)
      .where("inviteHash", "==", invHash)
      .limit(2)
      .get()
      .catch(() => null);
    const matched = (invSnap?.docs || []).find((d) => d.data()?.testId === testId);
    if (!matched) {
      inviteStatus = "invalid";
    } else {
      const inv = matched.data() || {};
      inviteStatus = inv.status || "active";
      if (inviteStatus === "active") {
        prefilledName = inv.studentName || "";
        inviteHasEmail = Boolean(inv.studentEmail);
      }
    }
  }

  return {
    status: 200,
    body: {
      ok: true,
      state: "ready",
      serverNowMs: nowMs,
      test: preview,
      access: {
        mode: accessMode,
        requiresInvite,
        requiresPin,
        pinExpired: Boolean(requiresPin && preview.pinDeadlineAt && nowMs > preview.pinDeadlineAt),
        inviteStatus,
        prefilledName,
        inviteHasEmail,
      },
    },
  };
}

export default async function handler(req, res) {
  const gate = checkMethodAndCors(req, res, { allowedMethod: "GET", cacheControl: "no-store" });
  if (!gate.ok) return;

  const { db } = getFirebaseAdmin();
  const out = await runTestJoin({
    db,
    query: req.query || {},
    cookieTokenForTestFn: (testId) => extractCookieTokenForTest(req, testId),
    ipHash: hashClientIp(req),
    nowMs: Date.now(),
  });
  return sendJson(res, out.status, out.body, {
    ...gate.corsHeaders,
    "Cache-Control": "no-store",
    ...(out.status === 429 && out.body?.retryAfterSec ? { "Retry-After": String(out.body.retryAfterSec) } : {}),
  });
}

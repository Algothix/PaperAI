import { authenticateRequest, jsonResponse } from "./_lib/auth.js";
import { EXAM_GRACE_SEC, VIOLATION_MAX_STRIKES } from "../../js/config.js";
import {
  sanitizeAnswersMap,
  sanitizeMarkedMap,
  mergePerQuestionTimeSec,
  mergeViolations,
} from "./_lib/exam-engine.js";
import { finalizeExamSession } from "./_lib/exam-finalize.js";

export async function runExamSync(
  { db, uid, displayName = "", tz = null, body = {}, now = Date.now() },
  { finalizeFn = finalizeExamSession } = {}
) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const sessionId = String(body.sessionId || "").trim();
  const deviceId = String(body.deviceId || "").trim();
  if (!sessionId) {
    return { status: 400, body: { error: "sessionId is required." } };
  }

  const examSessRef = db.collection("examSessions").doc(sessionId);
  const activeExamRef = db.collection("users").doc(uid).collection("meta").doc("activeExam");

  const [sessSnap, activeSnap] = await Promise.all([examSessRef.get(), activeExamRef.get()]);
  if (!sessSnap.exists) {
    return { status: 404, body: { error: "Exam session not found." } };
  }

  const session = sessSnap.data() || {};
  if (session.uid !== uid) {
    return { status: 403, body: { error: "You do not have access to this exam session." } };
  }

  if (session.status === "submitted" || session.status === "auto_submitted") {
    return {
      status: 200,
      body: {
        ok: true,
        status: session.status,
        alreadySubmitted: true,
        remainingMs: 0,
        moved: false,
        serverNow: now,
        serverViolations: session.violations || { total: 0 },
      },
    };
  }

  const activeData = activeSnap.exists ? activeSnap.data() || {} : {};
  if (
    activeData.status === "active" &&
    activeData.sessionId === sessionId &&
    activeData.deviceId &&
    deviceId &&
    activeData.deviceId !== deviceId
  ) {
    return {
      status: 200,
      body: {
        ok: true,
        status: "moved",
        moved: true,
        remainingMs: Math.max(0, Number(session.deadline || 0) - now),
        serverNow: now,
        message: "This exam session was resumed in another tab or device.",
      },
    };
  }

  const deadlineMs = Number(session.deadline) || now;
  const graceEnd = deadlineMs + EXAM_GRACE_SEC * 1000;
  if (now > graceEnd) {
    const finalized = await finalizeFn({
      db,
      sessionId,
      uid,
      displayName,
      tz,
      autoSubmitted: true,
      autoReason: "time_expired",
      nowMs: now,
    });
    return {
      status: 200,
      body: {
        ok: true,
        status: "auto_submitted",
        finalized: true,
        moved: false,
        remainingMs: 0,
        serverNow: now,
        submission: finalized.body,
      },
    };
  }

  const maxQ = Number(session.totalQuestions) || (Array.isArray(session.questions) ? session.questions.length : 180);

  let syncResult = null;
  if (typeof db.runTransaction === "function") {
    syncResult = await db.runTransaction(async (tx) => {
      const snap = await tx.get(examSessRef);
      const cur = snap.exists ? snap.data() || {} : {};
      if (cur.status === "submitted" || cur.status === "auto_submitted") {
        return { alreadySubmitted: true, cur };
      }
      const nextAnswers = sanitizeAnswersMap(
        { ...(cur.answers || {}), ...(body.answers || {}) },
        maxQ
      );
      const nextMarked =
        body.markedForReview && typeof body.markedForReview === "object"
          ? sanitizeMarkedMap(body.markedForReview, maxQ)
          : cur.markedForReview || {};
      const nextTime = mergePerQuestionTimeSec(
        cur.perQuestionTimeSec || {},
        body.perQuestionTimeSec || {},
        maxQ
      );
      const nextViolations = mergeViolations(
        cur.violations || {},
        body.violationsDelta || {},
        now
      );
      const nextCurrentQ = Number.isInteger(Number(body.currentQuestion))
        ? Math.max(0, Math.min(maxQ - 1, Number(body.currentQuestion)))
        : Number(cur.currentQuestion) || 0;
      const heartbeatCount = (Number(cur.heartbeatCount) || 0) + 1;

      tx.set(
        examSessRef,
        {
          answers: nextAnswers,
          markedForReview: nextMarked,
          perQuestionTimeSec: nextTime,
          currentQuestion: nextCurrentQ,
          violations: nextViolations,
          heartbeatCount,
          lastSyncAt: now,
        },
        { merge: true }
      );
      tx.set(
        activeExamRef,
        {
          sessionId,
          ...(deviceId ? { deviceId } : {}),
          status: "active",
          lastHeartbeatAt: now,
        },
        { merge: true }
      );
      return {
        alreadySubmitted: false,
        violations: nextViolations,
        heartbeatCount,
      };
    });
  } else {
    const nextAnswers = sanitizeAnswersMap({ ...(session.answers || {}), ...(body.answers || {}) }, maxQ);
    const nextMarked =
      body.markedForReview && typeof body.markedForReview === "object"
        ? sanitizeMarkedMap(body.markedForReview, maxQ)
        : session.markedForReview || {};
    const nextTime = mergePerQuestionTimeSec(session.perQuestionTimeSec || {}, body.perQuestionTimeSec || {}, maxQ);
    const nextViolations = mergeViolations(session.violations || {}, body.violationsDelta || {}, now);
    const heartbeatCount = (Number(session.heartbeatCount) || 0) + 1;
    await Promise.all([
      examSessRef.set(
        {
          answers: nextAnswers,
          markedForReview: nextMarked,
          perQuestionTimeSec: nextTime,
          violations: nextViolations,
          heartbeatCount,
          lastSyncAt: now,
        },
        { merge: true }
      ),
      activeExamRef.set(
        { sessionId, ...(deviceId ? { deviceId } : {}), status: "active", lastHeartbeatAt: now },
        { merge: true }
      ),
    ]);
    syncResult = { alreadySubmitted: false, violations: nextViolations, heartbeatCount };
  }

  if (syncResult.alreadySubmitted) {
    return {
      status: 200,
      body: {
        ok: true,
        status: syncResult.cur.status,
        alreadySubmitted: true,
        remainingMs: 0,
        moved: false,
        serverNow: now,
        serverViolations: syncResult.cur.violations || { total: 0 },
      },
    };
  }

  const remainingMs = Math.max(0, deadlineMs - now);
  const strikeReached = (syncResult.violations?.total || 0) >= VIOLATION_MAX_STRIKES;

  if (strikeReached) {
    const finalized = await finalizeFn({
      db,
      sessionId,
      uid,
      displayName,
      tz,
      autoSubmitted: true,
      autoReason: "violations_limit",
      nowMs: now,
    });
    return {
      status: 200,
      body: {
        ok: true,
        status: "auto_submitted",
        finalized: true,
        moved: false,
        remainingMs: 0,
        shouldAutoSubmit: true,
        serverNow: now,
        serverViolations: {
          total: syncResult.violations.total,
          tabSwitch: syncResult.violations.tabSwitch,
          fullscreenExit: syncResult.violations.fullscreenExit,
          blur: syncResult.violations.blur,
          pasteAttempt: syncResult.violations.pasteAttempt,
          shortcut: syncResult.violations.shortcut,
        },
        submission: finalized.body,
      },
    };
  }

  return {
    status: 200,
    body: {
      ok: true,
      status: "active",
      moved: false,
      remainingMs,
      serverNow: now,
      shouldAutoSubmit: false,
      serverViolations: {
        total: syncResult.violations.total,
        tabSwitch: syncResult.violations.tabSwitch,
        fullscreenExit: syncResult.violations.fullscreenExit,
        blur: syncResult.violations.blur,
        pasteAttempt: syncResult.violations.pasteAttempt,
        shortcut: syncResult.violations.shortcut,
      },
    },
  };
}

export const handler = async (event) => {
  const auth = await authenticateRequest(event, { allowedMethod: "POST" });
  if (!auth.ok) return auth.response;

  const { uid, name, db, corsHeaders } = auth;
  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return jsonResponse(400, { error: "Invalid JSON request body." }, corsHeaders);
  }

  const res = await runExamSync({ db, uid, displayName: name || "", tz: body.tz || null, body });
  return jsonResponse(res.status, res.body, corsHeaders);
};

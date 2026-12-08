import { authenticateRequest, jsonResponse } from "./_lib/auth.js";
import { finalizeExamSession } from "./_lib/exam-finalize.js";

export async function runExamSubmit(
  { db, uid, displayName = "", body = {}, now = Date.now() },
  { finalizeFn = finalizeExamSession } = {}
) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const sessionId = String(body.sessionId || "").trim();
  if (!sessionId) {
    return { status: 400, body: { error: "sessionId is required." } };
  }

  const deviceId = String(body.deviceId || "").trim();
  if (deviceId) {
    const activeSnap = await db
      .collection("users")
      .doc(uid)
      .collection("meta")
      .doc("activeExam")
      .get()
      .catch(() => null);
    const active = activeSnap && activeSnap.exists ? activeSnap.data() || {} : null;
    if (
      active &&
      active.status === "active" &&
      active.sessionId === sessionId &&
      active.deviceId &&
      active.deviceId !== deviceId
    ) {
      // Check session status; if not submitted yet, reject takeover submit from stale tab
      const sessSnap = await db.collection("examSessions").doc(sessionId).get().catch(() => null);
      const sess = sessSnap && sessSnap.exists ? sessSnap.data() || {} : null;
      if (sess && sess.status === "active") {
        return {
          status: 409,
          body: {
            moved: true,
            code: "SESSION_MOVED",
            error: "This exam session was resumed in another tab or device.",
          },
        };
      }
    }
  }

  const res = await finalizeFn({
    db,
    sessionId,
    uid,
    displayName,
    tz: body.tz || null,
    incomingAnswers: body.answers || null,
    incomingMarked: body.markedForReview || null,
    incomingTimeSec: body.perQuestionTimeSec || null,
    incomingViolations: body.violationsDelta || null,
    autoSubmitted: Boolean(body.autoSubmitted),
    autoReason: String(body.autoReason || "").slice(0, 64),
    nowMs: now,
  });

  return {
    status: res.statusCode,
    body: res.body,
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

  const res = await runExamSubmit({ db, uid, displayName: name || "", body });
  return jsonResponse(res.status, res.body, corsHeaders);
};

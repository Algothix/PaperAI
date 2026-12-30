import { authenticateRequest, hasRecentAuthTime, isAdminIdentity, sendJson } from "../_lib/auth.js";
import { isValidFirestoreDocId } from "../_lib/http.js";
import { awardTestRewards } from "../_lib/rewards.js";
import { recordAdminAudit } from "../_lib/telemetry.js";
import { getExamBenchmarkSecPerQ } from "../../js/exam-config.js";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export { isAdminIdentity };

export async function listIntegrityQueue(db, { filter = "pending", limitCount = 50 } = {}) {
  const snap = await db.collection("integrityAudit").limit(100).get().catch(() => null);
  const rows = [];
  if (snap && !snap.empty) {
    snap.docs.forEach((d) => {
      const data = d.data() || {};
      rows.push({ id: d.id, ...data });
    });
  }
  rows.sort((a, b) => (Number(b.submittedAt) || 0) - (Number(a.submittedAt) || 0));
  const filtered =
    filter === "all"
      ? rows
      : rows.filter((r) => (r.reviewDecision || "pending") === filter);
  return {
    ok: true,
    items: filtered.slice(0, Math.max(1, Math.min(100, Number(limitCount) || 50))),
    pendingCount: rows.filter((r) => (r.reviewDecision || "pending") === "pending").length,
  };
}

export async function resolveIntegrityDecision(
  db,
  { sessionId, decision, adminEmail = "", nowMs = Date.now(), awardRewardsFn = awardTestRewards } = {}
) {
  const safeId = String(sessionId || "").trim();
  if (!isValidFirestoreDocId(safeId)) return { statusCode: 400, body: { error: "Valid sessionId is required." } };
  if (decision !== "approved" && decision !== "invalidated") {
    return { statusCode: 400, body: { error: "decision must be 'approved' or 'invalidated'." } };
  }

  const auditRef = db.collection("integrityAudit").doc(safeId);
  const examSessRef = db.collection("examSessions").doc(safeId);

  const [auditSnap, examSnap] = await Promise.all([auditRef.get(), examSessRef.get()]);
  if (!auditSnap.exists && !examSnap.exists) {
    return { statusCode: 404, body: { error: "Flagged exam session not found." } };
  }

  const auditData = auditSnap.exists ? auditSnap.data() || {} : {};
  const examData = examSnap.exists ? examSnap.data() || {} : {};
  const uid = auditData.uid || examData.uid;
  const examKey = auditData.exam || examData.exam || "jee";

  let unlockedRewards = null;
  if (decision === "approved" && uid && !examData.rewardsUnlocked) {
    const scoreRes = examData.resultPayload?.scoreResult || {};
    const totalQ = Number(scoreRes.totalQuestions) || Number(examData.totalQuestions) || 1;
    const attempted = Number(scoreRes.attempted) || 0;
    const correct = Number(scoreRes.correct) || 0;
    const accuracy = Number(scoreRes.accuracy) || 0;
    const durationSec = Number(examData.totalDurationSec) || 3600;
    const avgSecPerQ = attempted > 0 ? Math.round((Number(examData.resultPayload?.timeSpentSeconds) || durationSec) / attempted) : 0;
    try {
      unlockedRewards = await awardRewardsFn(db, uid, {
        examKey,
        totalQuestions: totalQ,
        attempted,
        correctCount: correct,
        accuracy,
        avgSecPerQ,
        benchmarkSecPerQ: getExamBenchmarkSecPerQ(examKey, totalQ, durationSec),
        mode: examData.generationMode === "daily" ? "daily" : examData.generationMode === "weak" ? "weak" : "normal",
        nowMs,
      });
    } catch (err) {
      console.warn("Could not unlock rewards on integrity approve:", err?.message || err);
    }
  }

  const nextStatus = decision === "approved" ? "clean" : "invalidated";
  const ops = [
    auditRef.set(
      {
        reviewDecision: decision,
        integrityStatus: nextStatus,
        reviewedAt: nowMs,
        reviewedBy: adminEmail || "admin",
      },
      { merge: true }
    ),
    examSessRef.set(
      {
        integrityStatus: nextStatus,
        reviewDecision: decision,
        reviewedAt: nowMs,
        ...(decision === "approved" ? { rewardsUnlocked: true } : {}),
      },
      { merge: true }
    ),
  ];

  if (uid) {
    ops.push(
      db
        .collection("users")
        .doc(uid)
        .collection("attempts")
        .doc(safeId)
        .set(
          {
            integrityStatus: nextStatus,
            ...(decision === "invalidated" ? { percentileEst: null, rankEst: null } : {}),
          },
          { merge: true }
        )
        .catch(() => {})
    );
  }

  await Promise.all(ops);
  return {
    statusCode: 200,
    body: { ok: true, sessionId: safeId, decision, integrityStatus: nextStatus, unlockedRewards },
  };
}

export async function setStudentAccommodation(db, { targetUid, extraTimePercent = 0, extraMinutes = 0, adminEmail = "", nowMs = Date.now() } = {}) {
  const safeUid = String(targetUid || "").trim();
  if (!isValidFirestoreDocId(safeUid)) {
    return { statusCode: 400, body: { error: "Valid targetUid is required." } };
  }
  const pct = Math.max(0, Math.min(200, Math.round(Number(extraTimePercent) || 0)));
  const mins = Math.max(0, Math.min(180, Math.round(Number(extraMinutes) || 0)));
  const ref = db.collection("users").doc(safeUid).collection("meta").doc("accommodations");
  await ref.set(
    {
      extraTimePercent: pct,
      extraMinutes: mins,
      updatedAt: nowMs,
      updatedBy: adminEmail || "admin",
    },
    { merge: true }
  );
  return { statusCode: 200, body: { ok: true, targetUid: safeUid, extraTimePercent: pct, extraMinutes: mins } };
}

async function safeCount(queryRef) {
  if (!queryRef) return 0;
  try {
    if (typeof queryRef.count === "function") {
      const snap = await queryRef.count().get();
      return Number(snap.data()?.count) || 0;
    }
    const snap = await queryRef.limit(200).get();
    return snap.size || 0;
  } catch {
    return 0;
  }
}

export async function collectAdminMetrics(db, { pruneSessions = false, nowMs = Date.now() } = {}) {
  const bankCol = db.collection("questionBank");

  const [jeeBank, neetBank, cetBank, unverifiedBank, jeeStatsSnap, neetStatsSnap, cetStatsSnap, prefsStatsSnap, sessionsCount] =
    await Promise.all([
      safeCount(bankCol.where("exam", "==", "jee").where("verified", "==", true)),
      safeCount(bankCol.where("exam", "==", "neet").where("verified", "==", true)),
      safeCount(bankCol.where("exam", "==", "mhtcet").where("verified", "==", true)),
      safeCount(bankCol.where("verified", "==", false)),
      db.collection("stats").doc("jee").get().catch(() => null),
      db.collection("stats").doc("neet").get().catch(() => null),
      db.collection("stats").doc("mhtcet").get().catch(() => null),
      db.collection("stats").doc("preferences").get().catch(() => null),
      safeCount(db.collection("sessions")),
    ]);

  let prunedSessions = 0;
  if (pruneSessions) {
    try {
      const cutoff = nowMs - SESSION_TTL_MS;
      const oldSnap = await db
        .collection("sessions")
        .where("createdAt", "<", cutoff)
        .limit(50)
        .get();
      if (!oldSnap.empty) {
        const batch = db.batch();
        oldSnap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        prunedSessions = oldSnap.size;
      }
    } catch (err) {
      console.warn("Session prune failed:", err?.message || err);
    }
  }

  const prefData = prefsStatsSnap?.exists ? prefsStatsSnap.data() || {} : {};
  const totalVerified = jeeBank + neetBank + cetBank;
  return {
    ok: true,
    questionBank: {
      totalVerified,
      unverified: unverifiedBank,
      byExam: {
        jee: jeeBank,
        neet: neetBank,
        mhtcet: cetBank,
      },
    },
    attemptHistograms: {
      jee: Number(jeeStatsSnap?.exists ? jeeStatsSnap.data()?.totalAttempts : 0) || 0,
      neet: Number(neetStatsSnap?.exists ? neetStatsSnap.data()?.totalAttempts : 0) || 0,
      mhtcet: Number(cetStatsSnap?.exists ? cetStatsSnap.data()?.totalAttempts : 0) || 0,
    },
    goalCounts: {
      totalOnboarded: Number(prefData.totalOnboarded) || 0,
      byGoal: prefData.byGoal || {},
      byClass: prefData.byClass || {},
    },
    sessionsCount,
    prunedSessions,
    collectedAt: nowMs,
  };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST", checkRevoked: true });
  if (!auth.ok) return;

  const { db, email, body, token, corsHeaders } = auth;
  if (!isAdminIdentity(auth)) {
    return sendJson(res, 403, { error: "Admin access required." }, corsHeaders);
  }

  const action = String(body?.action || "").trim();
  const SENSITIVE_ACTIONS = new Set(["resolve-integrity", "set-accommodation", "prune-sessions"]);
  if (SENSITIVE_ACTIONS.has(action) && !hasRecentAuthTime(token, 1800)) {
    return sendJson(
      res,
      401,
      { error: "Recent sign-in required for privileged admin actions.", code: "auth/requires-recent-login" },
      corsHeaders
    );
  }
  try {
    if (action === "list-integrity") {
      const queue = await listIntegrityQueue(db, {
        filter: body.filter || "pending",
        limitCount: body.limit || 50,
      });
      return sendJson(res, 200, queue, corsHeaders);
    }
    if (action === "resolve-integrity") {
      const out = await resolveIntegrityDecision(db, {
        sessionId: body.sessionId,
        decision: body.decision,
        adminEmail: email || "",
      });
      if (out.statusCode === 200) {
        recordAdminAudit(db, {
          adminEmail: email || "",
          action: "resolve_integrity",
          category: "integrity",
          targetId: String(body.sessionId || ""),
          summary: `Marked integrity review ${body.decision}`,
        }).catch(() => {});
      }
      return sendJson(res, out.statusCode, out.body, corsHeaders);
    }
    if (action === "get-accommodation") {
      const targetUid = String(body.targetUid || "").trim();
      if (!isValidFirestoreDocId(targetUid)) return sendJson(res, 400, { error: "Valid targetUid is required." }, corsHeaders);
      const snap = await db.collection("users").doc(targetUid).collection("meta").doc("accommodations").get();
      const data = snap.exists ? snap.data() || {} : { extraTimePercent: 0, extraMinutes: 0 };
      return sendJson(res, 200, { ok: true, ...data }, corsHeaders);
    }
    if (action === "set-accommodation") {
      const out = await setStudentAccommodation(db, {
        targetUid: body.targetUid,
        extraTimePercent: body.extraTimePercent,
        extraMinutes: body.extraMinutes,
        adminEmail: email || "",
      });
      if (out.statusCode === 200) {
        recordAdminAudit(db, {
          adminEmail: email || "",
          action: "set_accommodation",
          category: "students",
          targetId: String(body.targetUid || ""),
          summary: `Updated extra time: ${out.body?.extraTimePercent || 0}% / ${out.body?.extraMinutes || 0}m`,
        }).catch(() => {});
      }
      return sendJson(res, out.statusCode, out.body, corsHeaders);
    }

    const metrics = await collectAdminMetrics(db, {
      pruneSessions: action === "prune-sessions",
    });
    if (action === "prune-sessions") {
      recordAdminAudit(db, {
        adminEmail: email || "",
        action: "prune_sessions",
        category: "system",
        targetId: "",
        summary: `Pruned ${metrics.prunedSessions || 0} expired session doc(s)`,
      }).catch(() => {});
    }
    return sendJson(res, 200, metrics, corsHeaders);
  } catch (err) {
    console.error("admin-metrics error:", err?.message || "unknown");
    return sendJson(res, 500, { error: err?.message || "Failed to load admin metrics." }, corsHeaders);
  }
}

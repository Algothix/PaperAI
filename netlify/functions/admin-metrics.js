import { authenticateRequest, jsonResponse, isAdminIdentity } from "./_lib/auth.js";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export { isAdminIdentity };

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

export const handler = async (event) => {
  const auth = await authenticateRequest(event, { allowedMethod: "POST" });
  if (!auth.ok) return auth.response;

  const { db, corsHeaders } = auth;
  if (!isAdminIdentity(auth)) {
    return jsonResponse(403, { error: "Admin access required." }, corsHeaders);
  }

  let body = {};
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    body = {};
  }

  try {
    const metrics = await collectAdminMetrics(db, {
      pruneSessions: body?.action === "prune-sessions",
    });
    return jsonResponse(200, metrics, corsHeaders);
  } catch (err) {
    return jsonResponse(500, { error: err?.message || "Failed to load admin metrics." }, corsHeaders);
  }
};

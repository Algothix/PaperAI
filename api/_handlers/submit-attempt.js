import { authenticateRequest, sendJson } from "../_lib/auth.js";
import { awardTestRewards } from "../_lib/rewards.js";
import { updateBankStatsBatch } from "../_lib/exam-finalize.js";
import { computeUpdatedCoverageDoc } from "../_lib/exam-engine.js";
import { runWithIdempotency } from "../_lib/idempotency.js";

const VALID_EXAMS = new Set(["jee", "neet", "mhtcet"]);
const MAX_ITEMS = 180;
const MAX_BODY_BYTES = 131072;

export function getScoreBucketIndex(scorePct) {
  const clamped = Math.max(0, Math.min(100, Number(scorePct) || 0));
  return Math.min(19, Math.floor(clamped / 5));
}

export async function runSubmitAttempt({ db, uid, name = "", body = {}, headers = {}, nowMs = Date.now() } = {}) {
  const exam = String(body.exam || "").toLowerCase();
  if (!VALID_EXAMS.has(exam)) {
    return { status: 400, body: { error: "Invalid exam type." } };
  }

  const scorePct = Number(body.scorePct);
  if (!Number.isFinite(scorePct)) {
    return { status: 400, body: { error: "Valid scorePct is required." } };
  }

  const items = Array.isArray(body.items) ? body.items.slice(0, MAX_ITEMS) : [];

  return runWithIdempotency({
    db,
    collectionName: "idempotencyKeys",
    uid,
    route: "submit-attempt",
    headers,
    body,
    payloadForHash: { exam, scorePct, mode: body.mode || "normal", items },
    nowMs,
    executeFn: async () => {
      const bucketIdx = getScoreBucketIndex(scorePct);
      const statsRef = db.collection("stats").doc(exam);

      let updatedStats = null;
      try {
        updatedStats = await db.runTransaction(async (tx) => {
          const snap = await tx.get(statsRef);
          const data = snap.exists ? snap.data() || {} : {};
          const buckets = Array.isArray(data.buckets) && data.buckets.length === 20
            ? data.buckets.map((n) => Number(n) || 0)
            : new Array(20).fill(0);
          buckets[bucketIdx] += 1;
          const totalAttempts = (Number(data.totalAttempts) || 0) + 1;

          tx.set(
            statsRef,
            {
              totalAttempts,
              buckets,
              updatedAt: nowMs,
            },
            { merge: true }
          );
          return { totalAttempts, bucketIdx };
        });
      } catch (err) {
        console.warn("Could not update stats/{exam} histogram:", err?.message || err);
      }

      let updatedBankCount = 0;
      if (items.length > 0) {
        try {
          updatedBankCount = await updateBankStatsBatch(db, exam, items);
        } catch (err) {
          console.warn("Could not update questionBank stats:", err?.message || err);
          updatedBankCount = 0;
        }
        try {
          const coverageRef = db.collection("users").doc(uid).collection("profile").doc("coverage");
          const covSnap = await coverageRef.get().catch(() => null);
          const prevCov = covSnap && covSnap.exists ? covSnap.data() || {} : {};
          const nextCov = computeUpdatedCoverageDoc(prevCov, exam, items, nowMs);
          await coverageRef.set(nextCov);
        } catch (err) {
          console.warn("Could not update coverage doc:", err?.message || err);
        }
      }

      let rewards = null;
      try {
        const safeMode = body.mode === "weak" || body.mode === "daily" ? body.mode : "normal";
        const verifiedTotal = Math.max(0, Math.min(MAX_ITEMS, items.length));
        const verifiedAttempted = items.filter((it) => it && it.result !== "skipped").length;
        const verifiedCorrect = items.filter((it) => it && it.result === "correct").length;
        const verifiedAccuracy =
          verifiedAttempted > 0 ? Math.round((verifiedCorrect / verifiedAttempted) * 100) : 0;
        const totalItemSec = items.reduce(
          (sum, it) => sum + Math.max(0, Math.min(3600, Number(it?.timeSec) || 0)),
          0
        );
        const verifiedAvgSec = verifiedAttempted > 0 ? Math.round(totalItemSec / verifiedAttempted) : 0;

        rewards = await awardTestRewards(db, uid, {
          displayName: name || "",
          examKey: exam,
          totalQuestions: verifiedTotal,
          attempted: verifiedAttempted,
          correctCount: verifiedCorrect,
          accuracy: verifiedAccuracy,
          avgSecPerQ: verifiedAvgSec,
          benchmarkSecPerQ: Math.max(10, Math.min(300, Number(body.benchmarkSecPerQ) || 60)),
          mode: safeMode,
          tz: body.tz || null,
        });
      } catch (err) {
        console.warn("Could not award test rewards:", err?.message || err);
      }

      return {
        status: 200,
        body: {
          ok: true,
          exam,
          statsUpdated: Boolean(updatedStats),
          totalAttempts: updatedStats?.totalAttempts ?? null,
          updatedBankCount,
          rewards,
        },
      };
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST", maxBodyBytes: MAX_BODY_BYTES });
  if (!auth.ok) return;

  const { uid, name, db, body, corsHeaders } = auth;
  const out = await runSubmitAttempt({
    db,
    uid,
    name: name || "",
    body: body || {},
    headers: req.headers || {},
  });
  return sendJson(res, out.status, out.body, corsHeaders);
}

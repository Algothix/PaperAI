import admin from "firebase-admin";
import { authenticateRequest, jsonResponse } from "./_lib/auth.js";
import { awardTestRewards } from "./_lib/rewards.js";

const VALID_EXAMS = new Set(["jee", "neet", "mhtcet"]);
const MAX_ITEMS = 180;
const MAX_BODY_BYTES = 131072;

export function getScoreBucketIndex(scorePct) {
  const clamped = Math.max(0, Math.min(100, Number(scorePct) || 0));
  return Math.min(19, Math.floor(clamped / 5));
}

export const handler = async (event) => {
  const auth = await authenticateRequest(event, { allowedMethod: "POST" });
  if (!auth.ok) return auth.response;

  const { uid, name, db, corsHeaders } = auth;

  if (Buffer.byteLength(event.body || "", "utf8") > MAX_BODY_BYTES) {
    return jsonResponse(413, { error: "Request payload too large." }, corsHeaders);
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return jsonResponse(400, { error: "Invalid JSON request body." }, corsHeaders);
  }

  const exam = String(body.exam || "").toLowerCase();
  if (!VALID_EXAMS.has(exam)) {
    return jsonResponse(400, { error: "Invalid exam type." }, corsHeaders);
  }

  const scorePct = Number(body.scorePct);
  if (!Number.isFinite(scorePct)) {
    return jsonResponse(400, { error: "Valid scorePct is required." }, corsHeaders);
  }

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
          updatedAt: Date.now(),
        },
        { merge: true }
      );
      return { totalAttempts, bucketIdx };
    });
  } catch (err) {
    console.warn("Could not update stats/{exam} histogram:", err?.message || err);
  }

  // Best-effort batched update of questionBank/{bankId}.stats
  const items = Array.isArray(body.items) ? body.items.slice(0, MAX_ITEMS) : [];
  let updatedBankCount = 0;

  if (items.length > 0) {
    try {
      const batch = db.batch();
      const incOne = admin.firestore.FieldValue.increment(1);

      for (const item of items) {
        const bankId = String(item?.bankId || "").trim();
        if (!bankId || !/^[a-f0-9]{40}$/i.test(bankId)) continue;
        if (item.result === "skipped") continue;

        const timeSec = Math.max(0, Math.min(3600, Math.round(Number(item.timeSec) || 0)));
        const bankRef = db.collection("questionBank").doc(bankId);
        batch.set(
          bankRef,
          {
            stats: {
              attempted: incOne,
              correct: admin.firestore.FieldValue.increment(item.result === "correct" ? 1 : 0),
              totalTimeSec: admin.firestore.FieldValue.increment(timeSec),
            },
          },
          { merge: true }
        );
        updatedBankCount += 1;
      }

      if (updatedBankCount > 0) {
        await batch.commit();
      }
    } catch (err) {
      console.warn("Could not update questionBank stats:", err?.message || err);
      updatedBankCount = 0;
    }
  }

  let rewards = null;
  try {
    const safeMode = body.mode === "weak" || body.mode === "daily" ? body.mode : "normal";
    // Derive attempted, correct, accuracy & pacing directly from submitted items[] rather than trusting summary claims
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

  return jsonResponse(
    200,
    {
      ok: true,
      exam,
      statsUpdated: Boolean(updatedStats),
      totalAttempts: updatedStats?.totalAttempts ?? null,
      updatedBankCount,
      rewards,
    },
    corsHeaders
  );
};

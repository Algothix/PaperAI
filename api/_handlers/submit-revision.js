import { authenticateRequest, sendJson } from "../_lib/auth.js";
import { awardRevisionRewards } from "../_lib/rewards.js";
import { computeNextSrsState, DAY_MS } from "../../js/srs.js";
import { runWithIdempotency } from "../_lib/idempotency.js";

const MAX_REVIEWS_PER_SESSION = 50;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

export async function processRevisionWithDeps({
  db,
  uid,
  displayName = "",
  tz = null,
  reviews,
  headers = {},
  idempotencyKey = "",
  rewardsFn = awardRevisionRewards,
  nowMs = Date.now(),
}) {
  const cleaned = (Array.isArray(reviews) ? reviews : [])
    .filter((r) => r && SAFE_ID_RE.test(String(r.id || "")) && typeof r.knewIt === "boolean")
    .slice(0, MAX_REVIEWS_PER_SESSION);

  if (cleaned.length === 0) {
    return { status: 400, body: { error: "Provide 1 to 50 valid revision items ({ id, knewIt })." } };
  }

  return runWithIdempotency({
    db,
    collectionName: "idempotencyKeys",
    uid,
    route: "submit-revision",
    headers,
    body: { idempotencyKey },
    payloadForHash: { reviews: cleaned, tz },
    nowMs,
    executeFn: async () => {

  const mistakesCol = db.collection("users").doc(uid).collection("mistakes");
  const refs = cleaned.map((r) => mistakesCol.doc(String(r.id)));

  let existingById = new Map();
  if (typeof db.getAll === "function") {
    const snaps = await db.getAll(...refs);
    snaps.forEach((snap) => {
      if (snap && snap.exists) existingById.set(snap.id, snap.data() || {});
    });
  } else {
    for (const ref of refs) {
      const snap = await ref.get();
      if (snap && snap.exists) existingById.set(snap.id, snap.data() || {});
    }
  }

  const batch = db.batch();
  let knewCount = 0;
  let movedToBox1Count = 0;
  let promotedCount = 0;
  let tomorrowCount = 0;
  let validExistingCount = 0;
  const updatedCards = [];

  for (const r of cleaned) {
    const id = String(r.id);
    if (!existingById.has(id)) continue; // Ignore non-existent/invented card IDs (prevents fake XP farming)
    validExistingCount += 1;
    const prev = existingById.get(id) || {};
    const next = computeNextSrsState(prev, { knewIt: r.knewIt, nowMs });

    if (r.knewIt) {
      knewCount += 1;
      promotedCount += 1;
    } else {
      movedToBox1Count += 1;
    }

    if (!next.resolved && next.nextReviewAt <= nowMs + 1.5 * DAY_MS) {
      tomorrowCount += 1;
    }

    batch.set(
      mistakesCol.doc(id),
      {
        box: next.box,
        nextReviewAt: next.nextReviewAt,
        lastReviewedAt: next.lastReviewedAt,
        reviewStreak: next.reviewStreak,
        resolved: next.resolved,
      },
      { merge: true }
    );

    updatedCards.push({
      id,
      box: next.box,
      nextReviewAt: next.nextReviewAt,
      lastReviewedAt: next.lastReviewedAt,
      reviewStreak: next.reviewStreak,
      resolved: next.resolved,
      promoted: next.promoted,
    });
  }

  if (validExistingCount === 0) {
    return { status: 400, body: { error: "No matching saved mistake cards found for this account." } };
  }

  await batch.commit();

  const reward = await rewardsFn(db, uid, {
    reviewedCount: validExistingCount,
    knewCount,
    displayName,
    tz,
    nowMs,
  });

  const nextDueLabel = tomorrowCount > 0 ? `Tomorrow · ${tomorrowCount} card${tomorrowCount === 1 ? "" : "s"}` : "Schedule updated";

  return {
    status: 200,
    body: {
      ok: true,
      reviewedCount: validExistingCount,
      knewCount,
      movedToBox1Count,
      promotedCount,
      tomorrowCount,
      nextDueLabel,
      xpAwarded: reward.xpAwarded,
      streak: reward.streak,
      streakGrew: Boolean(reward.streakGrew),
      updatedCards,
    },
  };
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST" });
  if (!auth.ok) return;

  const { uid, name, db, body, corsHeaders } = auth;
  try {
    const out = await processRevisionWithDeps({
      db,
      uid,
      displayName: name || "",
      tz: body?.tz || null,
      reviews: body?.reviews,
      headers: req.headers || {},
      idempotencyKey: body?.idempotencyKey || "",
    });
    return sendJson(res, out.status, out.body, corsHeaders);
  } catch (err) {
    console.error("submit-revision error:", err?.message || "unknown");
    return sendJson(res, 500, { error: err?.message || "Failed to save revision session." }, corsHeaders);
  }
}

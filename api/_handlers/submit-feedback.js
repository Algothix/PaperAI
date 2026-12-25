import { authenticateRequest, sendJson } from "../_lib/auth.js";
import { getIstDateKey } from "../_lib/rewards.js";
import {
  validateFeedbackSubmission,
  formatStudentDisplayName,
  applyRatingStatsDelta,
} from "../../js/feedback-validation.js";
import { runWithIdempotency } from "../_lib/idempotency.js";

const COOLDOWN_MS = 10 * 60 * 1000;
const MAX_DAILY_FEEDBACK = 3;
const MAX_BODY_BYTES = 16384;

export async function submitFeedbackWithDeps(
  { db, uid, email = "", name = "", nowMs = Date.now(), headers = {} },
  payload
) {
  const validated = validateFeedbackSubmission(payload);
  if (!validated.ok) {
    return { statusCode: 400, body: { error: validated.error } };
  }

  if (!db || !uid) {
    return { statusCode: 500, body: { error: "Database unavailable." } };
  }

  const idemOut = await runWithIdempotency({
    db,
    collectionName: "idempotencyKeys",
    uid,
    route: "submit-feedback",
    headers,
    body: payload || {},
    payloadForHash: validated.value,
    nowMs,
    executeFn: async () => {

  const todayKey = getIstDateKey(nowMs);
  const displayName = formatStudentDisplayName(name);
  const { rating, category, exam, message, allowPublic, allowContact, page, appVersion } =
    validated.value;

  const limitRef = db.collection("users").doc(uid).collection("meta").doc("feedbackLimit");
  const statsRef = db.collection("stats").doc("feedback");
  const feedbackRef = db.collection("feedback").doc();

  const txResult = await db.runTransaction(async (tx) => {
    const [limitSnap, statsSnap] = await Promise.all([tx.get(limitRef), tx.get(statsRef)]);
    const limitData = limitSnap.exists ? limitSnap.data() || {} : {};
    const lastSubmitAt = Number(limitData.lastSubmitAt) || 0;
    const elapsedMs = nowMs - lastSubmitAt;

    if (lastSubmitAt > 0 && elapsedMs < COOLDOWN_MS) {
      const retryAfterSeconds = Math.max(1, Math.ceil((COOLDOWN_MS - elapsedMs) / 1000));
      return {
        ok: false,
        statusCode: 429,
        error: "You already sent feedback recently. Please wait 10 minutes before sending another note.",
        retryAfterSeconds,
      };
    }

    const usedToday = limitData.dayKey === todayKey ? Number(limitData.dailyCount) || 0 : 0;
    if (usedToday >= MAX_DAILY_FEEDBACK) {
      return {
        ok: false,
        statusCode: 429,
        error: "Daily feedback limit reached (3 per day). Thank you for helping improve Paper AI!",
        retryAfterSeconds: 3600,
      };
    }

    const prevStats = statsSnap.exists ? statsSnap.data() || {} : {};
    const nextStats = applyRatingStatsDelta(prevStats, { rating, delta: 1, nowMs });

    const feedbackDoc = {
      id: feedbackRef.id,
      uid,
      displayName,
      rating,
      category,
      exam,
      message,
      allowPublic,
      allowContact,
      contactEmail: allowContact && email ? String(email).slice(0, 160) : null,
      status: "new",
      featuredTestimonialId: null,
      page,
      appVersion,
      createdAt: nowMs,
      updatedAt: nowMs,
    };

    tx.set(feedbackRef, feedbackDoc);
    tx.set(statsRef, nextStats);
    tx.set(limitRef, {
      lastSubmitAt: nowMs,
      dayKey: todayKey,
      dailyCount: usedToday + 1,
      updatedAt: nowMs,
    });

    return {
      ok: true,
      statusCode: 201,
      id: feedbackRef.id,
      createdAt: nowMs,
    };
  });

  if (!txResult.ok) {
    return {
      status: txResult.statusCode,
      body: {
        error: txResult.error,
        retryAfterSeconds: txResult.retryAfterSeconds,
      },
    };
  }

  return {
    status: 201,
    body: {
      ok: true,
      id: txResult.id,
      status: "new",
      createdAt: txResult.createdAt,
    },
  };
    },
  });
  return { statusCode: idemOut.status, body: idemOut.body };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, {
    allowedMethod: "POST",
    maxBodyBytes: MAX_BODY_BYTES,
  });
  if (!auth.ok) return;

  const { db, uid, email, name, body, corsHeaders } = auth;
  try {
    const result = await submitFeedbackWithDeps({ db, uid, email, name, headers: req.headers || {} }, body || {});
    return sendJson(res, result.statusCode, result.body, corsHeaders);
  } catch (err) {
    console.error("submit-feedback error:", err?.message || "unknown");
    return sendJson(res, 500, { error: err?.message || "Failed to save feedback. Please try again." }, corsHeaders);
  }
}

import {
  DEFAULT_GEMINI_MODEL,
  BYOK_KEY_RE,
  BYOK_MODEL_RE,
  HOURLY_BYOK_SESSION_CAP,
  HOURLY_SESSION_WINDOW_MS,
} from "../../js/config.js";
import { getHeader } from "./http.js";

export function isValidByokKey(rawKey) {
  const s = String(rawKey || "").trim();
  return Boolean(s && BYOK_KEY_RE.test(s));
}

export function isValidByokModel(rawModel) {
  const s = String(rawModel || "").trim();
  return Boolean(s && s.length <= 80 && BYOK_MODEL_RE.test(s));
}

export function sanitizeByokModel(rawModel, fallback = DEFAULT_GEMINI_MODEL) {
  const s = String(rawModel || "").trim();
  if (!s) return fallback;
  return isValidByokModel(s) ? s : null;
}

/**
 * Extract BYOK credentials strictly from request headers (never body or query).
 * Never stores, caches, or logs the key string.
 */
export function extractByokHeaders(req) {
  const rawKey = getHeader(req, "x-user-gemini-key").trim();
  const rawModel = getHeader(req, "x-user-gemini-model").trim();
  const hasKeyHeader = rawKey.length > 0;
  const keyValid = hasKeyHeader && isValidByokKey(rawKey);
  const modelValid = !rawModel || isValidByokModel(rawModel);

  return {
    hasKeyHeader,
    keyValid,
    userKey: keyValid ? rawKey : "",
    hasModelHeader: rawModel.length > 0,
    modelValid,
    model: rawModel && modelValid ? rawModel : "",
  };
}

/**
 * Atomic per-user hourly cap (default 20 sessions/hour) in server-only users/{uid}/private/quotas.
 * Guards free Vercel/Firestore hosting against runaway loops while allowing generous BYOK use.
 */
export async function enforceHourlySessionCap(
  db,
  uid,
  { cap = HOURLY_BYOK_SESSION_CAP, windowMs = HOURLY_SESSION_WINDOW_MS, nowMs = Date.now() } = {}
) {
  if (!db || !uid) return { allowed: true, used: 0, limit: cap };
  const quotaRef = db.collection("users").doc(uid).collection("private").doc("quotas");

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(quotaRef);
    const prev = snap.exists ? snap.data() || {} : {};
    const entry = prev.hourlySessions || {};
    const prevStart = Number(entry.windowStart) || 0;
    const inWindow = prevStart > 0 && nowMs - prevStart <= windowMs;
    const used = inWindow ? Math.max(0, Number(entry.count) || 0) : 0;
    const windowStart = inWindow ? prevStart : nowMs;

    if (used >= cap) {
      return {
        allowed: false,
        used,
        limit: cap,
        resetAt: windowStart + windowMs,
      };
    }

    const nextCount = used + 1;
    tx.set(
      quotaRef,
      {
        hourlySessions: {
          windowStart,
          count: nextCount,
          updatedAt: nowMs,
        },
      },
      { merge: true }
    );

    return {
      allowed: true,
      used: nextCount,
      limit: cap,
      resetAt: windowStart + windowMs,
    };
  });
}

import { TEACHER_COLLECTIONS } from "./teacher-config.js";
import { sha256Hex } from "./teacher-auth.js";

const fallbackBuckets = new Map();

function enforceMemoryFallbackRateLimit({ docId, limit, windowMs, nowMs }) {
  if (fallbackBuckets.size > 2000) fallbackBuckets.clear();
  const prev = fallbackBuckets.get(docId);
  const inWin = prev && nowMs - prev.windowStart < windowMs;
  const count = inWin ? prev.count : 0;
  const windowStart = inWin ? prev.windowStart : nowMs;
  const resetAt = windowStart + windowMs;
  if (count >= limit) {
    return {
      allowed: false,
      count,
      limit,
      resetAt,
      retryAfterSec: Math.max(1, Math.ceil((resetAt - nowMs) / 1000)),
      degraded: true,
    };
  }
  const next = { windowStart, count: count + 1 };
  fallbackBuckets.set(docId, next);
  return { allowed: true, count: next.count, limit, resetAt, retryAfterSec: 0, degraded: true };
}

/**
 * Fixed-window Firestore rate limiter storing only hashed identifiers + short expiry.
 * Falls back to container-local memory limiting (never wide-open) on transient Firestore errors.
 */
export async function enforceTeacherRateLimit(
  db,
  { scope = "default", keyMaterial = "", limit = 30, windowMs = 60_000, nowMs = Date.now() } = {}
) {
  if (!db) return { allowed: true, count: 0, limit };
  const safeScope = String(scope || "default").replace(/[^a-z0-9_-]/gi, "_").slice(0, 32);
  const hash = sha256Hex(`${safeScope}|${String(keyMaterial || "anon")}`).slice(0, 32);
  const docId = `${safeScope}_${hash}`;
  const ref = db.collection(TEACHER_COLLECTIONS.RATE_LIMITS).doc(docId);

  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const prev = snap.exists ? snap.data() || {} : {};
      const winStart = Number(prev.windowStart) || 0;
      const inWindow = winStart > 0 && nowMs - winStart < windowMs;
      const curCount = inWindow ? Math.max(0, Number(prev.count) || 0) : 0;
      const nextWindowStart = inWindow ? winStart : nowMs;
      const resetAt = nextWindowStart + windowMs;

      if (curCount >= limit) {
        return {
          allowed: false,
          count: curCount,
          limit,
          resetAt,
          retryAfterSec: Math.max(1, Math.ceil((resetAt - nowMs) / 1000)),
        };
      }

      const nextCount = curCount + 1;
      tx.set(
        ref,
        {
          scope: safeScope,
          windowStart: nextWindowStart,
          count: nextCount,
          expiresAt: resetAt + 60_000,
          updatedAt: nowMs,
        },
        { merge: true }
      );
      return {
        allowed: true,
        count: nextCount,
        limit,
        resetAt,
        retryAfterSec: 0,
      };
    });
  } catch {
    return enforceMemoryFallbackRateLimit({ docId, limit, windowMs, nowMs });
  }
}

/**
 * Progressive backoff & cap on failed Live PIN / Invite verification per client+test
 * (prevents brute-forcing without locking out students on other networks).
 */
export async function checkProgressiveAuthFailureLock(
  db,
  { scope = "t_pinfail", keyMaterial = "", nowMs = Date.now() } = {}
) {
  if (!db) return { allowed: true, failures: 0, retryAfterSec: 0 };
  const safeScope = String(scope || "t_pinfail").replace(/[^a-z0-9_-]/gi, "_").slice(0, 32);
  const hash = sha256Hex(`${safeScope}|${String(keyMaterial || "anon")}`).slice(0, 32);
  const ref = db.collection(TEACHER_COLLECTIONS.RATE_LIMITS).doc(`${safeScope}_${hash}`);
  try {
    const snap = await ref.get();
    if (!snap.exists) return { allowed: true, failures: 0, retryAfterSec: 0 };
    const d = snap.data() || {};
    const unlockAt = Number(d.unlockAt) || 0;
    if (unlockAt > nowMs && Number(d.expiresAt || 0) > nowMs) {
      return {
        allowed: false,
        failures: Number(d.failures) || 0,
        retryAfterSec: Math.max(1, Math.ceil((unlockAt - nowMs) / 1000)),
      };
    }
    return { allowed: true, failures: Number(d.failures) || 0, retryAfterSec: 0 };
  } catch {
    return { allowed: true, failures: 0, retryAfterSec: 0 };
  }
}

export async function recordAuthFailureDelay(
  db,
  { scope = "t_pinfail", keyMaterial = "", windowMs = 900_000, freeAttempts = 3, nowMs = Date.now() } = {}
) {
  if (!db) return { failures: 1, retryAfterSec: 0 };
  const safeScope = String(scope || "t_pinfail").replace(/[^a-z0-9_-]/gi, "_").slice(0, 32);
  const hash = sha256Hex(`${safeScope}|${String(keyMaterial || "anon")}`).slice(0, 32);
  const ref = db.collection(TEACHER_COLLECTIONS.RATE_LIMITS).doc(`${safeScope}_${hash}`);
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const prev = snap.exists ? snap.data() || {} : {};
      const expired = !prev.windowStart || nowMs - Number(prev.windowStart) >= windowMs;
      const failures = expired ? 1 : Math.max(0, Number(prev.failures) || 0) + 1;
      const windowStart = expired ? nowMs : Number(prev.windowStart);
      const excess = Math.max(0, failures - freeAttempts);
      const delaySec = excess > 0 ? Math.min(300, 5 * Math.pow(2, Math.min(6, excess - 1))) : 0;
      const unlockAt = delaySec > 0 ? nowMs + delaySec * 1000 : 0;
      tx.set(
        ref,
        {
          scope: safeScope,
          windowStart,
          failures,
          unlockAt,
          expiresAt: windowStart + windowMs,
          updatedAt: nowMs,
        },
        { merge: true }
      );
      return { failures, retryAfterSec: delaySec };
    });
  } catch {
    return { failures: 1, retryAfterSec: 5 };
  }
}

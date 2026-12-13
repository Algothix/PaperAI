import { TEACHER_COLLECTIONS } from "./teacher-config.js";
import { sha256Hex } from "./teacher-auth.js";

/**
 * Fixed-window Firestore rate limiter storing only hashed identifiers + short expiry.
 * Never logs raw IPs or user tokens.
 */
export async function enforceTeacherRateLimit(
  db,
  { scope = "default", keyMaterial = "", limit = 30, windowMs = 60_000, nowMs = Date.now() } = {}
) {
  if (!db) return { allowed: true, count: 0, limit };
  const safeScope = String(scope || "default").replace(/[^a-z0-9_-]/gi, "_").slice(0, 32);
  const hash = sha256Hex(`${safeScope}|${String(keyMaterial || "anon")}`).slice(0, 32);
  const ref = db.collection(TEACHER_COLLECTIONS.RATE_LIMITS).doc(`${safeScope}_${hash}`);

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
    // Fail open only if Firestore transaction itself fails transiently, or return error in critical paths
    return { allowed: true, count: 0, limit, degraded: true };
  }
}

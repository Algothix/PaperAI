import { getIstDateKey } from "./rewards.js";

const DEFAULT_GLOBAL_DAILY_GEMINI_LIMIT = 1400;

/**
 * Atomic per-user daily counter stored in server-only users/{uid}/private/quotas (clients cannot read/write).
 */
export async function consumeUserDailyFeatureQuota(db, uid, featureKey, dailyLimit, nowMs = Date.now()) {
  if (!db || !uid) return { allowed: true, used: 0, limit: dailyLimit };
  const todayKey = getIstDateKey(nowMs);
  const quotaRef = db.collection("users").doc(uid).collection("private").doc("quotas");

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(quotaRef);
    const prev = snap.exists ? snap.data() || {} : {};
    const entry = prev[featureKey] || {};
    const usedToday = entry.date === todayKey ? Number(entry.count) || 0 : 0;

    if (usedToday >= dailyLimit) {
      return { allowed: false, used: usedToday, limit: dailyLimit };
    }

    const nextCount = usedToday + 1;
    tx.set(
      quotaRef,
      {
        [featureKey]: {
          date: todayKey,
          count: nextCount,
          updatedAt: nowMs,
        },
      },
      { merge: true }
    );
    return { allowed: true, used: nextCount, limit: dailyLimit };
  });
}

const uidRlFallback = new Map();

/**
 * Global daily Gemini circuit breaker so free-tier spikes degrade cleanly rather than failing unpredictably.
 */
export async function consumeGlobalGeminiBudget(
  db,
  { units = 1, dailyLimit = DEFAULT_GLOBAL_DAILY_GEMINI_LIMIT, nowMs = Date.now() } = {}
) {
  if (!db) return { allowed: true, used: 0, limit: dailyLimit };
  const todayKey = getIstDateKey(nowMs);
  const sysRef = db.collection("system").doc("geminiUsage");

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(sysRef);
    const prev = snap.exists ? snap.data() || {} : {};
    const usedToday = prev.date === todayKey ? Number(prev.count) || 0 : 0;

    if (usedToday + units > dailyLimit) {
      return { allowed: false, used: usedToday, limit: dailyLimit };
    }

    const nextCount = usedToday + units;
    tx.set(
      sysRef,
      {
        date: todayKey,
        count: nextCount,
        updatedAt: nowMs,
      },
      { merge: true }
    );
    return { allowed: true, used: nextCount, limit: dailyLimit };
  });
}

/**
 * Per-user sliding/fixed-window rate limiter stored inside server-only users/{uid}/private/quotas.
 */
export async function consumeUidRateLimit(
  db,
  uid,
  { scope = "default", limit = 15, windowMs = 60_000, nowMs = Date.now() } = {}
) {
  if (!db || !uid) return { allowed: true, count: 0, limit, retryAfterSec: 0 };
  const safeScope = String(scope || "default").replace(/[^a-z0-9_]/gi, "_").slice(0, 32);
  const quotaRef = db.collection("users").doc(uid).collection("private").doc("quotas");
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(quotaRef);
      const prev = snap.exists ? snap.data() || {} : {};
      const entry = prev[`rl_${safeScope}`] || {};
      const winStart = Number(entry.windowStart) || 0;
      const inWindow = winStart > 0 && nowMs - winStart < windowMs;
      const curCount = inWindow ? Math.max(0, Number(entry.count) || 0) : 0;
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
        quotaRef,
        {
          [`rl_${safeScope}`]: {
            windowStart: nextWindowStart,
            count: nextCount,
            updatedAt: nowMs,
          },
        },
        { merge: true }
      );
      return { allowed: true, count: nextCount, limit, resetAt, retryAfterSec: 0 };
    });
  } catch {
    if (uidRlFallback.size > 2000) uidRlFallback.clear();
    const key = `${safeScope}:${uid}`;
    const prev = uidRlFallback.get(key);
    const inWin = prev && nowMs - prev.windowStart < windowMs;
    const count = inWin ? prev.count : 0;
    const windowStart = inWin ? prev.windowStart : nowMs;
    if (count >= limit) {
      return {
        allowed: false,
        count,
        limit,
        resetAt: windowStart + windowMs,
        retryAfterSec: Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000)),
        degraded: true,
      };
    }
    uidRlFallback.set(key, { windowStart, count: count + 1 });
    return { allowed: true, count: count + 1, limit, retryAfterSec: 0, degraded: true };
  }
}

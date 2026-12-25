import { getIstDateKey } from "./rewards.js";

const DEFAULT_GLOBAL_DAILY_GEMINI_LIMIT = 1400;

function resolveDefaultGlobalDailyLimit() {
  const rawStr = String(globalThis.process?.env?.GLOBAL_DAILY_GEMINI_LIMIT ?? "").trim();
  if (rawStr === "") return DEFAULT_GLOBAL_DAILY_GEMINI_LIMIT;
  const raw = Number(rawStr);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_GLOBAL_DAILY_GEMINI_LIMIT;
}

/**
 * Read-only check for a student's daily feature quota (does NOT increment the counter).
 * Use this in session creation; charge inside generate-batch.js only once all batches succeed.
 */
export async function checkUserDailyFeatureQuota(db, uid, featureKey, dailyLimit, nowMs = Date.now()) {
  const todayKey = getIstDateKey(nowMs);
  if (!db || !uid) return { allowed: true, used: 0, limit: dailyLimit, date: todayKey };

  const snap = await db.collection("users").doc(uid).collection("private").doc("quotas").get();
  const prev = snap.exists ? snap.data() || {} : {};
  const entry = prev[featureKey] || {};
  const usedToday = entry.date === todayKey ? Math.max(0, Number(entry.count) || 0) : 0;

  return {
    allowed: usedToday < dailyLimit,
    used: usedToday,
    limit: dailyLimit,
    date: todayKey,
  };
}

/**
 * Atomic per-user daily counter stored in server-only users/{uid}/private/quotas (clients cannot read/write).
 */
export async function consumeUserDailyFeatureQuota(db, uid, featureKey, dailyLimit, nowMs = Date.now()) {
  const todayKey = getIstDateKey(nowMs);
  if (!db || !uid) return { allowed: true, used: 0, limit: dailyLimit, date: todayKey };
  const quotaRef = db.collection("users").doc(uid).collection("private").doc("quotas");

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(quotaRef);
    const prev = snap.exists ? snap.data() || {} : {};
    const entry = prev[featureKey] || {};
    const usedToday = entry.date === todayKey ? Math.max(0, Number(entry.count) || 0) : 0;

    if (usedToday >= dailyLimit) {
      return { allowed: false, used: usedToday, limit: dailyLimit, date: todayKey };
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
    return { allowed: true, used: nextCount, limit: dailyLimit, date: todayKey };
  });
}

const uidRlFallback = new Map();

/**
 * Global daily Gemini circuit breaker so free-tier spikes degrade cleanly rather than failing unpredictably.
 */
export async function consumeGlobalGeminiBudget(
  db,
  { units = 1, dailyLimit = resolveDefaultGlobalDailyLimit(), nowMs = Date.now() } = {}
) {
  const safeUnits = Math.max(0, Math.floor(Number(units) || 0));
  const todayKey = getIstDateKey(nowMs);
  if (!db || safeUnits === 0) return { allowed: true, used: 0, limit: dailyLimit, date: todayKey };
  const sysRef = db.collection("system").doc("geminiUsage");

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(sysRef);
    const prev = snap.exists ? snap.data() || {} : {};
    const usedToday = prev.date === todayKey ? Math.max(0, Number(prev.count) || 0) : 0;

    if (usedToday + safeUnits > dailyLimit) {
      return { allowed: false, used: usedToday, limit: dailyLimit, date: todayKey };
    }

    const nextCount = usedToday + safeUnits;
    tx.set(
      sysRef,
      {
        date: todayKey,
        count: nextCount,
        updatedAt: nowMs,
      },
      { merge: true }
    );
    return { allowed: true, used: nextCount, limit: dailyLimit, date: todayKey };
  });
}

/**
 * Refund previously reserved global Gemini budget units when a batch fails before saving questions.
 * Clamped at 0 and scoped to the matching IST date key so midnight rollovers do not alter the next day.
 */
export async function refundGlobalGeminiBudget(
  db,
  { units = 1, nowMs = Date.now(), dateKey = null } = {}
) {
  const safeUnits = Math.max(0, Math.floor(Number(units) || 0));
  const targetDateKey =
    typeof dateKey === "string" && dateKey.trim() !== ""
      ? dateKey.trim()
      : getIstDateKey(nowMs);

  if (!db || safeUnits === 0) {
    return { refunded: false, used: 0, date: targetDateKey };
  }

  const sysRef = db.collection("system").doc("geminiUsage");
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(sysRef);
      if (!snap.exists) {
        return { refunded: false, used: 0, date: targetDateKey };
      }

      const prev = snap.data() || {};
      if (prev.date !== targetDateKey) {
        return {
          refunded: false,
          used: Math.max(0, Number(prev.count) || 0),
          date: prev.date || null,
        };
      }

      const usedToday = Math.max(0, Number(prev.count) || 0);
      if (usedToday === 0) {
        return { refunded: false, used: 0, date: targetDateKey };
      }

      const nextCount = Math.max(0, usedToday - safeUnits);
      tx.set(
        sysRef,
        {
          date: targetDateKey,
          count: nextCount,
          updatedAt: nowMs,
        },
        { merge: true }
      );
      return { refunded: true, used: nextCount, date: targetDateKey };
    });
  } catch (err) {
    console.warn("[quotas] Failed to refund global Gemini budget:", err?.message || "unknown");
    return { refunded: false, used: 0, date: targetDateKey };
  }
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
      return { allowed: true, count: countAfter(nextCount), limit, resetAt, retryAfterSec: 0 };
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

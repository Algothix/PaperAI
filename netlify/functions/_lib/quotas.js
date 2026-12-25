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

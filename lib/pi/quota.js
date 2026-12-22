/**
 * Atomic Firestore quota check & increment for shared-AI Pi test generation.
 * Default: 5 shared-AI tests per 6 hours stored at users/{uid}/private/quotas.
 * Skips quota consumption when isByok === true or bankOnly === true.
 */

export const DEFAULT_PI_QUOTA_MAX = 5;
export const DEFAULT_PI_QUOTA_WINDOW_HOURS = 6;

function resolveQuotaConfig(opts = {}) {
  const max = Math.max(
    1,
    Number(opts.max ?? process.env.PI_QUOTA_MAX ?? DEFAULT_PI_QUOTA_MAX) || DEFAULT_PI_QUOTA_MAX
  );
  const windowHours = Math.max(
    1,
    Number(opts.windowHours ?? process.env.PI_QUOTA_WINDOW_HOURS ?? DEFAULT_PI_QUOTA_WINDOW_HOURS) ||
      DEFAULT_PI_QUOTA_WINDOW_HOURS
  );
  return {
    max,
    windowHours,
    windowMs: windowHours * 60 * 60 * 1000,
  };
}

export async function checkAndConsumePiQuota(db, uid, opts = {}) {
  const { isByok = false, bankOnly = false, featureKey = "piSharedAiTests", nowMs = Date.now() } = opts;
  const { max, windowHours, windowMs } = resolveQuotaConfig(opts);

  if (isByok || bankOnly) {
    return {
      allowed: true,
      skipped: true,
      reason: isByok ? "byok" : "bank_only",
      used: 0,
      remaining: max,
      limit: max,
      windowHours,
      resetAt: null,
      retryAfterSec: 0,
    };
  }

  if (!db || !uid) {
    return {
      allowed: true,
      skipped: true,
      reason: "no_db_or_uid",
      used: 0,
      remaining: max,
      limit: max,
      windowHours,
      resetAt: null,
      retryAfterSec: 0,
    };
  }

  const quotaRef = db.collection("users").doc(uid).collection("private").doc("quotas");

  const runUpdate = async (tx = null) => {
    const snap = tx ? await tx.get(quotaRef) : await quotaRef.get();
    const prev = snap?.exists ? snap.data() || {} : {};
    const entry = prev[featureKey] || {};
    const windowStart = Number(entry.windowStart) || 0;
    const inWindow = windowStart > 0 && nowMs - windowStart < windowMs;
    const currentCount = inWindow ? Math.max(0, Number(entry.count) || 0) : 0;
    const effectiveStart = inWindow ? windowStart : nowMs;
    const resetAt = effectiveStart + windowMs;

    if (currentCount >= max) {
      return {
        allowed: false,
        skipped: false,
        used: currentCount,
        remaining: 0,
        limit: max,
        windowHours,
        resetAt: new Date(resetAt).toISOString(),
        retryAfterSec: Math.max(1, Math.ceil((resetAt - nowMs) / 1000)),
      };
    }

    const nextCount = currentCount + 1;
    const payload = {
      [featureKey]: {
        windowStart: effectiveStart,
        count: nextCount,
        limit: max,
        windowHours,
        updatedAt: nowMs,
      },
    };

    if (tx) {
      tx.set(quotaRef, payload, { merge: true });
    } else {
      await quotaRef.set(payload, { merge: true });
    }

    return {
      allowed: true,
      skipped: false,
      used: nextCount,
      remaining: Math.max(0, max - nextCount),
      limit: max,
      windowHours,
      resetAt: new Date(resetAt).toISOString(),
      retryAfterSec: 0,
    };
  };

  if (typeof db.runTransaction === "function") {
    return db.runTransaction((tx) => runUpdate(tx));
  }
  return runUpdate(null);
}

/**
 * Read-only Pi quota check without incrementing usage.
 */
export async function checkPiQuota(db, uid, opts = {}) {
  const { isByok = false, bankOnly = false, featureKey = "piSharedAiTests", nowMs = Date.now() } = opts;
  const { max, windowHours, windowMs } = resolveQuotaConfig(opts);

  if (isByok || bankOnly) {
    return {
      allowed: true,
      skipped: true,
      reason: isByok ? "byok" : "bank_only",
      used: 0,
      remaining: max,
      limit: max,
      windowHours,
      resetAt: null,
      retryAfterSec: 0,
    };
  }

  if (!db || !uid) {
    return {
      allowed: true,
      skipped: true,
      reason: "no_db_or_uid",
      used: 0,
      remaining: max,
      limit: max,
      windowHours,
      resetAt: null,
      retryAfterSec: 0,
    };
  }

  const quotaRef = db.collection("users").doc(uid).collection("private").doc("quotas");
  const snap = await quotaRef.get();
  const prev = snap?.exists ? snap.data() || {} : {};
  const entry = prev[featureKey] || {};
  const windowStart = Number(entry.windowStart) || 0;
  const inWindow = windowStart > 0 && nowMs - windowStart < windowMs;
  const currentCount = inWindow ? Math.max(0, Number(entry.count) || 0) : 0;
  const resetAtMs = inWindow ? windowStart + windowMs : null;

  if (currentCount >= max) {
    return {
      allowed: false,
      skipped: false,
      used: currentCount,
      remaining: 0,
      limit: max,
      windowHours,
      resetAt: resetAtMs ? new Date(resetAtMs).toISOString() : null,
      retryAfterSec: resetAtMs ? Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)) : 0,
    };
  }

  return {
    allowed: true,
    skipped: false,
    used: currentCount,
    remaining: Math.max(0, max - currentCount),
    limit: max,
    windowHours,
    resetAt: resetAtMs ? new Date(resetAtMs).toISOString() : null,
    retryAfterSec: 0,
  };
}

/**
 * Transactional Pi quota refund (decrements by 1, floored at 0) when AI generation
 * fails or falls back to bank_only so users do not burn quota on Groq 429 failures.
 */
export async function refundPiQuota(db, uid, opts = {}) {
  const { isByok = false, bankOnly = false, featureKey = "piSharedAiTests", nowMs = Date.now() } = opts;
  const { max, windowHours, windowMs } = resolveQuotaConfig(opts);

  if (isByok || bankOnly) {
    return {
      refunded: false,
      skipped: true,
      reason: isByok ? "byok" : "bank_only",
      used: 0,
      remaining: max,
      limit: max,
      windowHours,
      resetAt: null,
    };
  }

  if (!db || !uid) {
    return {
      refunded: false,
      skipped: true,
      reason: "no_db_or_uid",
      used: 0,
      remaining: max,
      limit: max,
      windowHours,
      resetAt: null,
    };
  }

  const quotaRef = db.collection("users").doc(uid).collection("private").doc("quotas");

  const runRefund = async (tx = null) => {
    const snap = tx ? await tx.get(quotaRef) : await quotaRef.get();
    if (!snap?.exists) {
      return {
        refunded: false,
        skipped: false,
        used: 0,
        remaining: max,
        limit: max,
        windowHours,
        resetAt: null,
      };
    }

    const prev = snap.data() || {};
    const entry = prev[featureKey] || {};
    const windowStart = Number(entry.windowStart) || 0;
    const inWindow = windowStart > 0 && nowMs - windowStart < windowMs;
    if (!inWindow) {
      return {
        refunded: false,
        skipped: false,
        used: 0,
        remaining: max,
        limit: max,
        windowHours,
        resetAt: null,
      };
    }

    const currentCount = Math.max(0, Number(entry.count) || 0);
    const resetAt = new Date(windowStart + windowMs).toISOString();
    if (currentCount <= 0) {
      return {
        refunded: false,
        skipped: false,
        used: 0,
        remaining: max,
        limit: max,
        windowHours,
        resetAt,
      };
    }

    const nextCount = Math.max(0, currentCount - 1);
    const payload = {
      [featureKey]: {
        windowStart,
        count: nextCount,
        limit: max,
        windowHours,
        updatedAt: nowMs,
      },
    };

    if (tx) {
      tx.set(quotaRef, payload, { merge: true });
    } else {
      await quotaRef.set(payload, { merge: true });
    }

    return {
      refunded: true,
      skipped: false,
      used: nextCount,
      remaining: Math.max(0, max - nextCount),
      limit: max,
      windowHours,
      resetAt,
    };
  };

  if (typeof db.runTransaction === "function") {
    return db.runTransaction((tx) => runRefund(tx));
  }
  return runRefund(null);
}

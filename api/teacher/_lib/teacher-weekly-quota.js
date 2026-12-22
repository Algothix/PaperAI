/**
 * Server-side atomic weekly quota enforcement for the Teacher Portal.
 * Enforces strict server-only limits inside `teacherDraftQuotas/{uid}`:
 * - max 5 AI draft generation batches per rolling 7-day week (`TEACHER_WEEKLY_AI_GEN_LIMIT`)
 * - max 5 new tests created/duplicated per rolling 7-day week (`TEACHER_WEEKLY_TEST_LIMIT`)
 * Never bypassable by deleting drafts or sending client/BYOK headers.
 */
import {
  TEACHER_COLLECTIONS,
  TEACHER_WEEKLY_TEST_LIMIT,
  TEACHER_WEEKLY_AI_GEN_LIMIT,
  TEACHER_WEEKLY_QUOTA_WINDOW_MS,
} from "./teacher-config.js";

function computeWindowState(usedRaw, resetAtRaw, limit, nowMs) {
  const prevReset = Number(resetAtRaw) || 0;
  const expired = !prevReset || nowMs >= prevReset;
  const used = expired ? 0 : Math.max(0, Math.floor(Number(usedRaw) || 0));
  const resetAtMs = expired ? nowMs + TEACHER_WEEKLY_QUOTA_WINDOW_MS : prevReset;
  return {
    expired,
    used,
    limit,
    remaining: Math.max(0, limit - used),
    resetAtMs,
    retryAfterSec: used >= limit ? Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)) : 0,
  };
}

export function formatTeacherWeeklyQuotaSnapshot(data = {}, nowMs = Date.now()) {
  const ai = computeWindowState(
    data.aiUsed ?? data.used,
    data.aiResetAtMs ?? data.resetAtMs,
    TEACHER_WEEKLY_AI_GEN_LIMIT,
    nowMs
  );
  const tests = computeWindowState(
    data.testsUsed,
    data.testsResetAtMs,
    TEACHER_WEEKLY_TEST_LIMIT,
    nowMs
  );
  return {
    testsCreated: {
      used: tests.used,
      limit: tests.limit,
      remaining: tests.remaining,
      resetAtMs: tests.resetAtMs,
    },
    aiGenerations: {
      used: ai.used,
      limit: ai.limit,
      remaining: ai.remaining,
      resetAtMs: ai.resetAtMs,
    },
  };
}

export async function readTeacherWeeklyQuota(db, uid, nowMs = Date.now()) {
  if (!db || !uid) return formatTeacherWeeklyQuotaSnapshot({}, nowMs);
  const snap = await db.collection(TEACHER_COLLECTIONS.DRAFT_QUOTAS).doc(uid).get().catch(() => null);
  const data = snap?.exists ? snap.data() || {} : {};
  return formatTeacherWeeklyQuotaSnapshot(data, nowMs);
}

/**
 * Atomically consume 1 slot for either `"ai_generate"` or `"test_create"`.
 */
export async function consumeTeacherWeeklyQuota(db, uid, kind = "test_create", nowMs = Date.now()) {
  const ref = db.collection(TEACHER_COLLECTIONS.DRAFT_QUOTAS).doc(uid);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() || {} : {};

    const isAi = kind === "ai_generate";
    const curState = isAi
      ? computeWindowState(
          data.aiUsed ?? data.used,
          data.aiResetAtMs ?? data.resetAtMs,
          TEACHER_WEEKLY_AI_GEN_LIMIT,
          nowMs
        )
      : computeWindowState(data.testsUsed, data.testsResetAtMs, TEACHER_WEEKLY_TEST_LIMIT, nowMs);

    if (curState.used >= curState.limit) {
      return {
        allowed: false,
        kind,
        used: curState.used,
        limit: curState.limit,
        remaining: 0,
        resetAtMs: curState.resetAtMs,
        retryAfterSec: curState.retryAfterSec,
      };
    }

    const nextUsed = curState.used + 1;
    const patch = isAi
      ? {
          uid,
          used: nextUsed,
          aiUsed: nextUsed,
          limit: curState.limit,
          resetAtMs: curState.resetAtMs,
          aiResetAtMs: curState.resetAtMs,
          updatedAt: new Date(nowMs).toISOString(),
        }
      : {
          uid,
          testsUsed: nextUsed,
          testsLimit: curState.limit,
          testsResetAtMs: curState.resetAtMs,
          updatedAt: new Date(nowMs).toISOString(),
        };

    tx.set(ref, patch, { merge: true });

    return {
      allowed: true,
      kind,
      used: nextUsed,
      limit: curState.limit,
      remaining: Math.max(0, curState.limit - nextUsed),
      resetAtMs: curState.resetAtMs,
      retryAfterSec: 0,
    };
  });
}

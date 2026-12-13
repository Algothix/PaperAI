/**
 * POST /api/teacher/teacher-purge-expired
 * Lazy retention & transient session cleanup:
 *  - Finalizes abandoned exam sessions past deadline+grace, then removes expired transient session/key docs
 *  - Purges results older than TEACHER_RESULT_RETENTION_DAYS (default 365 days) and cleans their pointers
 *  - Cleans stale rate-limit windows
 * Scope: Owner admin cleans globally; approved teachers clean only their own tests' expired data.
 */
import { authenticateRequest, isAdminIdentity, sendJson } from "../_lib/teacher-auth.js";
import {
  TEACHER_COLLECTIONS,
  TEACHER_RESULT_RETENTION_MS,
  TEACHER_STATUSES,
} from "../_lib/teacher-config.js";
import { finalizeTeacherAttempt } from "../_lib/teacher-attempts.js";

export async function runTeacherPurgeExpired({
  db,
  auth = null,
  nowMs = Date.now(),
  maxPerPhase = 60,
} = {}) {
  if (!db) {
    return { status: 500, body: { error: "Service unavailable." } };
  }
  const uid = auth?.uid;
  const isOwner = isAdminIdentity(auth);

  if (!uid) {
    return { status: 401, body: { error: "Authentication required." } };
  }

  let isTeacher = false;
  if (!isOwner) {
    const tSnap = await db.collection(TEACHER_COLLECTIONS.TEACHERS).doc(uid).get().catch(() => null);
    isTeacher = Boolean(tSnap?.exists && tSnap.data()?.status === TEACHER_STATUSES.APPROVED);
    if (!isTeacher) {
      return { status: 403, body: { error: "Approved teacher or owner access required." } };
    }
  }

  const stats = {
    sessionsFinalized: 0,
    sessionsDeleted: 0,
    keysDeleted: 0,
    resultsPurged: 0,
    rateLimitsCleaned: 0,
  };

  // 1. Identify tests in scope (all tests for owner, owned tests for teacher)
  const testsSnap = isOwner
    ? await db.collection(TEACHER_COLLECTIONS.TESTS).limit(100).get().catch(() => null)
    : await db.collection(TEACHER_COLLECTIONS.TESTS).where("ownerUid", "==", uid).limit(60).get().catch(() => null);

  const testIdsInScope = new Set();
  for (const td of testsSnap?.docs || []) {
    testIdsInScope.add(td.id);
  }

  // 2. Clean expired transient exam sessions
  const sessSnap = await db
    .collection(TEACHER_COLLECTIONS.EXAM_SESSIONS)
    .limit(Math.max(50, maxPerPhase * 2))
    .get()
    .catch(() => null);

  for (const sd of sessSnap?.docs || []) {
    if (stats.sessionsDeleted >= maxPerPhase) break;
    const s = sd.data() || {};
    if (!isOwner && !testIdsInScope.has(s.testId)) continue;

    const expiredAt = Number(s.expireAt) || 0;
    const isTerminal = s.status === "submitted" || s.status === "expired";
    if (!isTerminal && (!expiredAt || nowMs < expiredAt)) continue;

    if (s.status === "started" && s.testId && expiredAt && nowMs >= expiredAt) {
      const paperSnap = await db.collection(TEACHER_COLLECTIONS.PAPERS).doc(s.testId).get().catch(() => null);
      if (paperSnap?.exists) {
        try {
          await finalizeTeacherAttempt({
            db,
            sessionDoc: { sessionId: sd.id, ...s },
            paper: paperSnap.data(),
            nowMs,
            autoReason: "retention_purge",
          });
          stats.sessionsFinalized += 1;
          stats.sessionsDeleted += 1;
          continue;
        } catch {
          // fall through to direct cleanup below
        }
      }
    }

    await db.collection(TEACHER_COLLECTIONS.EXAM_SESSIONS).doc(sd.id).delete().catch(() => {});
    await db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(sd.id).delete().catch(() => {});
    stats.sessionsDeleted += 1;
    stats.keysDeleted += 1;
  }

  // 3. Clean retention-expired results (> TEACHER_RESULT_RETENTION_MS)
  const retentionCutoffMs = nowMs - TEACHER_RESULT_RETENTION_MS;
  for (const tId of testIdsInScope) {
    if (stats.resultsPurged >= maxPerPhase) break;
    const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(tId);
    const resSnap = await testRef.collection("results").limit(100).get().catch(() => null);
    let purgedInTest = 0;

    for (const rd of resSnap?.docs || []) {
      if (stats.resultsPurged >= maxPerPhase) break;
      const rData = rd.data() || {};
      const subAt = Number(rData.submittedAt) || 0;
      if (!subAt || subAt > retentionCutoffMs) continue;

      await testRef.collection("results").doc(rd.id).delete().catch(() => {});
      stats.resultsPurged += 1;
      purgedInTest += 1;

      if (rData.resultTokenHash) {
        await db
          .collection(TEACHER_COLLECTIONS.EXAM_KEYS)
          .doc(`resptr_${rData.resultTokenHash}`)
          .delete()
          .catch(() => {});
        stats.keysDeleted += 1;
      }

      const keysSnap = await db
        .collection(TEACHER_COLLECTIONS.EXAM_KEYS)
        .where("emailHash", "==", rd.id)
        .limit(10)
        .get()
        .catch(() => null);
      for (const kd of keysSnap?.docs || []) {
        if (kd.data()?.testId === tId) {
          await db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(kd.id).delete().catch(() => {});
          stats.keysDeleted += 1;
        }
      }
    }

    if (purgedInTest > 0) {
      await testRef.set({ lastPurgedAt: nowMs }, { merge: true }).catch(() => {});
    }
  }

  // 4. Clean expired rate limit documents (owner-only global housekeeping)
  if (isOwner) {
    const rlSnap = await db.collection(TEACHER_COLLECTIONS.RATE_LIMITS).limit(maxPerPhase).get().catch(() => null);
    for (const rld of rlSnap?.docs || []) {
      const d = rld.data() || {};
      const resetAt = Number(d.resetAtMs) || 0;
      if (resetAt > 0 && resetAt + 3600_000 < nowMs) {
        await db.collection(TEACHER_COLLECTIONS.RATE_LIMITS).doc(rld.id).delete().catch(() => {});
        stats.rateLimitsCleaned += 1;
      }
    }
  }

  return {
    status: 200,
    body: {
      ok: true,
      purgedAt: nowMs,
      retentionDays: Math.round(TEACHER_RESULT_RETENTION_MS / (24 * 60 * 60 * 1000)),
      ...stats,
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST", maxBodyBytes: 4096 });
  if (!auth.ok) return;

  const out = await runTeacherPurgeExpired({
    db: auth.db,
    auth,
    nowMs: Date.now(),
  });
  return sendJson(res, out.status, out.body, {
    ...auth.corsHeaders,
    "Cache-Control": "no-store",
  });
}

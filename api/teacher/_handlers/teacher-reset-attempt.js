/**
 * POST /api/teacher/teacher-reset-attempt
 * Owner-only action allowing exactly ONE fresh attempt for a specific student/device:
 * - Requires confirmation (`confirm: true`)
 * - Removes result summary, active/stale sessions, device-cookie tombstones, and result pointers for { testId, emailHash }
 * - Optionally reactivates a matching consumed single-use invite bound to that student's email
 * - Writes an immutable audit log record to teacherResetAudit/{id}
 */
import crypto from "node:crypto";
import { authenticateTeacher, sendJson } from "../_lib/teacher-auth.js";
import { cleanPlainText, isValidSafeDocId } from "../_lib/teacher-validators.js";
import { SAFE_TEST_ID_RE } from "../_lib/teacher-tests.js";
import { TEACHER_COLLECTIONS } from "../_lib/teacher-config.js";
import { runTeacherWithIdempotency } from "../_lib/teacher-idempotency.js";

export async function runTeacherResetAttempt({
  db,
  uid,
  email: actorEmail = "",
  headers = {},
  body = {},
  nowMs = Date.now(),
} = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const testId = String(body?.testId || "").trim();
  const emailHash = String(body?.emailHash || "").trim();
  const reason = cleanPlainText(body?.reason || "Teacher allowed retest", { maxLen: 240 });

  if (!SAFE_TEST_ID_RE.test(testId)) {
    return { status: 400, body: { error: "Valid testId is required." } };
  }
  if (!/^[a-f0-9]{64}$/i.test(emailHash)) {
    return { status: 400, body: { error: "Valid student emailHash is required." } };
  }
  if (body?.confirm !== true) {
    return { status: 400, body: { error: "Confirmation is required to reset a student's attempt." } };
  }

  return runTeacherWithIdempotency({
    db,
    uid,
    route: "teacher-reset-attempt",
    headers,
    body,
    payloadForHash: { testId, emailHash, reason, confirm: true },
    nowMs,
    executeFn: async () => {

  const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
  const testSnap = await testRef.get();
  if (!testSnap.exists) {
    return { status: 404, body: { error: "Test not found." } };
  }
  const testDoc = testSnap.data() || {};
  if (testDoc.ownerUid !== uid) {
    return { status: 403, body: { error: "You do not have permission to reset attempts on this test." } };
  }

  const resultRef = testRef.collection("results").doc(emailHash);
  const resSnap = await resultRef.get();
  const resultData = resSnap.exists ? resSnap.data() || {} : null;

  // Query active/abandoned sessions & tombstones matching emailHash (single-field filter, zero composite index)
  const [sessSnap, keysSnap, invSnap] = await Promise.all([
    db.collection(TEACHER_COLLECTIONS.EXAM_SESSIONS).where("emailHash", "==", emailHash).limit(20).get().catch(() => null),
    db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).where("emailHash", "==", emailHash).limit(30).get().catch(() => null),
    resultData?.email && !String(resultData.email).endsWith("@guest.local")
      ? db.collection(TEACHER_COLLECTIONS.INVITES).where("testId", "==", testId).limit(300).get().catch(() => null)
      : Promise.resolve(null),
  ]);

  const cleanupOps = [];
  for (const sd of sessSnap?.docs || []) {
    if (sd.data()?.testId === testId) {
      cleanupOps.push(db.collection(TEACHER_COLLECTIONS.EXAM_SESSIONS).doc(sd.id).delete().catch(() => {}));
      cleanupOps.push(db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(sd.id).delete().catch(() => {}));
    }
  }
  for (const kd of keysSnap?.docs || []) {
    if (kd.data()?.testId === testId) {
      cleanupOps.push(db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(kd.id).delete().catch(() => {}));
    }
  }
  if (resultData?.resultTokenHash) {
    cleanupOps.push(
      db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`resptr_${resultData.resultTokenHash}`).delete().catch(() => {})
    );
  }
  cleanupOps.push(
    db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`lock_${testId}_${emailHash}`).delete().catch(() => {})
  );

  // If the student entered via an email-bound or synthetic invite, reactivate it for 1 fresh use
  if (resultData?.email) {
    const emailStr = String(resultData.email).toLowerCase();
    if (emailStr.startsWith("invite-") && emailStr.endsWith("@guest.local")) {
      const invId = emailStr.slice("invite-".length, -"@guest.local".length);
      if (invId && isValidSafeDocId(invId)) {
        cleanupOps.push(
          db.collection(TEACHER_COLLECTIONS.INVITES).doc(invId).set({ status: "active", resetAt: nowMs }, { merge: true }).catch(() => {})
        );
      }
    } else if (invSnap?.docs?.length) {
      for (const idoc of invSnap.docs) {
        const iv = idoc.data() || {};
        if (iv.status === "consumed" && String(iv.studentEmail || "").toLowerCase() === emailStr) {
          cleanupOps.push(
            db.collection(TEACHER_COLLECTIONS.INVITES).doc(idoc.id).set({ status: "active", resetAt: nowMs }, { merge: true }).catch(() => {})
          );
        }
      }
    }
  }

  if (!resultData && cleanupOps.length === 0) {
    return { status: 404, body: { error: "No attempt or result found to reset for this student." } };
  }

  const auditId = `ra_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  const auditRef = db.collection(TEACHER_COLLECTIONS.RESET_AUDIT).doc(auditId);

  await db.runTransaction(async (tx) => {
    const [tSnap, freshResultSnap] = await Promise.all([tx.get(testRef), tx.get(resultRef)]);
    const tData = tSnap.exists ? tSnap.data() || {} : {};
    const prevCounts = tData.counts || {};
    const freshResult = freshResultSnap.exists ? freshResultSnap.data() || {} : null;

    if (freshResult) {
      tx.delete(resultRef);
      const nextSub = Math.max(0, (Number(prevCounts.submitted) || 0) - 1);
      const nextSum = Math.max(0, Number(((Number(prevCounts.scorePctSum) || 0) - (Number(freshResult.scorePct) || 0)).toFixed(2)));
      tx.set(
        testRef,
        {
          counts: {
            ...prevCounts,
            submitted: nextSub,
            scorePctSum: nextSub === 0 ? 0 : nextSum,
          },
          updatedAt: nowMs,
        },
        { merge: true }
      );
    }

    tx.set(auditRef, {
      auditId,
      testId,
      testTitle: testDoc.title || "Test",
      ownerUid: uid,
      actorEmail: actorEmail || "",
      emailHash,
      studentName: freshResult?.name || resultData?.name || "Student",
      reason,
      createdAt: nowMs,
    });
  });

  await Promise.all(cleanupOps);

  return {
    status: 200,
    body: {
      ok: true,
      auditId,
      emailHash,
      message: "Attempt reset cleanly. This student can now take one new attempt.",
    },
  };
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateTeacher(req, res, {
    allowedMethod: "POST",
    maxBodyBytes: 8192,
    checkRevoked: true,
    requireRecentAuth: true,
    recentAuthMaxAgeSec: 1800,
  });
  if (!auth.ok) return;

  const { db, uid, email, body, corsHeaders } = auth;
  const out = await runTeacherResetAttempt({ db, uid, email, headers: req.headers || {}, body: body || {}, nowMs: Date.now() });
  return sendJson(res, out.status, out.body, {
    ...corsHeaders,
    "Cache-Control": "no-store",
  });
}

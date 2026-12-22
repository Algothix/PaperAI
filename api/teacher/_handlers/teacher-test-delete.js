import { authenticateTeacher, sendJson } from "../_lib/teacher-auth.js";
import { TEACHER_COLLECTIONS } from "../_lib/teacher-config.js";
import {
  SAFE_TEST_ID_RE,
  deleteCollectionDocsByQuery,
  deleteSubcollectionDocs,
} from "../_lib/teacher-tests.js";
import { runTeacherWithIdempotency } from "../_lib/teacher-idempotency.js";

export async function runTeacherTestDelete({ db, uid, headers = {}, body = {}, nowMs = Date.now() } = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const testId = String(body?.testId || "").trim();
  if (!SAFE_TEST_ID_RE.test(testId)) {
    return { status: 400, body: { error: "Valid testId is required." } };
  }
  if (body?.confirm !== true && String(body?.confirmText || "").trim().toUpperCase() !== "DELETE") {
    return { status: 400, body: { error: "Explicit delete confirmation is required." } };
  }

  return runTeacherWithIdempotency({
    db,
    uid,
    route: "teacher-test-delete",
    headers,
    body,
    payloadForHash: { testId, confirm: true },
    nowMs,
    executeFn: async () => {

  const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
  const snap = await testRef.get();
  if (!snap.exists) {
    return { status: 404, body: { error: "Test not found." } };
  }

  const testDoc = snap.data() || {};
  if (testDoc.ownerUid !== uid) {
    return { status: 403, body: { error: "You do not have permission to delete this test." } };
  }

  const shareCode = String(testDoc.shareCode || "").trim();

  // Delete subcollections & dependent server records cleanly
  if (typeof db.recursiveDelete === "function") {
    await db.recursiveDelete(testRef);
  } else {
    await Promise.all([
      deleteSubcollectionDocs(testRef, "questions"),
      deleteSubcollectionDocs(testRef, "results"),
      deleteSubcollectionDocs(testRef, "stats"),
    ]);
    await testRef.delete();
  }

  const cleanupOps = [
    db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId).delete().catch(() => {}),
    deleteCollectionDocsByQuery(db.collection(TEACHER_COLLECTIONS.INVITES), "testId", testId, 300),
    deleteCollectionDocsByQuery(db.collection(TEACHER_COLLECTIONS.EXAM_SESSIONS), "testId", testId, 300),
    deleteCollectionDocsByQuery(db.collection(TEACHER_COLLECTIONS.EXAM_KEYS), "testId", testId, 300),
  ];
  if (shareCode) {
    cleanupOps.push(db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(shareCode).delete().catch(() => {}));
  }
  await Promise.all(cleanupOps);

  return {
    status: 200,
    body: { ok: true, deletedTestId: testId },
  };
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateTeacher(req, res, { allowedMethod: "POST", maxBodyBytes: 4096 });
  if (!auth.ok) return;

  const { db, uid, body, corsHeaders } = auth;
  const out = await runTeacherTestDelete({ db, uid, headers: req.headers || {}, body: body || {} });
  return sendJson(res, out.status, out.body, corsHeaders);
}

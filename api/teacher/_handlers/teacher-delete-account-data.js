/**
 * POST /api/teacher/teacher-delete-account-data
 * Separate Teacher Platform account data deletion handler & reusable helper.
 * Removes:
 *  - teachers/{uid} & teacherDraftQuotas/{uid}
 *  - All teacherTests/{testId} owned by uid (including questions, results, stats)
 *  - Matching testPapers/{testId}, shareCodes/{code}, teacherInvites, teacherExamSessions, teacherExamKeys
 *  - Pending/rejected/withdrawn bankSubmissions owned by uid; strips ownerUid from already-approved bankSubmissions
 * Preserves public curated questionBank items while severing personal UID linkage.
 */
import { authenticateRequest, sendJson } from "../_lib/teacher-auth.js";
import { TEACHER_COLLECTIONS } from "../_lib/teacher-config.js";
import { deleteCollectionDocsByQuery, deleteSubcollectionDocs } from "../_lib/teacher-tests.js";
import { BANK_SUBMISSION_STATUSES } from "../_lib/teacher-bank.js";

export async function deleteTeacherAccountDataWithDeps({
  db,
  uid,
  payload = {},
  nowMs = Date.now(),
} = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const targetUid = String(payload?.targetUid || payload?.uid || "").trim();
  if (targetUid && targetUid !== uid) {
    return { status: 403, body: { error: "Forbidden: cannot delete another educator's data." } };
  }

  if (payload?.confirm !== true && String(payload?.confirmText || "").trim().toUpperCase() !== "DELETE") {
    return { status: 400, body: { error: "Type DELETE or pass confirm:true to delete Teacher Platform data." } };
  }

  let deletedTests = 0;
  let anonymizedBankSubs = 0;
  let deletedBankSubs = 0;

  // 1. Delete all owned teacherTests + subcollections + dependent papers/codes/invites/sessions/keys
  const testsSnap = await db
    .collection(TEACHER_COLLECTIONS.TESTS)
    .where("ownerUid", "==", uid)
    .limit(250)
    .get()
    .catch(() => null);

  for (const td of testsSnap?.docs || []) {
    const testId = td.id;
    const tData = td.data() || {};
    const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);

    if (typeof db.recursiveDelete === "function") {
      await db.recursiveDelete(testRef);
    } else {
      await Promise.all([
        deleteSubcollectionDocs(testRef, "questions"),
        deleteSubcollectionDocs(testRef, "results"),
        deleteSubcollectionDocs(testRef, "stats"),
      ]);
      await testRef.delete().catch(() => {});
    }

    const cleanupOps = [
      db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId).delete().catch(() => {}),
      deleteCollectionDocsByQuery(db.collection(TEACHER_COLLECTIONS.INVITES), "testId", testId, 300),
      deleteCollectionDocsByQuery(db.collection(TEACHER_COLLECTIONS.EXAM_SESSIONS), "testId", testId, 300),
      deleteCollectionDocsByQuery(db.collection(TEACHER_COLLECTIONS.EXAM_KEYS), "testId", testId, 300),
    ];
    if (tData.shareCode) {
      cleanupOps.push(db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(String(tData.shareCode)).delete().catch(() => {}));
    }
    await Promise.all(cleanupOps);
    deletedTests += 1;
  }

  // 2. Clean or anonymize bankSubmissions owned by uid
  const bankSnap = await db
    .collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS)
    .where("ownerUid", "==", uid)
    .limit(250)
    .get()
    .catch(() => null);

  for (const bd of bankSnap?.docs || []) {
    const bData = bd.data() || {};
    const ref = db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).doc(bd.id);
    if (bData.status === BANK_SUBMISSION_STATUSES.APPROVED) {
      await ref
        .set(
          {
            ownerUid: "deleted_author",
            authorDeleted: true,
            updatedAt: nowMs,
          },
          { merge: true }
        )
        .catch(() => {});
      anonymizedBankSubs += 1;
    } else {
      await ref.delete().catch(() => {});
      deletedBankSubs += 1;
    }
  }

  // 3. Remove teacher profile, quota record, and reset audit logs owned by uid
  await Promise.all([
    db.collection(TEACHER_COLLECTIONS.TEACHERS).doc(uid).delete().catch(() => {}),
    db.collection(TEACHER_COLLECTIONS.DRAFT_QUOTAS).doc(uid).delete().catch(() => {}),
    deleteCollectionDocsByQuery(db.collection(TEACHER_COLLECTIONS.RESET_AUDIT), "ownerUid", uid, 250),
  ]);

  return {
    status: 200,
    body: {
      ok: true,
      deletedAt: nowMs,
      deletedTests,
      deletedBankSubmissions: deletedBankSubs,
      anonymizedApprovedBankSubmissions: anonymizedBankSubs,
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST", maxBodyBytes: 4096 });
  if (!auth.ok) return;

  const out = await deleteTeacherAccountDataWithDeps({
    db: auth.db,
    uid: auth.uid,
    payload: auth.body || {},
    nowMs: Date.now(),
  });
  return sendJson(res, out.status, out.body, {
    ...auth.corsHeaders,
    "Cache-Control": "no-store",
  });
}

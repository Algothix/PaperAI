import { authenticateTeacher, sendJson } from "../_lib/teacher-auth.js";
import { TEACHER_COLLECTIONS, TEACHER_MAX_QUESTIONS_PER_TEST } from "../_lib/teacher-config.js";
import { SAFE_TEST_ID_RE, formatTeacherTestSummary } from "../_lib/teacher-tests.js";

export async function runTeacherDraftLoad({ db, uid, query = {}, nowMs = Date.now() } = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const testId = String(query?.testId || "").trim();
  if (!SAFE_TEST_ID_RE.test(testId)) {
    return { status: 400, body: { error: "Valid testId is required." } };
  }

  const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
  const [snap, qSnap] = await Promise.all([
    testRef.get(),
    testRef.collection("questions").limit(TEACHER_MAX_QUESTIONS_PER_TEST + 20).get(),
  ]);

  if (!snap.exists) {
    return { status: 404, body: { error: "Test draft not found." } };
  }

  const docData = snap.data() || {};
  if (docData.ownerUid !== uid) {
    return { status: 403, body: { error: "You do not have permission to view this draft." } };
  }

  const questions = (qSnap?.docs || [])
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));

  return {
    status: 200,
    body: {
      ok: true,
      test: {
        ...formatTeacherTestSummary(testId, docData, nowMs),
        topicsBySubject: docData.topicsBySubject || {},
        topics: Array.isArray(docData.topics) ? docData.topics : [],
        settings: docData.settings || {},
        marking: docData.marking || null,
        lockedForEdit: Number(docData.counts?.started) > 0,
      },
      questions,
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateTeacher(req, res, { allowedMethod: "GET" });
  if (!auth.ok) return;

  const { db, uid, query, corsHeaders } = auth;
  const out = await runTeacherDraftLoad({ db, uid, query: query || {} });
  return sendJson(res, out.status, out.body, corsHeaders);
}

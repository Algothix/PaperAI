import { authenticateTeacher, sendJson } from "../_lib/teacher-auth.js";
import { TEACHER_COLLECTIONS, TEACHER_TEST_STATUSES } from "../_lib/teacher-config.js";
import { formatTeacherTestSummary } from "../_lib/teacher-tests.js";
import { readTeacherWeeklyQuota } from "../_lib/teacher-weekly-quota.js";

export async function runTeacherTestsList({ db, uid, teacherDoc = {}, query = {}, nowMs = Date.now() } = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const snap = await db
    .collection(TEACHER_COLLECTIONS.TESTS)
    .where("ownerUid", "==", uid)
    .limit(200)
    .get();

  const allTests = (snap?.docs || []).map((d) => formatTeacherTestSummary(d.id, d.data() || {}, nowMs));
  allTests.sort((a, b) => (Number(b.updatedAt || b.createdAt) || 0) - (Number(a.updatedAt || a.createdAt) || 0));

  const counts = {
    live: 0,
    scheduled: 0,
    draft: 0,
    closed: 0,
    archived: 0,
    total: allTests.length,
    totalAttempts: 0,
  };

  let weightedScoreSum = 0;
  let weightedAttemptCount = 0;

  for (const t of allTests) {
    if (Object.prototype.hasOwnProperty.call(counts, t.status)) {
      counts[t.status] += 1;
    }
    const subs = t.counts.submitted || 0;
    counts.totalAttempts += subs;
    if (subs > 0 && t.counts.avgScorePct !== null) {
      weightedScoreSum += t.counts.avgScorePct * subs;
      weightedAttemptCount += subs;
    }
  }

  const avgScoreAcrossTests =
    weightedAttemptCount > 0 ? Number((weightedScoreSum / weightedAttemptCount).toFixed(1)) : null;

  const statusFilter = String(query?.status || "all").trim().toLowerCase();
  const examFilter = String(query?.exam || "all").trim().toLowerCase();
  const search = String(query?.q || "").trim().toLowerCase();

  const filtered = allTests.filter((t) => {
    if (statusFilter !== "all" && t.status !== statusFilter) return false;
    if (examFilter !== "all" && t.exam !== examFilter) return false;
    if (search && !String(t.title || "").toLowerCase().includes(search)) return false;
    return true;
  });

  const recentActivity = allTests
    .slice(0, 6)
    .map((t) => ({
      testId: t.id,
      title: t.title,
      exam: t.exam,
      status: t.status,
      submitted: t.counts.submitted,
      updatedAt: t.updatedAt || t.createdAt,
    }));

  const quota = await readTeacherWeeklyQuota(db, uid, nowMs);

  return {
    status: 200,
    body: {
      ok: true,
      teacher: {
        uid,
        name: teacherDoc?.name || "",
        institute: teacherDoc?.institute || "",
        exams: Array.isArray(teacherDoc?.exams) ? teacherDoc.exams : [],
        subjects: Array.isArray(teacherDoc?.subjects) ? teacherDoc.subjects : [],
        approvedAt: teacherDoc?.approvedAt || null,
      },
      quota,
      summary: {
        ...counts,
        avgScoreAcrossTests,
      },
      recentActivity,
      tests: filtered,
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateTeacher(req, res, { allowedMethod: "GET" });
  if (!auth.ok) return;

  const { db, uid, teacherDoc, query, corsHeaders } = auth;
  const out = await runTeacherTestsList({ db, uid, teacherDoc, query: query || {} });
  return sendJson(res, out.status, out.body, corsHeaders);
}

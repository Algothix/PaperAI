import { readJsonBody, sendJson } from "../../../api/_lib/http.js";
import { verifyUser } from "../auth.js";
import { retrieveBankQuestions } from "../kb.js";
import { selectNextQuestion, buildRecommendations } from "../nbq.js";
import { normalizeExamId, normalizeSubjectId } from "../../shared/syllabus.js";

async function loadStudentMasteryMap(db, uid) {
  const snap = await db.collection("users").doc(uid).collection("mastery").get();
  const map = {};
  for (const doc of snap?.docs || []) {
    map[doc.id] = { conceptId: doc.id, ...(doc.data() || {}) };
  }
  return map;
}

export async function handleNextQuestion(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  let input = {};
  if (ctx.method === "POST") {
    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
    }
    input = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  } else {
    input = ctx.query || {};
  }

  const examId = normalizeExamId(input.examId || input.exam || "jee_main") || "jee_main";
  const subjectId = input.subjectId || input.subject ? normalizeSubjectId(input.subjectId || input.subject) : undefined;
  const chapterId = input.chapterId ? String(input.chapterId).trim() : undefined;
  const learningMode = String(input.learningMode || input.mode || "hybrid").toLowerCase();
  const excludeIds = Array.isArray(input.excludeIds)
    ? input.excludeIds.map((x) => String(x || "").trim()).filter(Boolean)
    : typeof input.excludeIds === "string"
    ? input.excludeIds.split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  const [candidates, masteryMap, attemptsSnap] = await Promise.all([
    retrieveBankQuestions(auth.db, {
      examId,
      subjectId,
      chapterId,
      difficulty: input.difficulty && input.difficulty !== "mixed" ? input.difficulty : undefined,
      count: 60,
      excludeIds,
    }),
    loadStudentMasteryMap(auth.db, auth.uid),
    auth.db.collection("users").doc(auth.uid).collection("attempts").limit(100).get().catch(() => ({ docs: [] })),
  ]);

  const recentAttempts = (attemptsSnap?.docs || []).map((d) => ({ id: d.id, ...(d.data() || {}) }));
  const selected = selectNextQuestion(Array.isArray(candidates) ? candidates : [], {
    mode: learningMode,
    masteryMap,
    recentAttempts,
    recentQuestionIds: excludeIds,
    target: { examId, subjectId, chapterId },
    nowMs: Date.now(),
  });

  if (!selected) {
    return sendJson(
      res,
      200,
      {
        ok: true,
        question: null,
        mode: learningMode,
        reason: "No matching approved questions available right now.",
      },
      ctx.corsHeaders
    );
  }

  return sendJson(
    res,
    200,
    {
      ok: true,
      mode: selected.mode || learningMode,
      question: selected.question,
      score: selected.score ?? null,
      reasons: selected.reasons || [],
      breakdown: selected.breakdown || null,
    },
    ctx.corsHeaders
  );
}

export async function handleRecommendations(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const examId = normalizeExamId(ctx.query?.examId || ctx.query?.exam || "jee_main") || "jee_main";
  const limitRaw = Number(ctx.query?.limit);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(20, Math.round(limitRaw))) : 6;

  const [masteryMap, candidates] = await Promise.all([
    loadStudentMasteryMap(auth.db, auth.uid),
    retrieveBankQuestions(auth.db, { examId, count: 40 }).catch(() => []),
  ]);

  const recs = buildRecommendations({
    mode: ctx.query?.mode || undefined,
    masteryMap,
    candidates: Array.isArray(candidates) ? candidates : [],
    limit,
    nowMs: Date.now(),
  });

  return sendJson(
    res,
    200,
    {
      ok: true,
      examId,
      ...recs,
    },
    ctx.corsHeaders
  );
}

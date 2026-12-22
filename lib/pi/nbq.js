/**
 * Weighted Next Best Question (NBQ) ranker across 6 learning modes:
 * - user_directed
 * - adaptive
 * - hybrid
 * - revision
 * - mistake_focused
 * - exam_simulation
 */

export const LEARNING_MODES = Object.freeze([
  "user_directed",
  "adaptive",
  "hybrid",
  "revision",
  "mistake_focused",
  "exam_simulation",
]);

const MODE_WEIGHTS = Object.freeze({
  user_directed: Object.freeze({
    weakness: 0.10,
    recency: 0.15,
    difficultyFit: 0.25,
    weightage: 0.15,
    mistake: 0.05,
    dueRevision: 0.05,
    targetMatch: 0.25,
  }),
  adaptive: Object.freeze({
    weakness: 0.35,
    recency: 0.12,
    difficultyFit: 0.23,
    weightage: 0.15,
    mistake: 0.10,
    dueRevision: 0.05,
    targetMatch: 0.00,
  }),
  hybrid: Object.freeze({
    weakness: 0.22,
    recency: 0.12,
    difficultyFit: 0.18,
    weightage: 0.13,
    mistake: 0.08,
    dueRevision: 0.07,
    targetMatch: 0.20,
  }),
  revision: Object.freeze({
    weakness: 0.12,
    recency: 0.22,
    difficultyFit: 0.10,
    weightage: 0.14,
    mistake: 0.07,
    dueRevision: 0.35,
    targetMatch: 0.00,
  }),
  mistake_focused: Object.freeze({
    weakness: 0.22,
    recency: 0.10,
    difficultyFit: 0.13,
    weightage: 0.10,
    mistake: 0.40,
    dueRevision: 0.05,
    targetMatch: 0.00,
  }),
  exam_simulation: Object.freeze({
    weakness: 0.05,
    recency: 0.18,
    difficultyFit: 0.17,
    weightage: 0.35,
    mistake: 0.00,
    dueRevision: 0.05,
    targetMatch: 0.20,
  }),
});

function clamp01(v, fallback = 0.5) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

function getMasteryEntry(question, masteryMap = {}) {
  const conceptIds = Array.isArray(question.conceptIds) ? question.conceptIds : [];
  for (const cid of conceptIds) {
    if (masteryMap[cid]) return masteryMap[cid];
  }
  if (question.chapterId && masteryMap[question.chapterId]) {
    return masteryMap[question.chapterId];
  }
  return null;
}

function computeDifficultyScore(question) {
  if (Number.isFinite(Number(question.difficultyScore))) {
    return clamp01(Number(question.difficultyScore), 0.5);
  }
  const d = String(question.difficulty || "medium").toLowerCase();
  if (d === "easy") return 0.3;
  if (d === "hard" || d === "difficult") return 0.8;
  return 0.55;
}

function computeWeightageScore(question) {
  if (Number.isFinite(Number(question.examWeightage))) {
    return clamp01(Number(question.examWeightage), 0.6);
  }
  const w = String(question.examWeightage || question.chapterWeightage || "medium").toLowerCase();
  if (w === "high") return 1.0;
  if (w === "low") return 0.3;
  return 0.6;
}

function computeDueRevisionScore(mastery, nowMs) {
  if (!mastery?.nextReviewAt) {
    if (!mastery || !mastery.attempts) return 0.2;
    return 0.4;
  }
  const dueMs = Date.parse(mastery.nextReviewAt);
  if (!Number.isFinite(dueMs)) return 0.3;
  const diffDays = (nowMs - dueMs) / (24 * 60 * 60 * 1000);
  if (diffDays >= 7) return 1.0;
  if (diffDays >= 0) return clamp01(0.65 + (diffDays / 7) * 0.35);
  // Upcoming review gets lower score
  return clamp01(0.35 + diffDays * 0.05);
}

function computeRecencyScore(questionId, seenMap, nowMs) {
  const seenAt = seenMap.get(questionId);
  if (!seenAt) return 1.0;
  const ageDays = Math.max(0, (nowMs - seenAt) / (24 * 60 * 60 * 1000));
  if (ageDays < 1) return 0.05;
  if (ageDays < 7) return 0.25 + (ageDays / 7) * 0.35;
  if (ageDays < 30) return 0.6 + ((ageDays - 7) / 23) * 0.35;
  return 0.95;
}

function computeTargetMatch(question, target = {}) {
  let hits = 0;
  let total = 0;
  if (target.examId) {
    total += 1;
    if (Array.isArray(question.examIds) && question.examIds.includes(target.examId)) hits += 1;
  }
  if (target.subjectId) {
    total += 1;
    if (question.subjectId === target.subjectId) hits += 1;
  }
  if (target.chapterId || (Array.isArray(target.chapterIds) && target.chapterIds.length > 0)) {
    total += 1;
    const chSet = new Set(target.chapterIds || []);
    if (target.chapterId) chSet.add(target.chapterId);
    if (chSet.has(question.chapterId)) hits += 1;
  }
  if (target.difficulty) {
    total += 1;
    if (String(question.difficulty || "").toLowerCase() === String(target.difficulty).toLowerCase()) hits += 1;
  }
  return total > 0 ? hits / total : 0.7;
}

function normalizeMode(mode) {
  const m = String(mode || "hybrid").trim().toLowerCase();
  return LEARNING_MODES.includes(m) ? m : "hybrid";
}

function buildSeenTimestampMap(recentAttempts = [], recentIds = []) {
  const map = new Map();
  for (const id of recentIds) {
    if (id) map.set(String(id), Date.now());
  }
  for (const att of recentAttempts) {
    const qid = String(att?.questionId || "");
    if (!qid) continue;
    const ts = Date.parse(att.attemptedAt || att.createdAt || "") || Number(att.attemptedAtMs) || 0;
    const prev = map.get(qid) || 0;
    if (ts > prev) map.set(qid, ts);
  }
  return map;
}

function buildMistakeSet(recentAttempts = []) {
  const wrongCounts = new Map();
  for (const att of recentAttempts) {
    const qid = String(att?.questionId || "");
    if (!qid) continue;
    const wrong = att.isCorrect === false || att.result === "wrong" || att.result === "incorrect";
    if (wrong) wrongCounts.set(qid, (wrongCounts.get(qid) || 0) + 1);
  }
  return wrongCounts;
}

export function rankCandidates(candidates = [], context = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const mode = normalizeMode(context.mode);
  const weights = MODE_WEIGHTS[mode];
  const masteryMap = context.masteryMap || {};
  const recentAttempts = Array.isArray(context.recentAttempts) ? context.recentAttempts : [];
  const recentIds = Array.isArray(context.recentQuestionIds) ? context.recentQuestionIds : [];
  const target = context.target || {};
  const nowMs = Number(context.nowMs) || Date.now();
  const seenMap = buildSeenTimestampMap(recentAttempts, recentIds);
  const wrongCounts = buildMistakeSet(recentAttempts);

  const scored = list.map((question) => {
    const qid = String(question?.id || "");
    const mastery = getMasteryEntry(question, masteryMap);
    const pKnown = mastery ? clamp01(mastery.pKnown ?? mastery.mastery, 0.25) : 0.25;
    const weaknessScore = 1 - pKnown;
    const qDiff = computeDifficultyScore(question);
    // Ideal challenge zone: slightly above learner's current mastery (+0.08)
    const idealDiff = clamp01(pKnown + 0.08, 0.55);
    const difficultyFit = clamp01(1 - Math.abs(qDiff - idealDiff) * 1.6);
    const weightage = computeWeightageScore(question);
    const dueRevision = computeDueRevisionScore(mastery, nowMs);
    const recency = computeRecencyScore(qid, seenMap, nowMs);
    const mistakeCount = wrongCounts.get(qid) || 0;
    const mistakeScore = mistakeCount > 0 ? clamp01(0.65 + mistakeCount * 0.15) : mastery?.wrong > 0 ? 0.45 : 0;
    const targetMatch = computeTargetMatch(question, target);

    const score =
      weights.weakness * weaknessScore +
      weights.recency * recency +
      weights.difficultyFit * difficultyFit +
      weights.weightage * weightage +
      weights.mistake * mistakeScore +
      weights.dueRevision * dueRevision +
      weights.targetMatch * targetMatch;

    const reasons = [];
    if (mistakeCount > 0 && mode === "mistake_focused") reasons.push("previously_missed");
    if (dueRevision >= 0.65) reasons.push("due_for_revision");
    if (weaknessScore >= 0.55) reasons.push("weak_concept");
    if (weightage >= 0.9) reasons.push("high_exam_weightage");
    if (recency >= 0.95) reasons.push("unseen");
    if (targetMatch >= 0.9 && Object.keys(target).length > 0) reasons.push("matches_target");

    return {
      question,
      score: Number(score.toFixed(4)),
      mode,
      reasons,
      breakdown: {
        weakness: Number(weaknessScore.toFixed(3)),
        recency: Number(recency.toFixed(3)),
        difficultyFit: Number(difficultyFit.toFixed(3)),
        weightage: Number(weightage.toFixed(3)),
        mistake: Number(mistakeScore.toFixed(3)),
        dueRevision: Number(dueRevision.toFixed(3)),
        targetMatch: Number(targetMatch.toFixed(3)),
      },
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored;
}

export function selectNextQuestion(candidates = [], context = {}) {
  const ranked = rankCandidates(candidates, context);
  return ranked.length > 0 ? ranked[0] : null;
}

export function buildRecommendations(context = {}) {
  const masteryMap = context.masteryMap || {};
  const nowMs = Number(context.nowMs) || Date.now();
  const limit = Math.max(1, Math.min(20, Number(context.limit) || 5));
  const candidates = Array.isArray(context.candidates) ? context.candidates : [];

  const weakConcepts = Object.values(masteryMap)
    .filter((m) => m && (m.state === "weak" || m.state === "improving" || Number(m.pKnown ?? m.mastery) < 0.6))
    .sort((a, b) => (Number(a.pKnown ?? a.mastery) || 0) - (Number(b.pKnown ?? b.mastery) || 0))
    .slice(0, limit);

  const dueRevisions = Object.values(masteryMap)
    .filter((m) => {
      if (!m?.nextReviewAt) return false;
      const dueMs = Date.parse(m.nextReviewAt);
      return Number.isFinite(dueMs) && dueMs <= nowMs;
    })
    .sort((a, b) => Date.parse(a.nextReviewAt) - Date.parse(b.nextReviewAt))
    .slice(0, limit);

  const recommendedMode =
    dueRevisions.length >= 2
      ? "revision"
      : weakConcepts.length > 0
      ? "adaptive"
      : "hybrid";

  const nextQuestions = candidates.length > 0
    ? rankCandidates(candidates, { ...context, mode: context.mode || recommendedMode }).slice(0, limit)
    : [];

  return {
    recommendedMode,
    weakConcepts,
    dueRevisions,
    nextQuestions,
    generatedAt: new Date(nowMs).toISOString(),
  };
}

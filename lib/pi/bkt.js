/**
 * Bayesian Knowledge Tracing (BKT) mastery updater & 5-state heat-map mapper.
 * States: "untouched" | "weak" | "improving" | "strong" | "mastered"
 */

export const DEFAULT_BKT_PARAMS = Object.freeze({
  pInit: 0.25,
  pLearn: 0.15,
  pSlip: 0.12,
  pGuess: 0.25,
});

function clamp01(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0.001, Math.min(0.999, n));
}

function clampProb(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

export function updateBktMastery(prior, isCorrect, params = {}) {
  const pL = clamp01(prior ?? params.pInit ?? DEFAULT_BKT_PARAMS.pInit, DEFAULT_BKT_PARAMS.pInit);
  const pT = clamp01(params.pLearn ?? DEFAULT_BKT_PARAMS.pLearn, DEFAULT_BKT_PARAMS.pLearn);
  const pS = clamp01(params.pSlip ?? DEFAULT_BKT_PARAMS.pSlip, DEFAULT_BKT_PARAMS.pSlip);
  const pG = clamp01(params.pGuess ?? DEFAULT_BKT_PARAMS.pGuess, DEFAULT_BKT_PARAMS.pGuess);

  let posterior;
  if (isCorrect) {
    const num = pL * (1 - pS);
    const den = num + (1 - pL) * pG;
    posterior = den > 0 ? num / den : pL;
  } else {
    const num = pL * pS;
    const den = num + (1 - pL) * (1 - pG);
    posterior = den > 0 ? num / den : pL;
  }

  const next = posterior + (1 - posterior) * pT;
  return Number(clampProb(next, pL).toFixed(4));
}

export function mapMasteryState(masteryProb, attempts = 0, prevMastery = null) {
  const totalAttempts = Math.max(0, Number(attempts) || 0);
  if (totalAttempts <= 0) return "untouched";

  const p = clampProb(masteryProb, 0);
  if (p >= 0.85 && totalAttempts >= 3) return "mastered";
  if (p >= 0.68) return "strong";
  if (p >= 0.45) {
    return "improving";
  }
  if (prevMastery !== null && prevMastery !== undefined && p - Number(prevMastery) >= 0.08 && p >= 0.35) {
    return "improving";
  }
  return "weak";
}

export function applyAttemptToMastery(existingMastery = null, attempt = {}, params = {}) {
  const prev = existingMastery && typeof existingMastery === "object" ? existingMastery : {};
  const nowIso = attempt.attemptedAt || new Date().toISOString();
  const isCorrect = Boolean(attempt.isCorrect ?? attempt.result === "correct");
  const isSkipped = attempt.result === "skipped";
  const timeSec = Math.max(0, Number(attempt.timeSec) || 0);

  const prevProb = Number.isFinite(Number(prev.pKnown))
    ? Number(prev.pKnown)
    : Number.isFinite(Number(prev.mastery))
    ? Number(prev.mastery)
    : DEFAULT_BKT_PARAMS.pInit;

  const prevAttempts = Math.max(0, Number(prev.attempts) || 0);
  const prevCorrect = Math.max(0, Number(prev.correct) || 0);
  const prevWrong = Math.max(0, Number(prev.wrong) || 0);
  const prevSkipped = Math.max(0, Number(prev.skipped) || 0);
  const prevStreak = Math.max(0, Number(prev.streak) || 0);
  const prevTotalTimeSec = Math.max(0, Number(prev.totalTimeSec) || 0);

  // Skipped questions do not penalize BKT knowledge probability.
  const nextProb = isSkipped
    ? Number(clampProb(prevProb, DEFAULT_BKT_PARAMS.pInit).toFixed(4))
    : updateBktMastery(prevProb, isCorrect, params);

  const nextAttempts = prevAttempts + (isSkipped ? 0 : 1);
  const nextCorrect = prevCorrect + (isCorrect && !isSkipped ? 1 : 0);
  const nextWrong = prevWrong + (!isCorrect && !isSkipped ? 1 : 0);
  const nextSkipped = prevSkipped + (isSkipped ? 1 : 0);
  const nextStreak = isSkipped ? prevStreak : isCorrect ? prevStreak + 1 : 0;
  const nextTotalTimeSec = prevTotalTimeSec + (isSkipped ? 0 : Math.round(timeSec));

  const accuracy = nextAttempts > 0 ? Number((nextCorrect / nextAttempts).toFixed(4)) : 0;
  const state = mapMasteryState(nextProb, nextAttempts, prevProb);

  // Simple spaced-repetition scheduling interval (in days) based on mastery & streak
  const intervalDays = isSkipped
    ? Number(prev.reviewIntervalDays) || 1
    : isCorrect
    ? Math.min(30, Math.max(1, Math.round(Math.pow(1.8, Math.min(nextStreak, 6)) * (0.5 + nextProb))))
    : 1;
  const nextReviewAt = new Date(Date.parse(nowIso) + intervalDays * 24 * 60 * 60 * 1000).toISOString();

  return {
    conceptId: String(attempt.conceptId || prev.conceptId || "").trim(),
    chapterId: String(attempt.chapterId || prev.chapterId || "").trim(),
    subjectId: String(attempt.subjectId || prev.subjectId || "").trim(),
    examId: String(attempt.examId || prev.examId || "").trim(),
    pKnown: nextProb,
    mastery: nextProb,
    state,
    attempts: nextAttempts,
    correct: nextCorrect,
    wrong: nextWrong,
    skipped: nextSkipped,
    accuracy,
    streak: nextStreak,
    totalTimeSec: nextTotalTimeSec,
    avgTimeSec: nextAttempts > 0 ? Math.round(nextTotalTimeSec / nextAttempts) : 0,
    lastResult: isSkipped ? "skipped" : isCorrect ? "correct" : "wrong",
    reviewIntervalDays: intervalDays,
    nextReviewAt,
    lastAttemptedAt: nowIso,
    updatedAt: nowIso,
  };
}

import { EXAM_CONFIG, ESTIMATE_DISCLAIMER, estimatePercentileAndRank } from "./exam-config.js";

const OPTION_LETTERS = ["A", "B", "C", "D"];

export function parseNumericValue(val) {
  if (val === null || val === undefined) return NaN;
  if (typeof val === "number") return val;
  const str = String(val).trim();
  const match = str.match(/-?\d+(\.\d+)?/);
  return match ? parseFloat(match[0]) : NaN;
}

export function getCorrectLetters(q) {
  if (!q || q.correctAnswer === undefined || q.correctAnswer === null) return [];
  const raw = String(q.correctAnswer).trim();

  if (Array.isArray(q.options)) {
    const matchedLetters = [];
    q.options.forEach((optText, i) => {
      const letter = OPTION_LETTERS[i];
      const cleanOpt = String(optText).trim().toLowerCase();
      const cleanRaw = raw.toLowerCase();
      if (cleanOpt && (cleanOpt === cleanRaw || (cleanOpt.length >= 3 && cleanRaw.includes(cleanOpt)))) {
        matchedLetters.push(letter);
      }
    });
    if (matchedLetters.length > 0) return matchedLetters;
  }

  const cleanedText = raw.toUpperCase().replace(/\b(OPTION|OPTIONS|AND|OR|CHOICE|CHOICES)\b/g, " ");
  const matches = cleanedText.match(/[A-D]/g);
  if (matches && matches.length > 0) {
    return [...new Set(matches)];
  }

  const num = parseInt(raw, 10);
  if (!isNaN(num)) {
    if (num >= 1 && num <= 4) return [OPTION_LETTERS[num - 1]];
    if (num >= 0 && num <= 3) return [OPTION_LETTERS[num]];
  }

  return [];
}

export function normalizeDifficulty(difficulty) {
  const d = String(difficulty || "").trim().toLowerCase();
  if (d.includes("hard") || d.includes("difficult") || d.includes("challenging")) return "Hard";
  if (d.includes("moderate") || d.includes("medium") || d.includes("standard")) return "Moderate";
  if (d.includes("easy")) return "Easy";
  return "Moderate";
}

export function normalizeSubjectName(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "Physics";
  if (s === "maths" || s === "math" || s === "mathematics" || s.startsWith("math")) return "Maths";
  if (s === "physics" || s.startsWith("phys")) return "Physics";
  if (s === "chemistry" || s.startsWith("chem")) return "Chemistry";
  if (s === "botany") return "Botany";
  if (s === "zoology") return "Zoology";
  if (s === "biology" || s === "bio" || s.startsWith("biol")) return "Biology";
  return String(raw).trim().replace(/^\w/, (c) => c.toUpperCase());
}

/**
 * Score a single question using the canonical marking rules in exam-config.js.
 */
export function scoreQuestion(examKey, q, given, opts = {}) {
  const cfg = EXAM_CONFIG[examKey] || EXAM_CONFIG.jee;
  const patternKey = examKey === "jee" ? (opts.paper === "advanced" ? "advanced" : "main") : "default";
  const pattern = cfg.patterns[patternKey] || cfg.patterns.default || Object.values(cfg.patterns)[0];
  const subject = normalizeSubjectName(q.subject || "Physics");
  const type = q.type || "MCQ_SINGLE";

  // MHT-CET subject weight (+2 for Maths, +1 for Phy/Chem/Bio)
  if (examKey === "mhtcet") {
    const weight = pattern.subjectWeights?.[subject] ?? 1;
    const correctLetters = getCorrectLetters(q);
    const givenLetters = given ? String(given).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) : [];
    if (givenLetters.length === 0) {
      return { result: "skipped", marks: 0, maxMarks: weight, negativeMarks: 0, correctLetters, givenLetters };
    }
    const isCorrect =
      givenLetters.length === correctLetters.length &&
      givenLetters.every((l) => correctLetters.includes(l));
    if (isCorrect) {
      return { result: "correct", marks: weight, maxMarks: weight, negativeMarks: 0, correctLetters, givenLetters };
    }
    const wrongDelta = pattern.marking.MCQ_SINGLE.wrong || 0;
    return {
      result: "wrong",
      marks: wrongDelta,
      maxMarks: weight,
      negativeMarks: wrongDelta < 0 ? Math.abs(wrongDelta) : 0,
      correctLetters,
      givenLetters,
    };
  }

  // Numerical question
  if (type === "NUMERICAL") {
    const rule = pattern.marking.NUMERICAL || { correct: 4, wrong: 0, skipped: 0 };
    const tolerance = pattern.numericTolerance ?? 0.05;
    const targetVal = parseNumericValue(q.correctAnswer);
    const studentVal = parseNumericValue(given);

    if (given === undefined || given === null || String(given).trim() === "" || isNaN(studentVal)) {
      return { result: "skipped", marks: rule.skipped || 0, maxMarks: rule.correct, negativeMarks: 0 };
    }
    if (!isNaN(targetVal) && Math.abs(studentVal - targetVal) <= tolerance) {
      return { result: "correct", marks: rule.correct, maxMarks: rule.correct, negativeMarks: 0 };
    }
    const wrongMarks = rule.wrong || 0;
    return {
      result: "wrong",
      marks: wrongMarks,
      maxMarks: rule.correct,
      negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
    };
  }

  // Multiple-correct MCQ (supports JEE Advanced partial marking)
  if (type === "MCQ_MULTIPLE") {
    const rule = pattern.marking.MCQ_MULTIPLE || { full: 4, partial: true, wrong: -2, skipped: 0 };
    const fullMarks = rule.full ?? rule.correct ?? 4;
    const correctLetters = getCorrectLetters(q);
    const givenLetters = given ? String(given).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) : [];

    if (givenLetters.length === 0) {
      return { result: "skipped", marks: rule.skipped || 0, maxMarks: fullMarks, negativeMarks: 0, correctLetters, givenLetters };
    }

    const hasWrongOption = givenLetters.some((l) => !correctLetters.includes(l));
    if (hasWrongOption) {
      const wrongMarks = rule.wrong ?? -2;
      return {
        result: "wrong",
        marks: wrongMarks,
        maxMarks: fullMarks,
        negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
        correctLetters,
        givenLetters,
      };
    }

    // All selected options are in correctLetters
    if (givenLetters.length === correctLetters.length) {
      return { result: "correct", marks: fullMarks, maxMarks: fullMarks, negativeMarks: 0, correctLetters, givenLetters };
    }

    if (rule.partial) {
      // Standard JEE Advanced partial marking:
      // +3 if all 4 correct & 3 chosen; +2 if >=3 correct & 2 chosen; +1 if >=2 correct & 1 chosen
      let partialMarks = 0;
      if (correctLetters.length === 4 && givenLetters.length === 3) partialMarks = 3;
      else if (correctLetters.length >= 3 && givenLetters.length === 2) partialMarks = 2;
      else if (correctLetters.length >= 2 && givenLetters.length === 1) partialMarks = 1;
      else partialMarks = givenLetters.length;

      return {
        result: "correct",
        partial: true,
        marks: partialMarks,
        maxMarks: fullMarks,
        negativeMarks: 0,
        correctLetters,
        givenLetters,
      };
    }

    const wrongMarks = rule.wrong ?? -2;
    return {
      result: "wrong",
      marks: wrongMarks,
      maxMarks: fullMarks,
      negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
      correctLetters,
      givenLetters,
    };
  }

  // Single-correct MCQ (JEE Main, JEE Adv single, NEET)
  const rule = pattern.marking.MCQ_SINGLE || { correct: 4, wrong: -1, skipped: 0 };
  const correctLetters = getCorrectLetters(q);
  const givenLetters = given ? String(given).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) : [];

  if (givenLetters.length === 0) {
    return { result: "skipped", marks: rule.skipped || 0, maxMarks: rule.correct, negativeMarks: 0, correctLetters, givenLetters };
  }
  const isExact =
    givenLetters.length === correctLetters.length &&
    givenLetters.every((l) => correctLetters.includes(l));

  if (isExact) {
    return { result: "correct", marks: rule.correct, maxMarks: rule.correct, negativeMarks: 0, correctLetters, givenLetters };
  }

  const wrongMarks = rule.wrong ?? -1;
  return {
    result: "wrong",
    marks: wrongMarks,
    maxMarks: rule.correct,
    negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
    correctLetters,
    givenLetters,
  };
}

/**
 * Unified scoring function used by all generators, history, and progress views.
 * @param {string} examKey - 'jee' | 'neet' | 'mhtcet'
 * @param {Array} questions
 * @param {Object|Array} answers - map/array of student answers keyed by question index
 * @param {Object} opts - { paper: 'main'|'advanced', group: 'PCM'|'PCB' }
 */
export function scoreTest(examKey, questions = [], answers = {}, opts = {}) {
  const list = Array.isArray(questions) ? questions : [];
  let score = 0;
  let maxMarks = 0;
  let negativeMarksLost = 0;
  let correct = 0;
  let wrong = 0;
  let skipped = 0;

  const subjectBreakdown = {};
  const topicStats = {};
  const difficultyStats = { Easy: 0, Moderate: 0, Hard: 0 };
  const difficultyWeights = { Easy: -1, Moderate: 0, Hard: 1 };
  let totalDifficultyWeight = 0;
  const perQuestion = [];

  list.forEach((q, idx) => {
    const subject = normalizeSubjectName(q.subject || "Physics");
    const topic = q.topic || "General";
    const diff = normalizeDifficulty(q.difficulty);
    difficultyStats[diff]++;
    totalDifficultyWeight += difficultyWeights[diff];

    const given = answers[idx] ?? q.studentAnswer ?? q.given ?? "";
    const outcome = scoreQuestion(examKey, { ...q, subject }, given, opts);

    score += outcome.marks;
    maxMarks += outcome.maxMarks;
    negativeMarksLost += outcome.negativeMarks;

    if (outcome.result === "correct") correct++;
    else if (outcome.result === "wrong") wrong++;
    else skipped++;

    if (!subjectBreakdown[subject]) {
      subjectBreakdown[subject] = {
        total: 0,
        attempted: 0,
        correct: 0,
        wrong: 0,
        incorrect: 0,
        skipped: 0,
        marks: 0,
        maxMarks: 0,
        negMarks: 0,
        difficultyWeightSum: 0,
      };
    }
    const sb = subjectBreakdown[subject];
    sb.total++;
    sb.marks += outcome.marks;
    sb.maxMarks += outcome.maxMarks;
    sb.negMarks += outcome.negativeMarks;
    sb.difficultyWeightSum += difficultyWeights[diff];
    if (outcome.result === "skipped") {
      sb.skipped++;
    } else {
      sb.attempted++;
      if (outcome.result === "correct") sb.correct++;
      else {
        sb.wrong++;
        sb.incorrect++;
      }
    }

    if (!topicStats[topic]) {
      topicStats[topic] = { subject, total: 0, attempted: 0, correct: 0, wrong: 0, incorrect: 0, skipped: 0 };
    }
    const ts = topicStats[topic];
    ts.total++;
    if (outcome.result === "skipped") {
      ts.skipped++;
    } else {
      ts.attempted++;
      if (outcome.result === "correct") ts.correct++;
      else {
        ts.wrong++;
        ts.incorrect++;
      }
    }

    perQuestion.push({
      index: idx,
      subject,
      topic,
      type: q.type || "MCQ_SINGLE",
      difficulty: diff,
      given: given != null ? String(given) : "",
      correctAnswer: q.correctAnswer ?? "",
      result: outcome.result,
      partial: !!outcome.partial,
      marks: outcome.marks,
      maxMarks: outcome.maxMarks,
      negativeMarks: outcome.negativeMarks,
      correctLetters: outcome.correctLetters || [],
      givenLetters: outcome.givenLetters || [],
    });
  });

  const totalQuestions = list.length;
  const attempted = correct + wrong;
  const accuracy = attempted > 0 ? Math.round((correct / attempted) * 100) : 0;
  const scorePct = maxMarks > 0 ? Number(Math.max(0, Math.min(100, (score / maxMarks) * 100)).toFixed(2)) : 0;
  const difficultyIndex = totalQuestions > 0 ? totalDifficultyWeight / totalQuestions : 0;

  let paperDifficulty = "Moderate";
  const maxDiff = Math.max(difficultyStats.Easy, difficultyStats.Moderate, difficultyStats.Hard);
  if (difficultyStats.Hard === maxDiff && difficultyStats.Hard > 0) paperDifficulty = "Hard";
  else if (difficultyStats.Easy === maxDiff && difficultyStats.Easy > 0) paperDifficulty = "Easy";

  const overallEst = estimatePercentileAndRank(examKey, {
    score,
    maxMarks,
    paper: opts.paper,
    group: opts.group,
    difficultyIndex,
  });

  const subjectPercentiles = {};
  Object.entries(subjectBreakdown).forEach(([subj, s]) => {
    const subjDiffIdx = s.total > 0 ? s.difficultyWeightSum / s.total : 0;
    const subjEst = estimatePercentileAndRank(examKey, {
      score: s.marks,
      maxMarks: s.maxMarks,
      paper: opts.paper,
      group: opts.group,
      difficultyIndex: subjDiffIdx,
    });
    s.accuracy = s.attempted > 0 ? Math.round((s.correct / s.attempted) * 100) : 0;
    s.percentage = s.maxMarks > 0 ? Number(((s.marks / s.maxMarks) * 100).toFixed(2)) : 0;
    s.estimatedPercentile = subjEst.percentileEst;
    subjectPercentiles[subj] = subjEst.percentileEst;
    delete s.difficultyWeightSum;
  });

  Object.values(topicStats).forEach((t) => {
    t.accuracy = t.attempted > 0 ? t.correct / t.attempted : 0;
  });

  return {
    exam: examKey,
    score,
    maxMarks,
    negativeMarksLost,
    correct,
    wrong,
    incorrect: wrong,
    skipped,
    attempted,
    totalQuestions,
    accuracy,
    scorePct,
    difficultyStats,
    difficultyIndex,
    paperDifficulty,
    percentileEst: overallEst.percentileEst,
    rankEst: overallEst.rankEst,
    subjectPercentiles,
    subjectBreakdown,
    topicStats,
    perQuestion,
    estimateDisclaimer: ESTIMATE_DISCLAIMER,
  };
}

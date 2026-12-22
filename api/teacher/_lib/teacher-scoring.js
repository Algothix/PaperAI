/**
 * Server-Side Teacher Custom Marking & Scoring Wrapper.
 * Imports pure helpers from js/scoring.js and js/exam-config.js unchanged and extends them
 * to support custom teacher marking schemes and per-question marks overrides.
 */
import { EXAM_CONFIG, ESTIMATE_DISCLAIMER, estimatePercentileAndRank } from "../../../js/exam-config.js";
import {
  getCorrectLetters,
  parseNumericValue,
  normalizeSubjectName,
  normalizeDifficulty,
} from "../../../js/scoring.js";

export { ESTIMATE_DISCLAIMER, estimatePercentileAndRank, normalizeSubjectName, normalizeDifficulty };

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Number(n.toFixed(2))));
}

export function defaultMarkingForExam(examKey = "jee", paper = "main") {
  const k = String(examKey || "jee").toLowerCase();
  const cfg = EXAM_CONFIG[k] || EXAM_CONFIG.jee;
  const patternKey = k === "jee" ? (paper === "advanced" ? "advanced" : "main") : "default";
  const pat = cfg.patterns?.[patternKey] || cfg.patterns?.default || Object.values(cfg.patterns || {})[0];
  const single = pat?.marking?.MCQ_SINGLE || { correct: 4, wrong: -1, skipped: 0 };
  const multi = pat?.marking?.MCQ_MULTIPLE || { full: 4, partial: k === "jee" && paper === "advanced", wrong: -2, skipped: 0 };
  const num = pat?.marking?.NUMERICAL || { correct: 4, wrong: k === "jee" && paper === "main" ? -1 : 0, skipped: 0 };

  return {
    correct: Number(single.correct ?? 4),
    wrong: Number(single.wrong ?? -1),
    unattempted: Number(single.skipped ?? 0),
    multiFull: Number(multi.full ?? single.correct ?? 4),
    multiPartial: Boolean(multi.partial),
    multiWrong: Number(multi.wrong ?? single.wrong ?? -2),
    numericalCorrect: Number(num.correct ?? single.correct ?? 4),
    numericalWrong: Number(num.wrong ?? single.wrong ?? 0),
    numericTolerance: Number(pat?.numericTolerance ?? 0.05),
    useSubjectWeights: k === "mhtcet",
    mathsWeight: k === "mhtcet" ? 2 : 1,
  };
}

export function sanitizeMarkingScheme(raw = {}, examKey = "jee", paper = "main") {
  const base = defaultMarkingForExam(examKey, paper);
  if (!raw || typeof raw !== "object") return base;

  const correct = clampNum(raw.correct, 0.5, 20, base.correct);
  const wrong = clampNum(raw.wrong, -10, 0, base.wrong);
  const unattempted = clampNum(raw.unattempted, -5, 5, base.unattempted);

  return {
    correct,
    wrong,
    unattempted,
    multiFull: clampNum(raw.multiFull, 0.5, 20, correct),
    multiPartial: typeof raw.multiPartial === "boolean" ? raw.multiPartial : base.multiPartial,
    multiWrong: clampNum(raw.multiWrong, -10, 0, wrong),
    numericalCorrect: clampNum(raw.numericalCorrect, 0.5, 20, correct),
    numericalWrong: clampNum(raw.numericalWrong, -10, 0, wrong),
    numericTolerance: clampNum(raw.numericTolerance, 0, 5, base.numericTolerance),
    useSubjectWeights: typeof raw.useSubjectWeights === "boolean" ? raw.useSubjectWeights : base.useSubjectWeights,
    mathsWeight: clampNum(raw.mathsWeight, 1, 5, base.mathsWeight),
  };
}

export function getQuestionMaxMarks(q, marking = {}, examKey = "jee") {
  if (q && q.marksOverride !== null && q.marksOverride !== undefined && q.marksOverride !== "") {
    const ov = Number(q.marksOverride);
    if (Number.isFinite(ov) && ov >= 0.5 && ov <= 50) return Number(ov.toFixed(2));
  }
  const type = String(q?.type || "MCQ_SINGLE").toUpperCase();
  const subj = normalizeSubjectName(q?.subject || "Physics");
  if (examKey === "mhtcet" && marking.useSubjectWeights && subj === "Maths") {
    return Number(marking.mathsWeight || 2);
  }
  if (type === "MCQ_MULTIPLE") return Number(marking.multiFull ?? marking.correct ?? 4);
  if (type === "NUMERICAL") return Number(marking.numericalCorrect ?? marking.correct ?? 4);
  return Number(marking.correct ?? 4);
}

export function computeMaxMarksForQuestions(questions = [], marking = {}, examKey = "jee") {
  const list = Array.isArray(questions) ? questions : [];
  let sum = 0;
  for (const q of list) {
    sum += getQuestionMaxMarks(q, marking, examKey);
  }
  return Number(sum.toFixed(2));
}

export function scoreTeacherQuestion(examKey, q, given, marking = {}) {
  const m = sanitizeMarkingScheme(marking, examKey);
  const type = String(q?.type || "MCQ_SINGLE").toUpperCase();
  const maxMarks = getQuestionMaxMarks(q, m, examKey);
  const unattemptedMarks = Number(m.unattempted || 0);

  if (type === "NUMERICAL") {
    const tol = Number(m.numericTolerance ?? 0.05);
    const targetVal = parseNumericValue(q?.correctAnswer);
    const studentVal = parseNumericValue(given);

    if (given === undefined || given === null || String(given).trim() === "" || Number.isNaN(studentVal)) {
      return { result: "skipped", marks: unattemptedMarks, maxMarks, negativeMarks: 0 };
    }
    if (!Number.isNaN(targetVal) && Math.abs(studentVal - targetVal) <= tol) {
      return { result: "correct", marks: maxMarks, maxMarks, negativeMarks: 0 };
    }
    const wMarks = Number(m.numericalWrong ?? m.wrong ?? 0);
    return {
      result: "wrong",
      marks: wMarks,
      maxMarks,
      negativeMarks: wMarks < 0 ? Math.abs(wMarks) : 0,
    };
  }

  const correctLetters = getCorrectLetters(q);
  const givenLetters = given
    ? [...new Set(String(given).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean))]
    : [];

  if (givenLetters.length === 0) {
    return { result: "skipped", marks: unattemptedMarks, maxMarks, negativeMarks: 0, correctLetters, givenLetters };
  }

  if (type === "MCQ_MULTIPLE") {
    const hasWrongOption = givenLetters.some((l) => !correctLetters.includes(l));
    const wMarks = Number(m.multiWrong ?? m.wrong ?? -2);
    if (hasWrongOption) {
      return {
        result: "wrong",
        marks: wMarks,
        maxMarks,
        negativeMarks: wMarks < 0 ? Math.abs(wMarks) : 0,
        correctLetters,
        givenLetters,
      };
    }
    if (givenLetters.length === correctLetters.length) {
      return { result: "correct", marks: maxMarks, maxMarks, negativeMarks: 0, correctLetters, givenLetters };
    }
    if (m.multiPartial && correctLetters.length > 0) {
      const partialMarks = Number(((maxMarks * givenLetters.length) / correctLetters.length).toFixed(2));
      return {
        result: "correct",
        partial: true,
        marks: Math.min(maxMarks, partialMarks),
        maxMarks,
        negativeMarks: 0,
        correctLetters,
        givenLetters,
      };
    }
    return {
      result: "wrong",
      marks: wMarks,
      maxMarks,
      negativeMarks: wMarks < 0 ? Math.abs(wMarks) : 0,
      correctLetters,
      givenLetters,
    };
  }

  // MCQ_SINGLE
  const isExact =
    givenLetters.length === correctLetters.length &&
    givenLetters.every((l) => correctLetters.includes(l));
  if (isExact) {
    return { result: "correct", marks: maxMarks, maxMarks, negativeMarks: 0, correctLetters, givenLetters };
  }
  const wMarks = Number(m.wrong ?? -1);
  return {
    result: "wrong",
    marks: wMarks,
    maxMarks,
    negativeMarks: wMarks < 0 ? Math.abs(wMarks) : 0,
    correctLetters,
    givenLetters,
  };
}

export function scoreTeacherPaper(examKey, questions = [], answers = {}, marking = {}) {
  const m = sanitizeMarkingScheme(marking, examKey);
  const list = Array.isArray(questions) ? questions : [];
  let score = 0;
  let maxMarks = 0;
  let negativeMarksLost = 0;
  let correct = 0;
  let wrong = 0;
  let skipped = 0;

  const subjectBreakdown = {};
  const perQuestion = [];

  list.forEach((q, idx) => {
    const subj = normalizeSubjectName(q?.subject || "Physics");
    const given = answers?.[idx] ?? answers?.[String(idx)] ?? "";
    const out = scoreTeacherQuestion(examKey, { ...q, subject: subj }, given, m);

    score += out.marks;
    maxMarks += out.maxMarks;
    negativeMarksLost += out.negativeMarks;

    if (out.result === "correct") correct += 1;
    else if (out.result === "wrong") wrong += 1;
    else skipped += 1;

    if (subj === "__proto__" || subj === "constructor" || subj === "prototype") return;
    if (!Object.hasOwn(subjectBreakdown, subj)) {
      subjectBreakdown[subj] = {
        total: 0,
        attempted: 0,
        correct: 0,
        wrong: 0,
        skipped: 0,
        marks: 0,
        maxMarks: 0,
      };
    }
    const sb = subjectBreakdown[subj];
    sb.total += 1;
    sb.maxMarks = Number((sb.maxMarks + out.maxMarks).toFixed(2));
    sb.marks = Number((sb.marks + out.marks).toFixed(2));
    if (out.result === "skipped") {
      sb.skipped += 1;
    } else {
      sb.attempted += 1;
      if (out.result === "correct") sb.correct += 1;
      else sb.wrong += 1;
    }

    perQuestion.push({
      index: idx,
      qId: q?.qId || null,
      subject: subj,
      topic: q?.topic || "General",
      type: String(q?.type || "MCQ_SINGLE").toUpperCase(),
      ...out,
    });
  });

  const attempted = correct + wrong;
  const accuracy = attempted > 0 ? Number(((correct / attempted) * 100).toFixed(1)) : 0;
  const scorePct = maxMarks > 0 ? Number(((score / maxMarks) * 100).toFixed(2)) : 0;

  return {
    score: Number(score.toFixed(2)),
    maxMarks: Number(maxMarks.toFixed(2)),
    negativeMarksLost: Number(negativeMarksLost.toFixed(2)),
    correct,
    wrong,
    skipped,
    attempted,
    totalQuestions: list.length,
    accuracy,
    scorePct,
    subjectBreakdown,
    perQuestion,
  };
}

/**
 * Canonical exam-specific marking rules & scoring for the Paper AI Pi engine.
 * Supports MCQ_SINGLE, MCQ_MULTIPLE (with JEE Advanced partial/negative rules),
 * and NUMERICAL tolerance evaluation via mathjs (safe parser fallback via lib/pi/deps.js).
 */

import { evaluateMath } from "../pi/deps.js";
import { normalizeExamId, subjectDisplayName } from "./syllabus.js";

const OPTION_LETTERS = ["A", "B", "C", "D"];
const BLOCKED_SUBJECT_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);

export const MARKING_RULES = Object.freeze({
  jee_main: Object.freeze({
    MCQ_SINGLE: Object.freeze({ correct: 4, wrong: -1, skipped: 0 }),
    MCQ_MULTIPLE: Object.freeze({ correct: 4, wrong: -1, skipped: 0, partial: false }),
    NUMERICAL: Object.freeze({ correct: 4, wrong: -1, skipped: 0, tolerance: 0.05 }),
  }),
  jee_advanced: Object.freeze({
    MCQ_SINGLE: Object.freeze({ correct: 3, wrong: -1, skipped: 0 }),
    MCQ_MULTIPLE: Object.freeze({ correct: 4, wrong: -2, skipped: 0, partial: true }),
    NUMERICAL: Object.freeze({ correct: 4, wrong: 0, skipped: 0, tolerance: 0.05 }),
  }),
  neet_ug: Object.freeze({
    MCQ_SINGLE: Object.freeze({ correct: 4, wrong: -1, skipped: 0 }),
    MCQ_MULTIPLE: Object.freeze({ correct: 4, wrong: -1, skipped: 0, partial: false }),
    NUMERICAL: Object.freeze({ correct: 4, wrong: 0, skipped: 0, tolerance: 0.05 }),
  }),
  mht_cet: Object.freeze({
    MCQ_SINGLE: Object.freeze({ correct: 1, wrong: 0, skipped: 0, subjectWeights: { Maths: 2, Physics: 1, Chemistry: 1, Biology: 1 } }),
    MCQ_MULTIPLE: Object.freeze({ correct: 1, wrong: 0, skipped: 0, partial: false }),
    NUMERICAL: Object.freeze({ correct: 1, wrong: 0, skipped: 0, tolerance: 0.05 }),
  }),
});

export function getExamMarkingRule(examId, questionType = "MCQ_SINGLE", subject = "") {
  const canonical = normalizeExamId(examId) || "jee_main";
  const qType = String(questionType || "MCQ_SINGLE").toUpperCase();
  const table = MARKING_RULES[canonical] || MARKING_RULES.jee_main;
  const base = table[qType] || table.MCQ_SINGLE;

  if (canonical === "mht_cet") {
    const subjName = subjectDisplayName(subject);
    const weight = base.subjectWeights?.[subjName] ?? 1;
    return { ...base, correct: weight };
  }
  return { ...base };
}

export function evaluateNumericExpression(raw) {
  if (raw === null || raw === undefined) return NaN;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  const str = String(raw).trim();
  if (!str) return NaN;

  // Strip common unit suffixes only when separated by space after a simple literal
  const candidate = str
    .replace(/^\$+|\$+$/g, "")
    .replace(/\\frac\{([^}]+)\}\{([^}]+)\}/g, "($1)/($2)")
    .replace(/\\sqrt\{([^}]+)\}/g, "sqrt($1)")
    .replace(/\\pi\b/g, "pi")
    .replace(/\\times/g, "*")
    .replace(/×/g, "*")
    .replace(/−/g, "-")
    .replace(/\s+/g, " ")
    .trim();

  if (/[^0-9A-Za-z_+\-*/^().,\s]/.test(candidate)) {
    const unitMatch = str.match(/^\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s+[A-Za-z°%µμ]/);
    return unitMatch ? Number(unitMatch[1]) : NaN;
  }

  try {
    const value = evaluateMath(candidate);
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (value && typeof value.valueOf === "function") {
      const n = Number(value.valueOf());
      if (Number.isFinite(n)) return n;
    }
  } catch {
    // Try extracting a leading numeric literal with unit suffix (e.g. "9.8 m/s^2")
  }
  const unitMatch = str.match(/^\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s+[A-Za-z°%µμ]/);
  return unitMatch ? Number(unitMatch[1]) : NaN;
}

export function parseOptionLetters(value, options = null) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      out.push(...parseOptionLetters(item, options));
    }
    return [...new Set(out)].sort();
  }

  const raw = String(value).trim();
  if (!raw) return [];

  if (Array.isArray(options) && options.length > 0) {
    const matched = [];
    const lowerRaw = raw.toLowerCase();
    options.forEach((opt, idx) => {
      const letter = OPTION_LETTERS[idx];
      if (!letter) return;
      const text = typeof opt === "object" && opt !== null ? String(opt.text ?? opt.label ?? "") : String(opt ?? "");
      const cleanOpt = text.trim().toLowerCase();
      if (cleanOpt && (cleanOpt === lowerRaw || (cleanOpt.length >= 3 && lowerRaw.includes(cleanOpt)))) {
        matched.push(letter);
      }
    });
    if (matched.length > 0) return [...new Set(matched)].sort();
  }

  const cleaned = raw.toUpperCase().replace(/\b(OPTION|OPTIONS|AND|OR|CHOICE|CHOICES)\b/g, " ");
  const letters = cleaned.match(/[A-D]/g);
  if (letters && letters.length > 0) {
    return [...new Set(letters)].sort();
  }

  if (/^[0-4]$/.test(raw)) {
    const num = Number(raw);
    if (num >= 1 && num <= 4) return [OPTION_LETTERS[num - 1]];
    if (num === 0) return ["A"];
  }
  return [];
}

export function scorePiQuestion(examId, question = {}, given = "") {
  const qType = String(question.questionType || question.type || "MCQ_SINGLE").toUpperCase();
  const subject = question.subjectId || question.subject || "";
  const rule = getExamMarkingRule(examId, qType, subject);
  const canonicalAnswer = question.answer ?? question.correctAnswer;
  const options = Array.isArray(question.options) ? question.options : null;

  if (qType === "NUMERICAL") {
    const givenStr = given === null || given === undefined ? "" : String(given).trim();
    if (!givenStr) {
      return {
        result: "skipped",
        partial: false,
        marks: rule.skipped || 0,
        maxMarks: rule.correct,
        negativeMarks: 0,
        given: "",
        correctAnswer: canonicalAnswer ?? "",
      };
    }

    const expectedVal = evaluateNumericExpression(canonicalAnswer);
    const studentVal = evaluateNumericExpression(givenStr);
    const tolerance = Number.isFinite(Number(question.numericTolerance))
      ? Math.max(0, Number(question.numericTolerance))
      : rule.tolerance ?? 0.05;

    if (Number.isFinite(expectedVal) && Number.isFinite(studentVal) && Math.abs(studentVal - expectedVal) <= tolerance) {
      return {
        result: "correct",
        partial: false,
        marks: rule.correct,
        maxMarks: rule.correct,
        negativeMarks: 0,
        given: givenStr,
        correctAnswer: canonicalAnswer ?? "",
      };
    }

    const wrongMarks = rule.wrong || 0;
    return {
      result: "wrong",
      partial: false,
      marks: wrongMarks,
      maxMarks: rule.correct,
      negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
      given: givenStr,
      correctAnswer: canonicalAnswer ?? "",
    };
  }

  const correctLetters = parseOptionLetters(canonicalAnswer, options);
  const givenLetters = parseOptionLetters(given, options);

  if (givenLetters.length === 0) {
    return {
      result: "skipped",
      partial: false,
      marks: rule.skipped || 0,
      maxMarks: rule.correct,
      negativeMarks: 0,
      correctLetters,
      givenLetters,
      given: "",
      correctAnswer: canonicalAnswer ?? "",
    };
  }

  if (qType === "MCQ_MULTIPLE") {
    const hasWrong = givenLetters.some((l) => !correctLetters.includes(l));
    if (hasWrong) {
      const wrongMarks = rule.wrong ?? -2;
      return {
        result: "wrong",
        partial: false,
        marks: wrongMarks,
        maxMarks: rule.correct,
        negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
        correctLetters,
        givenLetters,
        given: givenLetters.join(","),
        correctAnswer: canonicalAnswer ?? "",
      };
    }

    if (givenLetters.length === correctLetters.length) {
      return {
        result: "correct",
        partial: false,
        marks: rule.correct,
        maxMarks: rule.correct,
        negativeMarks: 0,
        correctLetters,
        givenLetters,
        given: givenLetters.join(","),
        correctAnswer: canonicalAnswer ?? "",
      };
    }

    if (rule.partial) {
      let partialMarks = 0;
      if (correctLetters.length === 4 && givenLetters.length === 3) partialMarks = 3;
      else if (correctLetters.length >= 3 && givenLetters.length === 2) partialMarks = 2;
      else if (correctLetters.length >= 2 && givenLetters.length === 1) partialMarks = 1;
      else partialMarks = givenLetters.length;

      return {
        result: "correct",
        partial: true,
        marks: partialMarks,
        maxMarks: rule.correct,
        negativeMarks: 0,
        correctLetters,
        givenLetters,
        given: givenLetters.join(","),
        correctAnswer: canonicalAnswer ?? "",
      };
    }

    const wrongMarks = rule.wrong ?? -1;
    return {
      result: "wrong",
      partial: false,
      marks: wrongMarks,
      maxMarks: rule.correct,
      negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
      correctLetters,
      givenLetters,
      given: givenLetters.join(","),
      correctAnswer: canonicalAnswer ?? "",
    };
  }

  // MCQ_SINGLE
  const isExact =
    givenLetters.length === correctLetters.length &&
    givenLetters.every((l) => correctLetters.includes(l));

  if (isExact) {
    return {
      result: "correct",
      partial: false,
      marks: rule.correct,
      maxMarks: rule.correct,
      negativeMarks: 0,
      correctLetters,
      givenLetters,
      given: givenLetters.join(","),
      correctAnswer: canonicalAnswer ?? "",
    };
  }

  const wrongMarks = rule.wrong || 0;
  return {
    result: "wrong",
    partial: false,
    marks: wrongMarks,
    maxMarks: rule.correct,
    negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
    correctLetters,
    givenLetters,
    given: givenLetters.join(","),
    correctAnswer: canonicalAnswer ?? "",
  };
}

export function scorePiExam(examId, questions = [], answers = {}) {
  const canonicalExam = normalizeExamId(examId) || "jee_main";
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
    const qKey = q.id || String(idx);
    const given =
      answers && typeof answers === "object"
        ? answers[qKey] ?? answers[idx] ?? answers[String(idx)] ?? ""
        : "";
    const outcome = scorePiQuestion(canonicalExam, q, given);

    score += outcome.marks;
    maxMarks += outcome.maxMarks;
    negativeMarksLost += outcome.negativeMarks;

    if (outcome.result === "correct") correct += 1;
    else if (outcome.result === "wrong") wrong += 1;
    else skipped += 1;

    const rawSubject = subjectDisplayName(q.subjectId || q.subject || "Physics") || "Physics";
    const subject = BLOCKED_SUBJECT_KEYS.has(rawSubject) ? "Physics" : rawSubject;
    if (!Object.hasOwn(subjectBreakdown, subject)) {
      subjectBreakdown[subject] = {
        total: 0,
        attempted: 0,
        correct: 0,
        wrong: 0,
        skipped: 0,
        marks: 0,
        maxMarks: 0,
        negativeMarks: 0,
      };
    }
    const sb = subjectBreakdown[subject];
    sb.total += 1;
    sb.marks += outcome.marks;
    sb.maxMarks += outcome.maxMarks;
    sb.negativeMarks += outcome.negativeMarks;
    if (outcome.result === "skipped") sb.skipped += 1;
    else {
      sb.attempted += 1;
      if (outcome.result === "correct") sb.correct += 1;
      else sb.wrong += 1;
    }

    perQuestion.push({
      index: idx,
      questionId: q.id || "",
      subject,
      chapterId: q.chapterId || "",
      conceptIds: Array.isArray(q.conceptIds) ? q.conceptIds : [],
      questionType: String(q.questionType || q.type || "MCQ_SINGLE").toUpperCase(),
      ...outcome,
    });
  });

  const attempted = correct + wrong;
  const accuracy = attempted > 0 ? Math.round((correct / attempted) * 100) : 0;
  const scorePct = maxMarks > 0 ? Number(Math.max(0, Math.min(100, (score / maxMarks) * 100)).toFixed(2)) : 0;

  for (const sb of Object.values(subjectBreakdown)) {
    sb.accuracy = sb.attempted > 0 ? Math.round((sb.correct / sb.attempted) * 100) : 0;
    sb.percentage = sb.maxMarks > 0 ? Number(((sb.marks / sb.maxMarks) * 100).toFixed(2)) : 0;
  }

  return {
    examId: canonicalExam,
    score,
    maxMarks,
    negativeMarksLost,
    correct,
    wrong,
    incorrect: wrong,
    skipped,
    attempted,
    totalQuestions: list.length,
    accuracy,
    scorePct,
    subjectBreakdown,
    perQuestion,
  };
}

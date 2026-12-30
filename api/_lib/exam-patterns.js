/**
 * Single authoritative backend exam blueprint, bank-key isolation, pool-key helper,
 * and server-side marking module for Paper AI.
 *
 * Completely separates:
 * - jee_main     (NTA post-2025 B.E./B.Tech Paper 1: 75 Qs = 20 MCQ_SINGLE + 5 NUMERICAL/subj, +4/-1/0)
 * - jee_advanced (Canonical IIT Paper 1/2: 54 Qs = 18/subj, MCQ_MULTIPLE partial +4/+3/+2/+1/0/-2,
 *                 MCQ_SINGLE +3/-1/0, NUMERICAL +4/0/0)
 * Passes through neet and mhtcet unchanged.
 *
 * Pure ES module (no DOM, no Firebase, no client imports) so it runs in both Vercel APIs & Node tests.
 */

export const JEE_MAIN_MARKS_SCHEME = "nta_main_v2";
export const JEE_ADVANCED_MARKS_SCHEME = "iit_adv_v1";

export const EXAM_BLUEPRINTS = {
  jee_main: {
    bankKey: "jee_main",
    exam: "jee",
    paper: "main",
    label: "JEE Main",
    marksScheme: JEE_MAIN_MARKS_SCHEME,
    fullQuestionCount: 75,
    fullMaxMarks: 300,
    durationMin: 180,
    allowedTypes: ["MCQ_SINGLE", "NUMERICAL"],
    marking: {
      MCQ_SINGLE: { correct: 4, wrong: -1, unattempted: 0 },
      NUMERICAL: { correct: 4, wrong: -1, unattempted: 0 },
    },
    numericTolerance: 0.01,
  },
  jee_advanced: {
    bankKey: "jee_advanced",
    exam: "jee",
    paper: "advanced",
    label: "JEE Advanced",
    marksScheme: JEE_ADVANCED_MARKS_SCHEME,
    fullQuestionCount: 54,
    fullMaxMarks: 180,
    durationMin: 180,
    paperParts: ["paper1", "paper2"],
    defaultPaperPart: "paper1",
    allowedTypes: ["MCQ_SINGLE", "MCQ_MULTIPLE", "NUMERICAL"],
    marking: {
      MCQ_SINGLE: { correct: 3, wrong: -1, unattempted: 0 },
      MCQ_MULTIPLE: { full: 4, partial: true, wrong: -2, unattempted: 0 },
      NUMERICAL: { correct: 4, wrong: 0, unattempted: 0 },
    },
    numericTolerance: 0.01,
  },
  neet: {
    bankKey: "neet",
    exam: "neet",
    paper: null,
    label: "NEET UG",
    marksScheme: "nta_neet_v1",
    allowedTypes: ["MCQ_SINGLE"],
  },
  mhtcet: {
    bankKey: "mhtcet",
    exam: "mhtcet",
    paper: null,
    label: "MHT-CET",
    marksScheme: "mahacet_v1",
    allowedTypes: ["MCQ_SINGLE"],
  },
};

/**
 * Resolve canonical bankKey strictly from server-side config fields.
 * Never collapses jee_main and jee_advanced together.
 */
export function resolveBankKey(config = {}) {
  const direct = String(config?.bankKey || "").trim().toLowerCase();
  if (direct === "jee_main" || direct === "jee_advanced" || direct === "neet" || direct === "mhtcet") {
    return direct;
  }
  const exam = String(config?.exam || "").trim().toLowerCase();
  if (exam === "neet") return "neet";
  if (exam === "mhtcet") return "mhtcet";
  if (exam === "jee") {
    const paper = String(config?.paper || "").trim().toLowerCase();
    return paper === "advanced" ? "jee_advanced" : "jee_main";
  }
  return "jee_main";
}

export function resolvePaperPart(config = {}) {
  const raw = String(config?.paperPart || "").trim().toLowerCase();
  if (raw === "paper2" || raw === "2") return "paper2";
  return "paper1";
}

export function getMarksScheme(bankKey) {
  return EXAM_BLUEPRINTS[bankKey]?.marksScheme || JEE_MAIN_MARKS_SCHEME;
}

/**
 * Deterministic normalized chapterKey scoped by bankKey:
 * e.g. "jee_main:12:physics:electrostatics" vs "jee_advanced:12:physics:electrostatics"
 */
export function buildScopedChapterKey(configOrBankKey, classStd, subject, topic) {
  const bankKey =
    typeof configOrBankKey === "string" &&
    ["jee_main", "jee_advanced", "neet", "mhtcet"].includes(configOrBankKey.toLowerCase())
      ? configOrBankKey.toLowerCase()
      : resolveBankKey(typeof configOrBankKey === "object" ? configOrBankKey : { exam: configOrBankKey });

  const norm = (v) =>
    String(v || "")
      .trim()
      .toLowerCase()
      .replace(/class\s*/i, "")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
  return `${bankKey}:${norm(classStd) || "both"}:${norm(subject)}:${norm(topic)}`;
}

/**
 * Deterministic Redis/cache pool key namespaced strictly by bankKey.
 * Produces "pool:jee_main:..." or "pool:jee_advanced:..." — never "pool:jee:...".
 */
export function buildPoolCacheKey(bankKey, classStd, subject, topic) {
  const bk = resolveBankKey(typeof bankKey === "string" ? { bankKey } : bankKey);
  const norm = (v) =>
    String(v || "")
      .trim()
      .toLowerCase()
      .replace(/class\s*/i, "")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
  return `pool:${bk}:${norm(classStd) || "both"}:${norm(subject)}:${norm(topic)}`;
}

/**
 * Build exact section question-type allocation for any question count preset.
 * - jee_main: 4:1 MCQ_SINGLE:NUMERICAL (full 75 -> 20+5 per subject = 60 MCQ_SINGLE + 15 NUMERICAL).
 * - jee_advanced: canonical Paper 1 / Paper 2 mix scaled proportionally:
 *   full 54 (18/subject) -> 6 MCQ_MULTIPLE + 6 MCQ_SINGLE + 6 NUMERICAL per subject (18+18+18).
 *   For smaller counts (e.g. 15, 30, 60), guarantees distinct Advanced mix including MCQ_MULTIPLE,
 *   MCQ_SINGLE, and NUMERICAL (when totalCount >= 3).
 */
export function getSectionPlan(bankKey, totalCount, subjectCounts = null, paperPart = "paper1") {
  const bk = resolveBankKey(typeof bankKey === "string" ? { bankKey } : bankKey);
  const n = Math.max(0, Math.floor(Number(totalCount) || 0));
  const resolvedPart = resolvePaperPart({ paperPart });

  if (bk === "jee_main") {
    // NTA post-2025 B.E./B.Tech: 4:1 ratio (20 MCQ_SINGLE + 5 NUMERICAL per 25 Qs)
    const numCount = n >= 5 ? Math.max(1, Math.round(n * 0.2)) : n >= 4 ? 1 : 0;
    const singleCount = Math.max(0, n - numCount);
    const sections = {
      MCQ_SINGLE: singleCount,
      NUMERICAL: numCount,
    };
    return {
      bankKey: "jee_main",
      paperPart: null,
      marksScheme: JEE_MAIN_MARKS_SCHEME,
      totalQuestions: n,
      maxMarks: n * 4,
      sections,
      subjectCounts: subjectCounts || null,
      supportsMultiple: false,
    };
  }

  if (bk === "jee_advanced") {
    // Canonical IIT Advanced Paper 1/2 balanced mix across MCQ_SINGLE, MCQ_MULTIPLE, NUMERICAL
    // Paper 1 emphasizes MCQ_SINGLE slightly; Paper 2 emphasizes NUMERICAL slightly on small remainders.
    let single = 0;
    let multiple = 0;
    let numerical = 0;

    if (n === 54) {
      single = 18;
      multiple = 18;
      numerical = 18;
    } else if (n >= 3) {
      const base = Math.floor(n / 3);
      let rem = n % 3;
      single = base;
      multiple = base;
      numerical = base;
      const order =
        resolvedPart === "paper2"
          ? ["numerical", "multiple", "single"]
          : ["multiple", "single", "numerical"];
      let idx = 0;
      while (rem > 0) {
        const key = order[idx % order.length];
        if (key === "single") single += 1;
        else if (key === "multiple") multiple += 1;
        else numerical += 1;
        rem -= 1;
        idx += 1;
      }
    } else if (n === 2) {
      multiple = 1;
      numerical = 1;
    } else if (n === 1) {
      multiple = 1;
    }

    const maxMarks = single * 3 + multiple * 4 + numerical * 4;
    return {
      bankKey: "jee_advanced",
      paperPart: resolvedPart,
      marksScheme: JEE_ADVANCED_MARKS_SCHEME,
      totalQuestions: n,
      maxMarks,
      sections: {
        MCQ_SINGLE: single,
        MCQ_MULTIPLE: multiple,
        NUMERICAL: numerical,
      },
      subjectCounts: subjectCounts || null,
      supportsMultiple: true,
    };
  }

  // NEET / MHT-CET pass-through (single-correct MCQs)
  return {
    bankKey: bk,
    paperPart: null,
    marksScheme: EXAM_BLUEPRINTS[bk]?.marksScheme || "default",
    totalQuestions: n,
    maxMarks: n * 4,
    sections: { MCQ_SINGLE: n },
    subjectCounts: subjectCounts || null,
    supportsMultiple: false,
  };
}

/**
 * Extract sorted unique A-D option letters, stripping "ANSWER:" prefix.
 */
export function parseOptionLetters(val) {
  if (val === null || val === undefined) return [];
  const raw = Array.isArray(val) ? val.join(",") : String(val);
  const cleaned = raw
    .toUpperCase()
    .replace(/^\s*ANSWER\s*:\s*/i, "")
    .replace(/\b(OPTION|OPTIONS|AND|OR|CHOICE|CHOICES)\b/g, " ");
  if (/^[1-4]$/.test(cleaned.trim())) {
    return [["A", "B", "C", "D"][Number(cleaned.trim()) - 1]];
  }
  const matches = cleaned.match(/\b[A-D]\b/g);
  return matches ? [...new Set(matches)].sort() : [];
}

/**
 * Parse finite decimal or scientific notation (matches answersMatch rules).
 */
export function parseNumericalAnswer(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : NaN;
  const raw = String(val ?? "")
    .replace(/^\s*ANSWER\s*:\s*/i, "")
    .replace(/,/g, "")
    .trim();
  if (!raw) return NaN;
  const sci = raw.match(/^(-?\d+(?:\.\d+)?)\s*(?:×|\*|x)\s*10\s*\^\s*\{?\s*([+-]?\d+)\s*\}?$/i);
  if (sci) {
    const out = parseFloat(sci[1]) * Math.pow(10, parseInt(sci[2], 10));
    return Number.isFinite(out) ? out : NaN;
  }
  if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(raw)) {
    const out = parseFloat(raw);
    return Number.isFinite(out) ? out : NaN;
  }
  return NaN;
}

/**
 * Authoritative single-question scorer for JEE Main and JEE Advanced.
 * Returns { status: "correct"|"partial"|"incorrect"|"unattempted", marks, maxMarks, negativeMarks, correctLetters, givenLetters }
 */
export function scoreQuestion(question, userAnswer, bankKey = "jee_main") {
  const bk = resolveBankKey(typeof bankKey === "string" ? { bankKey } : bankKey);
  const bp = EXAM_BLUEPRINTS[bk] || EXAM_BLUEPRINTS.jee_main;
  const type = String(question?.type || "MCQ_SINGLE").trim().toUpperCase();

  // Numerical value question
  if (type === "NUMERICAL") {
    const rule = bp.marking?.NUMERICAL || { correct: 4, wrong: 0, unattempted: 0 };
    const maxMarks = rule.correct;
    const rawGiven = userAnswer === null || userAnswer === undefined ? "" : String(userAnswer).trim();
    if (!rawGiven) {
      return { status: "unattempted", marks: 0, maxMarks, negativeMarks: 0, correctLetters: [], givenLetters: [] };
    }
    const givenNum = parseNumericalAnswer(rawGiven);
    const targetNum = parseNumericalAnswer(question?.correctAnswer);
    if (!Number.isFinite(givenNum)) {
      return { status: "unattempted", marks: 0, maxMarks, negativeMarks: 0, correctLetters: [], givenLetters: [] };
    }
    const tol = bk === "jee_advanced" ? 0.01 : Math.max(0.01, Math.abs(targetNum) * 0.01);
    if (Number.isFinite(targetNum) && Math.abs(givenNum - targetNum) <= tol) {
      return { status: "correct", marks: rule.correct, maxMarks, negativeMarks: 0, correctLetters: [], givenLetters: [] };
    }
    const wrongMarks = rule.wrong ?? 0;
    return {
      status: "incorrect",
      marks: wrongMarks,
      maxMarks,
      negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
      correctLetters: [],
      givenLetters: [],
    };
  }

  // Multiple-correct MCQ (JEE Advanced partial marking: +4 / +3 / +2 / +1 / 0 / -2)
  if (type === "MCQ_MULTIPLE") {
    const correctLetters = parseOptionLetters(question?.correctAnswer);
    const givenLetters = parseOptionLetters(userAnswer);
    const rule =
      bk === "jee_advanced"
        ? EXAM_BLUEPRINTS.jee_advanced.marking.MCQ_MULTIPLE
        : { full: 4, partial: false, wrong: -1, unattempted: 0 };
    const maxMarks = rule.full ?? 4;

    if (givenLetters.length === 0) {
      return { status: "unattempted", marks: 0, maxMarks, negativeMarks: 0, correctLetters, givenLetters };
    }

    const correctSet = new Set(correctLetters);
    const hasWrong = givenLetters.some((l) => !correctSet.has(l));
    if (hasWrong) {
      const wrongMarks = rule.wrong ?? -2;
      return {
        status: "incorrect",
        marks: wrongMarks,
        maxMarks,
        negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
        correctLetters,
        givenLetters,
      };
    }

    // All selected options are strictly correct
    if (givenLetters.length === correctLetters.length) {
      return { status: "correct", marks: maxMarks, maxMarks, negativeMarks: 0, correctLetters, givenLetters };
    }

    if (rule.partial) {
      let partialMarks = 0;
      if (correctLetters.length === 4 && givenLetters.length === 3) partialMarks = 3;
      else if (correctLetters.length >= 3 && givenLetters.length === 2) partialMarks = 2;
      else if (correctLetters.length >= 2 && givenLetters.length === 1) partialMarks = 1;
      if (partialMarks > 0) {
        return {
          status: "partial",
          marks: partialMarks,
          maxMarks,
          negativeMarks: 0,
          correctLetters,
          givenLetters,
        };
      }
    }

    const wrongMarks = rule.wrong ?? -2;
    return {
      status: "incorrect",
      marks: wrongMarks,
      maxMarks,
      negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
      correctLetters,
      givenLetters,
    };
  }

  // Single-correct MCQ (JEE Main: +4/-1/0; JEE Advanced: +3/-1/0)
  const rule = bp.marking?.MCQ_SINGLE || { correct: 4, wrong: -1, unattempted: 0 };
  const maxMarks = rule.correct;
  const correctLetters = parseOptionLetters(question?.correctAnswer);
  const givenLetters = parseOptionLetters(userAnswer);

  if (givenLetters.length === 0) {
    return { status: "unattempted", marks: 0, maxMarks, negativeMarks: 0, correctLetters, givenLetters };
  }

  const isExact =
    givenLetters.length === correctLetters.length &&
    givenLetters.every((l) => correctLetters.includes(l));

  if (isExact) {
    return { status: "correct", marks: rule.correct, maxMarks, negativeMarks: 0, correctLetters, givenLetters };
  }

  const wrongMarks = rule.wrong ?? -1;
  return {
    status: "incorrect",
    marks: wrongMarks,
    maxMarks,
    negativeMarks: wrongMarks < 0 ? Math.abs(wrongMarks) : 0,
    correctLetters,
    givenLetters,
  };
}

/**
 * Authoritative full-paper scorer returning both canonical fields and per-section/subject rollups.
 */
export function computePaperScore(questions = [], answersMap = {}, bankKey = "jee_main") {
  const bk = resolveBankKey(typeof bankKey === "string" ? { bankKey } : bankKey);
  const list = Array.isArray(questions) ? questions : [];

  let totalMarks = 0;
  let maxMarks = 0;
  let negativeMarksLost = 0;
  let correct = 0;
  let partial = 0;
  let incorrect = 0;
  let unattempted = 0;

  const perSection = {};
  const perSubject = {};
  const perQuestion = [];

  list.forEach((q, idx) => {
    const type = String(q?.type || "MCQ_SINGLE").trim().toUpperCase();
    const subject = String(q?.subject || "Physics").trim() || "Physics";
    const topic = String(q?.topic || "General").trim() || "General";
    const given = answersMap?.[idx] ?? answersMap?.[String(idx)] ?? "";

    const out = scoreQuestion(q, given, bk);
    totalMarks += out.marks;
    maxMarks += out.maxMarks;
    negativeMarksLost += out.negativeMarks;

    if (out.status === "correct") correct += 1;
    else if (out.status === "partial") partial += 1;
    else if (out.status === "incorrect") incorrect += 1;
    else unattempted += 1;

    if (!perSection[type]) {
      perSection[type] = { total: 0, correct: 0, partial: 0, incorrect: 0, unattempted: 0, marks: 0, maxMarks: 0 };
    }
    perSection[type].total += 1;
    perSection[type][out.status] += 1;
    perSection[type].marks += out.marks;
    perSection[type].maxMarks += out.maxMarks;

    if (!perSubject[subject]) {
      perSubject[subject] = {
        total: 0,
        attempted: 0,
        correct: 0,
        partial: 0,
        incorrect: 0,
        wrong: 0,
        skipped: 0,
        unattempted: 0,
        marks: 0,
        maxMarks: 0,
        negMarks: 0,
      };
    }
    const sb = perSubject[subject];
    sb.total += 1;
    sb.marks += out.marks;
    sb.maxMarks += out.maxMarks;
    sb.negMarks += out.negativeMarks;
    if (out.status === "unattempted") {
      sb.skipped += 1;
      sb.unattempted += 1;
    } else {
      sb.attempted += 1;
      sb[out.status] += 1;
      if (out.status === "incorrect") sb.wrong += 1;
    }

    perQuestion.push({
      index: idx,
      subject,
      topic,
      type,
      difficulty: String(q?.difficulty || "Moderate"),
      given: given != null ? String(given) : "",
      correctAnswer: q?.correctAnswer ?? "",
      // Preserve existing UI compatibility: "result" uses "correct"|"wrong"|"skipped"
      result: out.status === "incorrect" ? "wrong" : out.status === "unattempted" ? "skipped" : "correct",
      status: out.status,
      partial: out.status === "partial",
      marks: out.marks,
      maxMarks: out.maxMarks,
      negativeMarks: out.negativeMarks,
      correctLetters: out.correctLetters,
      givenLetters: out.givenLetters,
    });
  });

  const attempted = correct + partial + incorrect;
  const accuracy = attempted > 0 ? Math.round(((correct + partial) / attempted) * 100) : 0;
  const scorePct =
    maxMarks > 0 ? Number(Math.max(0, Math.min(100, (totalMarks / maxMarks) * 100)).toFixed(2)) : 0;

  return {
    bankKey: bk,
    marksScheme: getMarksScheme(bk),
    totalMarks,
    maxMarks,
    negativeMarksLost,
    correct,
    partial,
    incorrect,
    unattempted,
    attempted,
    totalQuestions: list.length,
    accuracy,
    scorePct,
    perSection,
    perSubject,
    perQuestion,
  };
}

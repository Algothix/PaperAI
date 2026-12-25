/**
 * Adapter turning v1 (`testHistory` + `topicAnalytics`) and/or v2 (`mistakes` + `attempts`)
 * Paper AI records into a single normalized ExportModel for Gemini Notebook & Markdown exports.
 */

import { scoreWeakTopics } from "../analytics.js";

const EXAM_LABELS = {
  jee: "JEE Main & Adv",
  jee_main: "JEE Main",
  jee_adv: "JEE Advanced",
  neet: "NEET UG",
  mhtcet: "MHT-CET",
};

const MISTAKE_TYPE_LABELS = {
  concept: "Concept error",
  calculation: "Calculation error",
  silly: "Silly mistake",
  unattempted: "Not attempted",
};

export function normalizeExamKey(raw) {
  const s = String(raw || "").toLowerCase().trim();
  if (!s) return "";
  if (s === "mht-cet" || s === "mhtcet" || s.includes("cet")) return "mhtcet";
  if (s.includes("neet")) return "neet";
  if (s.includes("jee")) return "jee";
  return s;
}

export function normalizeSubjectName(raw) {
  const s = String(raw || "").trim();
  const low = s.toLowerCase();
  if (low === "mathematics" || low === "math") return "Maths";
  if (low === "physics") return "Physics";
  if (low === "chemistry") return "Chemistry";
  if (low === "botany") return "Botany";
  if (low === "zoology") return "Zoology";
  if (low === "biology") return "Biology";
  return s || "General";
}

export function formatExamDisplayName(examKey, records = []) {
  if (examKey === "jee") {
    const papers = new Set(records.map((r) => String(r.paper || "").toLowerCase()).filter(Boolean));
    if (papers.size === 1) {
      if (papers.has("main")) return EXAM_LABELS.jee_main;
      if (papers.has("advanced")) return EXAM_LABELS.jee_adv;
    }
    return "JEE";
  }
  return EXAM_LABELS[examKey] || String(examKey || "Exam").toUpperCase();
}

export function formatNotebookDate(now = Date.now(), locale = "en-GB") {
  const d = new Date(now);
  return d.toLocaleDateString(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function slugifyChapter(str = "") {
  return String(str || "general")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64) || "general";
}

function normalizeQuestionType(rawType, options) {
  const t = String(rawType || "").toUpperCase();
  if (t.includes("NUMERICAL") || t === "INT" || t === "NUMERIC") return "Numerical";
  if (t.includes("MULTIPLE")) return "Multi-Correct MCQ";
  if (Array.isArray(options) && options.length === 0) return "Numerical";
  return "Single-Choice MCQ";
}

function resolveMistakeType(rawTag, givenAnswer) {
  const given = String(givenAnswer ?? "").trim();
  if (!given || given === "—" || /^skipped$/i.test(given)) {
    return { key: "unattempted", label: MISTAKE_TYPE_LABELS.unattempted };
  }
  const t = String(rawTag || "concept").toLowerCase();
  if (t === "calculation") return { key: "calculation", label: MISTAKE_TYPE_LABELS.calculation };
  if (t === "silly") return { key: "silly", label: MISTAKE_TYPE_LABELS.silly };
  return { key: "concept", label: MISTAKE_TYPE_LABELS.concept };
}

function buildTimeLookup({ testHistory = [], attempts = [] } = {}) {
  const byBankId = new Map();
  const byQuestionText = new Map();

  const register = (q) => {
    if (!q || typeof q !== "object") return;
    const sec = Number(q.timeSec);
    if (!Number.isFinite(sec) || sec <= 0) return;
    if (q.bankId) byBankId.set(String(q.bankId), sec);
    if (q.question) byQuestionText.set(String(q.question).trim().slice(0, 140).toLowerCase(), sec);
  };

  for (const att of Array.isArray(attempts) ? attempts : []) {
    for (const q of Array.isArray(att?.questions) ? att.questions : []) register(q);
  }
  for (const h of Array.isArray(testHistory) ? testHistory : []) {
    for (const q of Array.isArray(h?.questions) ? h.questions : []) register(q);
  }
  return { byBankId, byQuestionText };
}

function answersEqual(given, correct) {
  const a = String(given ?? "").trim().toUpperCase();
  const b = String(correct ?? "").trim().toUpperCase();
  if (!a || !b) return false;
  return a === b;
}

/**
 * Unify v2 `mistakes` + v1 `testHistory` into deduplicated wrong-question entries.
 */
export function collectUnifiedMistakes({ mistakes = [], testHistory = [], attempts = [] } = {}) {
  const timeLookup = buildTimeLookup({ testHistory, attempts });
  const seenKeys = new Set();
  const unified = [];

  const lookupTime = (item) => {
    if (Number.isFinite(Number(item.timeSec)) && Number(item.timeSec) > 0) {
      return Math.round(Number(item.timeSec));
    }
    if (item.bankId && timeLookup.byBankId.has(String(item.bankId))) {
      return Math.round(timeLookup.byBankId.get(String(item.bankId)));
    }
    const qKey = String(item.question || "").trim().slice(0, 140).toLowerCase();
    if (qKey && timeLookup.byQuestionText.has(qKey)) {
      return Math.round(timeLookup.byQuestionText.get(qKey));
    }
    return null;
  };

  // 1. Prefer v2 mistakes collection (has SRS boxes, tags, notes, AI rationale)
  for (const m of Array.isArray(mistakes) ? mistakes : []) {
    if (!m || !m.question) continue;
    const exam = normalizeExamKey(m.exam || "jee") || "jee";
    const dedupKey = m.bankId ? `id:${m.bankId}` : `txt:${exam}:${String(m.question).trim().slice(0, 140).toLowerCase()}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const options = Array.isArray(m.options) ? m.options : [];
    const mistakeType = resolveMistakeType(m.tag, m.lastGiven);

    unified.push({
      id: m.id || m.bankId || dedupKey,
      bankId: m.bankId || null,
      exam,
      paper: m.paper || null,
      subject: normalizeSubjectName(m.subject),
      chapter: String(m.topic || m.chapter || "General").trim() || "General",
      difficulty: String(m.difficulty || "Moderate").trim() || "Moderate",
      typeLabel: normalizeQuestionType(m.type, options),
      rawType: m.type || "MCQ_SINGLE",
      question: String(m.question || ""),
      options,
      givenAnswer: String(m.lastGiven ?? "").trim(),
      correctAnswer: String(m.correctAnswer ?? "").trim(),
      explanation: String(m.explanation || "").trim(),
      mistakeTagKey: mistakeType.key,
      mistakeTagLabel: mistakeType.label,
      rawTag: m.tag || "concept",
      whyMiss: String(m.note || m.aiRationale || "").trim(),
      timeSec: lookupTime(m),
      wrongCount: Math.max(1, Number(m.wrongCount) || 1),
      lastWrongAt: Number(m.lastWrongAt) || 0,
      nextReviewAt: Number(m.nextReviewAt) || 0,
      resolved: Boolean(m.resolved),
      box: Number(m.box) || 0,
    });
  }

  // 2. Fallback / supplement from v1 testHistory[].questions and v2 attempts[].questions snapshots
  const supplementSources = [
    ...(Array.isArray(testHistory) ? testHistory : []),
    ...(Array.isArray(attempts) ? attempts : []),
  ];
  for (const run of supplementSources) {
    const exam = normalizeExamKey(run?.exam || "jee") || "jee";
    const runTs = Number(run?.timestamp) || Date.parse(run?.date || "") || 0;
    const qs = Array.isArray(run?.questions) ? run.questions : [];
    for (const q of qs) {
      if (!q || !q.question) continue;
      const given = q.studentAnswer ?? q.given ?? "";
      const correct = q.correctAnswer ?? "";
      if (q.result === "correct" || (q.result !== "wrong" && answersEqual(given, correct))) {
        continue;
      }
      const dedupKey = q.bankId ? `id:${q.bankId}` : `txt:${exam}:${String(q.question).trim().slice(0, 140).toLowerCase()}`;
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);

      const options = Array.isArray(q.options) ? q.options : [];
      const mistakeType = resolveMistakeType("concept", given);
      unified.push({
        id: q.bankId || dedupKey,
        bankId: q.bankId || null,
        exam,
        paper: run.paper || null,
        subject: normalizeSubjectName(q.subject),
        chapter: String(q.topic || q.chapter || "General").trim() || "General",
        difficulty: String(q.difficulty || run.difficulty || "Moderate").trim() || "Moderate",
        typeLabel: normalizeQuestionType(q.type, options),
        rawType: q.type || "MCQ_SINGLE",
        question: String(q.question || ""),
        options,
        givenAnswer: String(given || "").trim(),
        correctAnswer: String(correct || "").trim(),
        explanation: String(q.explanation || "").trim(),
        mistakeTagKey: mistakeType.key,
        mistakeTagLabel: mistakeType.label,
        rawTag: mistakeType.key === "unattempted" ? "concept" : mistakeType.key,
        whyMiss: "",
        timeSec: lookupTime({ ...q, timeSec: q.timeSec }),
        wrongCount: 1,
        lastWrongAt: runTs,
        nextReviewAt: 0,
        resolved: false,
        box: 0,
      });
    }
  }

  return unified;
}

/**
 * Determine which exams have unresolved mistakes under the active non-exam filters.
 */
export function getAvailableExamsInMistakes(unified = [], { status = "unresolved" } = {}) {
  const counts = {};
  for (const m of unified) {
    if (status === "unresolved" && m.resolved) continue;
    if (status === "due" && m.resolved) continue;
    counts[m.exam] = (counts[m.exam] || 0) + 1;
  }
  return Object.entries(counts)
    .map(([exam, count]) => ({ exam, label: formatExamDisplayName(exam), count }))
    .sort((a, b) => b.count - a.count);
}

/**
 * Build the complete ExportModel consumed by markdown.js and exporter.js.
 */
export function buildExportModel({
  mistakes = [],
  testHistory = [],
  topicAnalytics = {},
  attempts = [],
  scopeMode = "filtered", // "filtered" | "weak5"
  filters = {},
  targetExam = null,
  now = Date.now(),
  locale = "en-GB",
  maxQuestions = 40,
} = {}) {
  const unified = collectUnifiedMistakes({ mistakes, testHistory, attempts });
  const filterExam = normalizeExamKey(targetExam || (filters.exam && filters.exam !== "all" ? filters.exam : ""));

  const unresolvedAll = unified.filter((m) => !m.resolved);
  const availableExams = getAvailableExamsInMistakes(unified, { status: "unresolved" });

  // Single-exam guard: when no exam selected and unresolved mistakes span >1 exam
  if (!filterExam && availableExams.length > 1) {
    return {
      needsExamChoice: true,
      availableExams,
      questions: [],
      subjects: [],
      weakChapters: [],
      subjectStats: [],
      mistakeTypeCounts: { concept: 0, calculation: 0, silly: 0, unattempted: 0 },
      title: "",
      exam: "",
      examLabel: "",
      scopeMode,
      scopeKey: "",
    };
  }

  const chosenExam = filterExam || availableExams[0]?.exam || "jee";
  const examPool = unified.filter((m) => m.exam === chosenExam);

  // Subject overall accuracy for chosen exam from topicAnalytics + testHistory fallback
  const subjMap = new Map();
  const ensureSubjStat = (subjName) => {
    const clean = normalizeSubjectName(subjName);
    if (!subjMap.has(clean)) {
      subjMap.set(clean, { subject: clean, attempted: 0, correct: 0, wrongCount: 0 });
    }
    return subjMap.get(clean);
  };

  for (const item of Object.values(topicAnalytics || {})) {
    if (!item || typeof item !== "object") continue;
    const itemExam = normalizeExamKey(item.exam || chosenExam);
    if (itemExam !== chosenExam) continue;
    const b = ensureSubjStat(item.subject);
    b.attempted += Number(item.attempted) || 0;
    b.correct += Number(item.correct) || 0;
  }

  if (subjMap.size === 0) {
    for (const h of Array.isArray(testHistory) ? testHistory : []) {
      if (normalizeExamKey(h?.exam) !== chosenExam) continue;
      for (const [subj, val] of Object.entries(h?.subjectBreakdown || {})) {
        const b = ensureSubjStat(subj);
        b.attempted += Number(val?.attempted) || 0;
        b.correct += Number(val?.correct) || 0;
      }
    }
  }

  for (const m of examPool) {
    if (!m.resolved) {
      ensureSubjStat(m.subject).wrongCount += 1;
    }
  }

  const subjectStats = [...subjMap.values()].map((s) => ({
    ...s,
    accuracy: s.attempted > 0 ? Math.round((s.correct / s.attempted) * 100) : null,
  }));

  // Rank weak chapters from topicAnalytics, enriched with mistake counts
  const wrongByChapter = new Map();
  for (const m of examPool) {
    if (m.resolved) continue;
    const key = `${m.subject}::${m.chapter.toLowerCase()}`;
    const prev = wrongByChapter.get(key) || { subject: m.subject, chapter: m.chapter, wrongCount: 0 };
    prev.wrongCount += 1;
    wrongByChapter.set(key, prev);
  }

  const analyticsWeak = scoreWeakTopics(topicAnalytics, {
    exam: chosenExam,
    minAttempted: 1,
    maxAccuracy: 100,
  });

  const chapterWeakMap = new Map();
  for (const w of analyticsWeak) {
    const key = `${normalizeSubjectName(w.subject)}::${w.topic.toLowerCase()}`;
    const extra = wrongByChapter.get(key);
    chapterWeakMap.set(key, {
      subject: normalizeSubjectName(w.subject),
      chapter: w.topic,
      accuracy: w.accuracy,
      attempted: w.attempted,
      wrongCount: extra ? Math.max(w.wrong, extra.wrongCount) : w.wrong,
      weaknessScore: w.weaknessScore,
    });
  }
  for (const [key, item] of wrongByChapter.entries()) {
    if (!chapterWeakMap.has(key)) {
      chapterWeakMap.set(key, {
        subject: item.subject,
        chapter: item.chapter,
        accuracy: null,
        attempted: 0,
        wrongCount: item.wrongCount,
        weaknessScore: Number((0.5 + Math.min(0.49, item.wrongCount * 0.08)).toFixed(3)),
      });
    }
  }

  const rankedChapters = [...chapterWeakMap.values()].sort(
    (a, b) => b.weaknessScore - a.weaknessScore || b.wrongCount - a.wrongCount || (a.accuracy ?? 100) - (b.accuracy ?? 100)
  );

  // Filter questions according to chosen scopeMode
  let selectedQuestions = [];
  if (scopeMode === "weak5") {
    const top5 = rankedChapters.slice(0, 5);
    const top5Keys = new Set(top5.map((c) => `${c.subject}::${c.chapter.toLowerCase()}`));
    const weaknessOrder = new Map(top5.map((c, idx) => [`${c.subject}::${c.chapter.toLowerCase()}`, idx]));

    let weakMatches = examPool.filter(
      (m) => !m.resolved && top5Keys.has(`${m.subject}::${m.chapter.toLowerCase()}`)
    );

    // If top 5 from topicAnalytics have zero saved mistake cards, fall back to chapters that DO have saved cards
    if (weakMatches.length === 0) {
      const chaptersWithMistakes = rankedChapters.filter((c) => c.wrongCount > 0).slice(0, 5);
      const fallbackKeys = new Set(chaptersWithMistakes.map((c) => `${c.subject}::${c.chapter.toLowerCase()}`));
      weakMatches = examPool.filter(
        (m) => !m.resolved && fallbackKeys.has(`${m.subject}::${m.chapter.toLowerCase()}`)
      );
    }

    selectedQuestions = weakMatches
      .slice()
      .sort((a, b) => {
        const wa = weaknessOrder.get(`${a.subject}::${a.chapter.toLowerCase()}`) ?? 99;
        const wb = weaknessOrder.get(`${b.subject}::${b.chapter.toLowerCase()}`) ?? 99;
        return wa - wb || b.lastWrongAt - a.lastWrongAt;
      })
      .slice(0, maxQuestions);
  } else {
    const subjFilter = filters.subject && filters.subject !== "all" ? normalizeSubjectName(filters.subject) : "";
    const tagFilter = filters.tag && filters.tag !== "all" ? filters.tag : "";
    const statusFilter = filters.status || "unresolved";

    selectedQuestions = examPool
      .filter((m) => {
        if (m.resolved) return false;
        if (statusFilter === "due" && m.nextReviewAt > now) return false;
        if (subjFilter && m.subject !== subjFilter) return false;
        if (tagFilter && m.rawTag !== tagFilter) return false;
        return true;
      })
      .slice()
      .sort((a, b) => b.lastWrongAt - a.lastWrongAt)
      .slice(0, maxQuestions);
  }

  // Mistake-type summary across exported questions
  const mistakeTypeCounts = { concept: 0, calculation: 0, silly: 0, unattempted: 0 };
  for (const q of selectedQuestions) {
    if (q.mistakeTagKey === "calculation") mistakeTypeCounts.calculation += 1;
    else if (q.mistakeTagKey === "silly") mistakeTypeCounts.silly += 1;
    else if (q.mistakeTagKey === "unattempted") mistakeTypeCounts.unattempted += 1;
    else mistakeTypeCounts.concept += 1;
  }

  // Group exported questions by Subject -> Chapters in order of weakness
  const chapterRankIdx = new Map(
    rankedChapters.map((c, idx) => [`${c.subject}::${c.chapter.toLowerCase()}`, idx])
  );
  const subjectGroupMap = new Map();

  for (const q of selectedQuestions) {
    if (!subjectGroupMap.has(q.subject)) {
      subjectGroupMap.set(q.subject, { subject: q.subject, chaptersMap: new Map(), questionCount: 0 });
    }
    const sg = subjectGroupMap.get(q.subject);
    sg.questionCount += 1;
    const cKey = q.chapter.toLowerCase();
    if (!sg.chaptersMap.has(cKey)) {
      const rankInfo = chapterWeakMap.get(`${q.subject}::${cKey}`) || {};
      sg.chaptersMap.set(cKey, {
        subject: q.subject,
        chapter: q.chapter,
        chapterSlug: slugifyChapter(q.chapter),
        summaryKey: `${chosenExam}_${slugifyChapter(q.subject)}_${slugifyChapter(q.chapter)}`,
        accuracy: rankInfo.accuracy ?? null,
        wrongCount: rankInfo.wrongCount || 0,
        weaknessRank: chapterRankIdx.get(`${q.subject}::${cKey}`) ?? 999,
        questions: [],
      });
    }
    sg.chaptersMap.get(cKey).questions.push(q);
  }

  const subjects = [...subjectGroupMap.values()]
    .map((sg) => {
      const chapters = [...sg.chaptersMap.values()].sort(
        (a, b) => a.weaknessRank - b.weaknessRank || b.questions.length - a.questions.length
      );
      return {
        subject: sg.subject,
        questionCount: sg.questionCount,
        minRank: chapters[0]?.weaknessRank ?? 999,
        chapters,
      };
    })
    .sort((a, b) => a.minRank - b.minRank || b.questionCount - a.questionCount);

  const examLabel = formatExamDisplayName(chosenExam, selectedQuestions.length ? selectedQuestions : examPool);
  const dateLabel = formatNotebookDate(now, locale);
  const title = `${examLabel} Weak Areas - ${dateLabel}`;

  const subjPart = scopeMode === "weak5" ? "weak5" : slugifyChapter(filters.subject || "all");
  const tagPart = scopeMode === "weak5" ? "all" : slugifyChapter(filters.tag || "all");
  const statusPart = scopeMode === "weak5" ? "weak" : slugifyChapter(filters.status || "unresolved");
  const scopeKey = `${chosenExam}_${scopeMode}_${subjPart}_${tagPart}_${statusPart}`;

  return {
    needsExamChoice: false,
    availableExams,
    exam: chosenExam,
    examLabel,
    dateLabel,
    title,
    scopeMode,
    scopeKey,
    totalExported: selectedQuestions.length,
    questions: selectedQuestions,
    subjects,
    weakChapters: rankedChapters.slice(0, 8),
    subjectStats,
    mistakeTypeCounts,
  };
}

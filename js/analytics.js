/**
 * Analytics aggregation utilities shared across Progress Overview/Topics and Adaptive Practice.
 * Pure functions run identically in browser modules and Node unit tests.
 */

export function formatTotalHours(totalSeconds) {
  const sec = Math.max(0, Number(totalSeconds) || 0);
  if (sec < 60) return sec > 0 ? `${Math.round(sec)}s` : "0h";
  const hours = sec / 3600;
  if (hours >= 1) return `${hours.toFixed(1)}h`;
  return `${Math.round(sec / 60)}m`;
}

/**
 * Compute aggregate Overview KPI metrics from users/{uid} document.
 */
export function computeOverviewStats(userData = {}) {
  const stats = userData?.stats || {};
  let testsCompleted = 0;
  let totalAttempted = 0;
  let totalCorrect = 0;
  let totalTimeSpentSec = 0;

  for (const exam of Object.values(stats)) {
    if (!exam || typeof exam !== "object") continue;
    testsCompleted += Number(exam.testsCompleted) || 0;
    totalAttempted += Number(exam.totalQuestionsAttempted) || 0;
    totalCorrect += Number(exam.totalCorrect) || 0;
    totalTimeSpentSec += Number(exam.totalTimeSpentSeconds) || 0;
  }

  const overallAccuracy =
    totalAttempted > 0 ? Math.round((totalCorrect / totalAttempted) * 100) : 0;

  return {
    testsCompleted,
    totalAttempted,
    totalCorrect,
    overallAccuracy,
    totalTimeSpentSec,
    totalHoursLabel: formatTotalHours(totalTimeSpentSec),
  };
}

function getWeekBucketKey(ts) {
  const d = new Date(ts);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc - yearStart) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/**
 * Build chronological accuracy trend points (last 6 weeks or last 6 tests when <= 2 weeks exist).
 */
export function buildWeeklyAccuracySeries(testHistory = []) {
  const list = Array.isArray(testHistory)
    ? testHistory
        .filter((h) => h && h.accuracy != null && !Number.isNaN(Number(h.accuracy)))
        .slice()
        .sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0))
    : [];

  if (list.length === 0) {
    return { points: [], currentAccuracy: 0, deltaPct: 0, mode: "empty" };
  }

  const weekMap = new Map();
  for (const h of list) {
    const ts = Number(h.timestamp) || Date.parse(h.date) || Date.now();
    const key = getWeekBucketKey(ts);
    if (!weekMap.has(key)) weekMap.set(key, { key, sum: 0, count: 0 });
    const b = weekMap.get(key);
    b.sum += Math.max(0, Math.min(100, Number(h.accuracy) || 0));
    b.count += 1;
  }

  let points;
  let mode;
  if (weekMap.size >= 3) {
    mode = "weekly";
    const entries = [...weekMap.values()].slice(-6);
    points = entries.map((b, i) => ({
      label: i === entries.length - 1 ? "NOW" : `W${i + 1}`,
      accuracy: Math.round(b.sum / b.count),
      count: b.count,
    }));
  } else {
    mode = "attempts";
    const recent = list.slice(-6);
    points = recent.map((h, i) => ({
      label: i === recent.length - 1 ? "NOW" : `T${i + 1}`,
      accuracy: Math.round(Math.max(0, Math.min(100, Number(h.accuracy) || 0))),
      count: 1,
    }));
  }

  const currentAccuracy = points[points.length - 1]?.accuracy || 0;
  const prevAccuracy = points.length >= 2 ? points[points.length - 2].accuracy : currentAccuracy;

  return {
    points,
    currentAccuracy,
    deltaPct: points.length >= 2 ? currentAccuracy - prevAccuracy : 0,
    mode,
  };
}

function normalizeSubjectLabel(raw) {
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

/**
 * Aggregate subject mastery & topic breakdown from topicAnalytics + testHistory fallback.
 */
export function buildSubjectMastery(topicAnalytics = {}, testHistory = []) {
  const subjMap = new Map();

  const ensureSubj = (subject) => {
    const clean = normalizeSubjectLabel(subject);
    if (!subjMap.has(clean)) {
      subjMap.set(clean, {
        subject: clean,
        attempted: 0,
        correct: 0,
        exams: new Set(),
        topics: [],
      });
    }
    return subjMap.get(clean);
  };

  for (const item of Object.values(topicAnalytics || {})) {
    if (!item || typeof item !== "object") continue;
    const attempted = Number(item.attempted) || 0;
    const correct = Number(item.correct) || 0;
    if (attempted <= 0 && !item.topic) continue;

    const bucket = ensureSubj(item.subject);
    bucket.attempted += attempted;
    bucket.correct += correct;
    if (item.exam) bucket.exams.add(String(item.exam).toLowerCase());

    const acc = attempted > 0 ? Math.round((correct / attempted) * 100) : 0;
    bucket.topics.push({
      topic: String(item.topic || "General").trim(),
      subject: bucket.subject,
      exam: String(item.exam || "jee").toLowerCase(),
      attempted,
      correct,
      accuracy: acc,
      needsWork: attempted > 0 && acc < 60,
    });
  }

  // Fallback to testHistory subjectBreakdown if a subject wasn't captured in topicAnalytics
  if (subjMap.size === 0 && Array.isArray(testHistory)) {
    for (const h of testHistory) {
      const bd = h?.subjectBreakdown || {};
      for (const [subj, val] of Object.entries(bd)) {
        const attempted = Number(val?.attempted) || 0;
        const correct = Number(val?.correct) || 0;
        if (attempted <= 0) continue;
        const bucket = ensureSubj(subj);
        bucket.attempted += attempted;
        bucket.correct += correct;
        if (h.exam) bucket.exams.add(String(h.exam).toLowerCase());
      }
    }
  }

  const order = ["Physics", "Chemistry", "Maths", "Biology", "Botany", "Zoology"];
  return [...subjMap.values()]
    .map((s) => {
      const accuracy = s.attempted > 0 ? Math.round((s.correct / s.attempted) * 100) : 0;
      const topicsSorted = s.topics.slice().sort((a, b) => a.accuracy - b.accuracy || b.attempted - a.attempted);
      const weakest = topicsSorted.find((t) => t.needsWork) || topicsSorted[0] || null;
      const strongest = topicsSorted.slice().sort((a, b) => b.accuracy - a.accuracy || b.attempted - a.attempted)[0] || null;
      return {
        subject: s.subject,
        attempted: s.attempted,
        correct: s.correct,
        accuracy,
        exams: [...s.exams],
        topics: topicsSorted,
        topicCount: topicsSorted.length,
        weakestTopic: weakest,
        strongestTopic: strongest && strongest !== weakest ? strongest : null,
      };
    })
    .sort((a, b) => {
      const ia = order.indexOf(a.subject);
      const ib = order.indexOf(b.subject);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
}

function normToken(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Flatten an exam syllabus tree (Class 11 + Class 12) into searchable chapter entries.
 */
export function flattenExamSyllabus(examSyllabus, { classKey = null, allowedSubjects = null } = {}) {
  if (!examSyllabus || typeof examSyllabus !== "object") return [];
  const classEntries = Object.entries(examSyllabus).filter(([cls]) => {
    if (!classKey || classKey === "both") return true;
    return String(cls).toLowerCase() === String(classKey).toLowerCase();
  });

  const out = [];
  for (const [cls, subjMap] of classEntries) {
    if (!subjMap || typeof subjMap !== "object") continue;
    for (const [subj, topics] of Object.entries(subjMap)) {
      const cleanSubj = normalizeSubjectLabel(subj);
      if (Array.isArray(allowedSubjects) && !allowedSubjects.includes(cleanSubj)) continue;
      if (!Array.isArray(topics)) continue;
      for (const topic of topics) {
        out.push({ classKey: cls, subject: cleanSubj, topic, norm: normToken(topic) });
      }
    }
  }
  return out;
}

function matchSyllabusEntry(flatSyllabus, subject, topicName) {
  if (!flatSyllabus.length || !topicName) return null;
  const targetSubj = normalizeSubjectLabel(subject);
  const targetNorm = normToken(topicName);
  const pool = flatSyllabus.filter((e) => e.subject === targetSubj);
  const searchPool = pool.length ? pool : flatSyllabus;

  const exact = searchPool.find((e) => e.norm === targetNorm);
  if (exact) return exact;

  const sub = searchPool.find(
    (e) => e.norm.includes(targetNorm) || targetNorm.includes(e.norm)
  );
  if (sub) return sub;

  const targetWords = new Set(targetNorm.split(" ").filter((w) => w.length >= 4));
  let best = null;
  let bestOverlap = 0;
  for (const e of searchPool) {
    const words = e.norm.split(" ");
    let overlap = 0;
    for (const w of words) if (targetWords.has(w)) overlap += 1;
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = e;
    }
  }
  return bestOverlap > 0 ? best : null;
}

/**
 * Rank weak topics using accuracy deficit, error volume, and optional pacing penalty.
 */
export function scoreWeakTopics(
  topicAnalytics = {},
  { exam = null, syllabus = null, allowedSubjects = null, minAttempted = 1, maxAccuracy = 100 } = {}
) {
  const flatSyllabus = syllabus ? flattenExamSyllabus(syllabus, { allowedSubjects }) : [];
  const targetExam = exam ? String(exam).toLowerCase() : null;
  const scored = [];

  for (const item of Object.values(topicAnalytics || {})) {
    if (!item || typeof item !== "object") continue;
    const itemExam = String(item.exam || "").toLowerCase();
    if (targetExam && itemExam && itemExam !== targetExam) continue;

    const subject = normalizeSubjectLabel(item.subject);
    if (Array.isArray(allowedSubjects) && !allowedSubjects.includes(subject)) continue;

    const attempted = Number(item.attempted) || 0;
    const correct = Number(item.correct) || 0;
    if (attempted < minAttempted) continue;

    const accuracy = Math.round((correct / Math.max(1, attempted)) * 100);
    if (accuracy > maxAccuracy) continue;

    const wrong = Math.max(0, attempted - correct);
    const deficit = Math.max(0, 1 - accuracy / 100);
    const errorConfidence = Math.min(1, (wrong + 0.5) / 5);
    const weaknessScore = Number((deficit * 0.72 + errorConfidence * 0.28).toFixed(3));
    const matched = matchSyllabusEntry(flatSyllabus, subject, item.topic);

    scored.push({
      subject: matched?.subject || subject,
      topic: String(item.topic || "").trim(),
      syllabusTopic: matched?.topic || null,
      classKey: matched?.classKey || null,
      exam: itemExam || targetExam || "jee",
      attempted,
      correct,
      wrong,
      accuracy,
      weaknessScore,
      needsWork: accuracy < 65,
    });
  }

  return scored.sort((a, b) => b.weaknessScore - a.weaknessScore || a.accuracy - b.accuracy || b.wrong - a.wrong);
}

/**
 * Build a 70% weak-topic / 30% adjacent-reinforcement distribution matching the exam syllabus.
 */
export function buildAdaptiveDistribution({
  topicAnalytics = {},
  exam = "jee",
  syllabus = null,
  numQuestions = 20,
  classKey = null,
  allowedSubjects = null,
  weakRatio = 0.7,
  preferredTopic = null,
} = {}) {
  const totalQuestions = Math.max(1, Number(numQuestions) || 20);
  const flatAll = flattenExamSyllabus(syllabus, { allowedSubjects });
  const flatPreferredClass = classKey && classKey !== "both"
    ? flattenExamSyllabus(syllabus, { classKey, allowedSubjects })
    : flatAll;

  let ranked = scoreWeakTopics(topicAnalytics, {
    exam,
    syllabus,
    allowedSubjects,
    minAttempted: 1,
    maxAccuracy: 85,
  }).filter((w) => w.syllabusTopic && w.weaknessScore > 0.08);

  if (preferredTopic) {
    const matchedPref = matchSyllabusEntry(flatAll, "", preferredTopic);
    if (matchedPref && !ranked.some((r) => r.syllabusTopic === matchedPref.topic)) {
      ranked.unshift({
        subject: matchedPref.subject,
        topic: matchedPref.topic,
        syllabusTopic: matchedPref.topic,
        classKey: matchedPref.classKey,
        exam,
        attempted: 1,
        correct: 0,
        wrong: 1,
        accuracy: 0,
        weaknessScore: 1,
        needsWork: true,
      });
    }
  }

  // Unique weak syllabus chapters (up to 6)
  const weakPool = [];
  const seenKey = new Set();
  for (const r of ranked) {
    const key = `${r.subject}::${r.syllabusTopic}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    weakPool.push({
      subject: r.subject,
      topic: r.syllabusTopic,
      classKey: r.classKey,
      accuracy: r.accuracy,
      weaknessScore: r.weaknessScore,
    });
    if (weakPool.length >= 6) break;
  }

  // Reinforcement pool: untouched/adjacent topics from same subjects or general syllabus
  const reinforceCandidates = [];
  const weakSubjs = new Set(weakPool.map((w) => w.subject));
  const poolBase = flatPreferredClass.length ? flatPreferredClass : flatAll;
  for (const e of poolBase) {
    const key = `${e.subject}::${e.topic}`;
    if (seenKey.has(key)) continue;
    if (weakSubjs.size === 0 || weakSubjs.has(e.subject)) {
      reinforceCandidates.push(e);
    }
  }
  const reinforcePool = (reinforceCandidates.length ? reinforceCandidates : poolBase).slice(0, 6);

  const hasHistory = weakPool.length > 0;
  const weakCount = hasHistory ? Math.max(1, Math.round(totalQuestions * weakRatio)) : 0;
  const reinforceCount = totalQuestions - weakCount;

  const targets = [];
  if (hasHistory) {
    const weightSum = weakPool.reduce((s, w) => s + w.weaknessScore, 0) || weakPool.length;
    let assigned = 0;
    weakPool.forEach((w, idx) => {
      const share = idx === weakPool.length - 1
        ? weakCount - assigned
        : Math.max(1, Math.round((w.weaknessScore / weightSum) * weakCount));
      const clipped = Math.max(0, Math.min(weakCount - assigned, share));
      if (clipped > 0) {
        targets.push({ subject: w.subject, topic: w.topic, count: clipped, bucket: "weak", accuracy: w.accuracy, classKey: w.classKey });
        assigned += clipped;
      }
    });
    while (assigned < weakCount && targets.length > 0) {
      targets[0].count += 1;
      assigned += 1;
    }
  }

  if (reinforceCount > 0 && reinforcePool.length > 0) {
    const picked = reinforcePool.slice(0, Math.min(4, reinforcePool.length));
    const base = Math.floor(reinforceCount / picked.length);
    let rem = reinforceCount % picked.length;
    picked.forEach((e) => {
      const c = base + (rem > 0 ? 1 : 0);
      if (rem > 0) rem -= 1;
      if (c > 0) {
        targets.push({ subject: e.subject, topic: e.topic, count: c, bucket: "reinforce", classKey: e.classKey });
      }
    });
  }

  const subjects = {};
  const classesSet = new Set();
  for (const t of targets) {
    if (!subjects[t.subject]) subjects[t.subject] = [];
    if (!subjects[t.subject].includes(t.topic)) subjects[t.subject].push(t.topic);
    if (t.classKey) classesSet.add(t.classKey);
  }

  return {
    mode: "weak",
    hasHistory,
    totalQuestions,
    weakCount,
    reinforceCount,
    weakSharePct: Math.round((weakCount / totalQuestions) * 100),
    weakTopicsPicked: weakPool,
    subjects,
    targets,
    classesNeeded: [...classesSet],
  };
}

/**
 * Reconcile users/{uid} aggregate analytics with users/{uid}/attempts subcollection docs so
 * stats, topicAnalytics (weak topics), and testHistory stay complete even if one write lagged.
 */
export function reconcileUserAnalytics(userData = {}, attemptDocs = []) {
  const rawStats = userData?.stats && typeof userData.stats === "object" ? userData.stats : {};
  const rawTopics =
    userData?.topicAnalytics && typeof userData.topicAnalytics === "object" ? userData.topicAnalytics : {};
  const rawHistory = Array.isArray(userData?.testHistory) ? userData.testHistory : [];
  const attemptsList = Array.isArray(attemptDocs) ? attemptDocs : [];

  const historyById = new Map();
  const addEntry = (entry) => {
    if (!entry || typeof entry !== "object") return;
    const id = String(entry.attemptId || entry.id || "").trim();
    const ts = Number(entry.timestamp) || Date.parse(entry.date) || 0;
    const key = id || `ts_${ts}_${entry.exam || "jee"}`;
    const normalized = {
      ...entry,
      id: entry.id || id || key,
      attemptId: entry.attemptId || id || key,
      timestamp: ts,
      exam: String(entry.exam || "jee").toLowerCase(),
      timeSpentSeconds:
        Number(entry.timeSpentSeconds ?? entry.durationSec) || 0,
    };
    if (!historyById.has(key)) {
      historyById.set(key, normalized);
    } else {
      const prev = historyById.get(key);
      historyById.set(key, {
        ...normalized,
        ...prev,
        questions:
          Array.isArray(prev.questions) && prev.questions.length > 0
            ? prev.questions
            : normalized.questions,
        subjectBreakdown:
          prev.subjectBreakdown && Object.keys(prev.subjectBreakdown).length > 0
            ? prev.subjectBreakdown
            : normalized.subjectBreakdown,
      });
    }
  };

  rawHistory.forEach(addEntry);
  attemptsList.forEach(addEntry);

  const testHistory = [...historyById.values()].sort(
    (a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0)
  );

  // Use rawStats if it already tracks all merged attempts; otherwise rebuild from testHistory
  let rawTestsCount = 0;
  for (const val of Object.values(rawStats)) {
    if (val && typeof val === "object") rawTestsCount += Number(val.testsCompleted) || 0;
  }

  let stats = rawStats;
  if (rawTestsCount === 0 && testHistory.length > 0) {
    const rebuilt = {};
    for (const h of testHistory) {
      const ex = String(h.exam || "jee").toLowerCase();
      if (!rebuilt[ex]) {
        rebuilt[ex] = {
          testsCompleted: 0,
          totalQuestionsAttempted: 0,
          totalCorrect: 0,
          totalTimeSpentSeconds: 0,
          totalQuestions: 0,
        };
      }
      rebuilt[ex].testsCompleted += 1;
      rebuilt[ex].totalQuestionsAttempted += Number(h.attempted) || 0;
      rebuilt[ex].totalCorrect += Number(h.correct) || 0;
      rebuilt[ex].totalTimeSpentSeconds += Number(h.timeSpentSeconds ?? h.durationSec) || 0;
      rebuilt[ex].totalQuestions += Number(h.totalQuestions) || (Array.isArray(h.questions) ? h.questions.length : 0);
    }
    stats = rebuilt;
  }

  let topicAnalytics = rawTopics;
  if (Object.keys(rawTopics).length === 0 && testHistory.length > 0) {
    const rebuiltTopics = {};
    for (const h of testHistory) {
      const ex = String(h.exam || "jee").toLowerCase();
      const qs = Array.isArray(h.questions) ? h.questions : [];
      for (const q of qs) {
        if (!q || typeof q !== "object") continue;
        const subj = normalizeSubjectLabel(q.subject || "General");
        const topic = String(q.topic || "General").trim() || "General";
        const key = `${subj}_${topic}`.replace(/[^a-zA-Z0-9_]/g, "_");
        if (!rebuiltTopics[key]) {
          rebuiltTopics[key] = { subject: subj, topic, attempted: 0, correct: 0, exam: ex };
        }
        const res = String(q.result || "").toLowerCase();
        const isAttempted =
          res === "correct" ||
          res === "wrong" ||
          (res === "" && q.studentAnswer != null && String(q.studentAnswer).trim() !== "");
        if (isAttempted) {
          rebuiltTopics[key].attempted += 1;
          const isCorrect =
            res === "correct" ||
            (res === "" &&
              q.correctAnswer != null &&
              String(q.studentAnswer).trim().toUpperCase() === String(q.correctAnswer).trim().toUpperCase());
          if (isCorrect) rebuiltTopics[key].correct += 1;
        }
      }
    }
    topicAnalytics = rebuiltTopics;
  }

  return { stats, topicAnalytics, testHistory };
}

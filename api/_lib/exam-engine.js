/**
 * Server-Side Strict / Simulator Exam Engine Helpers:
 * - Deterministic per-student question & MCQ option shuffling (with cross-reference safety check)
 * - Recursive secret-field stripping (`stripSecretsFromValue`)
 * - Integrity heuristics (`evaluateIntegrityFlags` -> neutral "verification_pending" holds)
 * - Privacy-safe watermark builder ("First L." + short session code)
 * - Incremental Syllabus Coverage updater (`users/{uid}/profile/coverage`)
 */
import crypto from "node:crypto";
import { getCorrectLetters, normalizeSubjectName } from "../../js/scoring.js";
import {
  WATERMARK_CODE_LEN,
  FAST_QUESTION_THRESHOLD_MS,
  INTEGRITY_FAST_RATIO_HOLD,
  INTEGRITY_FAST_SCORE_PCT_HOLD,
  HEARTBEAT_MIN_EXPECTED_INTERVAL_MS,
  VIOLATION_MAX_STRIKES,
  COVERAGE_LEVELS,
  COVERAGE_THRESHOLDS,
} from "../../js/config.js";

const SECRET_KEY_RE =
  /^(?:correct_?answer|original_?correct_?answer|answer|solution|explanation|rationale|hint|answer_?key|solved_?answer|option_?order|shuffle_?map|seed)$/i;

const CROSS_REF_OPTION_RE =
  /(?:both\s*(?:\(?[a-d]\)?|\b[a-d]\b)\s*(?:&|and)\s*(?:\(?[a-d]\)?|\b[a-d]\b)|all\s+of\s+(?:the\s+)?(?:above|these)|none\s+of\s+(?:the\s+)?(?:above|these)|neither\s*(?:\(?[a-d]\)?|\b[a-d]\b)|only\s*(?:\(?[a-d]\)?|\b[a-d]\b)\s*(?:&|and)\s*(?:\(?[a-d]\)?|\b[a-d]\b)|options?\s*\(?[a-d]\)?\s*(?:&|and|,)\s*\(?[a-d]\)?|(?:\(?[a-d]\)?)\s*(?:&|and)\s*(?:\(?[a-d]\)?)\s+both)/i;

const OPTION_LETTERS = ["A", "B", "C", "D", "E"];

const CANONICAL_SECTION_ORDER = {
  jee: ["Physics", "Chemistry", "Maths"],
  neet: ["Physics", "Chemistry", "Botany", "Zoology"],
  mhtcet: ["Physics", "Chemistry", "Maths", "Biology"],
};

/**
 * Recursively strip any answer, explanation, or shuffle-seed keys from an object or array.
 */
export function stripSecretsFromValue(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripSecretsFromValue(item));
  }
  if (typeof value === "object") {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) continue;
      clean[k] = stripSecretsFromValue(v);
    }
    return clean;
  }
  return value;
}

/**
 * Seeded deterministic PRNG (SHA-256 -> Mulberry32) for reproducible per-student paper ordering.
 */
export function createSeededRng(seedStr) {
  const hash = crypto.createHash("sha256").update(String(seedStr || "paper-ai")).digest();
  let state = hash.readUInt32BE(0) || 1;
  return function nextRand() {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Returns true if any MCQ option cross-references letter labels (A/B/C/D) or relative positions.
 */
export function hasCrossReferencingOption(options = []) {
  if (!Array.isArray(options)) return false;
  return options.some((opt) => CROSS_REF_OPTION_RE.test(String(opt || "")));
}

function fisherYatesShuffle(arr, rng) {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Shuffle question order within each subject section AND MCQ options where safe.
 * Produces separate publicQuestions (answer-free) and keyEntries (server-only).
 */
export function shufflePaperForStudent({
  questions = [],
  seedStr = "",
  examKey = "jee",
  sectionOrder = null,
} = {}) {
  const rng = createSeededRng(seedStr);
  const bySubject = new Map();

  for (const rawQ of Array.isArray(questions) ? questions : []) {
    if (!rawQ) continue;
    const subject = normalizeSubjectName(rawQ.subject || "Physics");
    if (!bySubject.has(subject)) bySubject.set(subject, []);
    bySubject.get(subject).push({ ...rawQ, subject });
  }

  const preferredOrder = Array.isArray(sectionOrder) && sectionOrder.length > 0
    ? sectionOrder.map((s) => normalizeSubjectName(s))
    : CANONICAL_SECTION_ORDER[String(examKey || "").toLowerCase()] || [];

  const orderedSubjects = [];
  for (const s of preferredOrder) {
    if (bySubject.has(s) && !orderedSubjects.includes(s)) orderedSubjects.push(s);
  }
  for (const s of bySubject.keys()) {
    if (!orderedSubjects.includes(s)) orderedSubjects.push(s);
  }

  const publicQuestions = [];
  const keyEntries = [];
  let flatIndex = 0;

  for (const subject of orderedSubjects) {
    const shuffledSectionQs = fisherYatesShuffle(bySubject.get(subject) || [], rng);
    for (const q of shuffledSectionQs) {
      const qType = q.type || "MCQ_SINGLE";
      const origOptions = Array.isArray(q.options) ? [...q.options] : [];
      const canShuffleOptions =
        (qType === "MCQ_SINGLE" || qType === "MCQ_MULTIPLE") &&
        origOptions.length >= 2 &&
        origOptions.length <= 5 &&
        !hasCrossReferencingOption(origOptions);

      let optionOrder = null;
      let finalOptions = origOptions;
      let finalCorrectAnswer = q.correctAnswer ?? "";

      if (canShuffleOptions) {
        const origIndices = origOptions.map((_, idx) => idx);
        optionOrder = fisherYatesShuffle(origIndices, rng);
        finalOptions = optionOrder.map((origIdx) => origOptions[origIdx]);

        const origCorrectLetters = getCorrectLetters(q);
        if (origCorrectLetters.length > 0) {
          const origCorrectIdxSet = new Set(
            origCorrectLetters
              .map((l) => OPTION_LETTERS.indexOf(String(l).toUpperCase()))
              .filter((idx) => idx >= 0 && idx < origOptions.length)
          );
          const mappedLetters = [];
          optionOrder.forEach((origIdx, newIdx) => {
            if (origCorrectIdxSet.has(origIdx)) {
              mappedLetters.push(OPTION_LETTERS[newIdx]);
            }
          });
          if (mappedLetters.length > 0) {
            finalCorrectAnswer =
              qType === "MCQ_MULTIPLE" ? mappedLetters.sort().join(",") : mappedLetters[0];
          }
        }
      }

      const publicQ = stripSecretsFromValue({
        index: flatIndex,
        bankId: q.bankId || null,
        subject,
        topic: q.topic || "",
        type: qType,
        difficulty: q.difficulty || "Moderate",
        question: q.question || "",
        options: finalOptions,
        verified: Boolean(q.verified),
        fromBank: Boolean(q.fromBank),
      });

      const keyEntry = {
        index: flatIndex,
        bankId: q.bankId || null,
        subject,
        topic: q.topic || "",
        type: qType,
        difficulty: q.difficulty || "Moderate",
        correctAnswer: finalCorrectAnswer,
        originalCorrectAnswer: q.correctAnswer ?? "",
        explanation: q.explanation || "",
        optionOrder,
        optionsShuffled: Boolean(canShuffleOptions),
      };

      publicQuestions.push(publicQ);
      keyEntries.push(keyEntry);
      flatIndex += 1;
    }
  }

  return { publicQuestions, keyEntries, sectionOrder: orderedSubjects };
}

/**
 * Privacy-safe diagonal watermark: "First L." + uppercase short session code.
 * Never exposes email or UID.
 */
export function buildWatermarkMeta(displayName = "", email = "", sessionId = "") {
  const cleanName = String(displayName || "").trim();
  const fallbackName = String(email || "").split("@")[0].replace(/[._-]+/g, " ").trim();
  const parts = (cleanName || fallbackName || "Student").split(/\s+/).filter(Boolean);
  let label = "Student";
  if (parts.length === 1) {
    label = parts[0].slice(0, 18);
  } else if (parts.length > 1) {
    label = `${parts[0].slice(0, 16)} ${parts[parts.length - 1][0].toUpperCase()}.`;
  }
  const code = String(sessionId || "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, WATERMARK_CODE_LEN)
    .toUpperCase() || "EXAM";
  return { label, code };
}

export function sanitizeAnswersMap(rawAnswers, maxQuestions = 200) {
  const out = {};
  if (!rawAnswers || typeof rawAnswers !== "object") return out;
  for (const [k, v] of Object.entries(rawAnswers)) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || idx >= maxQuestions) continue;
    if (v === null || v === undefined || v === "") continue;
    out[String(idx)] = String(v).slice(0, 64);
  }
  return out;
}

export function sanitizeMarkedMap(rawMarked, maxQuestions = 200) {
  const out = {};
  if (!rawMarked || typeof rawMarked !== "object") return out;
  for (const [k, v] of Object.entries(rawMarked)) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || idx >= maxQuestions) continue;
    if (v) out[String(idx)] = true;
  }
  return out;
}

export function mergePerQuestionTimeSec(prevMap = {}, incomingMap = {}, maxQuestions = 200) {
  const out = {};
  for (const [k, v] of Object.entries(prevMap || {})) {
    const idx = Number(k);
    if (Number.isInteger(idx) && idx >= 0 && idx < maxQuestions) {
      out[String(idx)] = Math.max(0, Math.min(7200, Math.round(Number(v) || 0)));
    }
  }
  for (const [k, v] of Object.entries(incomingMap || {})) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || idx >= maxQuestions) continue;
    const prevVal = out[String(idx)] || 0;
    const nextVal = Math.max(0, Math.min(7200, Math.round(Number(v) || 0)));
    out[String(idx)] = Math.max(prevVal, nextVal);
  }
  return out;
}

export function mergeViolations(prev = {}, delta = {}, nowMs = Date.now()) {
  const base = {
    total: Math.max(0, Number(prev?.total) || 0),
    tabSwitch: Math.max(0, Number(prev?.tabSwitch) || 0),
    fullscreenExit: Math.max(0, Number(prev?.fullscreenExit) || 0),
    blur: Math.max(0, Number(prev?.blur) || 0),
    pasteAttempt: Math.max(0, Number(prev?.pasteAttempt) || 0),
    shortcut: Math.max(0, Number(prev?.shortcut) || 0),
    history: Array.isArray(prev?.history) ? [...prev.history] : [],
  };

  if (!delta || typeof delta !== "object") return base;

  const events = Array.isArray(delta.events) ? delta.events.slice(0, 20) : [];
  for (const ev of events) {
    const type = String(ev?.type || "").trim();
    if (!["tabSwitch", "fullscreenExit", "blur", "pasteAttempt", "shortcut"].includes(type)) continue;
    base[type] += 1;
    base.total += 1;
    base.history.push({
      type,
      at: Math.max(0, Number(ev?.at) || nowMs),
    });
  }

  // Also support numeric increment keys if sent compactly
  if (events.length === 0) {
    for (const k of ["tabSwitch", "fullscreenExit", "blur", "pasteAttempt", "shortcut"]) {
      const inc = Math.max(0, Math.min(10, Math.round(Number(delta[k]) || 0)));
      if (inc > 0) {
        base[k] += inc;
        base.total += inc;
        base.history.push({ type: k, count: inc, at: nowMs });
      }
    }
  }

  if (base.history.length > 30) {
    base.history = base.history.slice(-30);
  }
  return base;
}

/**
 * Evaluate server-side integrity flags & whether league XP/percentile should be held for review.
 * Never exposes accusations publicly; held attempts surface neutrally as "verification_pending".
 */
export function evaluateIntegrityFlags({
  scoreResult = {},
  perQuestionTimeSec = {},
  violations = {},
  elapsedMs = 0,
  heartbeatCount = 1,
} = {}) {
  const perQuestion = Array.isArray(scoreResult?.perQuestion) ? scoreResult.perQuestion : [];
  const attemptedItems = perQuestion.filter((pq) => pq && pq.result !== "skipped");
  const attemptedCount = attemptedItems.length;
  const fastThresholdSec = FAST_QUESTION_THRESHOLD_MS / 1000;

  let fastCount = 0;
  for (const pq of attemptedItems) {
    const sec = Number(perQuestionTimeSec?.[String(pq.index)]);
    if (Number.isFinite(sec) && sec > 0 && sec < fastThresholdSec) {
      fastCount += 1;
    }
  }
  // If no per-question timing recorded, check average pace across attempted questions
  if (fastCount === 0 && attemptedCount >= 4 && elapsedMs > 0) {
    const avgSec = elapsedMs / 1000 / attemptedCount;
    if (avgSec < fastThresholdSec) {
      fastCount = attemptedCount;
    }
  }

  const fastRatio = attemptedCount > 0 ? fastCount / attemptedCount : 0;
  const scorePct = Number(scoreResult?.accuracy) || 0;
  const flags = [];

  if (
    attemptedCount >= 4 &&
    fastRatio >= INTEGRITY_FAST_RATIO_HOLD &&
    scorePct >= INTEGRITY_FAST_SCORE_PCT_HOLD
  ) {
    flags.push("unreasonably_fast");
  }

  const totalViolations = Number(violations?.total) || 0;
  if (totalViolations >= VIOLATION_MAX_STRIKES) {
    flags.push("too_many_violations");
  }

  if ((Number(violations?.pasteAttempt) || 0) > 0 || (Number(violations?.shortcut) || 0) > 0) {
    flags.push("restricted_shortcut");
  }

  if (elapsedMs > HEARTBEAT_MIN_EXPECTED_INTERVAL_MS) {
    const expectedBeats = Math.max(1, Math.floor(elapsedMs / HEARTBEAT_MIN_EXPECTED_INTERVAL_MS));
    if (Number(heartbeatCount || 0) < expectedBeats) {
      flags.push("heartbeat_gap");
    }
  }

  const holdLeagueXp =
    flags.includes("unreasonably_fast") ||
    (flags.includes("too_many_violations") && scorePct >= 75);

  const integrityStatus = holdLeagueXp
    ? "verification_pending"
    : flags.length > 0
    ? "flagged"
    : "clean";

  return {
    flags,
    holdLeagueXp,
    integrityStatus,
    metrics: {
      attemptedCount,
      fastCount,
      fastRatio: Number(fastRatio.toFixed(2)),
      totalViolations,
      heartbeatCount: Number(heartbeatCount) || 0,
      elapsedSec: Math.round(Math.max(0, elapsedMs) / 1000),
    },
  };
}

/**
 * Compute coverage tier (0..3) and update users/{uid}/profile/coverage map incrementally.
 */
export function computeCoverageLevel(attempted = 0, accuracyPct = 0) {
  const att = Number(attempted) || 0;
  const acc = Number(accuracyPct) || 0;
  if (att <= 0) return COVERAGE_LEVELS.NOT_STARTED;
  if (
    att >= COVERAGE_THRESHOLDS.masteredMinAttempted &&
    acc >= COVERAGE_THRESHOLDS.masteredMinAccuracyPct
  ) {
    return COVERAGE_LEVELS.MASTERED;
  }
  if (
    att >= COVERAGE_THRESHOLDS.practisingMinAttempted &&
    acc >= COVERAGE_THRESHOLDS.practisingMinAccuracyPct
  ) {
    return COVERAGE_LEVELS.PRACTISING;
  }
  return COVERAGE_LEVELS.EXPLORED;
}

export function computeUpdatedCoverageDoc(prevCoverage = {}, examKey, attemptQuestions = [], nowMs = Date.now()) {
  const exam = String(examKey || "jee").toLowerCase();
  const nextDoc = structuredClone(prevCoverage || {});
  const safeExam = exam === "__proto__" || exam === "constructor" || exam === "prototype" ? "jee" : exam;
  if (!Object.hasOwn(nextDoc, safeExam) || !nextDoc[safeExam] || typeof nextDoc[safeExam] !== "object") {
    nextDoc[safeExam] = {};
  }

  for (const aq of Array.isArray(attemptQuestions) ? attemptQuestions : []) {
    if (!aq || aq.result === "skipped") continue;
    const subj = normalizeSubjectName(aq.subject || "");
    const topic = String(aq.topic || "").trim();
    if (!subj || !topic || subj === "__proto__" || subj === "constructor" || subj === "prototype" || topic === "__proto__" || topic === "constructor" || topic === "prototype") continue;

    if (!Object.hasOwn(nextDoc[safeExam], subj) || !nextDoc[safeExam][subj] || typeof nextDoc[safeExam][subj] !== "object") {
      nextDoc[safeExam][subj] = {};
    }
    const prevEntry = (Object.hasOwn(nextDoc[safeExam][subj], topic) ? nextDoc[safeExam][subj][topic] : null) || { attempted: 0, correct: 0, level: 0 };
    const attempted = (Number(prevEntry.attempted) || 0) + 1;
    const correct = (Number(prevEntry.correct) || 0) + (aq.result === "correct" ? 1 : 0);
    const accuracyPct = attempted > 0 ? Math.round((correct / attempted) * 100) : 0;

    nextDoc[safeExam][subj][topic] = {
      attempted,
      correct,
      accuracyPct,
      level: computeCoverageLevel(attempted, accuracyPct),
      lastPractisedAt: nowMs,
    };
  }

  nextDoc.updatedAt = nowMs;
  return nextDoc;
}

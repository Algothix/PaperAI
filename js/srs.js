/**
 * Spaced-repetition (Leitner Box 0-5) scheduling & Mistake Notebook helpers.
 * Pure functions run identically in browser ES modules and Node tests.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;
export const SRS_INTERVALS_DAYS = [0, 1, 3, 7, 14, 30];

export const MISTAKE_TAGS = {
  concept: {
    key: "concept",
    label: "Concept Gap",
    shortLabel: "Concept",
    icon: "lightbulb",
    badgeClass: "border-jeeblue bg-white text-jeeblue",
  },
  calculation: {
    key: "calculation",
    label: "Calculation Error",
    shortLabel: "Calculation",
    icon: "calculate",
    badgeClass: "border-amber bg-white text-ink",
  },
  silly: {
    key: "silly",
    label: "Silly / Rushed",
    shortLabel: "Silly",
    icon: "bolt",
    badgeClass: "border-examred bg-white text-examred",
  },
};

export function normalizeQuestionForId(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^\p{L}\p{N}\s$+\-*/=^_.()]/gu, "")
    .trim();
}

export function computeFallbackMistakeId(questionText, exam = "jee") {
  const input = `${String(exam || "").toLowerCase()}|${normalizeQuestionForId(questionText)}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + ((i << 5) | (i >>> 2));
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const partA = (h1 >>> 0).toString(16).padStart(8, "0");
  const partB = (h2 >>> 0).toString(16).padStart(8, "0");
  return `m_${partA}${partB}`;
}

/**
 * Resolve deterministic Firestore document ID for users/{uid}/mistakes/{bankId}.
 * Prefers question.bankId; otherwise computes SHA-1 matching netlify/functions/_lib/bank.js.
 */
export async function resolveMistakeDocId(question, exam = "jee") {
  if (question && question.bankId && /^[a-zA-Z0-9_-]{8,80}$/.test(String(question.bankId))) {
    return String(question.bankId);
  }
  const normalized = normalizeQuestionForId(question?.question || "");
  if (normalized && globalThis.crypto?.subtle && typeof TextEncoder !== "undefined") {
    try {
      const bytes = new TextEncoder().encode(normalized);
      const digest = await globalThis.crypto.subtle.digest("SHA-1", bytes);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    } catch {
      // Fallback to synchronous deterministic hash below
    }
  }
  return computeFallbackMistakeId(question?.question || "", exam);
}

/**
 * Deterministic auto-tag heuristic before optional AI classification.
 */
export function inferAutoMistakeTag({
  timeSec = 0,
  benchmarkSecPerQ = 60,
  answerChanges = 0,
  type = "MCQ_SINGLE",
  given = "",
  correctAnswer = "",
} = {}) {
  const sec = Math.max(0, Number(timeSec) || 0);
  const bench = Math.max(15, Number(benchmarkSecPerQ) || 60);
  const rushedThreshold = Math.max(10, Math.round(bench * 0.45));

  if ((sec > 0 && sec < rushedThreshold) || (Number(answerChanges) || 0) >= 1) {
    return "silly";
  }
  if (String(type).toUpperCase() === "NUMERICAL") {
    const gNum = parseFloat(String(given).trim());
    const cNum = parseFloat(String(correctAnswer).trim());
    if (
      Number.isFinite(gNum) &&
      Number.isFinite(cNum) &&
      Math.abs(gNum - cNum) <= Math.max(0.05, Math.abs(cNum) * 0.1)
    ) {
      return "calculation";
    }
    if (sec >= bench) return "calculation";
  }
  return "concept";
}

/**
 * Compute updated SRS state after reviewing a mistake card.
 * Knowing a card promotes it up to Box 5 (max 30 days, resolved at Box 5).
 * Missing a card moves it to Box 1 (due tomorrow) and resets reviewStreak.
 */
export function computeNextSrsState(card = {}, { knewIt = false, nowMs = Date.now() } = {}) {
  const prevBox = Math.max(0, Math.min(5, Number(card.box) || 0));
  const prevStreak = Math.max(0, Number(card.reviewStreak) || 0);

  if (knewIt) {
    const nextBox = Math.min(5, prevBox + 1);
    const intervalDays = SRS_INTERVALS_DAYS[nextBox] || 1;
    return {
      box: nextBox,
      intervalDays,
      nextReviewAt: nowMs + intervalDays * DAY_MS,
      lastReviewedAt: nowMs,
      reviewStreak: prevStreak + 1,
      resolved: nextBox >= 5,
      promoted: true,
    };
  }

  const intervalDays = SRS_INTERVALS_DAYS[1];
  return {
    box: 1,
    intervalDays,
    nextReviewAt: nowMs + intervalDays * DAY_MS,
    lastReviewedAt: nowMs,
    reviewStreak: 0,
    resolved: false,
    promoted: false,
  };
}

export function isMistakeDue(card, nowMs = Date.now()) {
  if (!card || card.resolved) return false;
  const nextAt = Number(card.nextReviewAt) || 0;
  return nextAt <= nowMs;
}

export function formatNextDueLabel(nextReviewAt, nowMs = Date.now(), resolved = false) {
  if (resolved) return "Mastered";
  const next = Number(nextReviewAt) || 0;
  const diff = next - nowMs;
  if (diff <= 0) return "Due now";
  const days = Math.ceil(diff / DAY_MS);
  if (days <= 1) return "Tomorrow";
  return `In ${days} days`;
}

export function summarizeMistakeQueue(cards = [], nowMs = Date.now()) {
  const list = Array.isArray(cards) ? cards : [];
  let unresolved = 0;
  let dueNow = 0;
  let resolved = 0;
  let tomorrowCount = 0;

  for (const c of list) {
    if (c.resolved) {
      resolved += 1;
      continue;
    }
    unresolved += 1;
    const nextAt = Number(c.nextReviewAt) || 0;
    if (nextAt <= nowMs) {
      dueNow += 1;
    } else if (nextAt <= nowMs + 1.5 * DAY_MS) {
      tomorrowCount += 1;
    }
  }

  return {
    total: list.length,
    unresolved,
    dueNow,
    resolved,
    tomorrowCount,
  };
}

/**
 * Shared v3 Configuration Constants for Paper AI (Browser ES Modules + Vercel Functions).
 * Single source of truth for quota limits, bank-first ratio, unified Strict/Simulator exam rules,
 * Most Missed ranking weights, Vault limits, and Syllabus Coverage thresholds.
 */

// ── Part C: Test Generation Quota & Bank-First Split ────────────────────────────────────────
export const QUOTA_LIMIT = 5;
export const QUOTA_WINDOW_HOURS = 6;
export const QUOTA_WINDOW_MS = QUOTA_WINDOW_HOURS * 60 * 60 * 1000;

/** Share of questions drawn from the verified bank before fresh AI fills the remainder (default 1.0 = 100% bank-first, configurable via BANK_FIRST_SHARE env var). */
function resolveBankFirstShare() {
  const raw = globalThis.process?.env?.BANK_FIRST_SHARE;
  if (raw === undefined || raw === null || String(raw).trim() === "") return 1.0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 1.0;
}
export const BANK_FIRST_SHARE = resolveBankFirstShare();

// ── Part A: Unified Strict & Simulator Exam Engine ──────────────────────────────────────────
export const EXAM_MODES = Object.freeze({
  STRICT: "strict",
  SIMULATOR: "simulator",
});

export const EXAM_MODE_DEFAULT = EXAM_MODES.STRICT;

export const EXAM_MODE_META = Object.freeze({
  strict: Object.freeze({
    id: "strict",
    label: "Strict Exam",
    shortDescription: "Server-timed and server-graded, shuffled paper, no pause, earns league XP.",
    allowPause: false,
    allowHints: false,
    allowInstantReveal: false,
    earnLeagueXp: true,
    earnPercentile: true,
    sectionLocked: false,
  }),
  simulator: Object.freeze({
    id: "simulator",
    label: "Exam Simulator",
    shortDescription: "Full-length mock matching real JEE/NEET/MHT-CET pattern & timing, earns league XP.",
    allowPause: false,
    allowHints: false,
    allowInstantReveal: false,
    earnLeagueXp: true,
    earnPercentile: true,
    sectionLocked: true,
  }),
});

export const EXAM_SYNC_INTERVAL_MS = 90 * 1000;
export const EXAM_SYNC_DEBOUNCE_MS = 1500;
export const EXAM_GRACE_SEC = 20;
export const SESSION_TAKEOVER_SILENCE_MS = 3 * 60 * 1000;

export const VIOLATION_MAX_STRIKES = 3;
export const VIOLATION_DEBOUNCE_MS = 1500;
export const WATERMARK_CODE_LEN = 6;

// Integrity / Anti-Cheat Server Evaluation Thresholds
export const FAST_QUESTION_THRESHOLD_MS = 5000;
export const INTEGRITY_FAST_RATIO_HOLD = 0.5;
export const INTEGRITY_FAST_SCORE_PCT_HOLD = 60;
export const HEARTBEAT_MIN_EXPECTED_INTERVAL_MS = EXAM_SYNC_INTERVAL_MS * 2.2;

// ── Part B2: Most Missed Questions ──────────────────────────────────────────────────────────
export const TOP_Q_MIN_ATTEMPTS = 20;
export const TOP_Q_SET_SIZE = 10;
export const TOP_Q_XP_PER_CORRECT = 10;
export const TOP_Q_DAILY_XP_CAP = 100;

export const MISS_WEIGHTS = Object.freeze({
  missRate: 0.5,
  skipRate: 0.2,
  weightage: 0.3,
});

export const CHAPTER_WEIGHTAGE_SCORES = Object.freeze({
  High: 1.0,
  Medium: 0.6,
  Low: 0.3,
});

// ── Part B4: Save to Vault ──────────────────────────────────────────────────────────────────
export const VAULT_MAX_SAVED = 300;
export const VAULT_PRACTICE_DEFAULT_SIZE = 10;

// ── Part B3: Syllabus Coverage Heat Map Thresholds ───────────────────────────────────────────
export const COVERAGE_LEVELS = Object.freeze({
  NOT_STARTED: 0,
  EXPLORED: 1,
  PRACTISING: 2,
  MASTERED: 3,
});

export const COVERAGE_THRESHOLDS = Object.freeze({
  practisingMinAttempted: 10,
  practisingMinAccuracyPct: 50,
  masteredMinAttempted: 15,
  masteredMinAccuracyPct: 75,
});

// ── Prompt 2: Student BYOK Gemini Key & Model + Safety Caps ─────────────────────────────────
export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const BYOK_MODEL_RE = /^gemini-[a-z0-9.\-]+$/;
export const BYOK_KEY_RE = /^[A-Za-z0-9._\-]{16,256}$/;
export const BYOK_WRITES_TO_BANK = false;
export const HOURLY_BYOK_SESSION_CAP = 20;
export const HOURLY_SESSION_WINDOW_MS = 60 * 60 * 1000;
export const DAILY_TEST_XP_CAP = 200;

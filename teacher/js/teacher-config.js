/**
 * Shared Teacher Platform Configuration Constants (Browser + Server).
 * Single source of truth for caps, intervals, roles, statuses, and strict rules.
 */

export const TEACHER_STATUSES = Object.freeze({
  NONE: "none",
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
  SUSPENDED: "suspended",
});

export const TEACHER_TEST_STATUSES = Object.freeze({
  DRAFT: "draft",
  SCHEDULED: "scheduled",
  LIVE: "live",
  CLOSED: "closed",
  ARCHIVED: "archived",
});

export const TEACHER_ACCESS_MODES = Object.freeze({
  OPEN: "open",
  INVITE: "invite",
  PIN: "pin",
  INVITE_PIN: "invite_pin",
});

export const TEACHER_ALLOWED_EXAMS = Object.freeze(["jee", "neet", "mhtcet"]);

// ── Free-tier & operational caps ──────────────────────────────────────────────────────────────
export const TEACHER_SYNC_INTERVAL_SEC = 180;
export const TEACHER_SYNC_INTERVAL_MS = TEACHER_SYNC_INTERVAL_SEC * 1000;
export const TEACHER_HEARTBEAT_GAP_MS = Math.round(TEACHER_SYNC_INTERVAL_MS * 2.2);
export const TEACHER_EXAM_GRACE_SEC = 20;
export const TEACHER_VIOLATION_MAX_STRIKES = 3;

export const TEACHER_MAX_ACTIVE_TESTS = 30;
export const TEACHER_MAX_ATTEMPTS_PER_TEST = 300;
export const TEACHER_LARGE_CLASS_WARN_THRESHOLD = 150;
export const TEACHER_WEEKLY_TEST_LIMIT = 5;
export const TEACHER_WEEKLY_AI_GEN_LIMIT = 5;
export const TEACHER_WEEKLY_QUOTA_WINDOW_DAYS = 7;
export const TEACHER_WEEKLY_QUOTA_WINDOW_MS = TEACHER_WEEKLY_QUOTA_WINDOW_DAYS * 24 * 60 * 60 * 1000;
export const TEACHER_AI_DRAFT_LIMIT = TEACHER_WEEKLY_AI_GEN_LIMIT;
export const TEACHER_AI_DRAFT_WINDOW_HOURS = TEACHER_WEEKLY_QUOTA_WINDOW_DAYS * 24;
export const TEACHER_AI_DRAFT_WINDOW_MS = TEACHER_WEEKLY_QUOTA_WINDOW_MS;
export const TEACHER_RESULT_RETENTION_DAYS = 365;
export const TEACHER_RESULT_RETENTION_MS = TEACHER_RESULT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export const TEACHER_MAX_QUESTIONS_PER_TEST = 180;
export const TEACHER_MIN_DURATION_MIN = 5;
export const TEACHER_MAX_DURATION_MIN = 240;

export const TEACHER_SHARE_CODE_LEN = 10;
export const TEACHER_SHARE_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const TEACHER_FAST_QUESTION_THRESHOLD_MS = 5000;

// Bot protection flag: off until vercel.json CSP is updated to whitelist challenges.cloudflare.com
export const TEACHER_TURNSTILE_ENABLED = false;

export const TEACHER_DEFAULT_TIMEZONE = "Asia/Kolkata";

export const TEACHER_COLLECTIONS = Object.freeze({
  TEACHERS: "teachers",
  TESTS: "teacherTests",
  PAPERS: "testPapers",
  SHARE_CODES: "shareCodes",
  BANK_SUBMISSIONS: "bankSubmissions",
  EXAM_SESSIONS: "teacherExamSessions",
  EXAM_KEYS: "teacherExamKeys",
  INVITES: "teacherInvites",
  RATE_LIMITS: "teacherRateLimits",
  RESET_AUDIT: "teacherResetAudit",
  DRAFT_QUOTAS: "teacherDraftQuotas",
  IDEMPOTENCY: "teacherIdempotencyKeys",
});

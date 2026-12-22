/**
 * Server-side Teacher Platform Configuration (re-exports shared constants + env flags).
 */
export * from "../../../teacher/js/teacher-config.js";

export function isTurnstileRequired() {
  const envFlag = String(process.env.TEACHER_TURNSTILE_ENABLED || "").trim().toLowerCase();
  if (envFlag === "true" || envFlag === "1") return Boolean(process.env.TURNSTILE_SECRET_KEY);
  return false;
}

export const TEACHER_TOKEN_BYTES = 24;
export const TEACHER_COOKIE_PREFIX = "pai_tatt_";

export const TEACHER_RATE_LIMITS = Object.freeze({
  APPLY_PER_HOUR: 6,
  ADMIN_PER_MIN: 60,
  JOIN_PER_MIN: 45,
  EXAM_START_PER_MIN: 20,
  EXAM_SYNC_PER_MIN: 40,
  RESULT_VIEW_PER_MIN: 30,
});

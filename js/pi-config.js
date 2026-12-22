/**
 * Pi Engine Frontend Configuration (Browser ES Module).
 * Single source of truth for client-side engine mode, bank/AI ratio,
 * API base path, and graceful bank-only fallback behavior.
 *
 * NOTE: Zero secrets or API keys belong in this file.
 */

export const ENGINE_MODE = "pi"; // "pi" | "legacy"
export const BANK_RATIO = 0.70;
export const API_BASE = "/api/v1";
export const ALLOW_BANK_ONLY_FALLBACK = true;

export const PI_STEPS = Object.freeze([
  "selecting",
  "generating",
  "verifying",
  "ready",
]);

export const PI_STEP_META = Object.freeze({
  selecting: Object.freeze({
    index: 0,
    label: "Selecting",
    description: "Pulling verified questions from the Paper AI bank...",
  }),
  generating: Object.freeze({
    index: 1,
    label: "Generating",
    description: "Generating fresh syllabus-aligned questions...",
  }),
  verifying: Object.freeze({
    index: 2,
    label: "Verifying",
    description: "Running deterministic checks and blind AI verification...",
  }),
  ready: Object.freeze({
    index: 3,
    label: "Ready",
    description: "Your exam paper is verified and ready to launch.",
  }),
});

export const PI_EXAM_ID_MAP = Object.freeze({
  jee: "jee_main",
  jee_main: "jee_main",
  jee_advanced: "jee_advanced",
  neet: "neet_ug",
  neet_ug: "neet_ug",
  mhtcet: "mht_cet",
  mht_cet: "mht_cet",
});

export const PI_REPORT_REASONS = Object.freeze([
  Object.freeze({ value: "wrong_answer", label: "Incorrect Answer Key" }),
  Object.freeze({ value: "ambiguous_question", label: "Ambiguous or Unclear Question" }),
  Object.freeze({ value: "broken_math_or_diagram", label: "Formatting / LaTeX / Diagram Issue" }),
  Object.freeze({ value: "wrong_syllabus", label: "Out of Syllabus / Wrong Chapter" }),
  Object.freeze({ value: "poor_explanation", label: "Incorrect or Incomplete Explanation" }),
  Object.freeze({ value: "other", label: "Other Issue" }),
]);

/**
 * Resolve active engine mode. Supports an explicit runtime override
 * (e.g. `?engine=legacy` or `window.__PAPER_ENGINE_MODE__ = "legacy"`)
 * while defaulting to `ENGINE_MODE` ("pi").
 */
export function getEngineMode() {
  try {
    if (typeof window !== "undefined") {
      if (window.__PAPER_ENGINE_MODE__ === "legacy" || window.__PAPER_ENGINE_MODE__ === "pi") {
        return window.__PAPER_ENGINE_MODE__;
      }
      const qp = new URLSearchParams(window.location.search || "");
      const override = String(qp.get("engine") || "").trim().toLowerCase();
      if (override === "legacy" || override === "pi") return override;
    }
  } catch {
    // Ignore URL / window access issues in non-browser runtimes
  }
  return ENGINE_MODE;
}

export function isPiEngineEnabled() {
  return getEngineMode() === "pi";
}

export function resolvePiExamId(examKey, paper = "") {
  const cleanExam = String(examKey || "").trim().toLowerCase();
  const cleanPaper = String(paper || "").trim().toLowerCase();
  if (cleanExam === "jee" && cleanPaper === "advanced") return "jee_advanced";
  if (cleanExam === "jee") return "jee_main";
  return PI_EXAM_ID_MAP[cleanExam] || "jee_main";
}

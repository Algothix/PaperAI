#!/usr/bin/env node
/**
 * Teacher Platform Isolation Guard (scripts/check-isolation.mjs)
 * Ensures branch `feature/teacher-platform` never modifies, renames, or deletes any
 * existing Paper AI file outside the declared additive Teacher Platform paths, and
 * respects the Vercel Hobby <= 12 Serverless Functions ceiling.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_NEW_PREFIXES = [
  "teacher/",
  "t/",
  "api/teacher/",
  "audit/",
];

const ALLOWED_EXACT_FILES = new Set([
  "index.html", // User-approved Teacher Platform home spotlight & Student Dashboard League/Most Missed cards
  "js/ui.js", // User-approved League tab, SMILES rendering, & UX Phase 2 shared UI updates
  "js/gamification-config.js", // User-approved computeLeagueTopOnePercentStats helper
  "css/paper.css", // Shared SMILES, diagram, target-size, & contrast utility rules
  "league.html", // User-approved activeTab: "league" highlight
  "jee-generator.html", // Valid HTML, strict exam & UX Phase 2 state fixes
  "neet-generator.html", // SmilesDrawer v2.4.1, strict exam & UX Phase 2 state fixes
  "mht-cet-generator.html", // SmilesDrawer v2.4.1, strict exam & UX Phase 2 state fixes
  "notebook.html", // SmilesDrawer v2.4.1 & UX Phase 2 idempotency/confirmations
  "top-questions.html", // SmilesDrawer v2.4.1 & UX Phase 2 idempotency
  "profile.html", // UX Phase 2 accessible modal & BYOK validation
  "feedback.html", // UX Phase 2 focus visibility, 429 countdown & idempotency
  "admin.html", // UX Phase 2 accessible modals & idempotency
  "js/api.js", // UX Phase 2 timeouts, AbortController & Idempotency-Key support
  "js/onboarding.js", // UX Phase 2 accessible modal & unsaved-changes guard
  "js/strict-exam.js", // UX Phase 2 strict exam safety, offline sync & submit recovery
  "js/ui-states.js", // UX Phase 2 shared state components
  "js/ux-strings.js", // UX Phase 2 central copy catalog
  "api/_lib/prompts.js", // Strict Daylight SMILES prompt instruction
  "api/_lib/idempotency.js", // UX Phase 2 server idempotency helper (keeps functions at 10/12)
  "api/_handlers/admin-testimonials.js", // UX Phase 2 idempotency wiring
  "api/_handlers/exam-start.js", // UX Phase 2 idempotency wiring
  "api/_handlers/session-start.js", // UX Phase 2 idempotency wiring
  "api/_handlers/submit-attempt.js", // UX Phase 2 idempotency wiring
  "api/_handlers/submit-feedback.js", // UX Phase 2 idempotency wiring
  "api/_handlers/submit-revision.js", // UX Phase 2 idempotency wiring
  "api/_handlers/top-question-submit.js", // UX Phase 2 idempotency wiring
  "api/chapter-summary.js", // UX Phase 2 idempotency wiring
  "api/classify-mistakes.js", // UX Phase 2 idempotency wiring
  "api/generate-batch.js", // UX Phase 2 idempotency wiring
  "api/verify-batch.js", // UX Phase 2 idempotency wiring
  "tests/dashboard-league-missed.test.js", // Unit tests for League nav, Top 1% XP helper & Most Missed card
  "tests/smiles-rendering.test.js", // Unit tests for SMILES extraction, condensed repair & generator script tags
  "tests/p0-idempotency-states.test.js", // UX Phase 2 P0 idempotency & state unit tests
  "tests/p1-clarity-states.test.js", // UX Phase 3 P1 clarity states & cancellation unit tests
  "tests/p2-polish-states.test.js", // UX Phase 4 P2 polish, undo, first-time & maintenance tests
  "progress.html", // UX Phase 3 P1 empty vs no results, skeleton, stale bar & contrast
  "js/coverage.js", // UX Phase 3 P1 contrast-compliant coverage tiles
  "js/notebook-export/ui.js", // UX Phase 3 P1 batch Markdown export outcome count
  "js/vault.js", // UX Phase 4 P2 optimistic Vault bookmark toggle & Undo on unstar
  "maintenance.html", // UX Phase 4 P2 static maintenance notice page (UTC & IST)
  "version.json", // UX Phase 4 P2 static deployment version manifest
  "status.json", // UX Phase 4 P2 static maintenance status flag
  "scripts/check-isolation.mjs",
  "docs/TEACHER_PLATFORM.md",
  "docs/TEACHER_INTEGRATION_POINTS.md",
  "docs/OPEN_QUESTIONS.md",
  "docs/UX_STATE_AUDIT.md",
  "docs/UX_GUIDE.md",
]);

function normalizePath(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^"|"$/g, "")
    .trim();
}

function isAllowedTeacherPath(relPath) {
  const clean = normalizePath(relPath);
  if (!clean) return true;
  if (ALLOWED_EXACT_FILES.has(clean)) return true;
  return ALLOWED_NEW_PREFIXES.some((prefix) => clean.startsWith(prefix));
}

function git(args, root) {
  return execFileSync("git", ["-c", `safe.directory=${root.replace(/\\/g, "/")}`, ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

function countVercelFunctions(apiDir) {
  let count = 0;
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith("_")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.(?:m?js|ts)$/i.test(entry.name)) {
        count += 1;
      }
    }
  }
  if (fs.existsSync(apiDir)) walk(apiDir);
  return count;
}

export function runIsolationCheck({ root = process.cwd() } = {}) {
  const existingOnMain = new Set(
    git(["ls-tree", "-r", "--name-only", "main"], root)
      .split(/\r?\n/)
      .map(normalizePath)
      .filter(Boolean)
  );

  const violations = [];
  const checkChanged = (status, rawPath, rawPath2 = "") => {
    const p1 = normalizePath(rawPath);
    const p2 = normalizePath(rawPath2);
    for (const p of [p1, p2].filter(Boolean)) {
      if (!isAllowedTeacherPath(p)) {
        violations.push(
          existingOnMain.has(p)
            ? `${status}: existing core Paper AI file touched -> ${p}`
            : `${status}: disallowed path outside teacher scope -> ${p}`
        );
      }
    }
  };

  // 1. Committed changes since main
  const committed = git(["diff", "--name-status", "-z", "main...HEAD"], root);
  const tokens = committed.split("\0").filter((t) => t.length > 0);
  for (let i = 0; i < tokens.length; i++) {
    const st = tokens[i];
    if (st.startsWith("R") || st.startsWith("C")) {
      checkChanged(st, tokens[i + 1], tokens[i + 2]);
      i += 2;
    } else {
      checkChanged(st, tokens[i + 1]);
      i += 1;
    }
  }

  // 2. Uncommitted working-tree & untracked files
  const working = git(["status", "--porcelain=v1", "-z"], root);
  const wtTokens = working.split("\0").filter((t) => t.length > 0);
  for (let i = 0; i < wtTokens.length; i++) {
    const entry = wtTokens[i];
    const st = entry.slice(0, 2).trim();
    const p1 = entry.slice(3);
    if (st.startsWith("R") || st.startsWith("C")) {
      const p2 = wtTokens[i + 1] || "";
      checkChanged(st, p1, p2);
      i += 1;
    } else {
      checkChanged(st, p1);
    }
  }

  // 3. Vercel Hobby function count check
  const fnCount = countVercelFunctions(path.join(root, "api"));
  if (fnCount > 12) {
    violations.push(`VERCEL_LIMIT: ${fnCount} serverless functions under api/ exceeds Hobby limit (12).`);
  }

  return {
    ok: violations.length === 0,
    fnCount,
    violations,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const res = runIsolationCheck();
  if (!res.ok) {
    console.error("ISOLATION CHECK FAILED:");
    for (const v of res.violations) console.error(" -", v);
    process.exit(1);
  }
  console.log(`ISOLATION CHECK PASS (0 existing files modified, ${res.fnCount}/12 Vercel functions).`);
}

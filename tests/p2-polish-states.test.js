import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { UX_STRINGS } from "../js/ux-strings.js";
import {
  runOptimisticUpdate,
  buildFirstTimeChecklistModel,
  evaluateVersionPoll,
  formatMaintenanceWindow,
} from "../js/ui-states.js";

test("UX_STRINGS.p2 and static P2 assets are valid and free of API keys or Service Workers", () => {
  const root = process.cwd();
  assert.ok(UX_STRINGS.p2.undo.undoLabel === "Undo");
  assert.ok(UX_STRINGS.p2.firstTime.steps.length === 3);
  assert.ok(UX_STRINGS.p2.completion.onboardingTitle);
  assert.ok(UX_STRINGS.p2.update.refreshBtn);

  const ver = JSON.parse(fs.readFileSync(path.join(root, "version.json"), "utf8"));
  assert.equal(typeof ver.version, "string");
  assert.ok(ver.version.length > 0);

  const st = JSON.parse(fs.readFileSync(path.join(root, "status.json"), "utf8"));
  assert.equal(typeof st.maintenance, "boolean");
  assert.match(st.statusPageUrl, /^https?:\/\//);

  const maintHtml = fs.readFileSync(path.join(root, "maintenance.html"), "utf8");
  assert.match(maintHtml, /India Standard Time \(IST\)/);
  assert.match(maintHtml, /UTC:/);
  assert.match(maintHtml, /target="_blank"/);
  assert.equal(maintHtml.includes("serviceWorker.register"), false, "Must NOT add Service Worker registration");
  assert.equal(maintHtml.includes("AIza"), false);

  const uiStatesSrc = fs.readFileSync(path.join(root, "js/ui-states.js"), "utf8");
  assert.equal(uiStatesSrc.includes("serviceWorker.register"), false);
  assert.equal(uiStatesSrc.includes("AIza"), false);
});

test("buildFirstTimeChecklistModel reflects real user activity without inventing progress", () => {
  const fresh = buildFirstTimeChecklistModel({
    onboardingCompleted: true,
    historyCount: 0,
    reviewedMistakesCount: 0,
    weekendPrefSet: false,
    dismissed: false,
  });
  assert.equal(fresh.visible, true);
  assert.equal(fresh.completedCount, 0);
  assert.equal(fresh.totalCount, 3);
  assert.equal(fresh.steps.every((s) => s.done === false), true);

  const partial = buildFirstTimeChecklistModel({
    onboardingCompleted: true,
    historyCount: 1,
    reviewedMistakesCount: 0,
    weekendPrefSet: true,
    dismissed: false,
  });
  assert.equal(partial.visible, true);
  assert.equal(partial.completedCount, 2);
  assert.equal(partial.steps[0].done, true);
  assert.equal(partial.steps[1].done, false);
  assert.equal(partial.steps[2].done, true);

  const allDone = buildFirstTimeChecklistModel({
    onboardingCompleted: true,
    historyCount: 2,
    reviewedMistakesCount: 1,
    weekendPrefSet: true,
    dismissed: false,
  });
  assert.equal(allDone.visible, false);

  const skipped = buildFirstTimeChecklistModel({
    onboardingCompleted: true,
    historyCount: 0,
    reviewedMistakesCount: 0,
    weekendPrefSet: false,
    dismissed: true,
  });
  assert.equal(skipped.visible, false);
});

test("runOptimisticUpdate commits cleanly and rolls back immediately on failure", async () => {
  let state = { resolved: false };
  const okRes = await runOptimisticUpdate({
    apply: () => {
      const prev = state.resolved;
      state.resolved = true;
      return prev;
    },
    commit: async () => "saved",
    rollback: (prev) => {
      state.resolved = prev;
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(state.resolved, true);

  const failRes = await runOptimisticUpdate({
    apply: () => {
      const prev = state.resolved;
      state.resolved = false;
      return prev;
    },
    commit: async () => {
      throw new Error("Network failure");
    },
    rollback: (prev) => {
      state.resolved = prev;
    },
    errorLabel: "reopen mistake",
  });
  assert.equal(failRes.ok, false);
  assert.equal(state.resolved, true, "Must roll back optimistic change on failure");
});

test("evaluateVersionPoll and formatMaintenanceWindow detect new deployments and format UTC + IST", () => {
  const first = evaluateVersionPoll("", { version: "2026.12.14-p2" });
  assert.equal(first.baselineVersion, "2026.12.14-p2");
  assert.equal(first.hasUpdate, false);

  const same = evaluateVersionPoll(first.baselineVersion, { version: "2026.12.14-p2" });
  assert.equal(same.hasUpdate, false);

  const newer = evaluateVersionPoll(first.baselineVersion, { version: "2026.12.15-next" });
  assert.equal(newer.hasUpdate, true);
  assert.equal(newer.nextVersion, "2026.12.15-next");

  const winText = formatMaintenanceWindow("2026-12-14T18:30:00Z");
  assert.match(winText, /IST/);
  assert.match(winText, /UTC/);
});

test("Phase 4 P2 Undo, hover/focus accessibility, and strict-exam deferral rules exist across surfaces", () => {
  const root = process.cwd();
  const paperCss = fs.readFileSync(path.join(root, "css/paper.css"), "utf8");
  assert.match(paperCss, /scroll-margin-top:\s*5rem/);
  assert.match(paperCss, /\.paper-btn-danger:active:not\(:disabled\)/);

  const guestExam = fs.readFileSync(path.join(root, "t/js/guest-exam.js"), "utf8");
  assert.match(guestExam, /showUndoToast/);
  assert.match(guestExam, /paper:exam-ended/);
  assert.match(guestExam, /__paperMaintenanceActive/);

  const strictExam = fs.readFileSync(path.join(root, "js/strict-exam.js"), "utf8");
  assert.match(strictExam, /paper:exam-ended/);
  assert.match(strictExam, /__paperMaintenanceActive/);

  const editorJs = fs.readFileSync(path.join(root, "teacher/js/teacher-editor.js"), "utf8");
  assert.match(editorJs, /showUndoToast/);

  const testsJs = fs.readFileSync(path.join(root, "teacher/js/teacher-tests.js"), "utf8");
  assert.match(testsJs, /showUndoToast/);
  assert.match(testsJs, /runOptimisticUpdate/);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { classifyCoverageLevel, buildHeatmapModel } from "../js/coverage.js";
import {
  makeVaultItemId,
  buildVaultDocPayload,
  computeNextVaultIdsList,
  renderVaultStarButtonHtml,
} from "../js/vault.js";
import { COVERAGE_LEVELS, VAULT_MAX_SAVED } from "../js/config.js";

test("classifyCoverageLevel assigns levels 0..3 using exact accuracy and attempt thresholds", () => {
  assert.equal(classifyCoverageLevel(0, 0), COVERAGE_LEVELS.NOT_STARTED);
  assert.equal(classifyCoverageLevel(5, 100), COVERAGE_LEVELS.EXPLORED);
  assert.equal(classifyCoverageLevel(20, 40), COVERAGE_LEVELS.EXPLORED);
  assert.equal(classifyCoverageLevel(10, 50), COVERAGE_LEVELS.PRACTISING);
  assert.equal(classifyCoverageLevel(20, 74), COVERAGE_LEVELS.PRACTISING);
  assert.equal(classifyCoverageLevel(15, 75), COVERAGE_LEVELS.MASTERED);
  assert.equal(classifyCoverageLevel(30, 92), COVERAGE_LEVELS.MASTERED);
});

test("buildHeatmapModel builds canonical syllabus grid from profile/coverage and falls back to topicAnalytics", () => {
  const coverageDoc = {
    jee: {
      Physics: {
        Kinematics: { attempted: 18, correct: 15, accuracyPct: 83, level: 3 },
        Gravitation: { attempted: 10, correct: 6, accuracyPct: 60, level: 2 },
      },
    },
  };
  const fallbackTopics = {
    Chemistry_Solutions: { exam: "jee", subject: "Chemistry", topic: "Solutions", attempted: 4, correct: 3 },
  };

  const model = buildHeatmapModel("jee", coverageDoc, fallbackTopics);
  assert.equal(model.exam, "jee");
  assert.ok(model.totalChapters > 50);
  assert.equal(model.coveredCount, 3);
  assert.equal(model.masteredCount, 1);

  const kin = model.bySubject.Physics.find((c) => c.topic === "Kinematics");
  const grav = model.bySubject.Physics.find((c) => c.topic === "Gravitation");
  const sol = model.bySubject.Chemistry.find((c) => c.topic === "Solutions");
  assert.equal(kin.level, 3);
  assert.equal(grav.level, 2);
  assert.equal(sol.level, 1);
  assert.equal(sol.attempted, 4);
});

test("Vault helpers enforce 300-item cap, deduplicate IDs, build rule-safe payloads, and render accessible star buttons", () => {
  const fullList = Array.from({ length: VAULT_MAX_SAVED }, (_, i) => `b_${i}`);
  const blockedAdd = computeNextVaultIdsList(fullList, "new_item", true);
  assert.equal(blockedAdd.full, true);
  assert.equal(blockedAdd.ids.length, VAULT_MAX_SAVED);

  const dupAdd = computeNextVaultIdsList(fullList, "b_0", true);
  assert.equal(dupAdd.full, false);
  assert.equal(dupAdd.ids.length, VAULT_MAX_SAVED);

  const removed = computeNextVaultIdsList(fullList, "b_0", false);
  assert.equal(removed.full, false);
  assert.equal(removed.ids.length, VAULT_MAX_SAVED - 1);

  const payload = buildVaultDocPayload({
    question: "x".repeat(9000),
    options: ["1", "2", "3", "4"],
    correctAnswer: "A",
    explanation: "Step",
  });
  assert.ok(Object.keys(payload).length <= 20);
  assert.ok(payload.question.length <= 8000);
  assert.ok(makeVaultItemId({ question: "Sample" }).startsWith("v_"));

  const unsavedBtn = renderVaultStarButtonHtml("id1", false);
  const savedBtn = renderVaultStarButtonHtml("id1", true);
  assert.match(unsavedBtn, /aria-pressed="false"/);
  assert.match(unsavedBtn, /☆/);
  assert.match(savedBtn, /aria-pressed="true"/);
  assert.match(savedBtn, /★/);
});

test("index.html Heat Map, notebook.html Vault tab, top-questions.html stars, and profile.html export parse cleanly", () => {
  for (const file of ["index.html", "notebook.html", "top-questions.html", "profile.html"]) {
    const html = fs.readFileSync(path.resolve(file), "utf8");
    const mod = html.match(/<script type="module">([\s\S]*?)<\/script>/);
    assert.ok(mod, `${file} missing module script`);
    execFileSync("node", ["--check", "--input-type=module"], { input: mod[1] });
  }

  const idx = fs.readFileSync(path.resolve("index.html"), "utf8");
  assert.ok(idx.includes("coverageHeatmapMount"));
  assert.ok(idx.includes("renderCoverageHeatmap"));

  const nb = fs.readFileSync(path.resolve("notebook.html"), "utf8");
  assert.ok(nb.includes("tabVaultBtn"));
  assert.ok(nb.includes("vaultPanel"));
  assert.ok(nb.includes("startVaultPracticeBtn"));

  const prof = fs.readFileSync(path.resolve("profile.html"), "utf8");
  assert.ok(prof.includes('"coverage"'));
  assert.ok(prof.includes('"vault"'));
  assert.ok(prof.includes('"topq"'));

  const strictJs = fs.readFileSync(path.resolve("js/strict-exam.js"), "utf8");
  const idxSubmit = strictJs.indexOf("onRenderSubmittedResult");
  const idxVault = strictJs.indexOf("attachPostSubmitVaultStars");
  assert.ok(idxSubmit > 0 && idxVault > idxSubmit, "Vault star must only attach inside post-submit handler");
});

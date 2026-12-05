import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  formatTotalHours,
  computeOverviewStats,
  buildWeeklyAccuracySeries,
  buildSubjectMastery,
} from "../js/analytics.js";
import { prefersReducedMotion } from "../js/fx.js";
import { NAV_ITEMS } from "../js/ui.js";

test("formatTotalHours and computeOverviewStats aggregate multi-exam totals", () => {
  assert.equal(formatTotalHours(0), "0h");
  assert.equal(formatTotalHours(45), "45s");
  assert.equal(formatTotalHours(1800), "30m");
  assert.equal(formatTotalHours(66960), "18.6h");

  const ov = computeOverviewStats({
    stats: {
      jee: { testsCompleted: 6, totalQuestionsAttempted: 150, totalCorrect: 105, totalTimeSpentSeconds: 36000 },
      neet: { testsCompleted: 4, totalQuestionsAttempted: 100, totalCorrect: 80, totalTimeSpentSeconds: 21600 },
    },
  });

  assert.equal(ov.testsCompleted, 10);
  assert.equal(ov.totalAttempted, 250);
  assert.equal(ov.totalCorrect, 185);
  assert.equal(ov.overallAccuracy, 74);
  assert.equal(ov.totalHoursLabel, "16.0h");
});

test("buildWeeklyAccuracySeries handles multi-week trends and single-week attempts fallback", () => {
  assert.deepEqual(buildWeeklyAccuracySeries([]), {
    points: [],
    currentAccuracy: 0,
    deltaPct: 0,
    mode: "empty",
  });

  const day = 86400000;
  const multiWeek = buildWeeklyAccuracySeries([
    { timestamp: 1_700_000_000_000, accuracy: 60 },
    { timestamp: 1_700_000_000_000 + 7 * day, accuracy: 68 },
    { timestamp: 1_700_000_000_000 + 14 * day, accuracy: 75 },
  ]);
  assert.equal(multiWeek.mode, "weekly");
  assert.equal(multiWeek.points.length, 3);
  assert.equal(multiWeek.points[2].label, "NOW");
  assert.equal(multiWeek.currentAccuracy, 75);
  assert.equal(multiWeek.deltaPct, 7);

  const sameWeek = buildWeeklyAccuracySeries([
    { timestamp: 1_700_000_000_000, accuracy: 50 },
    { timestamp: 1_700_000_000_000 + 3600000, accuracy: 70 },
  ]);
  assert.equal(sameWeek.mode, "attempts");
  assert.equal(sameWeek.points.length, 2);
  assert.equal(sameWeek.deltaPct, 20);
});

test("buildSubjectMastery normalizes subjects, flags weak topics, and falls back to history", () => {
  const mastery = buildSubjectMastery({
    Physics_Electrostatics: { subject: "Physics", topic: "Electrostatics", attempted: 10, correct: 4, exam: "jee" },
    Physics_Kinematics: { subject: "Physics", topic: "Kinematics", attempted: 10, correct: 9, exam: "jee" },
    Mathematics_Vectors: { subject: "Mathematics", topic: "Vectors", attempted: 5, correct: 4, exam: "jee" },
  });

  assert.equal(mastery.length, 2);
  assert.equal(mastery[0].subject, "Physics");
  assert.equal(mastery[0].accuracy, 65);
  assert.equal(mastery[0].weakestTopic.topic, "Electrostatics");
  assert.equal(mastery[0].weakestTopic.needsWork, true);
  assert.equal(mastery[0].strongestTopic.topic, "Kinematics");
  assert.equal(mastery[1].subject, "Maths");

  const fallback = buildSubjectMastery({}, [
    { exam: "neet", subjectBreakdown: { Botany: { attempted: 20, correct: 16 } } },
  ]);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].subject, "Botany");
  assert.equal(fallback[0].accuracy, 80);
});

test("U3 navigation and history.html redirect are wired cleanly", () => {
  assert.equal(prefersReducedMotion(), false);
  const progressNav = NAV_ITEMS.find((i) => i.id === "progress");
  const reviseNav = NAV_ITEMS.find((i) => i.id === "revise");
  assert.equal(progressNav?.href, "progress.html");
  assert.equal(reviseNav?.href, "notebook.html");

  const redirectHtml = fs.readFileSync("history.html", "utf8");
  assert.ok(redirectHtml.includes("progress.html"));

  for (const file of ["index.html", "practice.html"]) {
    const content = fs.readFileSync(file, "utf8");
    assert.equal(content.includes("history.html"), false, `${file} should link to progress.html or notebook.html instead of history.html`);
  }
});

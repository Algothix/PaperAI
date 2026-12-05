import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { formatPublicDisplayName } from "../netlify/functions/_lib/rewards.js";
import { inferAutoMistakeTag } from "../js/srs.js";

test("formatPublicDisplayName enforces under-18 privacy (First L. or Anonymous)", () => {
  assert.equal(formatPublicDisplayName("Riya Mehta", false), "Riya M.");
  assert.equal(formatPublicDisplayName("Karan", false), "Karan");
  assert.equal(formatPublicDisplayName("Riya Mehta", true), "Anonymous Student");
});

test("inferAutoMistakeTag classifies numerical answers within 10% as calculation error", () => {
  assert.equal(
    inferAutoMistakeTag({
      timeSec: 50,
      benchmarkSecPerQ: 60,
      type: "NUMERICAL",
      given: "9.5",
      correctAnswer: "10",
    }),
    "calculation"
  );
  assert.equal(
    inferAutoMistakeTag({
      timeSec: 50,
      benchmarkSecPerQ: 60,
      type: "NUMERICAL",
      given: "42",
      correctAnswer: "10",
    }),
    "concept"
  );
});

test("Phase 8 acceptance checklist: no mockup placeholder data, sidebar + offline UI + SETUP checklist present", () => {
  const htmlPages = [
    "index.html",
    "about.html",
    "practice.html",
    "notebook.html",
    "progress.html",
    "league.html",
    "profile.html",
    "admin.html",
    "privacy.html",
    "terms.html",
    "jee-generator.html",
    "neet-generator.html",
    "mht-cet-generator.html",
  ];

  const mockupSamples = ["1,240", "Mock #14", "Riya M.", "Vikram S.", "Karan Verma", "Sanya Iyer"];
  for (const page of htmlPages) {
    const src = fs.readFileSync(page, "utf8");
    for (const sample of mockupSamples) {
      assert.equal(src.includes(sample), false, `${page} must not contain Stitch mockup sample "${sample}"`);
    }
  }

  const paperCss = fs.readFileSync("css/paper.css", "utf8");
  assert.ok(paperCss.includes("has-desktop-sidebar"), "css/paper.css must include desktop sidebar layout rule");

  const uiJs = fs.readFileSync("js/ui.js", "utf8");
  assert.ok(uiJs.includes("appDesktopSidebar"));
  assert.ok(uiJs.includes("paperOfflineBanner"));
  assert.ok(uiJs.includes("createExamRuntimeUI"));

  const aboutHtml = fs.readFileSync("about.html", "utf8");
  assert.ok(aboutHtml.includes("Dual-Pass Verified Bank"));
  assert.ok(aboutHtml.includes("Mistake Notebook"));

  const setupMd = fs.readFileSync("SETUP.md", "utf8");
  assert.ok(setupMd.includes("Manual Pre-Deploy Test Checklist"));
  assert.ok(setupMd.includes("firestore.indexes.json"));
});

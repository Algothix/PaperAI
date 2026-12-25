import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { buildWatermarkSvgUrl } from "../js/strict-exam.js";
import { createQuestionTimeTracker } from "../js/timetrack.js";

test("practice.html provides Strict & Simulator selector without Practice mode", () => {
  const html = fs.readFileSync(path.resolve("practice.html"), "utf8");
  assert.match(html, /data-exam-mode="strict"/);
  assert.match(html, /data-exam-mode="simulator"/);
  assert.equal(/data-exam-mode="practice"/i.test(html), false);
  assert.match(html, /examMode:\s*state\.examMode/);
});

test("JEE, NEET, and MHT-CET generators wire unified Strict runtime cleanly with zero local grading or pause", () => {
  for (const file of ["jee-generator.html", "neet-generator.html", "mht-cet-generator.html"]) {
    const html = fs.readFileSync(path.resolve(file), "utf8");
    const modMatch = html.match(/<script type="module">([\s\S]*?)<\/script>/);
    assert.ok(modMatch, `${file} missing module script`);
    execFileSync("node", ["--check", "--input-type=module"], { input: modMatch[1] });

    assert.match(html, /createGeneratorStrictBridge/, `${file} must use createGeneratorStrictBridge`);
    assert.match(html, /blindMode:\s*true/, `${file} must pass blindMode: true`);
    assert.match(html, /examMode:\s*activeExamMode/, `${file} must pass activeExamMode`);
    assert.match(html, /renderVerificationPendingBanner/, `${file} must render Verification pending banner`);
    assert.equal(html.includes("persistTestAttempt("), false, `${file} must not double-write via persistTestAttempt`);
    assert.equal(html.includes("scoreTest("), false, `${file} must grade on server, not via scoreTest`);
    assert.equal(html.includes("triggerCautionModal"), false, `${file} must use strict no-pause strike controller`);
    assert.match(html, /\$\("retryBtn"\)\.classList\.add\("hidden"\)/, `${file} must disable one-paper reset/retry`);
  }
});

test("css/paper.css defines print block during strict-exam-active and dark/light watermark layers", () => {
  const css = fs.readFileSync(path.resolve("css/paper.css"), "utf8");
  assert.match(css, /body\.strict-exam-active main\s*\{\s*display:\s*none\s*!important;/);
  assert.match(css, /\.exam-watermark-layer/);
  assert.match(css, /\.exam-deterred-select/);
});

test("buildWatermarkSvgUrl encodes label+code safely and timetrack getPerQuestionTimeSec merges seed", () => {
  const lightUrl = buildWatermarkSvgUrl("Aditya G.", "9A8B7C", false);
  const darkUrl = buildWatermarkSvgUrl("Aditya G.", "9A8B7C", true);
  assert.match(lightUrl, /data:image\/svg\+xml,/);
  assert.match(lightUrl, /%230B1D33/);
  assert.match(darkUrl, /%23E2E8F0/);
  assert.equal(lightUrl.includes("@"), false);

  let now = 10_000;
  const tr = createQuestionTimeTracker({ totalQuestions: 2, nowFn: () => now });
  tr.start();
  now = 17_000;
  const merged = tr.getPerQuestionTimeSec({ "0": 10, "1": 5 });
  assert.equal(merged["0"], 17);
  assert.equal(merged["1"], 5);
});

import test from "node:test";
import assert from "node:assert/strict";

import {
  TIMING_CLASSES,
  classifyQuestionTiming,
  analyzeAttemptTiming,
  createQuestionTimeTracker,
} from "../js/timetrack.js";
import { getExamBenchmarkSecPerQ } from "../js/exam-config.js";
import submitAttemptHandler, {
  getScoreBucketIndex,
} from "../api/_handlers/submit-attempt.js";

test("classifyQuestionTiming handles all 5 classes and custom benchmarks", () => {
  assert.equal(Object.keys(TIMING_CLASSES).length, 5);
  assert.equal(classifyQuestionTiming({ result: "skipped", timeSec: 45 }, 100), "skipped");
  assert.equal(classifyQuestionTiming({ result: "correct", timeSec: 60 }, 100), "quick-correct");
  assert.equal(classifyQuestionTiming({ result: "correct", timeSec: 100 }, 100), "quick-correct");
  assert.equal(classifyQuestionTiming({ result: "correct", timeSec: 120 }, 100), "slow-correct");
  // rushedThreshold for bench=100 is round(100 * 0.45) = 45s
  assert.equal(classifyQuestionTiming({ result: "wrong", timeSec: 20 }, 100), "rushed-wrong");
  assert.equal(classifyQuestionTiming({ result: "wrong", timeSec: 45 }, 100), "slow-wrong");
  // Custom fast benchmark (e.g. MHT-CET Maths 108s vs Bio 54s -> rushedThreshold=24s)
  assert.equal(classifyQuestionTiming({ result: "wrong", timeSec: 23 }, 54), "rushed-wrong");
  assert.equal(classifyQuestionTiming({ result: "wrong", timeSec: 25 }, 54), "slow-wrong");
});

test("analyzeAttemptTiming computes counts, subject split, slowest5, and capped insights", () => {
  const records = [
    { index: 0, subject: "Physics", topic: "Kinematics", result: "correct", timeSec: 40 },
    { index: 1, subject: "Physics", topic: "Rotational Motion", result: "wrong", timeSec: 150, answerChanges: 1 },
    { index: 2, subject: "Chemistry", topic: "Thermodynamics", result: "correct", timeSec: 110 },
    { index: 3, subject: "Chemistry", topic: "Alcohols", result: "wrong", timeSec: 15 },
    { index: 4, subject: "Maths", topic: "Vectors", result: "skipped", timeSec: 90 },
    { index: 5, subject: "Maths", topic: "Calculus", result: "wrong", timeSec: 20, answerChanges: 2 },
    { index: 6, subject: "Maths", topic: "Matrices", result: "correct", timeSec: 55 },
  ];

  const analysis = analyzeAttemptTiming(records, { benchmarkSecPerQ: 80, totalDurationSec: 480 });

  assert.equal(analysis.benchmarkSecPerQ, 80);
  assert.equal(analysis.totalTrackedSec, 480);
  assert.deepEqual(analysis.counts, {
    "quick-correct": 2, // Q1 (40s) + Q7 (55s)
    "slow-correct": 1,  // Q3 (110s)
    "rushed-wrong": 2,  // Q4 (15s) + Q6 (20s) (< 36s threshold)
    "slow-wrong": 1,    // Q2 (150s)
    skipped: 1,         // Q5 (90s)
  });

  const bySubj = Object.fromEntries(analysis.subjectSplit.map((s) => [s.subject, s]));
  assert.equal(bySubj.Physics.timeSec, 190);
  assert.equal(bySubj.Physics.avgSec, 95);
  assert.equal(bySubj.Physics.pct, Math.round((190 / 480) * 100));
  assert.equal(bySubj.Chemistry.timeSec, 125);
  assert.equal(bySubj.Maths.timeSec, 165);

  assert.equal(analysis.slowest5.length, 5);
  assert.deepEqual(
    analysis.slowest5.map((x) => x.qNum),
    [2, 3, 5, 7, 1]
  );

  assert.ok(analysis.insights.length >= 3 && analysis.insights.length <= 4);
  assert.ok(analysis.insights[0].includes("39%") || analysis.insights[0].includes("38%"));
  assert.ok(analysis.insights.some((line) => line.includes("rushed")));
  assert.ok(analysis.insights.some((line) => line.includes("fastest section")));
});

test("createQuestionTimeTracker excludes paused intervals and tracks visits & answerChanges accurately", () => {
  let now = 10000;
  const tracker = createQuestionTimeTracker({
    totalQuestions: 3,
    nowFn: () => now,
  });

  tracker.start();
  // Spend 30s on Q0
  now += 30000;
  tracker.recordAnswerChange(0, "A"); // first answer at 30s, changes=0
  tracker.recordAnswerChange(0, "A"); // same option -> still changes=0

  // Switch to Q1 and spend 20s
  tracker.recordVisit(1);
  now += 20000;

  // Pause (e.g. caution modal) for 120s — must NOT count!
  tracker.pause();
  now += 120000;
  tracker.resume();

  // Spend 25s more on Q1, answer twice, switch to Q2 briefly
  now += 25000;
  tracker.recordAnswerChange(1, "B"); // firstAnswerSec = 30+20+25 = 75s
  tracker.recordAnswerChange(1, "C"); // answerChanges = 1
  tracker.recordVisit(2);
  now += 10000;

  const finalized = tracker.finalize();
  assert.equal(finalized.length, 3);

  assert.deepEqual(finalized[0], {
    index: 0,
    timeSec: 30,
    visits: 1,
    answerChanges: 0,
    firstAnswerSec: 30,
  });
  assert.deepEqual(finalized[1], {
    index: 1,
    timeSec: 45,
    visits: 1,
    answerChanges: 1,
    firstAnswerSec: 75,
  });
  assert.deepEqual(finalized[2], {
    index: 2,
    timeSec: 10,
    visits: 1,
    answerChanges: 0,
    firstAnswerSec: null,
  });
});

test("getExamBenchmarkSecPerQ computes official or proportional pace", () => {
  assert.equal(getExamBenchmarkSecPerQ("jee", 75, 10800), 144);
  assert.equal(getExamBenchmarkSecPerQ("neet", 180, 10800), 60);
  assert.equal(getExamBenchmarkSecPerQ("mhtcet", 20, 1800), 90);
});

test("submit-attempt getScoreBucketIndex bounds and auth/origin enforcement", async () => {
  assert.equal(getScoreBucketIndex(-10), 0);
  assert.equal(getScoreBucketIndex(0), 0);
  assert.equal(getScoreBucketIndex(4.9), 0);
  assert.equal(getScoreBucketIndex(50), 10);
  assert.equal(getScoreBucketIndex(99.9), 19);
  assert.equal(getScoreBucketIndex(100), 19);
  assert.equal(getScoreBucketIndex(150), 19);

  const makeRes = () => ({
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
  });

  const prevAllowed = process.env.ALLOWED_ORIGIN;
  process.env.ALLOWED_ORIGIN = "https://paperai.example";
  try {
    const res403 = makeRes();
    await submitAttemptHandler(
      {
        method: "POST",
        headers: { origin: "https://evil.example" },
        body: { exam: "jee", scorePct: 50 },
      },
      res403
    );
    assert.equal(res403.statusCode, 403);

    const res405 = makeRes();
    await submitAttemptHandler(
      {
        method: "GET",
        headers: { origin: "https://paperai.example" },
      },
      res405
    );
    assert.equal(res405.statusCode, 405);

    const res401 = makeRes();
    await submitAttemptHandler(
      {
        method: "POST",
        headers: { origin: "https://paperai.example" },
        body: { exam: "jee", scorePct: 50 },
      },
      res401
    );
    assert.equal(res401.statusCode, 401);
  } finally {
    if (prevAllowed === undefined) delete process.env.ALLOWED_ORIGIN;
    else process.env.ALLOWED_ORIGIN = prevAllowed;
  }
});

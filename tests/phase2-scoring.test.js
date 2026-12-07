import test from "node:test";
import assert from "node:assert/strict";

import {
  ESTIMATE_DISCLAIMER,
  EXAM_CONFIG,
  estimatePercentileAndRank,
  computePaperAIPercentile,
  getExamDurationSec,
} from "../js/exam-config.js";
import {
  scoreQuestion,
  scoreTest,
  normalizeSubjectName,
  parseNumericValue,
  getCorrectLetters,
} from "../js/scoring.js";

test("JEE Main: MCQ (+4/-1) and NUMERICAL (+4/-1 official 2025/2026) scoring", () => {
  const questions = [
    { subject: "Physics", topic: "Kinematics", type: "MCQ_SINGLE", options: ["1", "2", "3", "4"], correctAnswer: "A", difficulty: "Moderate" },
    { subject: "Physics", topic: "Kinematics", type: "MCQ_SINGLE", options: ["1", "2", "3", "4"], correctAnswer: "B", difficulty: "Moderate" },
    { subject: "Maths", topic: "Calculus", type: "NUMERICAL", correctAnswer: "12.5", difficulty: "Hard" },
    { subject: "Chemistry", topic: "Mole Concept", type: "NUMERICAL", correctAnswer: "5", difficulty: "Easy" },
    { subject: "Chemistry", topic: "Thermodynamics", type: "MCQ_SINGLE", options: ["a", "b", "c", "d"], correctAnswer: "C", difficulty: "Moderate" },
  ];

  // Q0 correct (+4), Q1 wrong (-1), Q2 numeric within tolerance 12.48 (+4), Q3 numeric wrong (-1), Q4 skipped (0)
  const answers = { 0: "A", 1: "D", 2: "12.48", 3: "6" };
  const res = scoreTest("jee", questions, answers, { paper: "main" });

  assert.equal(res.score, 6);
  assert.equal(res.maxMarks, 20);
  assert.equal(res.negativeMarksLost, 2);
  assert.equal(res.correct, 2);
  assert.equal(res.wrong, 2);
  assert.equal(res.skipped, 1);
  assert.equal(res.attempted, 4);
  assert.equal(res.accuracy, 50);
  assert.ok(res.percentileEst > 0 && res.percentileEst <= 100);
  assert.ok(res.rankEst >= 1);
  assert.equal(res.estimateDisclaimer, ESTIMATE_DISCLAIMER);
});

test("JEE Advanced: MCQ_SINGLE (+3/-1), MCQ_MULTIPLE partial (+4/+3/+2/+1/-2), NUMERICAL (+4/0)", () => {
  const multiQ = {
    subject: "Physics",
    topic: "Electrostatics",
    type: "MCQ_MULTIPLE",
    options: ["opt1", "opt2", "opt3", "opt4"],
    correctAnswer: "A, B, C, D",
  };
  assert.equal(scoreQuestion("jee", multiQ, "A,B,C,D", { paper: "advanced" }).marks, 4);
  assert.equal(scoreQuestion("jee", multiQ, "A,B,C", { paper: "advanced" }).marks, 3);
  assert.equal(scoreQuestion("jee", multiQ, "A,C", { paper: "advanced" }).marks, 2);
  assert.equal(scoreQuestion("jee", multiQ, "B", { paper: "advanced" }).marks, 1);

  const threeCorrectQ = {
    subject: "Maths",
    topic: "Matrices",
    type: "MCQ_MULTIPLE",
    options: ["o1", "o2", "o3", "o4"],
    correctAnswer: "A, B, D",
  };
  assert.equal(scoreQuestion("jee", threeCorrectQ, "A,B", { paper: "advanced" }).marks, 2);
  // Picking any wrong option yields -2 regardless of partial correct selections
  const wrongMulti = scoreQuestion("jee", threeCorrectQ, "A,C", { paper: "advanced" });
  assert.equal(wrongMulti.marks, -2);
  assert.equal(wrongMulti.negativeMarks, 2);

  // Single (+3/-1) and Numerical (+4/0)
  const questions = [
    { subject: "Chemistry", topic: "Bonding", type: "MCQ_SINGLE", options: ["1", "2", "3", "4"], correctAnswer: "B" },
    { subject: "Chemistry", topic: "Equilibrium", type: "MCQ_SINGLE", options: ["1", "2", "3", "4"], correctAnswer: "A" },
    { subject: "Maths", topic: "Algebra", type: "NUMERICAL", correctAnswer: "7" },
    threeCorrectQ,
  ];
  const answers = { 0: "B", 1: "C", 2: "99", 3: "A,B" }; // +3 - 1 + 0 + 2 = 4
  const res = scoreTest("jee", questions, answers, { paper: "advanced" });
  assert.equal(res.score, 4);
  assert.equal(res.maxMarks, 14); // 3 + 3 + 4 + 4
});

test("JEE Advanced maxMarks sums per-type weights cleanly", () => {
  const questions = [
    { subject: "Physics", topic: "Optics", type: "MCQ_SINGLE", options: ["a", "b", "c", "d"], correctAnswer: "A" },
    { subject: "Maths", topic: "Vectors", type: "MCQ_MULTIPLE", options: ["a", "b", "c", "d"], correctAnswer: "A, B" },
    { subject: "Chemistry", topic: "Kinetics", type: "NUMERICAL", correctAnswer: "2" },
  ];
  const res = scoreTest("jee", questions, { 0: "A", 1: "A,B", 2: "2" }, { paper: "advanced" });
  assert.equal(res.maxMarks, 11); // 3 + 4 + 4
  assert.equal(res.score, 11);
});

test("NEET UG: +4/-1/0 across PCB subjects and official 180-minute duration", () => {
  assert.equal(getExamDurationSec("neet", 180), 180 * 60);
  const questions = [
    { subject: "Physics", topic: "Laws of Motion", options: ["1", "2", "3", "4"], correctAnswer: "A" },
    { subject: "Chemistry", topic: "Solutions", options: ["1", "2", "3", "4"], correctAnswer: "B" },
    { subject: "Botany", topic: "Cell", options: ["1", "2", "3", "4"], correctAnswer: "C" },
    { subject: "Zoology", topic: "Digestion", options: ["1", "2", "3", "4"], correctAnswer: "D" },
  ];
  const res = scoreTest("neet", questions, { 0: "A", 1: "A", 2: "C" }); // +4 -1 +4 +0 = 7
  assert.equal(res.score, 7);
  assert.equal(res.maxMarks, 16);
  assert.equal(res.negativeMarksLost, 1);
  assert.equal(res.correct, 2);
  assert.equal(res.wrong, 1);
  assert.equal(res.skipped, 1);
  assert.ok(res.rankEst >= 1);
});

test("MHT-CET: Maths (+2/0, incl. Mathematics alias), Phy/Chem/Bio (+1/0), no negative marking", () => {
  assert.equal(normalizeSubjectName("Mathematics"), "Maths");
  const questions = [
    { subject: "Physics", topic: "Rotational", options: ["a", "b", "c", "d"], correctAnswer: "A" },
    { subject: "Chemistry", topic: "Solid State", options: ["a", "b", "c", "d"], correctAnswer: "B" },
    { subject: "Mathematics", topic: "Matrices", options: ["a", "b", "c", "d"], correctAnswer: "C" },
    { subject: "Maths", topic: "Integration", options: ["a", "b", "c", "d"], correctAnswer: "D" },
  ];
  // Q0 +1, Q1 wrong (0), Q2 Maths +2, Q3 skipped (0) => score 3 / 6
  const res = scoreTest("mhtcet", questions, { 0: "A", 1: "A", 2: "C" }, { group: "PCM" });
  assert.equal(res.score, 3);
  assert.equal(res.maxMarks, 6);
  assert.equal(res.negativeMarksLost, 0);
  assert.equal(res.rankEst, null);
  assert.ok(res.percentileEst > 0 && res.percentileEst <= 100);
  assert.ok(res.subjectPercentiles.Maths != null);
  assert.equal(res.subjectBreakdown.Maths.total, 2);
  assert.equal(res.subjectBreakdown.Maths.marks, 2);
  assert.equal(res.subjectBreakdown.Maths.maxMarks, 4);
});

test("Percentile/Rank interpolation is monotonic, bounded, and returns disclaimer", () => {
  for (const [examKey, opts] of [
    ["jee", { paper: "main" }],
    ["jee", { paper: "advanced" }],
    ["neet", {}],
    ["mhtcet", { group: "PCM" }],
  ]) {
    const low = estimatePercentileAndRank(examKey, { ...opts, score: 20, maxMarks: 100 });
    const mid = estimatePercentileAndRank(examKey, { ...opts, score: 50, maxMarks: 100 });
    const high = estimatePercentileAndRank(examKey, { ...opts, score: 90, maxMarks: 100 });

    assert.equal(low.disclaimer, ESTIMATE_DISCLAIMER);
    assert.ok(low.percentileEst >= 0 && high.percentileEst <= 100);
    assert.ok(high.percentileEst >= mid.percentileEst);
    assert.ok(mid.percentileEst >= low.percentileEst);

    if (examKey !== "mhtcet") {
      assert.ok(low.rankEst >= mid.rankEst);
      assert.ok(mid.rankEst >= high.rankEst);
      assert.ok(high.rankEst >= 1);
    } else {
      assert.equal(low.rankEst, null);
    }
  }
});

test("Paper AI community percentile requires >= 30 attempts and scales cleanly", () => {
  const buckets = new Array(20).fill(0);
  buckets[10] = 29;
  assert.equal(computePaperAIPercentile({ totalAttempts: 29, buckets }, 60), null);

  const populated = new Array(20).fill(2); // 40 total attempts across 20 buckets
  const pLow = computePaperAIPercentile({ totalAttempts: 40, buckets: populated }, 12);
  const pHigh = computePaperAIPercentile({ totalAttempts: 40, buckets: populated }, 88);
  assert.ok(pLow !== null && pHigh !== null);
  assert.ok(pHigh > pLow);
  assert.ok(pLow >= 1 && pHigh <= 99.99);
});

test("Helpers: parseNumericValue and getCorrectLetters handle mixed formats", () => {
  assert.equal(parseNumericValue("  -3.25 m/s "), -3.25);
  assert.ok(Number.isNaN(parseNumericValue("")));
  assert.deepEqual(getCorrectLetters({ options: ["10", "20", "30", "40"], correctAnswer: "20" }), ["B"]);
  assert.deepEqual(getCorrectLetters({ options: ["a", "b", "c", "d"], correctAnswer: "Option A and C" }), ["A", "C"]);
  assert.equal(EXAM_CONFIG.jee.patterns.main.marking.NUMERICAL.wrong, -1);
});

test("scoreTest exposes both wrong and incorrect counts on subjectBreakdown and topicStats", () => {
  const res = scoreTest(
    "jee",
    [
      { subject: "Physics", topic: "Kinematics", type: "MCQ_SINGLE", correctAnswer: "A" },
      { subject: "Physics", topic: "Kinematics", type: "MCQ_SINGLE", correctAnswer: "B" },
    ],
    { 0: "B" },
    { paper: "main" }
  );
  assert.equal(res.subjectBreakdown.Physics.wrong, 1);
  assert.equal(res.subjectBreakdown.Physics.incorrect, 1);
  assert.equal(res.topicStats.Kinematics.wrong, 1);
  assert.equal(res.topicStats.Kinematics.incorrect, 1);
});

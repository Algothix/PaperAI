import test from "node:test";
import assert from "node:assert/strict";

import { SYLLABUS } from "../js/exam-config.js";
import {
  flattenExamSyllabus,
  scoreWeakTopics,
  buildAdaptiveDistribution,
  reconcileUserAnalytics,
} from "../js/analytics.js";
import { buildGenerationPrompt } from "../netlify/functions/_lib/prompts.js";

test("scoreWeakTopics ranks weakest chapters highest and resolves syllabus chapters", () => {
  const analytics = {
    Physics_Electrostatic_Potential: {
      subject: "Physics",
      topic: "Electrostatic Potential & Capacitance",
      attempted: 10,
      correct: 2,
      exam: "jee",
    },
    Chemistry_Thermodynamics: {
      subject: "Chemistry",
      topic: "Thermodynamics",
      attempted: 8,
      correct: 4,
      exam: "jee",
    },
    Mathematics_Integrals: {
      subject: "Mathematics",
      topic: "Integrals",
      attempted: 6,
      correct: 5,
      exam: "jee",
    },
    Botany_Cell: {
      subject: "Botany",
      topic: "Cell: The Unit of Life",
      attempted: 5,
      correct: 1,
      exam: "neet",
    },
  };

  const jeeWeak = scoreWeakTopics(analytics, { exam: "jee", syllabus: SYLLABUS.jee });
  assert.equal(jeeWeak.length, 3);
  assert.equal(jeeWeak[0].syllabusTopic, "Electrostatic Potential & Capacitance");
  assert.equal(jeeWeak[0].accuracy, 20);
  assert.equal(jeeWeak[0].needsWork, true);
  assert.equal(jeeWeak[1].syllabusTopic, "Thermodynamics");
  assert.equal(jeeWeak[2].subject, "Maths");
  assert.equal(jeeWeak[2].syllabusTopic, "Integrals");
  assert.equal(jeeWeak[2].needsWork, false);
});

test("buildAdaptiveDistribution allocates ~70% weak / ~30% reinforcement and supports cold-start + group constraints", () => {
  const analytics = {
    Physics_Electrostatics: { subject: "Physics", topic: "Electrostatics", attempted: 10, correct: 3, exam: "mhtcet" },
    Chemistry_Electrochemistry: { subject: "Chemistry", topic: "Electrochemistry", attempted: 8, correct: 3, exam: "mhtcet" },
    Biology_Biotechnology: { subject: "Biology", topic: "Biotechnology", attempted: 10, correct: 1, exam: "mhtcet" },
  };

  const pcmPlan = buildAdaptiveDistribution({
    topicAnalytics: analytics,
    exam: "mhtcet",
    syllabus: SYLLABUS.mhtcet,
    numQuestions: 20,
    allowedSubjects: ["Physics", "Chemistry", "Maths"],
    preferredTopic: "Vectors",
  });

  assert.equal(pcmPlan.mode, "weak");
  assert.equal(pcmPlan.hasHistory, true);
  assert.equal(pcmPlan.weakCount, 14);
  assert.equal(pcmPlan.reinforceCount, 6);
  assert.equal(pcmPlan.weakSharePct, 70);
  assert.equal(Boolean(pcmPlan.subjects.Biology), false);
  assert.ok(pcmPlan.subjects.Maths?.includes("Vectors"));
  const sumCounts = pcmPlan.targets.reduce((s, t) => s + t.count, 0);
  assert.equal(sumCounts, 20);

  // Cold-start fallback with empty topicAnalytics
  const coldStart = buildAdaptiveDistribution({
    topicAnalytics: {},
    exam: "neet",
    syllabus: SYLLABUS.neet,
    numQuestions: 20,
  });
  assert.equal(coldStart.hasHistory, false);
  assert.equal(coldStart.weakCount, 0);
  assert.equal(coldStart.reinforceCount, 20);
  assert.ok(Object.keys(coldStart.subjects).length >= 1);
  assert.equal(flattenExamSyllabus(SYLLABUS.jee).length > 40, true);
});

test("buildGenerationPrompt embeds adaptive focus instructions only in weak mode", () => {
  const baseConfig = {
    exam: "jee",
    paper: "main",
    classStd: "both",
    subjects: {
      Physics: ["Electrostatic Potential & Capacitance", "Current Electricity"],
    },
    numQuestions: 15,
    difficulty: "Standard JEE level",
  };

  const normalPrompt = buildGenerationPrompt(
    { ...baseConfig, mode: "normal" },
    { count: 10, subjectCounts: { Physics: 10 }, batchIndex: 0, totalBatches: 1 }
  );
  assert.equal(normalPrompt.includes("ADAPTIVE WEAK-TOPIC FOCUS"), false);

  const weakPrompt = buildGenerationPrompt(
    {
      ...baseConfig,
      mode: "weak",
      adaptiveTargets: [
        { subject: "Physics", topic: "Electrostatic Potential & Capacitance", count: 7, bucket: "weak" },
        { subject: "Physics", topic: "Current Electricity", count: 3, bucket: "reinforce" },
      ],
    },
    { count: 10, subjectCounts: { Physics: 10 }, batchIndex: 0, totalBatches: 1 }
  );
  assert.ok(weakPrompt.includes("ADAPTIVE WEAK-TOPIC FOCUS (~70% WEAK / ~30% REINFORCEMENT)"));
  assert.ok(weakPrompt.includes("Electrostatic Potential & Capacitance"));
  assert.ok(weakPrompt.includes("Current Electricity"));
});

test("reconcileUserAnalytics merges subcollection attempts and rebuilds missing stats and weak topicAnalytics", () => {
  const attemptDocs = [
    {
      id: "att_1",
      exam: "jee",
      timestamp: 2000,
      attempted: 2,
      correct: 1,
      durationSec: 120,
      totalQuestions: 2,
      accuracy: 50,
      questions: [
        { subject: "Physics", topic: "Kinematics", result: "wrong" },
        { subject: "Physics", topic: "Electrostatics", result: "correct" },
      ],
    },
    {
      id: "att_2",
      exam: "jee",
      timestamp: 1000,
      attempted: 1,
      correct: 0,
      durationSec: 60,
      totalQuestions: 1,
      accuracy: 0,
      questions: [{ subject: "Chemistry", topic: "Thermodynamics", result: "wrong" }],
    },
  ];

  const reconciled = reconcileUserAnalytics({}, attemptDocs);
  assert.equal(reconciled.testHistory.length, 2);
  assert.equal(reconciled.testHistory[0].id, "att_1");
  assert.equal(reconciled.stats.jee.testsCompleted, 2);
  assert.equal(reconciled.stats.jee.totalQuestionsAttempted, 3);
  assert.equal(reconciled.stats.jee.totalCorrect, 1);
  assert.equal(reconciled.stats.jee.totalTimeSpentSeconds, 180);
  const weak = scoreWeakTopics(reconciled.topicAnalytics, { minAttempted: 1, maxAccuracy: 64 });
  assert.equal(weak.length, 2);
  assert.ok(weak.some((w) => w.topic === "Kinematics" && w.accuracy === 0));
  assert.ok(weak.some((w) => w.topic === "Thermodynamics" && w.accuracy === 0));
});

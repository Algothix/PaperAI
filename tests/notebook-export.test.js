import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { FEATURES } from "../js/gamification-config.js";
import { buildExportModel } from "../js/notebook-export/model.js";
import {
  buildNotebookSources,
  countWords,
  byteLengthUtf8,
  formatQuestionMarkdown,
  sanitizeScienceMarkdown,
} from "../js/notebook-export/markdown.js";
import { createNotebookClient } from "../js/notebook-export/client.js";
import { exportToGeminiNotebook, isRecentExportRecord } from "../js/notebook-export/exporter.js";
import { getOrGenerateChapterSummaryWithDeps } from "../netlify/functions/chapter-summary.js";

test("model.js normalizes v1-only, v2-only, empty, multi-exam, and 40-question cap cleanly", () => {
  const fixedNow = Date.parse("2026-12-04T10:00:00Z");

  // Empty inputs behave gracefully
  const emptyModel = buildExportModel({ mistakes: [], testHistory: [], topicAnalytics: {}, now: fixedNow });
  assert.equal(emptyModel.questions.length, 0);
  assert.equal(emptyModel.subjects.length, 0);

  // v1-only input (testHistory + topicAnalytics)
  const v1Model = buildExportModel({
    testHistory: [
      {
        exam: "neet",
        timestamp: fixedNow - 5000,
        subjectBreakdown: { Botany: { attempted: 10, correct: 4 } },
        questions: [
          {
            subject: "Botany",
            topic: "Photosynthesis",
            difficulty: "Moderate",
            type: "MCQ_SINGLE",
            question: "Which pigment acts as the reaction centre in PS-I?",
            options: ["P680", "P700", "Carotene", "Xanthophyll"],
            correctAnswer: "B",
            studentAnswer: "A",
            explanation: "Step 1: PS-I absorbs at 700 nm.\nStep 2: Therefore P700.",
            timeSec: 74,
          },
        ],
      },
    ],
    topicAnalytics: {
      neet_botany_photosynthesis: {
        exam: "neet",
        subject: "Botany",
        topic: "Photosynthesis",
        attempted: 10,
        correct: 4,
      },
    },
    scopeMode: "filtered",
    now: fixedNow,
  });

  // v2-only input (mistakes + attempts for timeSec enrichment)
  const v2Model = buildExportModel({
    mistakes: [
      {
        id: "b1",
        bankId: "a".repeat(40),
        exam: "neet",
        subject: "Botany",
        topic: "Photosynthesis",
        difficulty: "Moderate",
        type: "MCQ_SINGLE",
        question: "Which pigment acts as the reaction centre in PS-I?",
        options: ["P680", "P700", "Carotene", "Xanthophyll"],
        correctAnswer: "B",
        lastGiven: "A",
        explanation: "Step 1: PS-I absorbs at 700 nm.\nStep 2: Therefore P700.",
        tag: "concept",
        resolved: false,
        lastWrongAt: fixedNow - 5000,
      },
    ],
    attempts: [
      {
        exam: "neet",
        questions: [{ bankId: "a".repeat(40), timeSec: 74 }],
      },
    ],
    topicAnalytics: {
      neet_botany_photosynthesis: {
        exam: "neet",
        subject: "Botany",
        topic: "Photosynthesis",
        attempted: 10,
        correct: 4,
      },
    },
    scopeMode: "filtered",
    now: fixedNow,
  });

  // Assert identical ExportModel shape across v1 and v2
  for (const field of ["title", "exam", "examLabel", "scopeMode", "scopeKey", "totalExported", "mistakeTypeCounts"]) {
    assert.deepEqual(v1Model[field], v2Model[field], `Mismatch on ExportModel.${field}`);
  }
  assert.equal(v1Model.title, "NEET UG Weak Areas - 4 Dec 2026");
  assert.equal(v1Model.questions[0].timeSec, 74);

  // Multi-exam choice prompt
  const multiModel = buildExportModel({
    mistakes: [
      { exam: "jee", subject: "Physics", topic: "Kinematics", question: "Q1", resolved: false },
      { exam: "neet", subject: "Zoology", topic: "Digestion", question: "Q2", resolved: false },
    ],
    filters: { exam: "all" },
  });
  assert.equal(multiModel.needsExamChoice, true);
  assert.equal(multiModel.availableExams.length, 2);

  // Cap at 40 questions cleanly even for huge input (120 unresolved mistakes)
  const hugeMistakes = Array.from({ length: 120 }, (_, i) => ({
    id: `m_${i}`,
    exam: "jee",
    paper: "main",
    subject: i % 3 === 0 ? "Physics" : i % 3 === 1 ? "Chemistry" : "Maths",
    topic: `Chapter ${i % 6}`,
    question: `Question text ${i}`,
    options: ["1", "2", "3", "4"],
    correctAnswer: "A",
    lastGiven: "B",
    resolved: false,
    lastWrongAt: fixedNow - i * 1000,
  }));
  const capped = buildExportModel({ mistakes: hugeMistakes, scopeMode: "weak5", filters: { exam: "jee" }, now: fixedNow });
  assert.equal(capped.totalExported, 40);
  assert.equal(capped.title, "JEE Main Weak Areas - 4 Dec 2026");
});

test("markdown.js preserves LaTeX/SMILES/UTF-8, strips SVG & HTML, omits absent time, and splits under limits", () => {
  const dirty =
    "Find $E = mc^2$ and $$\\int_0^1 x\\,dx$$ with Ω and π for [SMILES: c1ccccc1] [SVG: <svg><circle/></svg>] <div>stray</div> ```bad";
  const cleaned = sanitizeScienceMarkdown(dirty);
  assert.ok(cleaned.includes("$E = mc^2$"));
  assert.ok(cleaned.includes("$$\\int_0^1 x\\,dx$$"));
  assert.ok(cleaned.includes("Ω and π"));
  assert.ok(cleaned.includes("```text\nSMILES: c1ccccc1\n```"));
  assert.ok(cleaned.includes("[Diagram: see Paper AI]"));
  assert.ok(!cleaned.includes("<svg") && !cleaned.includes("<div>"));
  assert.ok(cleaned.includes("\\`\\`\\`bad"));

  // Question without stored explanation or timeSec omits Time spent and outputs Solution: not available.
  const mdMissing = formatQuestionMarkdown(
    {
      chapter: "Electrostatics",
      difficulty: "Hard",
      typeLabel: "Numerical",
      question: "Compute flux $\\Phi = \\frac{q}{\\varepsilon_0}$.",
      options: [],
      givenAnswer: "5",
      correctAnswer: "10",
      mistakeTagLabel: "Calculation error",
      explanation: "",
      timeSec: null,
    },
    1
  );
  assert.ok(!mdMissing.includes("Time spent:"));
  assert.ok(mdMissing.includes("Solution: not available."));

  // Verify small word/byte limit forces multi-part subject split cleanly under cap
  const model = buildExportModel({
    mistakes: Array.from({ length: 12 }, (_, i) => ({
      id: `p_${i}`,
      exam: "jee",
      subject: "Physics",
      topic: `Optics Part ${i % 2}`,
      question: `Find focal length for test setup #${i} `.repeat(6),
      options: ["10 cm", "20 cm", "30 cm", "40 cm"],
      correctAnswer: "B",
      lastGiven: "A",
      explanation: "Apply lens maker formula step by step.",
      resolved: false,
    })),
    filters: { exam: "jee" },
  });

  const sources = buildNotebookSources(model, {}, { maxWords: 180, maxBytes: 2400 });
  assert.equal(sources[0].displayName, "00 Overview and weak chapters");
  const physParts = sources.filter((s) => s.displayName.startsWith("Physics: weak areas"));
  assert.ok(physParts.length >= 2, "Subject should split into Part 1, Part 2 under tight limits");
  for (const part of physParts) {
    assert.ok(countWords(part.content) <= 180, `Word count exceeded: ${countWords(part.content)}`);
    assert.ok(byteLengthUtf8(part.content) <= 2400, `Byte limit exceeded: ${byteLengthUtf8(part.content)}`);
  }
});

test("client.js & exporter.js handle success, 401 refresh, 403 account error, 429 backoff, partial failure retry, and 24h dedup", async () => {
  const model = buildExportModel({
    mistakes: [
      {
        id: "m1",
        exam: "jee",
        paper: "main",
        subject: "Physics",
        topic: "Gravitation",
        question: "Find escape velocity on a planet with double mass.",
        options: ["v", "sqrt(2)v", "2v", "4v"],
        correctAnswer: "B",
        lastGiven: "A",
        explanation: "v_e = sqrt(2GM/R)",
        resolved: false,
      },
      {
        id: "m2",
        exam: "jee",
        paper: "main",
        subject: "Chemistry",
        topic: "Aromaticity",
        question: "Structure [SMILES: c1ccccc1] is?",
        options: ["Aromatic", "Anti", "Non", "Radical"],
        correctAnswer: "A",
        lastGiven: "C",
        explanation: "Huckel 4n+2 rule.",
        resolved: false,
      },
    ],
    filters: { exam: "jee" },
  });

  // 1. Happy path + 429 retry + 401 token refresh
  const calls = [];
  let tokenVersion = 1;
  let simulatedStage = 0;

  const client = createNotebookClient({
    projectId: "paper-ai-1a2c9",
    baseDelayMs: 1,
    stepDelayMs: 0,
    maxRetries: 3,
    fetchFn: async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      simulatedStage += 1;
      // Fail first createNotebook with 401, retry with new token
      if (simulatedStage === 1) {
        return { ok: false, status: 401, json: async () => ({ error: { message: "Expired" } }) };
      }
      if (simulatedStage === 2) {
        assert.equal(init.headers.Authorization, "Bearer tok_v2");
        assert.equal(init.headers["x-goog-user-project"], "paper-ai-1a2c9");
        return { ok: true, status: 200, json: async () => ({ name: "notebooks/nb_123", displayName: model.title }) };
      }
      // Fail first addSource with 429, auto-retry via backoff inside client
      if (simulatedStage === 3) {
        return { ok: false, status: 429, json: async () => ({ error: { status: "RESOURCE_EXHAUSTED" } }) };
      }
      return { ok: true, status: 200, json: async () => ({ name: `notebooks/nb_123/sources/s_${simulatedStage}` }) };
    },
  });

  const savedMeta = [];
  const result = await exportToGeminiNotebook({
    exportModel: model,
    client,
    getTokenFn: async () => `tok_v${tokenVersion}`,
    refreshTokenFn: async () => `tok_v${++tokenVersion}`,
    saveExportRecordFn: async (m) => savedMeta.push(m),
  });

  assert.equal(result.notebookName, "notebooks/nb_123");
  assert.equal(result.notebookUrl, "https://notebooklm.google.com/notebook/nb_123");
  assert.equal(result.sourceCount, 3); // Overview + Physics + Chemistry
  assert.equal(savedMeta.length, 1);
  assert.equal("token" in savedMeta[0], false);
  // Check exact Gemini Notebook text_content schema
  const srcReq = calls.find((c) => c.url.endsWith("/sources"));
  assert.equal(srcReq.body.mime_type, "text/markdown");
  assert.ok(typeof srcReq.body.text_content?.content === "string");

  // 2. Partial failure then resume ONLY remaining sources on SAME notebook
  let failOnce = true;
  let createCount = 0;
  const uploadedTitles = [];
  const partialClient = createNotebookClient({
    stepDelayMs: 0,
    maxRetries: 1,
    fetchFn: async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("/notebooks")) {
        createCount += 1;
        return { ok: true, status: 200, json: async () => ({ name: "notebooks/nb_same" }) };
      }
      if (body.display_name.startsWith("Chemistry") && failOnce) {
        failOnce = false;
        return { ok: false, status: 403, json: async () => ({ error: { message: "Workspace not supported" } }) };
      }
      uploadedTitles.push(body.display_name);
      return { ok: true, status: 200, json: async () => ({ name: "notebooks/nb_same/sources/ok" }) };
    },
  });

  let caughtPartialErr = null;
  try {
    await exportToGeminiNotebook({
      exportModel: model,
      client: partialClient,
      getTokenFn: async () => "tok_ok",
    });
  } catch (err) {
    caughtPartialErr = err;
  }

  assert.equal(caughtPartialErr.code, "PERSONAL_ACCOUNT_REQUIRED");
  assert.match(caughtPartialErr.message, /personal Google accounts/i);
  assert.equal(caughtPartialErr.partialState.notebookName, "notebooks/nb_same");
  assert.deepEqual(caughtPartialErr.partialState.uploadedIndices, [0, 1]);

  // Retry remaining sources with partialState -> must NOT call createNotebook again
  const resumed = await exportToGeminiNotebook({
    exportModel: model,
    client: partialClient,
    getTokenFn: async () => "tok_ok",
    resumeState: caughtPartialErr.partialState,
  });
  assert.equal(createCount, 1, "Must never create a duplicate notebook on retry");
  assert.equal(uploadedTitles.length, 3); // 0, 1 first run + only index 2 (Chemistry) on resume
  assert.equal(resumed.notebookName, "notebooks/nb_same");

  // 3. 24h duplicate guard
  const t0 = 1_700_000_000_000;
  assert.equal(isRecentExportRecord({ notebookUrl: "https://notebooklm.google.com/notebook/x", createdAt: t0 }, t0 + 3600_000), true);
  assert.equal(isRecentExportRecord({ notebookUrl: "https://notebooklm.google.com/notebook/x", createdAt: t0 }, t0 + 25 * 3600_000), false);
});

test("chapter-summary caches results and enforces 5/day limit without breaking exports", async () => {
  const store = new Map([
    ["users/u1/private/quotas", { chapterSummary: { date: "2026-12-04", count: 5 } }],
  ]);
  const makeDocRef = (p) => ({
    path: p,
    async get() {
      const d = store.get(p);
      return { exists: d !== undefined, data: () => d };
    },
    async set(data, opts = {}) {
      const prev = opts.merge ? store.get(p) || {} : {};
      store.set(p, { ...prev, ...data });
    },
    collection(sub) {
      return { doc: (sid) => makeDocRef(`${p}/${sub}/${sid}`) };
    },
  });
  const db = {
    collection: (col) => ({
      doc: (id) => makeDocRef(`${col}/${id}`),
    }),
    async runTransaction(fn) {
      return fn({
        get: (r) => r.get(),
        set: (r, d, o) => r.set(d, o),
      });
    },
  };

  const nowMs = Date.parse("2026-12-04T10:00:00Z");

  // Uncached chapter when user already at 5/5 skips cleanly instead of failing
  const limited = await getOrGenerateChapterSummaryWithDeps({
    db,
    uid: "u1",
    exam: "jee",
    subject: "Physics",
    chapter: "Rotational Motion",
    nowMs,
  });
  assert.equal(limited.status, 200);
  assert.deepEqual(limited.body.bullets, []);
  assert.equal(limited.body.skippedReason, "daily_limit");

  // Pre-cached summary still returns even at 5/5 daily quota
  store.set("topicSummaries/jee_physics_rotational_motion", {
    bullets: ["Torque equals rate of change of angular momentum.", "Parallel axis theorem $I = I_{cm} + Md^2$."],
  });
  const cached = await getOrGenerateChapterSummaryWithDeps({
    db,
    uid: "u1",
    exam: "jee",
    subject: "Physics",
    chapter: "Rotational Motion",
    nowMs,
  });
  assert.equal(cached.status, 200);
  assert.equal(cached.body.cached, true);
  assert.equal(cached.body.bullets.length, 2);
});

test("Feature placement & token isolation acceptance checks", () => {
  assert.equal(FEATURES.notebookExport, true);

  // Only notebook.html integrates Open in Gemini Notebook; excluded from results/scorecard/progress/history
  const notebookHtml = fs.readFileSync("notebook.html", "utf8");
  assert.ok(notebookHtml.includes("initNotebookExportUI"));
  for (const excluded of ["jee-generator.html", "neet-generator.html", "mht-cet-generator.html", "progress.html", "history.html", "index.html"]) {
    const src = fs.readFileSync(excluded, "utf8");
    assert.equal(src.includes("initNotebookExportUI"), false, `${excluded} must NOT expose Gemini Notebook export`);
  }

  // Verify auth.js & exporter.js & proxy never persist or log tokens
  const authSrc = fs.readFileSync("js/notebook-export/auth.js", "utf8");
  assert.equal(/localStorage|sessionStorage|console\.(log|info|warn|error)\([^)]*token/i.test(authSrc), false);
  const proxySrc = fs.readFileSync("netlify/functions/notebook-proxy.js", "utf8");
  assert.equal(/console\.(log|info|warn|error)/.test(proxySrc), false);
});

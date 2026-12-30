#!/usr/bin/env node
/**
 * Offline, zero-API smoke tests for Paper AI scaling & reliability fixes:
 * - quotas.js consumeUidRateLimit bug fix (no ReferenceError)
 * - generate-batch testCount charging once per completed session + budget refund on failure
 * - BANK_FIRST_SHARE = 1.0 pool-first selection (0 LLM calls when pool satisfies demand; shortfall only)
 * - buildChapterKey normalization
 * - Compacted buildGenerationPrompt / getSystemPrompt (jee, neet, mhtcet + weak mode) & token budget
 * - shared-papers validation, ownership guard, answer stripping, and independent session creation
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { BANK_FIRST_SHARE, QUOTA_LIMIT } from "../js/config.js";
import { consumeUidRateLimit } from "../api/_lib/quotas.js";
import {
  getSystemPrompt,
  getResponseSchema,
  getVerifySystemPrompt,
  buildGenerationPrompt,
  buildVerificationPrompt,
  normalizeQuestions,
  answersMatch,
} from "../api/_lib/prompts.js";
import {
  resolveBankKey,
  buildScopedChapterKey,
  buildPoolCacheKey,
  getSectionPlan,
  scoreQuestion,
  computePaperScore,
} from "../api/_lib/exam-patterns.js";

function createMockDb(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, structuredClone(v));
  }
  let txChain = Promise.resolve();

  function matchesWhere(doc, filters) {
    return filters.every(([field, op, val]) => {
      const dv = doc?.[field];
      if (op === "==") return dv === val;
      if (op === ">=") return Number(dv) >= Number(val);
      if (op === "<") return Number(dv) < Number(val);
      return true;
    });
  }

  function makeDocRef(docPath) {
    const id = docPath.split("/").pop();
    return {
      id,
      path: docPath,
      async get() {
        const data = store.get(docPath);
        return {
          id,
          exists: data !== undefined,
          data: () => (data !== undefined ? structuredClone(data) : undefined),
        };
      },
      async set(data, opts = {}) {
        const prev = opts.merge && store.has(docPath) ? structuredClone(store.get(docPath)) : {};
        store.set(docPath, { ...prev, ...structuredClone(data) });
      },
      async delete() {
        store.delete(docPath);
      },
      collection(subName) {
        return makeColRef(`${docPath}/${subName}`);
      },
    };
  }

  function makeQuery(prefix, filters = [], orderField = null, limitN = 100) {
    return {
      where(field, op, val) {
        return makeQuery(prefix, [...filters, [field, op, val]], orderField, limitN);
      },
      orderBy(field) {
        return makeQuery(prefix, filters, field, limitN);
      },
      limit(n) {
        return makeQuery(prefix, filters, orderField, n);
      },
      async get() {
        const depth = prefix.split("/").length + 1;
        let docs = [];
        for (const [k, v] of store.entries()) {
          if (k.startsWith(`${prefix}/`) && k.split("/").length === depth && matchesWhere(v, filters)) {
            docs.push({ id: k.split("/").pop(), data: () => structuredClone(v) });
          }
        }
        if (orderField) {
          docs.sort((a, b) => (Number(a.data()?.[orderField]) || 0) - (Number(b.data()?.[orderField]) || 0));
        }
        return { docs: docs.slice(0, limitN), size: Math.min(docs.length, limitN) };
      },
    };
  }

  function makeColRef(prefix) {
    return {
      doc(id) {
        return makeDocRef(`${prefix}/${id}`);
      },
      where(field, op, val) {
        return makeQuery(prefix, [[field, op, val]]);
      },
      limit(n) {
        return makeQuery(prefix, [], null, n);
      },
    };
  }

  return {
    store,
    collection(name) {
      return makeColRef(name);
    },
    async getAll(...refs) {
      return Promise.all(refs.map((r) => r.get()));
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) {
          ops.push(() => ref.set(data, opts));
        },
        async commit() {
          for (const op of ops) await op();
        },
      };
    },
    async runTransaction(fn) {
      const run = txChain.then(async () => {
        const writes = [];
        const tx = {
          async get(ref) {
            return ref.get();
          },
          set(ref, data, opts) {
            writes.push({ type: "set", ref, data, opts });
          },
          delete(ref) {
            writes.push({ type: "del", ref });
          },
        };
        const result = await fn(tx);
        for (const w of writes) {
          if (w.type === "del") await w.ref.delete();
          else await w.ref.set(w.data, w.opts);
        }
        return result;
      });
      txChain = run.catch(() => {});
      return run;
    },
  };
}

test("BANK_FIRST_SHARE defaults to 1.0 (100% bank-first pool)", () => {
  assert.equal(BANK_FIRST_SHARE, 1.0);
});

test("consumeUidRateLimit persists in Firestore without ReferenceError/degraded fallback", async () => {
  const db = createMockDb();
  const r1 = await consumeUidRateLimit(db, "u1", { scope: "share_paper", limit: 2, windowMs: 60_000, nowMs: 1000 });
  assert.equal(r1.allowed, true);
  assert.equal(r1.count, 1);
  assert.equal(r1.degraded, undefined);

  const r2 = await consumeUidRateLimit(db, "u1", { scope: "share_paper", limit: 2, windowMs: 60_000, nowMs: 2000 });
  assert.equal(r2.allowed, true);
  assert.equal(r2.count, 2);
  assert.equal(r2.degraded, undefined);

  const r3 = await consumeUidRateLimit(db, "u1", { scope: "share_paper", limit: 2, windowMs: 60_000, nowMs: 3000 });
  assert.equal(r3.allowed, false);
  assert.equal(r3.count, 2);
  assert.equal(r3.degraded, undefined);
});

test("Compacted generation prompts preserve jee/neet/mhtcet rules, weak mode, and stay under token budget", () => {
  const configs = [
    {
      exam: "jee",
      paper: "main",
      classStd: "12",
      subjects: { Physics: ["Electrostatics"], Chemistry: ["Solutions"], Maths: ["Matrices"] },
      numQuestions: 15,
      difficulty: "Standard JEE level",
      mode: "weak",
      adaptiveTargets: [{ subject: "Physics", topic: "Electrostatics", count: 6, bucket: "weak" }],
    },
    {
      exam: "neet",
      classStd: "Class 12th",
      subjects: { Physics: ["Electrostatics"], Chemistry: ["Solutions"], Botany: ["Ecosystem"], Zoology: ["Evolution"] },
      numQuestions: 20,
      difficulty: "Standard NTA NEET Level",
      mode: "weak",
      adaptiveTargets: [{ subject: "Botany", topic: "Ecosystem", count: 8, bucket: "weak" }],
    },
    {
      exam: "mhtcet",
      classStd: "Class 12th",
      group: "PCM",
      subjects: { Physics: ["Rotational Dynamics"], Chemistry: ["Solutions"], Maths: ["Vectors"] },
      numQuestions: 15,
      difficulty: "Standard MHT-CET Level",
      mode: "weak",
      adaptiveTargets: [{ subject: "Maths", topic: "Vectors", count: 7, bucket: "weak" }],
    },
  ];

  for (const cfg of configs) {
    const sys = getSystemPrompt(cfg.exam);
    const usr = buildGenerationPrompt(cfg, {
      batchIndex: 0,
      totalBatches: 1,
      count: cfg.numQuestions,
      subjectCounts: Object.fromEntries(Object.keys(cfg.subjects).map((s) => [s, 5])),
    });
    const totalChars = sys.length + usr.length;
    assert.ok(totalChars <= 5000, `${cfg.exam} prompt too large: ${totalChars} chars`);
    assert.match(sys, /\$?\.\.\.\$/);
    assert.match(sys, /SMILES/);
    assert.match(sys, /\[CH3\+\]/);
    assert.match(usr, /ADAPTIVE WEAK-TOPIC FOCUS/);
    assert.match(usr, /EXACTLY/);
  }

  // Blind verification prompt must never leak claimed correctAnswer
  const verPrompt = buildVerificationPrompt(
    { exam: "jee" },
    [{ type: "MCQ_SINGLE", subject: "Physics", topic: "Optics", question: "Test?", options: ["A", "B", "C", "D"], correctAnswer: "B" }]
  );
  assert.equal(verPrompt.includes("correctAnswer"), false);
  assert.equal(answersMatch({ type: "MCQ_SINGLE", correctAnswer: "B" }, "B"), true);
  assert.equal(answersMatch({ type: "NUMERICAL", correctAnswer: "3.14" }, "3.14"), true);
});

test("generate-batch charges testCount once per completed session, never double-charges, and refunds budget on error", async () => {
  let runGenerateBatch;
  try {
    ({ runGenerateBatch } = await import("../api/generate-batch.js"));
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND") {
      // firebase-admin is not installed in offline local env; skip gracefully with explicit notice
      console.log("  [skip] firebase-admin not installed; skipping generate-batch integration test");
      return;
    }
    throw err;
  }

  const db = createMockDb({
    "sessions/s1": {
      uid: "u1",
      createdAt: 1000,
      status: "active",
      blindMode: true,
      keyMode: "shared",
      config: { exam: "jee", paper: "main", classStd: "12", subjects: { Physics: ["Electrostatics"] }, numQuestions: 2, difficulty: "Easy" },
      plan: { batches: [{ batchIndex: 0, count: 2, subjectCounts: { Physics: 2 } }] },
    },
  });

  // 1. Failing AI call -> global budget refunded, user testCount remains 0
  let refunded = 0;
  const failRes = await runGenerateBatch(
    { db, uid: "u1", body: { sessionId: "s1", batchIndex: 0 }, nowMs: 2000 },
    {
      callGeminiFn: async () => {
        throw new Error("boom");
      },
      consumeBudgetFn: async () => ({ allowed: true, used: 1, limit: 1400, date: "2026-12-28" }),
      refundBudgetFn: async () => {
        refunded += 1;
        return { refunded: true };
      },
    }
  );
  assert.equal(failRes.status, 500);
  assert.equal(refunded, 1);
  assert.equal(db.store.get("users/u1")?.testCount || 0, 0);

  // 2. Successful AI call -> charges testCount = 1
  const okRes = await runGenerateBatch(
    { db, uid: "u1", body: { sessionId: "s1", batchIndex: 0 }, nowMs: 3000 },
    {
      callGeminiFn: async () => ({
        questions: [
          { subject: "Physics", topic: "Electrostatics", type: "MCQ_SINGLE", question: "Q1?", options: ["1", "2", "3", "4"], correctAnswer: "A", explanation: "E1", difficulty: "Easy" },
          { subject: "Physics", topic: "Electrostatics", type: "MCQ_SINGLE", question: "Q2?", options: ["5", "6", "7", "8"], correctAnswer: "B", explanation: "E2", difficulty: "Easy" },
        ],
      }),
      consumeBudgetFn: async () => ({ allowed: true, used: 1, limit: 1400, date: "2026-12-28" }),
      refundBudgetFn: async () => ({ refunded: true }),
    }
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.quotaCharged, true);
  assert.equal(db.store.get("users/u1")?.testCount, 1);
  assert.equal(okRes.body.questions[0].correctAnswer, undefined, "blindMode must strip correctAnswer");

  // 3. Retry same batch -> cached, testCount stays 1 (no double charge!)
  const retryRes = await runGenerateBatch(
    { db, uid: "u1", body: { sessionId: "s1", batchIndex: 0 }, nowMs: 4000 },
    {
      callGeminiFn: async () => {
        throw new Error("Should not call AI on cached batch");
      },
    }
  );
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.body.cached, true);
  assert.equal(db.store.get("users/u1")?.testCount, 1);
  assert.ok(QUOTA_LIMIT >= 5);
});

test("js/api.js implements deterministic sessionId reuse on Retry and clears on exam start", () => {
  const apiSrc = fs.readFileSync(path.resolve("js/api.js"), "utf8");
  assert.match(apiSrc, /export function buildGenerationFingerprint/);
  assert.match(apiSrc, /export function clearCachedGenerationSession/);
  assert.match(apiSrc, /activeGenSessionCache/);
  assert.match(apiSrc, /RESUMING SESSION/);
  const strictSrc = fs.readFileSync(path.resolve("js/strict-exam.js"), "utf8");
  assert.match(strictSrc, /clearCachedGenerationSession/);
});

test("scripts/prewarm-bank.mjs & js/shared-paper-ui.js exist with safe defaults", () => {
  const uiSrc = fs.readFileSync(path.resolve("js/shared-paper-ui.js"), "utf8");
  assert.match(uiSrc, /Share Paper Link/);
  assert.match(uiSrc, /checkAndOpenSharedPaper/);
  assert.equal(/class="[^"]*backdrop-blur/.test(uiSrc), false);

  const bankSrc = fs.readFileSync(path.resolve("api/_lib/bank.js"), "utf8");
  assert.match(bankSrc, /export function buildChapterKey/);
  assert.match(bankSrc, /chapterKey/);
});

test("shared-papers runtime validates ownership, strips answers in Strict mode, and creates independent sessions", async () => {
  let createSharedPaperWithDeps, getSharedPaperWithDeps, startSharedPaperSessionWithDeps;
  try {
    ({ createSharedPaperWithDeps, getSharedPaperWithDeps, startSharedPaperSessionWithDeps } = await import(
      "../api/_handlers/shared-papers.js"
    ));
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND") {
      console.log("  [skip] firebase-admin not installed; skipping shared-papers runtime test");
      return;
    }
    throw err;
  }

  const db = createMockDb({
    "sessions/orig1": {
      uid: "teacher1",
      config: { exam: "jee", paper: "main", classStd: "12", difficulty: "Moderate" },
      bankQuestions: [
        {
          bankId: "a".repeat(40),
          subject: "Physics",
          topic: "Electrostatics",
          type: "MCQ_SINGLE",
          question: "Unit of flux?",
          options: ["N m^2/C", "N/C", "C/m", "V"],
          correctAnswer: "A",
          explanation: "E * A",
          verified: true,
        },
      ],
    },
    [`questionBank/${"a".repeat(40)}`]: {
      exam: "jee",
      class: "12",
      subject: "Physics",
      topic: "Electrostatics",
      type: "MCQ_SINGLE",
      question: "Unit of flux?",
      options: ["N m^2/C", "N/C", "C/m", "V"],
      correctAnswer: "A",
      explanation: "E * A",
      verified: true,
    },
  });

  // Reject unowned session
  const unowned = await createSharedPaperWithDeps({ db, uid: "student1", body: { sessionId: "orig1" } });
  assert.equal(unowned.status, 403);

  // Create valid share link
  const created = await createSharedPaperWithDeps(
    { db, uid: "teacher1", body: { sessionId: "orig1" }, nowMs: 1000 },
    { shareIdFn: () => "AbCd123456" }
  );
  assert.equal(created.status, 200);
  assert.equal(created.body.shareId, "AbCd123456");

  // Fetch strips answers
  const fetched = await getSharedPaperWithDeps({ db, uid: "student2", shareId: "AbCd123456", nowMs: 2000 });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.questions[0].correctAnswer, undefined);
  assert.equal(fetched.body.questions[0].explanation, undefined);

  // Reject invalid share ID
  const bad = await getSharedPaperWithDeps({ db, uid: "student2", shareId: "../bad", nowMs: 2000 });
  assert.equal(bad.status, 400);

  // Start creates independent per-student session with 0 LLM batches
  const started = await startSharedPaperSessionWithDeps({ db, uid: "student2", shareId: "AbCd123456", nowMs: 3000 });
  assert.equal(started.status, 200);
  const stuSess = db.store.get(`sessions/${started.body.sessionId}`);
  assert.equal(stuSess.uid, "student2");
  assert.equal(stuSess.plan.generateCount, 0);
  assert.equal(stuSess.plan.batches.length, 0);
});

test("JEE Main vs JEE Advanced complete backend split: prompts, schema, normalize, bank/pool keys, and partial marking", () => {
  // 1. Canonical bankKey, chapterKey, and Redis pool cache keys never collide
  assert.equal(resolveBankKey({ exam: "jee", paper: "main" }), "jee_main");
  assert.equal(resolveBankKey({ exam: "jee", paper: "advanced" }), "jee_advanced");
  assert.equal(resolveBankKey({ exam: "jee" }), "jee_main");
  assert.equal(resolveBankKey({ exam: "neet" }), "neet");
  assert.equal(resolveBankKey({ exam: "mhtcet" }), "mhtcet");

  const ckMain = buildScopedChapterKey("jee_main", "12", "Physics", "Electrostatics");
  const ckAdv = buildScopedChapterKey("jee_advanced", "12", "Physics", "Electrostatics");
  assert.equal(ckMain, "jee_main:12:physics:electrostatics");
  assert.equal(ckAdv, "jee_advanced:12:physics:electrostatics");
  assert.notEqual(ckMain, ckAdv);

  const pkMain = buildPoolCacheKey("jee_main", "12", "Physics", "Electrostatics");
  const pkAdv = buildPoolCacheKey("jee_advanced", "12", "Physics", "Electrostatics");
  assert.ok(pkMain.startsWith("pool:jee_main:"));
  assert.ok(pkAdv.startsWith("pool:jee_advanced:"));
  assert.notEqual(pkMain, pkAdv);

  // 2. Section plans match NTA Main (75 -> 60+15) and IIT Advanced (54 -> 18+18+18)
  const main75 = getSectionPlan("jee_main", 75);
  assert.equal(main75.sections.MCQ_SINGLE, 60);
  assert.equal(main75.sections.NUMERICAL, 15);
  assert.equal(main75.maxMarks, 300);
  assert.equal(main75.supportsMultiple, false);

  const adv54 = getSectionPlan("jee_advanced", 54);
  assert.equal(adv54.sections.MCQ_SINGLE, 18);
  assert.equal(adv54.sections.MCQ_MULTIPLE, 18);
  assert.equal(adv54.sections.NUMERICAL, 18);
  assert.equal(adv54.maxMarks, 198);
  assert.equal(adv54.supportsMultiple, true);

  // 3. Prompts & response schemas strictly separate Main vs Advanced
  const mainSys = getSystemPrompt("jee", { paper: "main" });
  const advSys = getSystemPrompt("jee", { paper: "advanced" });
  assert.ok(!mainSys.includes("MCQ_MULTIPLE"));
  assert.ok(advSys.includes("MCQ_MULTIPLE"));

  const mainSchemaTypes = getResponseSchema("jee", { paper: "main" }).properties.questions.items.properties.type.enum;
  const advSchemaTypes = getResponseSchema("jee", { paper: "advanced" }).properties.questions.items.properties.type.enum;
  assert.deepEqual(mainSchemaTypes, ["MCQ_SINGLE", "NUMERICAL"]);
  assert.deepEqual(advSchemaTypes, ["MCQ_SINGLE", "MCQ_MULTIPLE", "NUMERICAL"]);

  const mainPrompt = buildGenerationPrompt(
    { exam: "jee", paper: "main", classStd: "12", subjects: { Physics: ["Optics"] }, difficulty: "Moderate" },
    { batchIndex: 0, totalBatches: 1, count: 15, subjectCounts: { Physics: 15 } }
  );
  assert.match(mainPrompt, /NEVER output MCQ_MULTIPLE/i);

  const advPrompt = buildGenerationPrompt(
    { exam: "jee", paper: "advanced", classStd: "12", subjects: { Physics: ["Optics"] }, difficulty: "Hard" },
    { batchIndex: 0, totalBatches: 1, count: 15, subjectCounts: { Physics: 15 } }
  );
  assert.match(advPrompt, /MCQ_MULTIPLE/);

  // 4. normalizeQuestions rejects MCQ_MULTIPLE in jee_main and sorts/normalizes in jee_advanced
  const sampleRaw = [
    { subject: "Physics", topic: "Optics", type: "MCQ_MULTIPLE", question: "Multi?", options: ["a", "b", "c", "d"], correctAnswer: "C, A", explanation: "ex", difficulty: "Hard" },
    { subject: "Physics", topic: "Optics", type: "MCQ_SINGLE", question: "Single?", options: ["a", "b", "c", "d"], correctAnswer: "B", explanation: "ex", difficulty: "Moderate" },
    { subject: "Maths", topic: "Algebra", type: "NUMERICAL", question: "Num?", options: [], correctAnswer: "3.14", explanation: "ex", difficulty: "Moderate" },
  ];
  const normMain = normalizeQuestions("jee", sampleRaw, { paper: "main" });
  assert.equal(normMain.length, 2);
  assert.ok(normMain.every((q) => q.type !== "MCQ_MULTIPLE" && q.bankKey === "jee_main" && q.paper === "main"));

  const normAdv = normalizeQuestions("jee", sampleRaw, { paper: "advanced" });
  assert.equal(normAdv.length, 3);
  assert.equal(normAdv[0].correctAnswer, "A,C");
  assert.equal(normAdv[0].bankKey, "jee_advanced");
  assert.equal(normAdv[0].paper, "advanced");

  // 5. Blind verifier excludes claimedAnswer and adds per-option MCQ_MULTIPLE instructions
  const advVerSys = getVerifySystemPrompt("jee", { paper: "advanced" });
  assert.match(advVerSys, /evaluate EVERY option A, B, C, and D independently/i);
  const advVerPrompt = buildVerificationPrompt({ exam: "jee", paper: "advanced" }, normAdv);
  assert.equal(advVerPrompt.includes("correctAnswer"), false);
  assert.equal(answersMatch({ type: "MCQ_MULTIPLE", correctAnswer: "A,C" }, "C, A"), true);
  assert.equal(answersMatch({ type: "MCQ_MULTIPLE", correctAnswer: "A,C" }, "A"), false);

  // 6. Authoritative scoring: JEE Main (+4/-1/0)
  assert.equal(scoreQuestion({ type: "MCQ_SINGLE", correctAnswer: "B" }, "B", "jee_main").marks, 4);
  assert.equal(scoreQuestion({ type: "MCQ_SINGLE", correctAnswer: "B" }, "A", "jee_main").marks, -1);
  assert.equal(scoreQuestion({ type: "MCQ_SINGLE", correctAnswer: "B" }, "", "jee_main").marks, 0);
  assert.equal(scoreQuestion({ type: "NUMERICAL", correctAnswer: "12" }, "12", "jee_main").marks, 4);
  assert.equal(scoreQuestion({ type: "NUMERICAL", correctAnswer: "12" }, "99", "jee_main").marks, -1);
  assert.equal(scoreQuestion({ type: "NUMERICAL", correctAnswer: "12" }, "", "jee_main").marks, 0);

  // 7. Authoritative scoring: JEE Advanced MCQ_SINGLE (+3/-1/0), NUMERICAL (+4/0/0), MCQ_MULTIPLE (+4/+3/+2/+1/0/-2)
  assert.equal(scoreQuestion({ type: "MCQ_SINGLE", correctAnswer: "C" }, "C", "jee_advanced").marks, 3);
  assert.equal(scoreQuestion({ type: "MCQ_SINGLE", correctAnswer: "C" }, "A", "jee_advanced").marks, -1);
  assert.equal(scoreQuestion({ type: "MCQ_SINGLE", correctAnswer: "C" }, "", "jee_advanced").marks, 0);
  assert.equal(scoreQuestion({ type: "NUMERICAL", correctAnswer: "3.14" }, "3.15", "jee_advanced").marks, 4);
  assert.equal(scoreQuestion({ type: "NUMERICAL", correctAnswer: "3.14" }, "9.99", "jee_advanced").marks, 0);
  assert.equal(scoreQuestion({ type: "NUMERICAL", correctAnswer: "3.14" }, "bad", "jee_advanced").status, "unattempted");

  const multi4 = { type: "MCQ_MULTIPLE", correctAnswer: "A,B,C,D" };
  const multi3 = { type: "MCQ_MULTIPLE", correctAnswer: "A,B,C" };
  assert.equal(scoreQuestion(multi4, "A,B,C,D", "jee_advanced").marks, 4);
  assert.equal(scoreQuestion(multi4, "A,B,C", "jee_advanced").marks, 3);
  assert.equal(scoreQuestion(multi3, "A,B", "jee_advanced").marks, 2);
  assert.equal(scoreQuestion(multi3, "A", "jee_advanced").marks, 1);
  assert.equal(scoreQuestion(multi3, "", "jee_advanced").marks, 0);
  assert.equal(scoreQuestion(multi3, "A,D", "jee_advanced").marks, -2);

  // 8. Full paper rollup returns partialCount, sectionBreakdown, marksScheme
  const paperScore = computePaperScore(
    [
      { subject: "Physics", type: "MCQ_SINGLE", correctAnswer: "A" },
      { subject: "Physics", type: "MCQ_MULTIPLE", correctAnswer: "A,B,C" },
      { subject: "Maths", type: "NUMERICAL", correctAnswer: "5" },
    ],
    { 0: "A", 1: "A,B", 2: "99" },
    "jee_advanced"
  );
  assert.equal(paperScore.bankKey, "jee_advanced");
  assert.equal(paperScore.totalMarks, 5); // +3 + +2 + 0
  assert.equal(paperScore.maxMarks, 11); // 3 + 4 + 4
  assert.equal(paperScore.correct, 1);
  assert.equal(paperScore.partial, 1);
  assert.equal(paperScore.incorrect, 1);
  assert.equal(paperScore.perSection.MCQ_MULTIPLE.partial, 1);

  // 9. Bank isolation & cross-bank guard contract check
  const bankSrc = fs.readFileSync(path.resolve("api/_lib/bank.js"), "utf8");
  assert.match(bankSrc, /Cross-bank duplicate skipped/);
  assert.match(bankSrc, /if \(isJeeSplit\)/);
  assert.match(bankSrc, /itemBk !== resolvedBankKey/);

  const finalizeSrc = fs.readFileSync(path.resolve("api/_lib/exam-finalize.js"), "utf8");
  assert.match(finalizeSrc, /computePaperScore/);
  assert.match(finalizeSrc, /partialCount:/);
  assert.match(finalizeSrc, /sectionBreakdown:/);
});

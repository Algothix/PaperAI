import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  QUOTA_LIMIT,
  QUOTA_WINDOW_HOURS,
  QUOTA_WINDOW_MS,
  BANK_FIRST_SHARE,
  EXAM_MODES,
  EXAM_MODE_DEFAULT,
  EXAM_MODE_META,
  EXAM_SYNC_INTERVAL_MS,
  EXAM_GRACE_SEC,
  SESSION_TAKEOVER_SILENCE_MS,
  VIOLATION_MAX_STRIKES,
  MISS_WEIGHTS,
  TOP_Q_MIN_ATTEMPTS,
  TOP_Q_DAILY_XP_CAP,
  VAULT_MAX_SAVED,
} from "../js/config.js";
import {
  SYLLABUS,
  CHAPTER_WEIGHTAGE,
  getChapterWeightageLevel,
  listAllChaptersForExam,
} from "../js/syllabus.js";
import {
  EXAM_CONFIG,
  SYLLABUS as REEXPORTED_SYLLABUS,
  CHAPTER_WEIGHTAGE as REEXPORTED_WEIGHTAGE,
} from "../js/exam-config.js";
import { scoreQuestion } from "../js/scoring.js";
import {
  enforceOrReadQuota,
  computeBankSubjectCaps,
  runSessionStart,
} from "../api/_handlers/session-start.js";

function createTransactionalMockDb(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, structuredClone(v));
  }
  let txChain = Promise.resolve();

  function makeDocRef(docPath) {
    return {
      id: docPath.split("/").pop(),
      path: docPath,
      async get() {
        const data = store.get(docPath);
        return {
          id: docPath.split("/").pop(),
          exists: data !== undefined,
          data: () => (data !== undefined ? structuredClone(data) : undefined),
        };
      },
      async set(data, opts = {}) {
        const prev = opts.merge && store.has(docPath) ? structuredClone(store.get(docPath)) : {};
        store.set(docPath, { ...prev, ...structuredClone(data) });
      },
      collection(subName) {
        return makeColRef(`${docPath}/${subName}`);
      },
    };
  }

  function makeColRef(prefix) {
    return {
      doc(id) {
        return makeDocRef(`${prefix}/${id}`);
      },
      limit() {
        return {
          async get() {
            const docs = [];
            const depth = prefix.split("/").length + 1;
            for (const [k, v] of store.entries()) {
              if (k.startsWith(`${prefix}/`) && k.split("/").length === depth) {
                docs.push({ id: k.split("/").pop(), data: () => structuredClone(v) });
              }
            }
            return { docs };
          },
        };
      },
    };
  }

  return {
    store,
    collection(name) {
      return makeColRef(name);
    },
    async runTransaction(fn) {
      const run = txChain.then(async () => {
        const writes = [];
        const tx = {
          async get(ref) {
            return ref.get();
          },
          set(ref, data, opts) {
            writes.push({ ref, data, opts });
          },
        };
        const result = await fn(tx);
        for (const w of writes) {
          await w.ref.set(w.data, w.opts);
        }
        return result;
      });
      txChain = run.catch(() => {});
      return run;
    },
  };
}

test("Phase 1 shared config exports unified Strict/Simulator modes (no practice) and quota=5 / bank=0.7", () => {
  assert.equal(QUOTA_LIMIT, 5);
  assert.equal(QUOTA_WINDOW_HOURS, 6);
  assert.equal(QUOTA_WINDOW_MS, 6 * 60 * 60 * 1000);
  assert.equal(BANK_FIRST_SHARE, 0.7);
  assert.deepEqual(Object.values(EXAM_MODES), ["strict", "simulator"]);
  assert.equal(EXAM_MODE_DEFAULT, "strict");
  assert.equal("practice" in EXAM_MODE_META, false);
  assert.equal(EXAM_SYNC_INTERVAL_MS, 90_000);
  assert.equal(EXAM_GRACE_SEC, 20);
  assert.equal(SESSION_TAKEOVER_SILENCE_MS, 180_000);
  assert.equal(VIOLATION_MAX_STRIKES, 3);
  assert.equal(MISS_WEIGHTS.missRate + MISS_WEIGHTS.skipRate + MISS_WEIGHTS.weightage, 1);
  assert.equal(TOP_Q_MIN_ATTEMPTS, 20);
  assert.equal(TOP_Q_DAILY_XP_CAP, 100);
  assert.equal(VAULT_MAX_SAVED, 300);
});

test("SYLLABUS re-export matches js/syllabus.js and CHAPTER_WEIGHTAGE covers every canonical chapter", () => {
  assert.equal(SYLLABUS, REEXPORTED_SYLLABUS);
  assert.equal(CHAPTER_WEIGHTAGE, REEXPORTED_WEIGHTAGE);

  for (const exam of ["jee", "neet", "mhtcet"]) {
    const chapters = listAllChaptersForExam(exam);
    assert.ok(chapters.length > 20, `${exam} should list syllabus chapters`);
    for (const ch of chapters) {
      const tier = CHAPTER_WEIGHTAGE?.[exam]?.[ch.subject]?.[ch.topic];
      assert.ok(
        tier === "High" || tier === "Medium" || tier === "Low",
        `Missing/invalid CHAPTER_WEIGHTAGE for ${exam} -> ${ch.subject} -> ${ch.topic}`
      );
      assert.equal(getChapterWeightageLevel(exam, ch.subject, ch.topic), tier);
    }
  }
});

test("js/scoring.js runs cleanly in Node for MCQ_SINGLE negative marking", () => {
  const wrong = scoreQuestion(
    "jee",
    { subject: "Physics", type: "MCQ_SINGLE", correctAnswer: "B" },
    "A",
    { paper: "main" }
  );
  assert.equal(wrong.result, "wrong");
  assert.equal(wrong.marks, -1);
});

test("Quota limit 5: 6th request fails with QuotaExceededError, parallel requests cannot pass 5, and window resets after 6h", async () => {
  const t0 = Date.parse("2026-12-07T10:00:00Z");
  const db = createTransactionalMockDb();

  // 1..5 pass
  for (let i = 1; i <= 5; i++) {
    const res = await enforceOrReadQuota(db, "u1", "s@example.com", { chargeQuota: true, now: t0 + i * 1000 });
    assert.equal(res.used, i);
    assert.equal(res.limit, 5);
    assert.equal(res.remaining, 5 - i);
  }

  // 6th fails
  await assert.rejects(
    () => enforceOrReadQuota(db, "u1", "s@example.com", { chargeQuota: true, now: t0 + 10_000 }),
    (err) => err.name === "QuotaExceededError" && /Revise your mistakes|Most Missed/i.test(err.message)
  );

  // Boundary inside window (exact 6h): still blocked
  await assert.rejects(
    () => enforceOrReadQuota(db, "u1", "s@example.com", { chargeQuota: true, now: t0 + 1000 + QUOTA_WINDOW_MS }),
    (err) => err.name === "QuotaExceededError"
  );

  // Boundary past window (6h + 1ms): resets cleanly
  const afterReset = await enforceOrReadQuota(db, "u1", "s@example.com", {
    chargeQuota: true,
    now: t0 + 1000 + QUOTA_WINDOW_MS + 1,
  });
  assert.equal(afterReset.used, 1);
  assert.equal(afterReset.remaining, 4);

  // Parallel burst with 3 already used -> only 2 succeed, 6 fail atomically
  const dbBurst = createTransactionalMockDb({
    "users/u_burst": { testCount: 3, firstTestTimestamp: t0 },
  });
  const burstResults = await Promise.allSettled(
    Array.from({ length: 8 }, () =>
      enforceOrReadQuota(dbBurst, "u_burst", "b@example.com", { chargeQuota: true, now: t0 + 5000 })
    )
  );
  const okCount = burstResults.filter((r) => r.status === "fulfilled").length;
  const errCount = burstResults.filter((r) => r.status === "rejected").length;
  assert.equal(okCount, 2);
  assert.equal(errCount, 6);
  assert.equal(dbBurst.store.get("users/u_burst").testCount, 5);

  // Legacy user with testCount=8 (> 5) is blocked on write and clamped on read (no negative remaining)
  const dbLegacy = createTransactionalMockDb({
    "users/u_legacy": { testCount: 8, firstTestTimestamp: t0 },
  });
  const readLegacy = await enforceOrReadQuota(dbLegacy, "u_legacy", "", { chargeQuota: false, now: t0 + 5000 });
  assert.equal(readLegacy.used, 5);
  assert.equal(readLegacy.remaining, 0);
  await assert.rejects(
    () => enforceOrReadQuota(dbLegacy, "u_legacy", "", { chargeQuota: true, now: t0 + 5000 }),
    (err) => err.name === "QuotaExceededError"
  );
});

test("BANK_FIRST_SHARE = 0.7 splits 30Q test into 21 bank + 9 fresh AI proportionally across subjects", async () => {
  const { cap, subjectCaps } = computeBankSubjectCaps(30, { Physics: 10, Chemistry: 10, Maths: 10 }, 0.7);
  assert.equal(cap, 21);
  assert.deepEqual(subjectCaps, { Physics: 7, Chemistry: 7, Maths: 7 });

  const now = Date.parse("2026-12-07T10:00:00Z");
  const db = createTransactionalMockDb();
  let capturedLimit = null;
  let capturedSubjectTotals = null;

  const res = await runSessionStart(
    {
      db,
      uid: "u_mix",
      now,
      body: {
        exam: "jee",
        classStd: "both",
        numQuestions: 30,
        difficulty: "Moderate",
        subjects: {
          Physics: ["Kinematics"],
          Chemistry: ["Structure of Atom"],
          Maths: ["Sets"],
        },
      },
    },
    {
      readSeenIdsFn: async () => new Set(),
      appendSeenIdsFn: async () => {},
      markBankQuestionsServedFn: async () => {},
      queryBankQuestionsFn: async (_db, opts) => {
        capturedLimit = opts.limit;
        capturedSubjectTotals = opts.subjectTotals;
        const out = [];
        for (const [subj, n] of Object.entries(opts.subjectTotals)) {
          for (let i = 0; i < n; i++) {
            out.push({
              bankId: `${subj[0]}${i}`.padEnd(40, "x"),
              subject: subj,
              topic: opts.subjects[0],
              question: `Q ${subj} ${i}`,
              options: ["a", "b", "c", "d"],
              correctAnswer: "A",
            });
          }
        }
        return out;
      },
    }
  );

  assert.equal(res.status, 200);
  assert.equal(capturedLimit, 21);
  assert.deepEqual(capturedSubjectTotals, { Physics: 7, Chemistry: 7, Maths: 7 });
  assert.equal(res.body.bankQuestions.length, 21);
  assert.equal(res.body.plan.generateCount, 9);
  assert.equal(res.body.quota.limit, 5);
});

test("No leftover hardcoded quota 10 remains in active UI, server, docs, or Stitch practice screen", () => {
  const root = path.resolve(".");
  const filesToScan = [
    "index.html",
    "practice.html",
    "admin.html",
    "privacy.html",
    "terms.html",
    "SETUP.md",
    "api/_handlers/session-start.js",
    "js/config.js",
    path.join("stitch_paper_ai_test_UI Palette\uf028", "practice", "code.html"),
  ];
  const badQuotaPattern =
    /(?:QUOTA_LIMIT\s*=\s*10|\b10\s*tests?\s*(?:every|per)\s*6|10-test\s*window|of\s+(?:your\s+)?10\s+tests|\b11th\s+generation|\bquota[^/\n]{0,30}\/\s*10\b|\$\{[a-zA-Z0-9_]*[qQ]uota[a-zA-Z0-9_]*\}\s*\/\s*10|\b0\s*\/\s*10\b)/i;

  for (const rel of filesToScan) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) {
      if (rel.startsWith("stitch_")) continue;
      assert.fail(`Required file missing: ${rel}`);
    }
    const content = fs.readFileSync(full, "utf8");
    const match = content.match(badQuotaPattern);
    assert.equal(match, null, `Unexpected leftover quota 10 reference in ${rel}: ${match?.[0]}`);
  }
});

test("Firestore rules & composite indexes define Phase 1 locks and Most Missed indexes", () => {
  const rules = fs.readFileSync(path.resolve("firestore.rules"), "utf8");
  for (const snippet of [
    "match /meta/activeExam",
    "match /meta/accommodations",
    "match /meta/vaultIds",
    "match /vault/{bankId}",
    "match /topq/{bankId}",
    "match /profile/coverage",
    "match /examSessions/{sessionId}",
    "match /examKeys/{sessionId}",
    "match /integrityAudit/{docId}",
  ]) {
    assert.ok(rules.includes(snippet), `firestore.rules missing ${snippet}`);
  }

  const indexes = JSON.parse(fs.readFileSync(path.resolve("firestore.indexes.json"), "utf8"));
  const qBankIndexes = indexes.indexes.filter((i) => i.collectionGroup === "questionBank");
  assert.ok(qBankIndexes.length >= 3, "Expected rand index + 2 Most Missed indexes on questionBank");
  assert.ok(
    qBankIndexes.some((idx) => idx.fields.some((f) => f.fieldPath === "missScore" && f.order === "DESCENDING"))
  );
});

test("MHT-CET PCM & PCB topics are accepted by sanitizeSubjectsForExam and runSessionStart", async () => {
  const { sanitizeSubjectsForExam, runSessionStart } = await import("../api/_handlers/session-start.js");
  assert.ok(Array.isArray(EXAM_CONFIG.mhtcet.subjects));
  const pcm = sanitizeSubjectsForExam(
    "mhtcet",
    { Physics: ["Rotational Dynamics"], Chemistry: ["Solutions"], Maths: ["Matrices"] },
    "PCM"
  );
  assert.equal(pcm.totalSelectedTopics, 3);
  assert.deepEqual(Object.keys(pcm.subjects).sort(), ["Chemistry", "Maths", "Physics"]);

  const pcb = sanitizeSubjectsForExam("mhtcet", { Biology: ["Respiration and Circulation"] }, "PCB");
  assert.equal(pcb.totalSelectedTopics, 1);

  const db = createTransactionalMockDb({ "users/u_mht": { testCount: 0, firstTestTimestamp: Date.now() } });
  const res = await runSessionStart(
    {
      db,
      uid: "u_mht",
      body: {
        exam: "mhtcet",
        group: "PCM",
        classStd: "Class 12th",
        numQuestions: 20,
        difficulty: "Standard MHT-CET Level",
        subjects: { Physics: ["Rotational Dynamics"], Chemistry: ["Solutions"], Maths: ["Matrices"] },
      },
    },
    {
      readSeenIdsFn: async () => new Set(),
      appendSeenIdsFn: async () => {},
      queryBankQuestionsFn: async () => [],
      markBankQuestionsServedFn: async () => {},
    }
  );
  assert.equal(res.status, 200);
  assert.ok(res.body.sessionId);
});

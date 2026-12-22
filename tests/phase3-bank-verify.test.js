import test from "node:test";
import assert from "node:assert/strict";

import verifyBatchHandler from "../api/verify-batch.js";
import { buildBatchPlan, computeSubjectTotals } from "../api/_handlers/session-start.js";
import {
  VERIFY_RESPONSE_SCHEMA,
  getVerifySystemPrompt,
  buildVerificationPrompt,
  answersMatch,
} from "../api/_lib/prompts.js";
import {
  hashQuestion,
  queryBankQuestions,
  saveVerifiedQuestions,
  readSeenIds,
  appendSeenIds,
  markBankQuestionsServed,
} from "../api/_lib/bank.js";
import { renderVerifiedBadge } from "../js/ui.js";

function createMockDb(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, structuredClone(v));
  }

  function makeDocRef(path) {
    return {
      id: path.split("/").pop(),
      path,
      async get() {
        const data = store.get(path);
        return {
          id: path.split("/").pop(),
          exists: data !== undefined,
          data: () => (data !== undefined ? structuredClone(data) : undefined),
        };
      },
      async set(data, opts = {}) {
        const prev = opts.merge && store.has(path) ? structuredClone(store.get(path)) : {};
        const merged = { ...prev, ...structuredClone(data) };
        if (opts.merge && data?.stats && prev?.stats) {
          merged.stats = { ...prev.stats, ...data.stats };
        }
        store.set(path, merged);
      },
      collection(subName) {
        return makeColRef(`${path}/${subName}`);
      },
    };
  }

  function makeColRef(prefix) {
    const filters = [];
    let ord = null;
    let lim = Infinity;

    const queryObj = {
      doc(id) {
        return makeDocRef(`${prefix}/${id}`);
      },
      where(field, op, val) {
        filters.push({ field, op, val });
        return queryObj;
      },
      orderBy(field) {
        ord = field;
        return queryObj;
      },
      limit(n) {
        lim = n;
        return queryObj;
      },
      async get() {
        const depth = prefix.split("/").length + 1;
        let docs = [];
        for (const [k, v] of store.entries()) {
          if (!k.startsWith(`${prefix}/`)) continue;
          if (k.split("/").length !== depth) continue;
          let ok = true;
          for (const f of filters) {
            const val = v[f.field];
            if (f.op === "==" && val !== f.val) ok = false;
            else if (f.op === ">=" && !(val >= f.val)) ok = false;
            else if (f.op === "<" && !(val < f.val)) ok = false;
          }
          if (ok) docs.push({ id: k.split("/").pop(), data: () => structuredClone(v) });
        }
        if (ord) {
          docs.sort((a, b) => (a.data()[ord] ?? 0) - (b.data()[ord] ?? 0));
        }
        if (Number.isFinite(lim)) docs = docs.slice(0, lim);
        return { docs };
      },
    };
    return queryObj;
  }

  return {
    _store: store,
    collection: (name) => makeColRef(name),
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) {
          ops.push(() => ref.set(data, opts));
        },
        async commit() {
          for (const fn of ops) await fn();
        },
      };
    },
  };
}

test("verify-batch rejects unauthenticated calls with 401 and bad origin with 403", async () => {
  process.env.ALLOWED_ORIGIN = "https://paperai.example";
  const r401 = {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
  };
  await verifyBatchHandler(
    {
      method: "POST",
      headers: { origin: "https://paperai.example" },
      body: { sessionId: "s1", batchIndex: 0 },
    },
    r401
  );
  assert.equal(r401.statusCode, 401);

  const r403 = {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
  };
  await verifyBatchHandler(
    {
      method: "POST",
      headers: { origin: "https://attacker.example.com" },
      body: { sessionId: "s1", batchIndex: 0 },
    },
    r403
  );
  assert.equal(r403.statusCode, 403);
});

test("answersMatch handles MCQ_SINGLE, MCQ_MULTIPLE (reordered), and NUMERICAL tolerance", () => {
  assert.equal(answersMatch({ type: "MCQ_SINGLE", correctAnswer: "B" }, "b"), true);
  assert.equal(answersMatch({ type: "MCQ_SINGLE", correctAnswer: "B" }, "Option B"), true);
  assert.equal(answersMatch({ type: "MCQ_SINGLE", correctAnswer: "B" }, "C"), false);

  assert.equal(answersMatch({ type: "MCQ_MULTIPLE", correctAnswer: "A,C" }, "C, A"), true);
  assert.equal(answersMatch({ type: "MCQ_MULTIPLE", correctAnswer: "A,C" }, "A"), false);

  assert.equal(answersMatch({ type: "NUMERICAL", correctAnswer: "9.8" }, "9.82"), true);
  assert.equal(answersMatch({ type: "NUMERICAL", correctAnswer: "9.8" }, "10.0"), false);
});

test("verification prompt builder & schema are valid for all exams", () => {
  for (const exam of ["jee", "neet", "mhtcet"]) {
    assert.ok(getVerifySystemPrompt(exam).length > 80);
  }
  assert.ok(VERIFY_RESPONSE_SCHEMA.properties.results);

  const p = buildVerificationPrompt(
    { exam: "jee" },
    [
      {
        subject: "Physics",
        topic: "Kinematics",
        type: "MCQ_SINGLE",
        question: "Find v?",
        options: ["1", "2", "3", "4"],
        correctAnswer: "A",
      },
    ]
  );
  assert.match(p, /Find v\?/);
  assert.match(p, /claimedAnswer/);
});

test("bank helpers save verified questions, deduplicate by SHA-1, exclude seen IDs, and handle missing index", async () => {
  const db = createMockDb();
  const sampleQs = [
    {
      subject: "Physics",
      topic: "Kinematics",
      type: "MCQ_SINGLE",
      question: "A body falls freely from rest. Find speed after 2s.",
      options: ["10 m/s", "20 m/s", "30 m/s", "40 m/s"],
      correctAnswer: "B",
      explanation: "v = gt = 20 m/s",
      difficulty: "Moderate",
    },
    {
      subject: "Chemistry",
      topic: "Solutions",
      type: "MCQ_SINGLE",
      question: "Molarity of pure water is approximately?",
      options: ["18 M", "55.5 M", "1 M", "10 M"],
      correctAnswer: "B",
      explanation: "1000 / 18 = 55.5 M",
      difficulty: "Easy",
    },
  ];

  const savedIds = await saveVerifiedQuestions(db, sampleQs, {
    exam: "jee",
    classStd: "11",
    difficulty: "Moderate",
  });
  assert.equal(savedIds.length, 2);
  assert.equal(savedIds[0], hashQuestion(sampleQs[0].question));

  // Query all matching unseen
  const pulled1 = await queryBankQuestions(db, {
    exam: "jee",
    classStd: "11",
    subjects: ["Physics", "Chemistry"],
    topics: ["Kinematics", "Solutions"],
    limit: 5,
    excludeIds: [],
  });
  assert.equal(pulled1.length, 2);
  assert.equal(pulled1[0].verified, true);
  assert.equal(pulled1[0].fromBank, true);

  // Append seen IDs and verify exclusion
  await appendSeenIds(db, "user1", [savedIds[0]]);
  const seenAfter = await readSeenIds(db, "user1");
  assert.deepEqual(seenAfter, [savedIds[0]]);

  const pulled2 = await queryBankQuestions(db, {
    exam: "jee",
    classStd: "11",
    subjects: ["Physics", "Chemistry"],
    topics: ["Kinematics", "Solutions"],
    limit: 5,
    excludeIds: seenAfter,
  });
  assert.equal(pulled2.length, 1);
  assert.equal(pulled2[0].bankId, savedIds[1]);

  await markBankQuestionsServed(db, [savedIds[1]]);

  // Missing index fallback returns [] cleanly rather than crashing
  const brokenDb = {
    collection() {
      return {
        where() { return this; },
        orderBy() { return this; },
        limit() { return this; },
        async get() { throw new Error("FAILED_PRECONDITION: The query requires an index"); },
      };
    },
  };
  const fallback = await queryBankQuestions(brokenDb, { exam: "jee", limit: 5 });
  assert.deepEqual(fallback, []);
});

test("buildBatchPlan subtracts bankQuestions per subject and skips AI batches when bank fills 100%", () => {
  const config = {
    exam: "jee",
    numQuestions: 15,
    subjects: {
      Physics: ["Kinematics"],
      Chemistry: ["Solutions"],
      Maths: ["Matrices"],
    },
  };
  assert.deepEqual(computeSubjectTotals(config), { Physics: 5, Chemistry: 5, Maths: 5 });

  // Partial bank pull (5 Physics + 2 Maths = 7 from bank -> 8 left to generate in a single uncapped batch)
  const bankQs = [
    ...Array.from({ length: 5 }, () => ({ subject: "Physics" })),
    ...Array.from({ length: 2 }, () => ({ subject: "Maths" })),
  ];
  const partialPlan = buildBatchPlan(config, bankQs);
  assert.equal(partialPlan.bankCount, 7);
  assert.equal(partialPlan.generateCount, 8);
  assert.equal(partialPlan.totalBatches, 1);
  assert.deepEqual(partialPlan.batches[0].subjectCounts, { Chemistry: 5, Maths: 3 });

  // Large user selection (30 questions) stays in a single batch with no MAX_BATCH_SIZE cap
  const largePlan = buildBatchPlan({ ...config, numQuestions: 30 }, []);
  assert.equal(largePlan.generateCount, 30);
  assert.equal(largePlan.totalBatches, 1);
  assert.deepEqual(largePlan.batches[0].subjectCounts, { Physics: 10, Chemistry: 10, Maths: 10 });

  // Full bank pull (15/15 -> 0 AI batches)
  const fullBankQs = [
    ...Array.from({ length: 5 }, () => ({ subject: "Physics" })),
    ...Array.from({ length: 5 }, () => ({ subject: "Chemistry" })),
    ...Array.from({ length: 5 }, () => ({ subject: "Maths" })),
  ];
  const fullPlan = buildBatchPlan(config, fullBankQs);
  assert.equal(fullPlan.bankCount, 15);
  assert.equal(fullPlan.generateCount, 0);
  assert.equal(fullPlan.totalBatches, 0);
  assert.deepEqual(fullPlan.batches, []);
});

test("renderVerifiedBadge returns emerald badge only when verified is true", () => {
  const yes = renderVerifiedBadge({ verified: true });
  assert.match(yes, /Verified/);
  assert.match(yes, /Passed automated answer check\./);
  assert.equal(renderVerifiedBadge({ verified: false }), "");
  assert.equal(renderVerifiedBadge(null), "");
});

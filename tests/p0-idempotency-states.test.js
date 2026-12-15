import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  IDEMPOTENCY_TTL_MS,
  computePayloadHash,
  runWithIdempotency,
  sanitizeOutcomeForStorage,
} from "../api/_lib/idempotency.js";
import { runSessionStart } from "../api/_handlers/session-start.js";
import { runTopQuestionSubmit } from "../api/_handlers/top-question-submit.js";
import { submitFeedbackWithDeps } from "../api/_handlers/submit-feedback.js";
import { processRevisionWithDeps } from "../api/_handlers/submit-revision.js";
import { UX_STRINGS } from "../js/ux-strings.js";

function createMockDb(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, structuredClone(v));
  }
  let autoId = 0;
  let txChain = Promise.resolve();

  function deepMerge(target, src) {
    const out = structuredClone(target || {});
    for (const [k, v] of Object.entries(structuredClone(src || {}))) {
      if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
        out[k] = deepMerge(out[k], v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  function makeDocRef(docPath) {
    return {
      id: docPath.split("/").pop(),
      path: docPath,
      collection(sub) {
        return makeColRef(`${docPath}/${sub}`);
      },
      async get() {
        const d = store.get(docPath);
        return {
          id: docPath.split("/").pop(),
          exists: d !== undefined,
          data: () => (d !== undefined ? structuredClone(d) : undefined),
        };
      },
      async set(data, opts = {}) {
        if (opts.merge && store.has(docPath)) {
          store.set(docPath, deepMerge(store.get(docPath), data));
        } else {
          store.set(docPath, structuredClone(data));
        }
      },
      async update(data) {
        if (!store.has(docPath)) throw new Error("NOT_FOUND");
        store.set(docPath, deepMerge(store.get(docPath), data));
      },
      async delete() {
        store.delete(docPath);
      },
    };
  }

  function makeColRef(prefix) {
    let filters = [];
    let lim = Infinity;
    const colObj = {
      doc(id) {
        const docId = id || `auto_${++autoId}`;
        return makeDocRef(`${prefix}/${docId}`);
      },
      where(field, op, val) {
        filters.push({ field, op, val });
        return colObj;
      },
      limit(n) {
        lim = n;
        return colObj;
      },
      async get() {
        const depth = prefix.split("/").length + 1;
        const docs = [];
        for (const [k, v] of store.entries()) {
          if (k.startsWith(`${prefix}/`) && k.split("/").length === depth) {
            const matches = filters.every((f) => {
              if (f.op === "==") return v?.[f.field] === f.val;
              return true;
            });
            if (matches) {
              docs.push({ id: k.split("/").pop(), exists: true, data: () => structuredClone(v) });
            }
          }
        }
        const sliced = Number.isFinite(lim) ? docs.slice(0, lim) : docs;
        return { docs: sliced, empty: sliced.length === 0, size: sliced.length };
      },
    };
    return colObj;
  }

  return {
    store,
    collection: (name) => makeColRef(name),
    async getAll(...refs) {
      return Promise.all(refs.map((r) => r.get()));
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) { ops.push(() => ref.set(data, opts)); },
        delete(ref) { ops.push(() => ref.delete()); },
        async commit() {
          for (const op of ops) await op();
        },
      };
    },
    async runTransaction(fn) {
      const run = txChain.then(async () => {
        const ops = [];
        const tx = {
          get: (ref) => ref.get(),
          set: (ref, data, opts) => ops.push(() => ref.set(data, opts)),
          delete: (ref) => ops.push(() => ref.delete()),
        };
        const out = await fn(tx);
        for (const op of ops) await op();
        return out;
      });
      txChain = run.catch(() => {});
      return run;
    },
  };
}

test("runWithIdempotency: backward compatible when key is omitted", async () => {
  const db = createMockDb();
  let calls = 0;
  const run = () =>
    runWithIdempotency({
      db,
      uid: "u1",
      route: "test-route",
      headers: {},
      body: { a: 1 },
      executeFn: async () => ({ status: 200, body: { calls: ++calls } }),
    });

  const r1 = await run();
  const r2 = await run();
  assert.equal(r1.body.calls, 1);
  assert.equal(r2.body.calls, 2);
});

test("runWithIdempotency: double submit replays, scopes uid+route, rejects conflict, and strips secrets", async () => {
  const db = createMockDb();
  let calls = 0;
  const nowMs = 1_750_000_000_000;

  const r1 = await runWithIdempotency({
    db,
    uid: "u1",
    route: "route-a",
    headers: { "idempotency-key": "key_123456" },
    body: { x: 1, y: 2 },
    nowMs,
    executeFn: async () => {
      calls += 1;
      return {
        status: 200,
        body: {
          ok: true,
          calls,
          correctAnswer: "SECRET_SHOULD_STRIP",
          explanation: "SECRET_EXPL",
          attemptToken: "SECRET_TOK",
          nested: [{ solution: "SECRET_SOL", label: "keep" }],
        },
      };
    },
  });
  assert.equal(r1.status, 200);
  assert.equal(calls, 1);

  // Check stored idempotency doc contains zero secret keys
  const storedEntries = [...db.store.entries()].filter(([k]) => k.startsWith("idempotencyKeys/"));
  assert.equal(storedEntries.length, 1);
  const storedJson = JSON.stringify(storedEntries[0][1]);
  assert.ok(!storedJson.includes("SECRET_SHOULD_STRIP"));
  assert.ok(!storedJson.includes("SECRET_EXPL"));
  assert.ok(!storedJson.includes("SECRET_TOK"));
  assert.ok(!storedJson.includes("SECRET_SOL"));

  // Same uid + route + key + same payload (even reordered keys) replays without re-running executeFn
  const r2 = await runWithIdempotency({
    db,
    uid: "u1",
    route: "route-a",
    headers: { "idempotency-key": "key_123456" },
    body: { y: 2, x: 1 },
    nowMs: nowMs + 5000,
    executeFn: async () => {
      calls += 1;
      return { status: 200, body: { calls } };
    },
  });
  assert.equal(r2.status, 200);
  assert.equal(calls, 1);

  // Different payload under same key returns 409 IDEMPOTENCY_CONFLICT
  const conflict = await runWithIdempotency({
    db,
    uid: "u1",
    route: "route-a",
    headers: { "idempotency-key": "key_123456" },
    body: { x: 99, y: 2 },
    nowMs: nowMs + 6000,
    executeFn: async () => ({ status: 200, body: { unexpected: true } }),
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "IDEMPOTENCY_CONFLICT");

  // Different uid OR different route executes independently
  const otherUser = await runWithIdempotency({
    db,
    uid: "u2",
    route: "route-a",
    headers: { "idempotency-key": "key_123456" },
    body: { x: 1, y: 2 },
    nowMs: nowMs + 7000,
    executeFn: async () => ({ status: 200, body: { owner: "u2" } }),
  });
  assert.equal(otherUser.body.owner, "u2");

  const otherRoute = await runWithIdempotency({
    db,
    uid: "u1",
    route: "route-b",
    headers: { "idempotency-key": "key_123456" },
    body: { x: 1, y: 2 },
    nowMs: nowMs + 8000,
    executeFn: async () => ({ status: 200, body: { route: "b" } }),
  });
  assert.equal(otherRoute.body.route, "b");

  // After >24h TTL expires, key may execute freshly
  const afterExpiry = await runWithIdempotency({
    db,
    uid: "u1",
    route: "route-a",
    headers: { "idempotency-key": "key_123456" },
    body: { x: 1, y: 2 },
    nowMs: nowMs + IDEMPOTENCY_TTL_MS + 1000,
    executeFn: async () => {
      calls += 1;
      return { status: 200, body: { refreshed: true, calls } };
    },
  });
  assert.equal(afterExpiry.body.refreshed, true);
  assert.equal(calls, 2);
});

test("runWithIdempotency: concurrent requests block second caller with 409 REQUEST_IN_FLIGHT", async () => {
  const db = createMockDb();
  let releaseFirst;
  const gate = new Promise((r) => {
    releaseFirst = r;
  });

  const p1 = runWithIdempotency({
    db,
    uid: "u_conc",
    route: "conc-route",
    headers: { "idempotency-key": "conc_key_01" },
    body: { n: 1 },
    nowMs: 1000,
    executeFn: async () => {
      await gate;
      return { status: 200, body: { done: true } };
    },
  });

  // Give p1 microtask a moment to lock the doc before p2 starts
  await new Promise((r) => setTimeout(r, 15));

  const p2 = await runWithIdempotency({
    db,
    uid: "u_conc",
    route: "conc-route",
    headers: { "idempotency-key": "conc_key_01" },
    body: { n: 1 },
    nowMs: 1100,
    executeFn: async () => ({ status: 200, body: { secondShouldNotRun: true } }),
  });

  assert.equal(p2.status, 409);
  assert.equal(p2.body.code, "REQUEST_IN_FLIGHT");

  releaseFirst();
  const r1 = await p1;
  assert.equal(r1.status, 200);
  assert.equal(r1.body.done, true);
});

test("runSessionStart idempotency: retry spends quota once", async () => {
  const now = Date.UTC(2026, 6, 1, 10, 0, 0);
  const db = createMockDb({
    "users/u1": { email: "s@example.com", testTimestamps: [] },
  });

  const payload = {
    exam: "jee",
    subjects: { Physics: ["Electrostatics"] },
    numQuestions: 10,
    classStd: "12",
    difficulty: "Moderate",
  };
  const headers = { "idempotency-key": "sess_retry_key_1" };

  const res1 = await runSessionStart(
    { db, uid: "u1", email: "s@example.com", body: payload, headers, now },
    {
      readSeenIdsFn: async () => new Set(),
      queryBankQuestionsFn: async () => [],
    }
  );
  assert.equal(res1.status, 200);
  assert.equal(res1.body.quota.used, 1);

  const res2 = await runSessionStart(
    { db, uid: "u1", email: "s@example.com", body: payload, headers, now: now + 5000 },
    {
      readSeenIdsFn: async () => new Set(),
      queryBankQuestionsFn: async () => [],
    }
  );
  assert.equal(res2.status, 200);
  assert.equal(res2.body.sessionId, res1.body.sessionId);

  const uSnap = await db.collection("users").doc("u1").get();
  assert.equal(uSnap.data().testCount, 1);
});

test("runTopQuestionSubmit & submitFeedbackWithDeps idempotency: no duplicate XP or feedback", async () => {
  const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  const db = createMockDb({
    "questionBank/q_top_1": {
      exam: "jee",
      type: "MCQ_SINGLE",
      correctAnswer: "B",
      explanation: "Gauss law derivation",
      subject: "Physics",
      topic: "Electrostatics",
    },
    "users/u1/profile/gamification": { xpTotal: 0, tz: "Asia/Kolkata" },
  });

  const topHeaders = { "idempotency-key": "topq_dup_1" };
  const t1 = await runTopQuestionSubmit({
    db,
    uid: "u1",
    headers: topHeaders,
    body: { bankId: "q_top_1", given: "B" },
    nowMs,
  });
  const t2 = await runTopQuestionSubmit({
    db,
    uid: "u1",
    headers: topHeaders,
    body: { bankId: "q_top_1", given: "B" },
    nowMs: nowMs + 1000,
  });
  assert.equal(t1.status, 200);
  assert.equal(t2.status, 200);
  assert.equal(t1.body.xpAwarded, t2.body.xpAwarded);
  assert.equal(t2.body.correctAnswer, "B");
  const idemDocs = [...db.store.entries()].filter(([k]) => k.startsWith("idempotencyKeys/"));
  assert.ok(!JSON.stringify(idemDocs).includes("Gauss law derivation"));

  // Feedback double submit
  const fbHeaders = { "idempotency-key": "fb_dup_1" };
  const fbPayload = {
    rating: 5,
    category: "suggestion",
    exam: "jee_main",
    message: "Great practice engine for evening tests!",
    allowPublic: false,
    allowContact: false,
  };
  const f1 = await submitFeedbackWithDeps({ db, uid: "u1", name: "Rohan S", headers: fbHeaders, nowMs }, fbPayload);
  const f2 = await submitFeedbackWithDeps({ db, uid: "u1", name: "Rohan S", headers: fbHeaders, nowMs: nowMs + 1000 }, fbPayload);
  assert.equal(f1.statusCode, 201);
  assert.equal(f2.statusCode, 201);
  assert.equal(f1.body.id, f2.body.id);

  // Revision double submit
  await db.collection("users").doc("u1").collection("mistakes").doc("mist_1").set({ box: 0, exam: "jee" });
  let rewardCalls = 0;
  const revFn = async () => {
    rewardCalls += 1;
    return { xpAwarded: 15, streak: 1, streakGrew: true };
  };
  const rev1 = await processRevisionWithDeps({
    db,
    uid: "u1",
    reviews: [{ id: "mist_1", knewIt: true }],
    headers: { "idempotency-key": "rev_dup_1" },
    rewardsFn: revFn,
    nowMs,
  });
  const rev2 = await processRevisionWithDeps({
    db,
    uid: "u1",
    reviews: [{ id: "mist_1", knewIt: true }],
    headers: { "idempotency-key": "rev_dup_1" },
    rewardsFn: revFn,
    nowMs: nowMs + 2000,
  });
  assert.equal(rev1.status, 200);
  assert.equal(rev2.status, 200);
  assert.equal(rewardCalls, 1);
});

test("UX copy & Stitch CSS accessibility variants respect palette & target constraints", () => {
  assert.ok(UX_STRINGS.offline.examStrictBanner.includes("timer keeps running on the server"));
  assert.ok(UX_STRINGS.timeout.examBody.includes("Do not submit again"));
  const css = fs.readFileSync(path.resolve("css/paper.css"), "utf8");
  assert.ok(css.includes(".hit-target-24::after"));
  assert.ok(css.includes(".hit-target-44-mobile::after"));
  assert.ok(css.includes(".text-amber-aa"));
  assert.ok(css.includes(".bg-emerald-aa"));
  const payloadHash = computePayloadHash({ b: 2, a: 1, idempotencyKey: "ignored" });
  assert.equal(payloadHash, computePayloadHash({ a: 1, b: 2 }));
  assert.equal(sanitizeOutcomeForStorage({ ok: true, correctAnswer: "A" }).correctAnswer, undefined);
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import { TEACHER_COLLECTIONS } from "../../api/teacher/_lib/teacher-config.js";
import { runTeacherDraftSave } from "../../api/teacher/_handlers/teacher-draft-save.js";
import { runTeacherGenerate } from "../../api/teacher/_handlers/teacher-generate.js";
import { runTeacherResetAttempt } from "../../api/teacher/_handlers/teacher-reset-attempt.js";
import { runTeacherResults } from "../../api/teacher/_handlers/teacher-results.js";

function createTeacherP0Db(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, structuredClone(v));
  }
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
        if (typeof id !== "string" || !id || id.includes("/")) {
          throw new Error(`Invalid doc id: ${String(id)}`);
        }
        return makeDocRef(`${prefix}/${id}`);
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
            const ok = filters.every((f) => (f.op === "==" ? v?.[f.field] === f.val : true));
            if (ok) docs.push({ id: k.split("/").pop(), exists: true, data: () => structuredClone(v) });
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

test("teacherIdempotencyKeys collection is explicitly denied by hardened firestore.rules", () => {
  assert.equal(TEACHER_COLLECTIONS.IDEMPOTENCY, "teacherIdempotencyKeys");
  const rules = fs.readFileSync(path.resolve("firestore.rules"), "utf8");
  assert.match(rules, /match \/teacherIdempotencyKeys\/\{docId\}[\s\S]*?allow read, write: if false;/);
  assert.match(rules, /match \/\{document=\*\*\}[\s\S]*?allow read, write: if false;/);
});

test("teacher-draft-save enforces transactional version, 409 VERSION_CONFLICT, and idempotency without storing answer keys", async () => {
  const nowMs = Date.UTC(2026, 6, 1, 9, 0, 0);
  const db = createTeacherP0Db();

  const createPayload = {
    title: "Physics Mock 1",
    exam: "jee",
    classLevel: "12",
    method: "manual",
    topicsBySubject: { Physics: ["Electrostatics"] },
    questions: [
      {
        id: "q_1",
        subject: "Physics",
        topic: "Electrostatics",
        type: "MCQ_SINGLE",
        question: "Find E field inside a uniformly charged conducting shell?",
        options: ["Zero", "kQ/r^2", "kQ/R^2", "Infinite"],
        correctAnswer: "A",
        explanation: "Gauss law shows E = 0 inside conductor.",
      },
    ],
  };

  // First create with idempotencyKey
  const c1 = await runTeacherDraftSave({
    db,
    uid: "t1",
    headers: { "idempotency-key": "tdraft_new_1" },
    body: createPayload,
    nowMs,
  });
  const c2 = await runTeacherDraftSave({
    db,
    uid: "t1",
    headers: { "idempotency-key": "tdraft_new_1" },
    body: createPayload,
    nowMs: nowMs + 1000,
  });

  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);
  assert.equal(c1.body.test.id, c2.body.test.id);
  assert.equal(c1.body.test.version, 1);
  assert.equal(c2.body.questions.length, 1);
  assert.equal(c2.body.questions[0].correctAnswer, "A");

  // Weekly test_create quota charged strictly once
  const quotaDoc = [...db.store.entries()].find(([k]) => k.startsWith("teacherDraftQuotas/"));
  assert.ok(quotaDoc);
  assert.equal(quotaDoc[1].testsUsed, 1);

  // Idempotency store must NOT store answer key or explanation
  const idemDocs = [...db.store.entries()].filter(([k]) => k.startsWith("teacherIdempotencyKeys/"));
  assert.equal(idemDocs.length, 1);
  assert.ok(!JSON.stringify(idemDocs[0][1]).includes("Gauss law shows"));

  // Update with expectedVersion: 1 succeeds -> bumps to version: 2
  const testId = c1.body.test.id;
  const u1 = await runTeacherDraftSave({
    db,
    uid: "t1",
    headers: { "idempotency-key": "tdraft_upd_1" },
    body: { ...createPayload, testId, expectedVersion: 1, title: "Physics Mock 1 Rev 2" },
    nowMs: nowMs + 2000,
  });
  assert.equal(u1.status, 200);
  assert.equal(u1.body.test.version, 2);

  // Stale tab still at expectedVersion: 1 gets 409 VERSION_CONFLICT
  const stale = await runTeacherDraftSave({
    db,
    uid: "t1",
    headers: { "idempotency-key": "tdraft_stale_1" },
    body: { ...createPayload, testId, expectedVersion: 1, title: "Stale Tab Title" },
    nowMs: nowMs + 3000,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "VERSION_CONFLICT");
  assert.equal(stale.body.serverVersion, 2);
});

test("teacher-generate with idempotencyKey calls Gemini once and never stores answer keys in idempotencyKeys", async () => {
  const nowMs = Date.UTC(2026, 6, 1, 9, 0, 0);
  const db = createTeacherP0Db();
  let gemCalls = 0;

  const generateFn = async (_prompt, _schema) => {
    gemCalls += 1;
    if (gemCalls === 1) {
      return {
        questions: [
          {
            subject: "Physics",
            topic: "Electrostatics",
            type: "MCQ_SINGLE",
            difficulty: "Easy",
            question: "SI unit of charge is?",
            options: ["Coulomb", "Volt", "Watt", "Joule"],
            correctAnswer: "A",
            explanation: "Standard SI charge unit is Coulomb.",
          },
        ],
      };
    }
    return { results: [{ index: 0, verdict: "accept", solvedAnswer: "A" }] };
  };

  const payload = {
    exam: "jee",
    classLevel: "12",
    topicsBySubject: { Physics: ["Electrostatics"] },
    count: 1,
    difficulty: "Easy",
  };
  const headers = { "idempotency-key": "tgen_dup_1" };

  const g1 = await runTeacherGenerate({ db, uid: "t_gen", headers, body: payload, nowMs, generateFn });
  const g2 = await runTeacherGenerate({ db, uid: "t_gen", headers, body: payload, nowMs: nowMs + 1000, generateFn });

  assert.equal(g1.status, 200);
  assert.equal(g1.body.questions.length, 1);
  assert.equal(gemCalls, 2); // 1 gen + 1 verify for the single logical request

  assert.equal(g2.status, 200);
  assert.equal(g2.body.duplicateSuppressed, true);
  assert.deepEqual(g2.body.questions, []);

  // Idempotency doc stores zero answer keys
  const idemDocs = [...db.store.entries()].filter(([k]) => k.startsWith("teacherIdempotencyKeys/"));
  assert.equal(idemDocs.length, 1);
  assert.ok(!JSON.stringify(idemDocs[0][1]).includes("Standard SI charge unit"));
});

test("teacher-reset-attempt and teacher-results delete_result decrement counters strictly once on replay/concurrency", async () => {
  const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  const emailHash = crypto.createHash("sha256").update("stu@example.com").digest("hex");
  const db = createTeacherP0Db({
    "teacherTests/test_abc12345": {
      ownerUid: "t_own",
      title: "Test 1",
      counts: { started: 2, submitted: 2, scorePctSum: 100 },
    },
    [`teacherTests/test_abc12345/results/${emailHash}`]: {
      name: "Student 1",
      email: "stu@example.com",
      score: 40,
      scorePct: 50,
      timeTakenSec: 300,
    },
    "teacherTests/test_abc12345/stats/summary": {
      attempts: 2,
      scoreSum: 80,
      totalTimeSec: 600,
      histogram: new Array(20).fill(0).map((_, i) => (i === 10 ? 2 : 0)),
    },
  });

  // Delete concurrently twice without waiting on first promise
  const [d1, d2] = await Promise.all([
    runTeacherResults({
      db,
      uid: "t_own",
      method: "POST",
      body: { testId: "test_abc12345", action: "delete_result", emailHash, confirm: true },
      nowMs,
    }),
    runTeacherResults({
      db,
      uid: "t_own",
      method: "POST",
      body: { testId: "test_abc12345", action: "delete_result", emailHash, confirm: true },
      nowMs,
    }),
  ]);
  assert.equal(d1.status, 200);
  assert.equal(d2.status, 404);
  const tAfter = (await db.collection("teacherTests").doc("test_abc12345").get()).data();
  const sAfter = (await db.collection("teacherTests").doc("test_abc12345").collection("stats").doc("summary").get()).data();
  assert.equal(tAfter.counts.submitted, 1);
  assert.equal(sAfter.attempts, 1);

  // Reset attempt idempotency check
  const emailHash2 = crypto.createHash("sha256").update("stu2@example.com").digest("hex");
  await db.collection("teacherTests").doc("test_abc12345").collection("results").doc(emailHash2).set({
    name: "Student 2",
    scorePct: 50,
  });
  const headers = { "idempotency-key": "treset_1" };
  const r1 = await runTeacherResetAttempt({
    db,
    uid: "t_own",
    headers,
    body: { testId: "test_abc12345", emailHash: emailHash2, confirm: true },
    nowMs,
  });
  const r2 = await runTeacherResetAttempt({
    db,
    uid: "t_own",
    headers,
    body: { testId: "test_abc12345", emailHash: emailHash2, confirm: true },
    nowMs: nowMs + 1000,
  });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.body.auditId, r2.body.auditId);
  assert.equal((await db.collection("teacherTests").doc("test_abc12345").get()).data().counts.submitted, 0);
});

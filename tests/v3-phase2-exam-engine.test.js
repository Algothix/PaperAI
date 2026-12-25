import test from "node:test";
import assert from "node:assert/strict";

import {
  stripSecretsFromValue,
  hasCrossReferencingOption,
  shufflePaperForStudent,
  buildWatermarkMeta,
  evaluateIntegrityFlags,
  computeUpdatedCoverageDoc,
} from "../api/_lib/exam-engine.js";
import { runSessionStart } from "../api/_handlers/session-start.js";
import { runExamStart } from "../api/_handlers/exam-start.js";
import { runExamSync } from "../api/_handlers/exam-sync.js";
import { runExamSubmit } from "../api/exam-submit.js";
import { deleteAccountWithDeps } from "../api/delete-account.js";
import { EXAM_GRACE_SEC, SESSION_TAKEOVER_SILENCE_MS } from "../js/config.js";

function createExamMockDb(initial = {}) {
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
        const prev = store.get(docPath) || {};
        store.set(docPath, deepMerge(prev, data));
      },
      async delete() {
        store.delete(docPath);
      },
      collection(subName) {
        return makeColRef(`${docPath}/${subName}`);
      },
    };
  }

  function makeColRef(prefix) {
    const filters = [];
    let lim = Infinity;
    const colObj = {
      doc(id) {
        if (typeof id !== "string" || !id || id.includes("[object ")) {
          throw new Error(`Invalid Firestore document id: ${String(id)}`);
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
          if (!k.startsWith(`${prefix}/`) || k.split("/").length !== depth) continue;
          let ok = true;
          for (const f of filters) {
            if (f.op === "==" && v?.[f.field] !== f.val) ok = false;
          }
          if (ok) docs.push({ id: k.split("/").pop(), exists: true, data: () => structuredClone(v) });
        }
        const sliced = Number.isFinite(lim) ? docs.slice(0, lim) : docs;
        return { docs, empty: sliced.length === 0, size: sliced.length };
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
        set(ref, data, opts) {
          ops.push(() => ref.set(data, opts));
        },
        async commit() {
          for (const fn of ops) await fn();
        },
      };
    },
    async runTransaction(fn) {
      const run = txChain.then(async () => {
        const writes = [];
        const tx = {
          get: (ref) => ref.get(),
          set: (ref, data, opts) => writes.push(() => ref.set(data, opts)),
          delete: (ref) => writes.push(() => ref.delete()),
        };
        const out = await fn(tx);
        for (const w of writes) await w();
        return out;
      });
      txChain = run.catch(() => {});
      return run;
    },
  };
}

function assertNoSecretsRecursive(val, trail = "") {
  if (!val || typeof val !== "object") return;
  if (Array.isArray(val)) {
    val.forEach((item, i) => assertNoSecretsRecursive(item, `${trail}[${i}]`));
    return;
  }
  const forbidden = /^(correct_?answer|original_?correct_?answer|answer|solution|explanation|rationale|hint|answer_?key|solved_?answer|option_?order|shuffle_?map|seed)$/i;
  for (const [k, v] of Object.entries(val)) {
    assert.equal(forbidden.test(k), false, `Secret field leaked at ${trail}.${k}`);
    assertNoSecretsRecursive(v, `${trail}.${k}`);
  }
}

const SAMPLE_QUESTIONS = [
  {
    bankId: "a".repeat(40),
    subject: "Physics",
    topic: "Kinematics",
    type: "MCQ_SINGLE",
    difficulty: "Moderate",
    question: "What is acceleration due to gravity near Earth's surface?",
    options: ["4.9 m/s^2", "9.8 m/s^2", "19.6 m/s^2", "1.6 m/s^2"],
    correctAnswer: "B",
    explanation: "Standard g = 9.8 m/s^2.",
    verified: true,
    fromBank: true,
  },
  {
    bankId: "b".repeat(40),
    subject: "Physics",
    topic: "Work, Energy & Power",
    type: "MCQ_SINGLE",
    difficulty: "Easy",
    question: "Which statement is valid?",
    options: ["Work is scalar", "Energy is scalar", "Both A and B", "None of the above"],
    correctAnswer: "C",
    explanation: "Both work and energy are scalar quantities.",
    verified: true,
    fromBank: true,
  },
  {
    bankId: "c".repeat(40),
    subject: "Chemistry",
    topic: "Solutions",
    type: "MCQ_SINGLE",
    difficulty: "Easy",
    question: "Molarity of pure water is?",
    options: ["18 M", "55.5 M", "1 M", "10 M"],
    correctAnswer: "B",
    explanation: "1000/18 = 55.5 M",
    verified: true,
    fromBank: true,
  },
  {
    bankId: "d".repeat(40),
    subject: "Maths",
    topic: "Sets",
    type: "NUMERICAL",
    difficulty: "Moderate",
    question: "Number of subsets of a set with 3 elements?",
    options: [],
    correctAnswer: "8",
    explanation: "2^3 = 8",
    verified: true,
    fromBank: true,
  },
];

test("shufflePaperForStudent permutes options safely, skips cross-referencing options, and preserves grading mapping", () => {
  assert.equal(hasCrossReferencingOption(["1", "2", "Both A and B", "4"]), true);
  assert.equal(hasCrossReferencingOption(["10", "20", "30", "40"]), false);

  const { publicQuestions, keyEntries } = shufflePaperForStudent({
    questions: SAMPLE_QUESTIONS,
    seedStr: "student-seed-123",
    examKey: "jee",
  });

  assertNoSecretsRecursive(publicQuestions);
  assert.equal(publicQuestions.length, 4);
  // Section order kept canonical: Physics, Physics, Chemistry, Maths
  assert.equal(publicQuestions[0].subject, "Physics");
  assert.equal(publicQuestions[1].subject, "Physics");
  assert.equal(publicQuestions[2].subject, "Chemistry");
  assert.equal(publicQuestions[3].subject, "Maths");

  // Cross-referencing question stayed unshuffled
  const crossIdx = publicQuestions.findIndex((q) => q.bankId === "b".repeat(40));
  assert.equal(keyEntries[crossIdx].optionsShuffled, false);
  assert.deepEqual(publicQuestions[crossIdx].options, SAMPLE_QUESTIONS[1].options);
  assert.equal(keyEntries[crossIdx].correctAnswer, "C");

  // Non-cross-ref MCQ shuffled answer aligns with actual correct option text
  const kinIdx = publicQuestions.findIndex((q) => q.bankId === "a".repeat(40));
  const correctLetter = keyEntries[kinIdx].correctAnswer;
  const letterSlot = ["A", "B", "C", "D"].indexOf(correctLetter);
  assert.equal(publicQuestions[kinIdx].options[letterSlot], "9.8 m/s^2");
});

test("buildWatermarkMeta outputs First L. + short code without email or uid", () => {
  const wm = buildWatermarkMeta("Aditya Gawande", "aditya.secret@example.com", "9f8e7d6c-1234");
  assert.equal(wm.label, "Aditya G.");
  assert.equal(wm.code, "9F8E7D");
  assert.equal(wm.label.includes("@"), false);
});

test("Full Strict Exam lifecycle: session-start blindMode -> exam-start -> exam-sync -> exam-submit (zero secret leak)", async () => {
  const t0 = Date.parse("2026-12-07T10:00:00Z");
  const db = createExamMockDb({
    "users/u1/meta/accommodations": { extraMinutes: 10 },
    "questionBank/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": { ...SAMPLE_QUESTIONS[0], exam: "jee", stats: { served: 25, attempted: 24, correct: 12, skipped: 1 } },
  });

  // 1. session-start in blindMode strips bank secrets from HTTP payload
  const ssRes = await runSessionStart(
    {
      db,
      uid: "u1",
      email: "student@example.com",
      now: t0,
      body: {
        exam: "jee",
        classStd: "both",
        numQuestions: 4,
        difficulty: "Moderate",
        examMode: "strict",
        subjects: { Physics: ["Kinematics", "Work, Energy & Power"], Chemistry: ["Solutions"], Maths: ["Sets"] },
      },
    },
    {
      readSeenIdsFn: async () => new Set(),
      appendSeenIdsFn: async () => {},
      markBankQuestionsServedFn: async () => {},
      queryBankQuestionsFn: async () => SAMPLE_QUESTIONS,
    }
  );
  assert.equal(ssRes.status, 200);
  assertNoSecretsRecursive(ssRes.body);
  const sessionId = ssRes.body.sessionId;
  // Simulate generate-batch + verify-batch storing verifiedQuestions for the 30% fresh AI portion
  const bankServedCount = ssRes.body.bankQuestions.length;
  db.store.set(`sessions/${sessionId}/batches/0`, {
    batchIndex: 0,
    status: "verified",
    verifiedQuestions: SAMPLE_QUESTIONS.slice(bankServedCount),
  });

  // 2. exam-start creates examSessions + examKeys, adds +10m accommodation, returns zero secrets
  const esRes = await runExamStart(
    {
      db,
      uid: "u1",
      email: "student@example.com",
      displayName: "Riya Sharma",
      now: t0 + 1000,
      body: { sessionId, mode: "strict", deviceId: "tab-1", durationSec: 600 },
      seedGenerator: () => "fixed-seed-xyz",
    }
  );
  assert.equal(esRes.status, 200);
  assertNoSecretsRecursive(esRes.body);
  assertNoSecretsRecursive(db.store.get(`examSessions/${sessionId}`).questions);
  assert.equal(esRes.body.durationSec, 1200); // 600 + 10m (600s) extra
  assert.equal(esRes.body.watermark.label, "Riya S.");

  // 3. Starting another paper while active is blocked (409 ACTIVE_EXAM_EXISTS)
  db.store.set("sessions/other-paper", { uid: "u1", config: { exam: "jee" }, bankQuestions: SAMPLE_QUESTIONS });
  const conflictOther = await runExamStart({
    db,
    uid: "u1",
    now: t0 + 5000,
    body: { sessionId: "other-paper", mode: "strict", deviceId: "tab-2" },
  });
  assert.equal(conflictOther.status, 409);
  assert.equal(conflictOther.body.code, "ACTIVE_EXAM_EXISTS");

  // 4. Another tab opening SAME session before 3 min is blocked (409 SESSION_ACTIVE_ELSEWHERE)
  const conflictSameEarly = await runExamStart({
    db,
    uid: "u1",
    now: t0 + 5000,
    body: { sessionId, mode: "strict", deviceId: "tab-2" },
  });
  assert.equal(conflictSameEarly.status, 409);
  assert.equal(conflictSameEarly.body.code, "SESSION_ACTIVE_ELSEWHERE");

  // 5. Same tab refresh (tab-1) resumes cleanly
  const sameTabResume = await runExamStart({
    db,
    uid: "u1",
    now: t0 + 10_000,
    body: { sessionId, mode: "strict", deviceId: "tab-1" },
  });
  assert.equal(sameTabResume.status, 200);
  assert.equal(sameTabResume.body.resumed, true);
  assertNoSecretsRecursive(sameTabResume.body);

  // 6. Pick answers aligned to shuffled keys and sync on tab-1
  const keys = db.store.get(`examKeys/${sessionId}`).keys;
  const wrongFor = (k) => (k.type === "NUMERICAL" ? "999" : k.correctAnswer === "A" ? "B" : "A");
  const studentAnswers = {
    "0": keys[0].correctAnswer,
    "1": keys[1].correctAnswer,
    "2": wrongFor(keys[2]), // intentional wrong on Q2
    // Q3 skipped intentionally
  };
  const syncRes = await runExamSync({
    db,
    uid: "u1",
    now: t0 + 60_000,
    body: {
      sessionId,
      deviceId: "tab-1",
      answers: studentAnswers,
      perQuestionTimeSec: { "0": 22, "1": 18, "2": 25 },
      currentQuestion: 2,
    },
  });
  assert.equal(syncRes.status, 200);
  assert.equal(syncRes.body.moved, false);
  assert.ok(syncRes.body.remainingMs < 1200 * 1000);

  // 7. Submit & verify server grading (+4 +4 -1 +0 = +7), mistakes, coverage, and bank stats (skipped included)
  const subRes = await runExamSubmit(
    {
      db,
      uid: "u1",
      displayName: "Riya Sharma",
      now: t0 + 90_000,
      body: { sessionId, deviceId: "tab-1", answers: studentAnswers },
    },
    {
      finalizeFn: (args) =>
        import("../api/_lib/exam-finalize.js").then((m) =>
          m.finalizeExamSession({
            ...args,
            awardRewardsFn: async () => ({ xpAwarded: 45, streak: 1, xpTotal: 45 }),
          })
        ),
    }
  );
  assert.equal(subRes.status, 200);
  assert.equal(subRes.body.scoreResult.score, 7);
  assert.equal(subRes.body.scoreResult.correct, 2);
  assert.equal(subRes.body.scoreResult.wrong, 1);
  assert.equal(subRes.body.scoreResult.skipped, 1);
  assert.equal(subRes.body.solutions.length, 4);
  assert.ok(subRes.body.solutions[0].explanation.length > 0);
  assert.equal(subRes.body.rewards.xpAwarded, 45);

  // Coverage updated server-side
  const covDoc = db.store.get("users/u1/profile/coverage");
  assert.ok(covDoc.jee);

  // Mistakes persisted with resolved string ID & canonical notebook.html schema
  const mistakeKeys = [...db.store.keys()].filter((k) => k.startsWith("users/u1/mistakes/"));
  assert.equal(mistakeKeys.length, 1);
  assert.equal(mistakeKeys[0].includes("[object "), false);
  const savedMistake = db.store.get(mistakeKeys[0]);
  assert.equal(savedMistake.lastGiven, studentAnswers["2"]);
  assert.equal(savedMistake.box, 0);
  assert.equal(savedMistake.resolved, false);
  assert.equal(savedMistake.tagSource, "auto");
  assert.equal(savedMistake.wrongCount, 1);
  assert.ok(savedMistake.lastWrongAt > 0);
  assert.ok(savedMistake.nextReviewAt > 0);

  // Repeat submit is idempotent and restarting submitted paper is rejected (one attempt per paper)
  const repeatSub = await runExamSubmit({ db, uid: "u1", now: t0 + 91_000, body: { sessionId } });
  assert.equal(repeatSub.status, 200);
  assert.equal(repeatSub.body.idempotent, true);

  const retryStart = await runExamStart({ db, uid: "u1", now: t0 + 92_000, body: { sessionId, mode: "strict", deviceId: "tab-1" } });
  assert.equal(retryStart.status, 409);
  assert.equal(retryStart.body.code, "ATTEMPT_ALREADY_SUBMITTED");
});

test("Session takeover after 3 minutes marks old tab moved; post-deadline submit ignores late client answers", async () => {
  const t0 = Date.parse("2026-12-07T11:00:00Z");
  const db = createExamMockDb({
    "sessions/s_take": { uid: "u2", config: { exam: "jee" }, bankQuestions: SAMPLE_QUESTIONS },
  });

  const es = await runExamStart({
    db,
    uid: "u2",
    displayName: "Dev Patel",
    now: t0,
    body: { sessionId: "s_take", mode: "strict", deviceId: "tab-old", durationSec: 300 },
  });
  assert.equal(es.status, 200);

  const keys = db.store.get("examKeys/s_take").keys;
  await runExamSync({
    db,
    uid: "u2",
    now: t0 + 30_000,
    body: { sessionId: "s_take", deviceId: "tab-old", answers: { "0": keys[0].correctAnswer } },
  });

  // 3m + 1s silent -> tab-new takes over
  const takeover = await runExamStart({
    db,
    uid: "u2",
    now: t0 + 30_000 + SESSION_TAKEOVER_SILENCE_MS + 1000,
    body: { sessionId: "s_take", mode: "strict", deviceId: "tab-new" },
  });
  assert.equal(takeover.status, 200);
  assert.equal(takeover.body.resumed, true);

  // Old tab next sync gets moved:true
  const oldSync = await runExamSync({
    db,
    uid: "u2",
    now: t0 + 30_000 + SESSION_TAKEOVER_SILENCE_MS + 2000,
    body: { sessionId: "s_take", deviceId: "tab-old" },
  });
  assert.equal(oldSync.body.moved, true);
  assert.equal(oldSync.body.status, "moved");

  // Past deadline + grace (300s + 20s + 5s) -> late answers ignored, graded only from saved Q0!
  const lateSubmit = await runExamSubmit(
    {
      db,
      uid: "u2",
      now: t0 + (300 + EXAM_GRACE_SEC + 5) * 1000,
      body: {
        sessionId: "s_take",
        deviceId: "tab-new",
        answers: {
          "0": keys[0].correctAnswer,
          "1": keys[1].correctAnswer,
          "2": keys[2].correctAnswer,
          "3": keys[3].correctAnswer,
        },
      },
    },
    {
      finalizeFn: (args) =>
        import("../api/_lib/exam-finalize.js").then((m) =>
          m.finalizeExamSession({ ...args, awardRewardsFn: async () => ({ xpAwarded: 10 }) })
        ),
    }
  );
  assert.equal(lateSubmit.status, 200);
  assert.equal(lateSubmit.body.status, "auto_submitted");
  assert.equal(lateSubmit.body.beyondGrace, true);
  assert.equal(lateSubmit.body.scoreResult.correct, 1); // Only saved Q0 counted!
});

test("3 violations auto-submits via exam-sync & fast answers trigger verification_pending hold", async () => {
  const t0 = Date.parse("2026-12-07T12:00:00Z");
  const db = createExamMockDb({
    "sessions/s_cheat": { uid: "u3", config: { exam: "jee" }, bankQuestions: SAMPLE_QUESTIONS },
  });

  await runExamStart({
    db,
    uid: "u3",
    displayName: "Test User",
    now: t0,
    body: { sessionId: "s_cheat", mode: "strict", deviceId: "tab-c", durationSec: 600 },
  });
  const keys = db.store.get("examKeys/s_cheat").keys;

  // All 4 answers solved in 2s each + 3 violations -> auto_submitted + verification_pending hold
  const syncViol = await runExamSync(
    {
      db,
      uid: "u3",
      now: t0 + 9000,
      body: {
        sessionId: "s_cheat",
        deviceId: "tab-c",
        answers: {
          "0": keys[0].correctAnswer,
          "1": keys[1].correctAnswer,
          "2": keys[2].correctAnswer,
          "3": keys[3].correctAnswer,
        },
        perQuestionTimeSec: { "0": 2, "1": 2, "2": 2, "3": 2 },
        violationsDelta: {
          events: [
            { type: "tabSwitch", at: t0 + 2000 },
            { type: "fullscreenExit", at: t0 + 4000 },
            { type: "blur", at: t0 + 6000 },
          ],
        },
      },
    },
    {
      finalizeFn: (args) =>
        import("../api/_lib/exam-finalize.js").then((m) =>
          m.finalizeExamSession({ ...args, awardRewardsFn: async () => ({ xpAwarded: 99 }) })
        ),
    }
  );

  assert.equal(syncViol.status, 200);
  assert.equal(syncViol.body.status, "auto_submitted");
  assert.equal(syncViol.body.shouldAutoSubmit, true);
  assert.equal(syncViol.body.submission.integrity.status, "verification_pending");
  assert.equal(syncViol.body.submission.rewards.held, true);
  assert.ok(db.store.get("integrityAudit/s_cheat"));
});

test("deleteAccountWithDeps deletes examSessions, examKeys, integrityAudit, vault, and topq", async () => {
  const nowMs = Date.parse("2026-12-07T12:10:00Z");
  const db = createExamMockDb({
    "users/u_del": { email: "d@example.com" },
    "users/u_del/vault/b1": { bankId: "b1" },
    "users/u_del/topq/b2": { bankId: "b2" },
    "examSessions/ex1": { uid: "u_del" },
    "examKeys/ex1": { uid: "u_del" },
    "integrityAudit/ex1": { uid: "u_del" },
  });

  const del = await deleteAccountWithDeps(
    { db, authAdmin: null, uid: "u_del", token: { auth_time: Math.floor(nowMs / 1000) }, nowMs },
    { confirmText: "DELETE" }
  );
  assert.equal(del.statusCode, 200);
  assert.equal(del.body.done, true);
  assert.equal(db.store.has("examSessions/ex1"), false);
  assert.equal(db.store.has("examKeys/ex1"), false);
  assert.equal(db.store.has("integrityAudit/ex1"), false);
  assert.equal(db.store.has("users/u_del/vault/b1"), false);
  assert.equal(db.store.has("users/u_del/topq/b2"), false);
});

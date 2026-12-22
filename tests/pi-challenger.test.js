import test, { before, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

import apiV1Handler, { extractPiPath, resolvePiRoute } from "../api/v1/index.js";
import adminApiHandler, { extractAdminPiPath, resolveAdminPiRoute } from "../api/v1/admin/index.js";
import { readJsonBody, isValidFirestoreDocId } from "../api/_lib/http.js";
import { verifyAdmin, verifyUser, isAdminToken } from "../lib/pi/auth.js";
import { sanitizeForLlm, assertNoPii, buildBlindVerificationItem } from "../lib/pi/privacy.js";
import {
  checkLatexBalanced,
  checkNumericAnswer,
  findDuplicates,
  runStage1Checks,
  verifyQuestionBatch,
} from "../lib/pi/verify.js";
import { scorePiQuestion, scorePiExam } from "../lib/shared/marking.js";
import {
  MAX_BATCH_WRITES,
  batchImportQuestions,
  bulkUpdateQuestions,
  listQuestionsAdmin,
  promoteQuestionToBank,
} from "../lib/pi/kb.js";
import {
  createPiExamSession,
  getPiExamSession,
  recordSessionViolation,
  submitPiExamSession,
} from "../lib/pi/sessions.js";
import {
  generateQuestionsWithGroq,
  interpretPromptWithGroq,
} from "../lib/pi/groq.js";
import { QuestionSchema, normalizeQuestionDoc, fromQbpRecord } from "../lib/pi/schemas.js";
import { handleGenerateTest } from "../lib/pi/routes/tests.js";
import { handleGenerateQuestions } from "../lib/pi/routes/questions.js";
import {
  handleAdminQuestionsBulk,
  handleAdminQuestionsImport,
} from "../lib/pi/routes/admin-questions.js";
import { checkPiQuota } from "../lib/pi/quota.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

let activeMockDb = null;
let activeVerifyTokenFn = async () => ({ uid: "u_challenger", email: "student@example.com", email_verified: true });
const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

before(() => {
  if (getApps().length === 0) {
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    initializeApp({
      credential: cert({
        projectId: "paper-ai-challenger-test",
        clientEmail: "challenger@paper-ai-challenger-test.iam.gserviceaccount.com",
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
      }),
    });
  }
  activeMockDb = createMockFirestore();
  const authInst = getAuth();
  const dbInst = getFirestore();
  authInst.verifyIdToken = async (tok, checkRevoked) => activeVerifyTokenFn(tok, checkRevoked);
  dbInst.collection = (name) => activeMockDb.collection(name);
  dbInst.batch = () => activeMockDb.batch();
  dbInst.runTransaction = (fn) => activeMockDb.runTransaction(fn);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  activeMockDb = createMockFirestore();
  activeVerifyTokenFn = async () => ({ uid: "u_challenger", email: "student@example.com", email_verified: true });
});

function makeMockRes() {
  const headers = {};
  let body = "";
  return {
    statusCode: 200,
    headers,
    headersSent: false,
    setHeader(k, v) {
      headers[String(k).toLowerCase()] = v;
    },
    getHeader(k) {
      return headers[String(k).toLowerCase()];
    },
    writeHead(code, hdrs = {}) {
      this.statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) this.setHeader(k, v);
      this.headersSent = true;
    },
    write(chunk) {
      body += String(chunk);
    },
    end(chunk) {
      if (chunk !== undefined) body += String(chunk);
      this.headersSent = true;
    },
    get body() {
      return body;
    },
    json() {
      return JSON.parse(body || "{}");
    },
  };
}

/**
 * In-memory Firestore mock supporting:
 * - Nested collections/subcollections (Map-backed so __proto__ cannot collide)
 * - Transactional concurrency modes:
 *   - "occ": reads run without lock; if a document read in tx changed before commit, retries (real Firestore behavior)
 *   - "mutex": serializes transactions
 * - Batched writes tracking every batch commit size
 */
function createMockFirestore({ txMode = "occ" } = {}) {
  const store = new Map(); // path -> { data, version }
  const batchCommits = [];
  let autoIdSeq = 0;
  let txChain = Promise.resolve();

  function clone(val) {
    return val === undefined ? undefined : JSON.parse(JSON.stringify(val));
  }

  function makeSnap(docPath) {
    const entry = store.get(docPath);
    if (!entry) {
      return {
        id: docPath.split("/").pop(),
        exists: false,
        data: () => undefined,
      };
    }
    return {
      id: docPath.split("/").pop(),
      exists: true,
      _version: entry.version,
      data: () => clone(entry.data),
    };
  }

  function applySet(docPath, data, options = {}) {
    const prev = store.get(docPath);
    const nextData =
      options && options.merge && prev
        ? { ...clone(prev.data), ...clone(data) }
        : clone(data);
    store.set(docPath, {
      data: nextData,
      version: (prev?.version || 0) + 1,
    });
  }

  function makeDocRef(docPath) {
    return {
      id: docPath.split("/").pop(),
      path: docPath,
      collection(subName) {
        return makeColRef(`${docPath}/${subName}`);
      },
      async get() {
        return makeSnap(docPath);
      },
      async set(data, options = {}) {
        applySet(docPath, data, options);
      },
      async update(data) {
        const prev = store.get(docPath);
        if (!prev) throw new Error(`Doc not found: ${docPath}`);
        applySet(docPath, data, { merge: true });
      },
      async delete() {
        store.delete(docPath);
      },
    };
  }

  function makeColRef(colPath) {
    return {
      path: colPath,
      doc(id) {
        const docId = id ? String(id) : `auto_${++autoIdSeq}`;
        return makeDocRef(`${colPath}/${docId}`);
      },
      async add(data) {
        const docId = `auto_${++autoIdSeq}`;
        const ref = makeDocRef(`${colPath}/${docId}`);
        await ref.set(data);
        return ref;
      },
      where() {
        return this;
      },
      orderBy() {
        return this;
      },
      limit() {
        return this;
      },
      async get() {
        const prefix = `${colPath}/`;
        const docs = [];
        for (const [k] of store.entries()) {
          if (k.startsWith(prefix) && !k.slice(prefix.length).includes("/")) {
            docs.push(makeSnap(k));
          }
        }
        return { docs, empty: docs.length === 0 };
      },
    };
  }

  async function runOccTransaction(fn) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const readVersions = new Map();
      const pendingOps = [];
      const tx = {
        async get(ref) {
          // Yield microtask to deliberately maximize concurrent interleaving
          await Promise.resolve();
          const snap = makeSnap(ref.path);
          readVersions.set(ref.path, snap.exists ? snap._version : 0);
          return snap;
        },
        set(ref, data, options = {}) {
          pendingOps.push({ type: "set", path: ref.path, data, options });
        },
        update(ref, data) {
          pendingOps.push({ type: "update", path: ref.path, data });
        },
        delete(ref) {
          pendingOps.push({ type: "delete", path: ref.path });
        },
      };

      const result = await fn(tx);

      // Verify no read document mutated between tx.get and commit
      let conflict = false;
      for (const [p, expectedVer] of readVersions.entries()) {
        const curVer = store.get(p)?.version || 0;
        if (curVer !== expectedVer) {
          conflict = true;
          break;
        }
      }
      if (conflict) {
        await new Promise((r) => setTimeout(r, 1));
        continue;
      }

      for (const op of pendingOps) {
        if (op.type === "set") applySet(op.path, op.data, op.options);
        else if (op.type === "update") applySet(op.path, op.data, { merge: true });
        else if (op.type === "delete") store.delete(op.path);
      }
      return result;
    }
    throw new Error("Transaction aborted due to repeated contention");
  }

  async function runMutexTransaction(fn) {
    const run = txChain.then(async () => {
      const pendingOps = [];
      const tx = {
        async get(ref) {
          return makeSnap(ref.path);
        },
        set(ref, data, options = {}) {
          pendingOps.push({ type: "set", path: ref.path, data, options });
        },
        update(ref, data) {
          pendingOps.push({ type: "update", path: ref.path, data });
        },
        delete(ref) {
          pendingOps.push({ type: "delete", path: ref.path });
        },
      };
      const result = await fn(tx);
      for (const op of pendingOps) {
        if (op.type === "set") applySet(op.path, op.data, op.options);
        else if (op.type === "update") applySet(op.path, op.data, { merge: true });
        else if (op.type === "delete") store.delete(op.path);
      }
      return result;
    });
    txChain = run.catch(() => {});
    return run;
  }

  return {
    _store: store,
    _batchCommits: batchCommits,
    collection(name) {
      return makeColRef(name);
    },
    runTransaction(fn) {
      return txMode === "mutex" ? runMutexTransaction(fn) : runOccTransaction(fn);
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, options = {}) {
          ops.push({ type: "set", path: ref.path, data, options });
        },
        update(ref, data) {
          ops.push({ type: "update", path: ref.path, data });
        },
        delete(ref) {
          ops.push({ type: "delete", path: ref.path });
        },
        async commit() {
          batchCommits.push(ops.length);
          for (const op of ops) {
            if (op.type === "set") applySet(op.path, op.data, op.options);
            else if (op.type === "update") applySet(op.path, op.data, { merge: true });
            else if (op.type === "delete") store.delete(op.path);
          }
        },
      };
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Path traversal / prototype pollution / malformed JSON / oversized payloads
// ─────────────────────────────────────────────────────────────────────────────
test("1. Boundary: path traversal, %2e%2e, null bytes, __proto__/constructor, invalid doc IDs, malformed JSON, oversized body", async () => {
  const maliciousStudentPaths = [
    "sessions/__proto__",
    "sessions/constructor",
    "sessions/prototype",
    "sessions/toString",
    "sessions/valueOf",
    "sessions/.",
    "sessions/..",
    "sessions/../users",
    "sessions/%2e%2e",
    "sessions/%2e%2e/submit",
    "sessions/%252e%252e",
    "sessions/abc%00def",
    "sessions/abc\\def",
    "sessions/%E0%A4%A", // malformed percent encoding
    "sessions/invalid$id",
    "sessions/has space",
    `sessions/${"a".repeat(129)}`,
  ];

  for (const p of maliciousStudentPaths) {
    assert.equal(resolvePiRoute({ query: { __piPath: p } }), null, `Student router must reject "${p}"`);
    const res = makeMockRes();
    await apiV1Handler({ method: "GET", headers: {}, query: { __piPath: p } }, res);
    assert.equal(res.statusCode, 404, `Student handler must return 404 for "${p}"`);
  }

  const maliciousAdminPaths = [
    "questions/__proto__",
    "questions/constructor",
    "questions/prototype",
    "questions/toString",
    "questions/valueOf",
    "questions/.",
    "questions/..",
    "questions/../secrets",
    "questions/%2e%2e",
    "questions/q%00id",
    "questions/q\\id",
    "questions/%E0%A4%A",
    "questions/bad id",
    `questions/${"x".repeat(129)}`,
    "taxonomy/__proto__/id1",
    "taxonomy/exams/__proto__",
    "taxonomy/exams/%2e%2e",
    "sources/%2e%2e",
    "review-tasks/constructor",
  ];

  for (const p of maliciousAdminPaths) {
    assert.equal(resolveAdminPiRoute({ query: { __piPath: p } }), null, `Admin router must reject "${p}"`);
    const res = makeMockRes();
    await adminApiHandler({ method: "GET", headers: {}, query: { __piPath: p } }, res);
    assert.equal(res.statusCode, 404, `Admin handler must return 404 for "${p}"`);
  }

  // Raw req.url traversal without __piPath
  assert.equal(extractPiPath({ url: "/api/v1/sessions/%2e%2e/submit?x=1" }), null);
  assert.equal(extractAdminPiPath({ url: "/api/v1/admin/questions/%2e%2e%2fsecrets" }), null);
  assert.equal(isValidFirestoreDocId("valid_doc-1.2:3"), true);
  assert.equal(isValidFirestoreDocId(".."), false);
  assert.equal(isValidFirestoreDocId("%2e%2e"), false);
  assert.equal(isValidFirestoreDocId("a/b"), false);

  // Malformed JSON body -> 400
  const badJsonString = await readJsonBody({ method: "POST", body: '{"examId": "jee_main", broken}' });
  assert.equal(badJsonString.ok, false);
  assert.equal(badJsonString.status, 400);

  async function* malformedStream() {
    yield Buffer.from('{"broken": ');
  }
  const badJsonStream = await readJsonBody(Object.assign(malformedStream(), { method: "POST" }));
  assert.equal(badJsonStream.ok, false);
  assert.equal(badJsonStream.status, 400);

  // Oversized payloads -> 413 (default 256 KB limit)
  const bigStr = JSON.stringify({ data: "x".repeat(300 * 1024) });
  const bigResStr = await readJsonBody({ method: "POST", body: bigStr });
  assert.equal(bigResStr.ok, false);
  assert.equal(bigResStr.status, 413);

  const bigObjRes = await readJsonBody({ method: "POST", body: { data: "y".repeat(300 * 1024) } });
  assert.equal(bigObjRes.ok, false);
  assert.equal(bigObjRes.status, 413);

  async function* hugeStream() {
    for (let i = 0; i < 6; i++) {
      yield Buffer.alloc(64 * 1024, "a");
    }
  }
  const bigStreamRes = await readJsonBody(Object.assign(hugeStream(), { method: "POST" }));
  assert.equal(bigStreamRes.ok, false);
  assert.equal(bigStreamRes.status, 413);

  // Prototype pollution check via JSON.parse("__proto__") through schemas & marking & privacy
  const pollutedInput = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted2":true}},"stem":"What is velocity of light?","questionType":"MCQ_SINGLE","options":["1","2","3","4"],"answer":"A","examIds":["jee_main"],"subjectId":"physics","chapterId":"optics"}'
  );
  const norm = normalizeQuestionDoc(pollutedInput);
  assert.equal(QuestionSchema.safeParse(norm).success, true);
  assert.equal(({}).polluted, undefined, "Object.prototype must not be polluted");
  assert.equal(({}).polluted2, undefined, "Object.prototype must not be polluted via constructor");

  const examScore = scorePiExam(
    "jee_main",
    [{ id: "q1", subjectId: "__proto__", questionType: "MCQ_SINGLE", answer: "A", options: ["1", "2", "3", "4"] }],
    { q1: "A" }
  );
  assert.equal(({}).total, undefined, "scorePiExam must guard __proto__ subject keys");
  assert.equal(Object.hasOwn(examScore.subjectBreakdown, "Physics"), true);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Concurrent double-submit race on submitPiExamSession
// ─────────────────────────────────────────────────────────────────────────────
test("2. Concurrency: parallel double-submit on submitPiExamSession allows exactly ONE 200 and ONE 409 (OCC & mutex)", async () => {
  for (const txMode of ["occ", "mutex"]) {
    const db = createMockFirestore({ txMode });
    const uid = "student_race_1";
    const q1 = {
      id: "q_race_1",
      stem: "A stone falls freely from rest for 2 s ($g = 10\\,\\text{m/s}^2$). Find distance.",
      questionType: "MCQ_SINGLE",
      options: ["10 m", "20 m", "30 m", "40 m"],
      answer: "B",
      solution: "$s = \\frac{1}{2} g t^2 = 20\\,\\text{m}$.",
      subjectId: "physics",
      chapterId: "kinematics",
      conceptIds: ["free_fall"],
      publicationStatus: "approved",
    };
    await db.collection("questions").doc("q_race_1").set(q1);
    await db.collection("users").doc(uid).set({ displayName: "Tester" });

    const created = await createPiExamSession(db, {
      uid,
      examId: "jee_main",
      examMode: "strict",
      learningMode: "hybrid",
      questions: [q1],
      shuffle: false,
      nowMs: 1_700_000_000_000,
    });

    // Strict mode: answer/solution must be stripped before submit
    assert.equal("answer" in created.questions[0], false);
    assert.equal("solution" in created.questions[0], false);
    const activeGet = await getPiExamSession(db, { sessionId: created.sessionId, uid });
    assert.equal(activeGet.ok, true);
    assert.equal("answer" in activeGet.session.questions[0], false);

    // Record 3 violations server-side
    await recordSessionViolation(db, { sessionId: created.sessionId, uid, type: "tab_switch" });
    await recordSessionViolation(db, { sessionId: created.sessionId, uid, type: "tab_switch" });
    await recordSessionViolation(db, { sessionId: created.sessionId, uid, type: "blur" });

    // Parallel race: two submits at the exact same instant
    const [r1, r2] = await Promise.all([
      submitPiExamSession(db, {
        sessionId: created.sessionId,
        uid,
        answers: { q_race_1: "B" },
        timeByQuestionSec: { q_race_1: 25 },
        nowMs: 1_700_000_030_000,
      }),
      submitPiExamSession(db, {
        sessionId: created.sessionId,
        uid,
        answers: { q_race_1: "B" },
        timeByQuestionSec: { q_race_1: 25 },
        nowMs: 1_700_000_030_005,
      }),
    ]);

    const successes = [r1, r2].filter((r) => r.ok && r.status === 200);
    const conflicts = [r1, r2].filter((r) => !r.ok && r.status === 409);
    assert.equal(successes.length, 1, `[${txMode}] Exactly one parallel submit must return 200`);
    assert.equal(conflicts.length, 1, `[${txMode}] Exactly one parallel submit must return 409`);

    // Verify stats, testHistory, mastery, and question stats incremented ONCE
    const userDoc = (await db.collection("users").doc(uid).get()).data();
    assert.equal(userDoc.stats.testsTaken, 1, `[${txMode}] testsTaken must be 1`);
    assert.equal(userDoc.stats.jee.testsCompleted, 1, `[${txMode}] legacy jee.testsCompleted must be 1`);
    assert.equal(userDoc.stats.questionsAttempted, 1);
    assert.equal(userDoc.stats.correct, 1);
    assert.equal(userDoc.testHistory.length, 1, `[${txMode}] testHistory must have exactly 1 entry`);

    const masteryDoc = (await db.collection("users").doc(uid).collection("mastery").doc("free_fall").get()).data();
    assert.equal(masteryDoc.attempts, 1, `[${txMode}] mastery.attempts must be 1`);
    assert.equal(masteryDoc.correct, 1);

    const qDoc = (await db.collection("questions").doc("q_race_1").get()).data();
    assert.equal(qDoc.stats.attempted, 1, `[${txMode}] question stats.attempted must be 1`);
    assert.equal(qDoc.accuracyRate, 100);

    // Server-side violations reflected on submitted integrity report
    assert.equal(successes[0].result.integrity.violationCount, 3);
    assert.equal(successes[0].result.integrity.flagged, true);
    assert.ok(successes[0].result.integrity.flags.includes("excessive_focus_violations"));

    // Cross-user access blocked with 403
    const forbidden = await getPiExamSession(db, { sessionId: created.sessionId, uid: "other_user" });
    assert.equal(forbidden.status, 403);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Adversarial PII injection across privacy, verify, interpret, generate, report
// ─────────────────────────────────────────────────────────────────────────────
test("3. Privacy: adversarial PII injection stripped before all outbound Groq/Qwen calls & reportQuestion avoids LLM", async () => {
  const adversarialPii = {
    adminNotes: "Internal note: flagged by aditya@paperai.in",
    admin_notes: "snake_case note",
    stats: { attempted: 100, correct: 42 },
    reportText: "Student wrote: my email is student.one@iitb.ac.in",
    report_text: "snake report text",
    details: "Reporter phone +91 9876543210 from IP 10.20.30.40",
    comment: "Call me at +91-9876543210",
    createdBy: "AbCdEfGhIjKlMnOpQrStUvWxYz12",
    created_by: "creator_uid",
    updatedBy: "admin_uid_123",
    uid: "AbCdEfGhIjKlMnOpQrStUvWxYz12",
    email: "leak@example.com",
    nested: {
      adminNotes: "deep secret",
      stats: { wrong: 9 },
      reportText: "deep report",
      details: "deep details",
      comment: "deep comment",
      createdBy: "deep_creator",
      uid: "ZyXwVuTsRqPoNmLkJiHgFeDcBa98",
      email: "deep.leak@gmail.com",
      safeField: "kinematics",
    },
  };

  const scrubbed = sanitizeForLlm(adversarialPii);
  for (const blocked of [
    "adminNotes",
    "admin_notes",
    "stats",
    "reportText",
    "report_text",
    "details",
    "comment",
    "createdBy",
    "created_by",
    "updatedBy",
    "uid",
    "email",
  ]) {
    assert.equal(blocked in scrubbed, false, `Top-level blocked key "${blocked}" leaked`);
    assert.equal(blocked in scrubbed.nested, false, `Nested blocked key "${blocked}" leaked`);
  }
  assert.equal(scrubbed.nested.safeField, "kinematics");
  assert.equal(assertNoPii(scrubbed), true);

  // A) admin/questions/verify -> verifyQuestionBatch blind payload
  const db = createMockFirestore();
  let capturedVerifyPayload = null;
  const dirtyQuestion = {
    id: "q_dirty_1",
    questionType: "MCQ_SINGLE",
    stem: "Contact student.leak@example.com or UID AbCdEfGhIjKlMnOpQrStUvWxYz12 for $v = u + at$.",
    options: [
      { text: "Option A with IP 192.168.1.42", adminNotes: "secret A" },
      { text: "Option B with Bearer secretTok1234567890", details: "secret B" },
      "Option C",
      "Option D",
    ],
    answer: "C",
    solution: "Secret solution must never go to Qwen",
    ...adversarialPii,
  };

  const vOut = await verifyQuestionBatch([dirtyQuestion], {
    db,
    apiKey: "mock-groq-key",
    blindVerifyFn: async (items) => {
      capturedVerifyPayload = items;
      return {
        results: [
          {
            index: 0,
            solvedAnswer: "A",
            isValid: false,
            ambiguityFlag: false,
            syllabusFit: true,
            difficultyEstimate: "medium",
            reason: "Invalid stem",
          },
        ],
      };
    },
  });

  assert.ok(Array.isArray(capturedVerifyPayload) && capturedVerifyPayload.length === 1);
  const serializedVerify = JSON.stringify(capturedVerifyPayload);
  assert.equal(serializedVerify.includes("student.leak@example.com"), false);
  assert.equal(serializedVerify.includes("AbCdEfGhIjKlMnOpQrStUvWxYz12"), false);
  assert.equal(serializedVerify.includes("192.168.1.42"), false);
  assert.equal(serializedVerify.includes("secretTok1234567890"), false);
  assert.equal(serializedVerify.includes("adminNotes"), false);
  assert.equal(serializedVerify.includes("Secret solution"), false);
  assert.equal(assertNoPii(capturedVerifyPayload), true);
  assert.equal(vOut.outcomes[0].status, "FAILED");
  // model_evaluations persisted without PII
  const evalDocs = (await db.collection("model_evaluations").get()).docs.map((d) => d.data());
  assert.equal(evalDocs.length, 1);
  assert.equal(assertNoPii(evalDocs[0]), true);

  // B) interpretPromptWithGroq outbound fetch payload
  const sentBodiesInterpret = [];
  await interpretPromptWithGroq(
    "Give me 10 JEE Main Physics questions; my email is student@iitb.ac.in and uid AbCdEfGhIjKlMnOpQrStUvWxYz12",
    {
      explicitSelections: {
        examId: "jee_main",
        ...adversarialPii,
      },
    },
    {
      apiKey: "mock-groq-key",
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        sentBodiesInterpret.push(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            model: "openai/gpt-oss-20b",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    examId: "jee_main",
                    subjectIds: ["physics"],
                    chapterIds: [],
                    questionTypes: ["MCQ_SINGLE"],
                    difficulty: "medium",
                    count: 10,
                    mode: "hybrid",
                    needsClarification: false,
                    clarificationPrompt: "",
                    recommendation: "",
                  }),
                },
              },
            ],
          }),
        };
      },
    }
  );
  assert.equal(sentBodiesInterpret.length, 1);
  const interpretStr = JSON.stringify(sentBodiesInterpret[0]);
  assert.equal(interpretStr.includes("student@iitb.ac.in"), false);
  assert.equal(interpretStr.includes("leak@example.com"), false);
  assert.equal(interpretStr.includes("AbCdEfGhIjKlMnOpQrStUvWxYz12"), false);
  assert.equal(interpretStr.includes("adminNotes"), false);
  assert.equal(interpretStr.includes("reportText"), false);
  assert.equal(sentBodiesInterpret[0].response_format?.json_schema?.name, "paper_ai_interpret_request");
  assert.equal(assertNoPii(sentBodiesInterpret[0].messages), true);

  // C) generateQuestionsWithGroq outbound fetch payload + reasoning_effort stripping on Qwen failover
  const sentBodiesGen = [];
  let genCall = 0;
  await generateQuestionsWithGroq(
    {
      examId: "jee_main",
      subjectIds: ["physics"],
      conceptIds: ["kinematics", adversarialPii],
      count: 1,
      ...adversarialPii,
    },
    {
      apiKey: "mock-groq-key",
      baseBackoffMs: 1,
      maxRetriesPerModel: 0,
      avoidStems: ["Avoid student@college.edu stem"],
      failoverModels: ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"],
      fetchImpl: async (_url, init) => {
        genCall += 1;
        const body = JSON.parse(init.body);
        sentBodiesGen.push(body);
        if (genCall === 1) {
          return { ok: false, status: 429, text: async () => "rate limited" };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            model: "qwen/qwen3.8-27b",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    questions: [
                      {
                        stem: "Find the acceleration of a 2 kg block under 10 N force.",
                        questionType: "NUMERICAL",
                        options: [],
                        answer: "5",
                        numericTolerance: 0.05,
                        solution: "$a = F/m = 5$.",
                        hint: "Use F = ma",
                        difficulty: "easy",
                        conceptIds: ["newtons_laws"],
                        estimatedTimeSec: 60,
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        };
      },
    }
  );
  assert.equal(sentBodiesGen.length, 2);
  assert.equal(sentBodiesGen[0].model, "openai/gpt-oss-120b");
  assert.ok("reasoning_effort" in sentBodiesGen[0], "gpt-oss must include reasoning_effort");
  assert.equal(sentBodiesGen[1].model, "qwen/qwen3.8-27b");
  assert.equal("reasoning_effort" in sentBodiesGen[1], false, "qwen failover must strip reasoning_effort");
  for (const b of sentBodiesGen) {
    assert.equal(b.response_format?.json_schema?.name, "paper_ai_questions_batch");
    assert.equal(assertNoPii(b.messages), true);
    const s = JSON.stringify(b);
    assert.equal(s.includes("student@college.edu"), false);
    assert.equal(s.includes("leak@example.com"), false);
    assert.equal(s.includes("adminNotes"), false);
  }

  // D) Static check: lib/pi/routes/questions.js (reportQuestion) does not pass details/comment to any LLM
  const qRouteSrc = fs.readFileSync(path.join(REPO_ROOT, "lib/pi/routes/questions.js"), "utf8");
  const reportFnBody = qRouteSrc.slice(qRouteSrc.indexOf("export async function handleReportQuestion"));
  assert.equal(reportFnBody.includes("Groq"), false);
  assert.equal(reportFnBody.includes("blindVerify"), false);

  // Also test buildBlindVerificationItem directly with PII
  const blindItem = buildBlindVerificationItem(dirtyQuestion, 3);
  assert.deepEqual(Object.keys(blindItem).sort(), ["index", "options", "questionType", "stem"]);
  assert.equal(assertNoPii(blindItem), true);
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Edge cases in verify.js, marking.js, kb.js
// ─────────────────────────────────────────────────────────────────────────────
test("4a. verify.js edge cases: LaTeX escaping, numeric NaN/Infinity/injection, numeric-swap vs exact duplicate, Stage 3", async () => {
  // Escaped \$ vs unescaped $
  assert.equal(checkLatexBalanced("Price is \\$50 and \\$100.").ok, true);
  assert.equal(checkLatexBalanced("Cost is \\$5 and $x = \\$2$.").ok, true);
  assert.equal(checkLatexBalanced("Escaped backslash \\\\$x = 2$").ok, true);
  assert.equal(checkLatexBalanced("Escaped backslash unbalanced \\\\$x = 2").ok, false);
  assert.equal(checkLatexBalanced("Mixed $$a + $b$$").ok, false);

  // NaN / Infinity / code-injection in NUMERICAL answer
  for (const badAns of [
    NaN,
    "NaN",
    Infinity,
    "Infinity",
    "-Infinity",
    "1/0",
    "sqrt(-1)",
    "process.exit(1)",
    "constructor",
    "pi.constructor",
    "globalThis",
    "eval('1')",
    "require('fs')",
    "[1,2]",
    "{a:1}",
    "",
    null,
    undefined,
  ]) {
    assert.equal(checkNumericAnswer(badAns).ok, false, `Disallowed/non-finite numeric answer must fail: ${String(badAns)}`);
  }
  assert.equal(checkNumericAnswer("sin(pi/2) + log(100, 10)").value, 3);
  assert.equal(checkNumericAnswer("1e-3").value, 0.001);

  // Numeric-swap variant vs exact duplicate
  const existing = [
    {
      id: "master_1",
      stem: "A car moves at 20 m/s for 4 seconds along a straight road. Find the distance covered.",
    },
  ];
  const exactDup = {
    stem: "A car moves at 20.0 m/s for 4.0 seconds along a straight road. Find the distance covered.",
    questionType: "NUMERICAL",
    options: [],
    answer: "80",
  };
  const numericSwap = {
    stem: "A car moves at 35 m/s for 6 seconds along a straight road. Find the distance covered.",
    questionType: "NUMERICAL",
    options: [],
    answer: "210",
  };
  const parentVariant = {
    parentQuestionId: "master_1",
    stem: "A car moves at 20 m/s for 4 seconds along a straight road. Find the distance covered.",
    questionType: "NUMERICAL",
    options: [],
    answer: "80",
  };

  assert.equal(findDuplicates(exactDup, existing)[0].isNumericSwapVariant, false);
  const s1Exact = runStage1Checks(exactDup, { existingQuestions: existing });
  assert.equal(s1Exact.passed, false, "Exact duplicate without differing numbers must be rejected");

  assert.equal(findDuplicates(numericSwap, existing)[0].isNumericSwapVariant, true);
  const s1Swap = runStage1Checks(numericSwap, { existingQuestions: existing });
  assert.equal(s1Swap.passed, true, "Numeric-swap variant must pass Stage 1 with warning");
  assert.equal(s1Swap.duplicateWarning, true);
  assert.ok(s1Swap.warnings.includes("numeric_swap_variant"));

  const s1Parent = runStage1Checks(parentVariant, { existingQuestions: existing });
  assert.equal(s1Parent.passed, true, "Explicit parentQuestionId variant must warn instead of rejecting");
  assert.equal(s1Parent.duplicateWarning, true);

  // Stage 3 persistence: approved variant gets rights.redistributionAllowed + searchTokens; master untouched
  const db = createMockFirestore();
  await db.collection("questions").doc("master_1").set({ id: "master_1", stem: existing[0].stem });
  const stage3Out = await verifyQuestionBatch(
    [
      {
        stem: "What is the value of $g$ near Earth's surface in SI units?",
        questionType: "NUMERICAL",
        options: [],
        answer: "9.8",
        examIds: ["jee_main"],
        subjectId: "physics",
        chapterId: "gravitation",
      },
      {
        stem: "Ambiguous question about $\\alpha + \\beta$ with insufficient context.",
        questionType: "MCQ_SINGLE",
        options: ["1", "2", "3", "4"],
        answer: "A",
        examIds: ["jee_main"],
        subjectId: "maths",
        chapterId: "quadratics",
      },
    ],
    {
      db,
      apiKey: "mock-key",
      blindVerifyFn: async () => ({
        results: [
          { index: 0, solvedAnswer: "9.8", isValid: true, ambiguityFlag: false, syllabusFit: true, difficultyEstimate: "easy", reason: "Exact" },
          { index: 1, solvedAnswer: "A", isValid: true, ambiguityFlag: true, syllabusFit: true, difficultyEstimate: "medium", reason: "Missing context" },
        ],
      }),
    }
  );
  assert.equal(stage3Out.outcomes[0].status, "PASSED");
  assert.equal(stage3Out.outcomes[0].question.rights.redistributionAllowed, true);
  assert.ok(Array.isArray(stage3Out.outcomes[0].question.searchTokens) && stage3Out.outcomes[0].question.searchTokens.length > 0);
  assert.equal(stage3Out.outcomes[1].status, "UNCERTAIN");
  assert.equal((await db.collection("review_tasks").get()).docs.length, 1);
  assert.equal((await db.collection("question_variants").get()).docs.length, 2);
  // Master doc untouched
  assert.equal((await db.collection("questions").doc("master_1").get()).data().stem, existing[0].stem);
});

test("4b. marking.js edge cases: JEE Advanced MCQ_MULTIPLE partial/negative, JEE Main non-partial, NUMERICAL tolerance/NaN", () => {
  const msq4 = { questionType: "MCQ_MULTIPLE", answer: ["A", "B", "C", "D"], options: ["1", "2", "3", "4"] };
  assert.equal(scorePiQuestion("jee_advanced", msq4, ["A", "B", "C", "D"]).marks, 4);
  assert.equal(scorePiQuestion("jee_advanced", msq4, ["A", "B", "C"]).marks, 3);
  assert.equal(scorePiQuestion("jee_advanced", msq4, ["A", "B"]).marks, 2);
  assert.equal(scorePiQuestion("jee_advanced", msq4, ["A"]).marks, 1);
  assert.equal(scorePiQuestion("jee_advanced", msq4, []).marks, 0);

  const msq2 = { questionType: "MCQ_MULTIPLE", answer: ["B", "D"], options: ["1", "2", "3", "4"] };
  assert.equal(scorePiQuestion("jee_advanced", msq2, ["B"]).marks, 1);
  assert.equal(scorePiQuestion("jee_advanced", msq2, ["B", "C"]).marks, -2);
  assert.equal(scorePiQuestion("jee_advanced", msq2, ["B", "C"]).negativeMarks, 2);
  assert.equal(scorePiQuestion("jee_advanced", msq2, ["A"]).marks, -2);

  // JEE Main MCQ_MULTIPLE has partial: false
  const mainPartial = scorePiQuestion("jee_main", msq2, ["B"]);
  assert.equal(mainPartial.result, "wrong");
  assert.equal(mainPartial.marks, -1);

  // NUMERICAL tolerance boundaries & non-finite student inputs
  const numZeroTol = { questionType: "NUMERICAL", answer: "5", numericTolerance: 0 };
  assert.equal(scorePiQuestion("jee_main", numZeroTol, "5").result, "correct");
  assert.equal(scorePiQuestion("jee_main", numZeroTol, "5.001").result, "wrong");
  assert.equal(scorePiQuestion("jee_main", numZeroTol, "5.001").marks, -1);

  const numUnit = { questionType: "NUMERICAL", answer: "9.8", numericTolerance: 0.05 };
  assert.equal(scorePiQuestion("jee_advanced", numUnit, "9.8 m/s^2").result, "correct");
  assert.equal(scorePiQuestion("jee_main", numUnit, "NaN").marks, -1);
  assert.equal(scorePiQuestion("jee_main", numUnit, "Infinity").marks, -1);
  assert.equal(scorePiQuestion("jee_main", numUnit, "1/0").marks, -1);
  assert.equal(scorePiQuestion("jee_advanced", numUnit, "Infinity").marks, 0);
  assert.equal(scorePiQuestion("neet_ug", numUnit, "Infinity").marks, 0);
});

test("4c. kb.js edge cases: batchImportQuestions > 400 chunking, rights gate on questions, idempotent promoteQuestionToBank", async () => {
  const db = createMockFirestore();

  // Generate 950 distinct records (mix of redistributable and non-redistributable)
  const records = [];
  for (let i = 0; i < 950; i++) {
    records.push({
      stem: `Unique physics problem number ${i} about projectile motion with angle ${i % 89} degrees.`,
      questionType: "MCQ_SINGLE",
      options: ["1", "2", "3", "4"],
      answer: "A",
      examIds: ["jee_main"],
      subjectId: "physics",
      chapterId: "kinematics",
      difficulty: i % 2 === 0 ? "moderate" : "challenging",
      rights: { redistributionAllowed: i % 3 !== 0 },
    });
  }

  // Importing into `questions` must reject records where rights.redistributionAllowed !== true
  const importMaster = await batchImportQuestions(db, records, {
    target: "questions",
    dryRun: false,
  });
  const expectedAccepted = records.filter((r) => r.rights.redistributionAllowed === true).length;
  const expectedRejected = records.length - expectedAccepted;
  assert.equal(importMaster.count, expectedAccepted);
  assert.equal(importMaster.committed, expectedAccepted);
  assert.equal(importMaster.rejectedRights.length, expectedRejected);
  assert.ok(db._batchCommits.length >= 2, "Must chunk commits across multiple batches");
  for (const batchSize of db._batchCommits) {
    assert.ok(batchSize <= MAX_BATCH_WRITES && batchSize <= 400, `Batch size ${batchSize} exceeded 400 ops`);
  }

  // Importing all 950 into `question_variants` commits in 3 batches: 400, 400, 150
  const dbVar = createMockFirestore();
  const importVariants = await batchImportQuestions(dbVar, records, {
    target: "question_variants",
    dryRun: false,
  });
  assert.equal(importVariants.count, 950);
  assert.equal(importVariants.committed, 950);
  assert.deepEqual(dbVar._batchCommits, [400, 400, 150]);

  // Idempotent promoteQuestionToBank under repeated calls without overwriting master edits
  const variantId = "var_promote_test_1";
  await dbVar.collection("question_variants").doc(variantId).set({
    id: variantId,
    stem: "Original variant stem about Gauss law.",
    questionType: "MCQ_SINGLE",
    options: ["A1", "B2", "C3", "D4"],
    answer: "B",
    examIds: ["jee_main"],
    subjectId: "physics",
    chapterId: "electrostatics",
    publicationStatus: "pending_review",
    promotedToMasterId: null,
    rights: { redistributionAllowed: true },
  });

  const p1 = await promoteQuestionToBank(dbVar, variantId, { actorUid: "admin_1" });
  assert.equal(p1.ok, true);
  assert.equal(p1.alreadyPromoted, false);
  const masterId = p1.masterId;
  assert.ok(masterId);

  // Admin edits the promoted master question directly
  await dbVar.collection("questions").doc(masterId).set({ adminNotes: "Edited by human reviewer" }, { merge: true });

  // Repeated promote calls must return alreadyPromoted: true and NOT overwrite master edits
  const p2 = await promoteQuestionToBank(dbVar, variantId, { actorUid: "admin_2" });
  const p3 = await promoteQuestionToBank(dbVar, variantId, { actorUid: "admin_3" });
  assert.equal(p2.alreadyPromoted, true);
  assert.equal(p2.masterId, masterId);
  assert.equal(p3.alreadyPromoted, true);
  assert.equal(p3.masterId, masterId);

  const masterAfter = (await dbVar.collection("questions").doc(masterId).get()).data();
  assert.equal(masterAfter.adminNotes, "Edited by human reviewer", "Idempotent promote must not overwrite master doc");
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. vercel.json rewrite precedence & lib/pi/auth.js email_verified enforcement
// ─────────────────────────────────────────────────────────────────────────────
test("5. Routing & Auth: vercel.json routes /api/v1/admin/* to admin router before student router; email_verified enforced", async () => {
  const vj = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "vercel.json"), "utf8"));
  const rewrites = vj.rewrites || [];

  // Simulate Vercel's first-match-wins rewrite evaluation
  function simulateVercelRewrite(urlPath) {
    for (const rule of rewrites) {
      const pattern = new RegExp(`^${rule.source}$`);
      const m = urlPath.match(pattern);
      if (m) {
        let dest = rule.destination;
        for (let i = 1; i < m.length; i++) {
          dest = dest.replace(`$${i}`, m[i] ?? "");
        }
        return dest;
      }
    }
    return urlPath;
  }

  const adminQDest = simulateVercelRewrite("/api/v1/admin/questions");
  assert.equal(adminQDest, "/api/v1/admin/index.js?__piPath=questions");
  const [adminTarget, adminQs] = adminQDest.split("?");
  assert.equal(adminTarget, "/api/v1/admin/index.js");
  const adminQuery = Object.fromEntries(new URLSearchParams(adminQs));
  assert.equal(resolveAdminPiRoute({ query: adminQuery })?.route, "admin/questions");
  // Student router must NEVER match admin/questions even if invoked directly
  assert.equal(resolvePiRoute({ url: "/api/v1/admin/questions" }), null);

  assert.equal(simulateVercelRewrite("/api/v1/admin"), "/api/v1/admin/index.js");
  assert.equal(
    simulateVercelRewrite("/api/v1/admin/questions/promote"),
    "/api/v1/admin/index.js?__piPath=questions/promote"
  );
  assert.equal(
    simulateVercelRewrite("/api/v1/tests/generate"),
    "/api/v1/index.js?__piPath=tests/generate"
  );

  // Auth: email_verified undefined / false / "true" / 1 must be blocked with 403 even if email in ADMIN_EMAILS
  const mockDb = { collection: () => ({}) };
  const env = { ADMIN_EMAILS: "boss@paperai.in" };

  for (const badVerified of [undefined, null, false, "true", 1, 0]) {
    const tokenPayload = {
      uid: "u_unverified",
      email: "boss@paperai.in",
      ...(badVerified !== undefined ? { email_verified: badVerified } : {}),
    };
    assert.equal(
      isAdminToken(tokenPayload, ["boss@paperai.in"]),
      false,
      `isAdminToken must reject email_verified=${String(badVerified)}`
    );
    const res = await verifyAdmin(
      { headers: { authorization: "Bearer tok" } },
      {
        authAdmin: { verifyIdToken: async () => tokenPayload },
        db: mockDb,
        env,
      }
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 403, `verifyAdmin must return 403 for email_verified=${String(badVerified)}`);
  }

  // Case-sensitive role claim check: role "ADMIN" without email_verified must be 403
  const wrongRoleCase = await verifyAdmin(
    { headers: { authorization: "Bearer tok" } },
    {
      authAdmin: { verifyIdToken: async () => ({ uid: "u_role", email: "other@paperai.in", role: "ADMIN" }) },
      db: mockDb,
      env,
    }
  );
  assert.equal(wrongRoleCase.ok, false);
  assert.equal(wrongRoleCase.status, 403);

  // Valid verified admin email succeeds
  const validAdmin = await verifyAdmin(
    { headers: { authorization: "Bearer tok" } },
    {
      authAdmin: { verifyIdToken: async () => ({ uid: "u_ok", email: "BOSS@PaperAI.in", email_verified: true }) },
      db: mockDb,
      env,
    }
  );
  assert.equal(validAdmin.ok, true);
  assert.equal(validAdmin.uid, "u_ok");

  // verifyUser rejects missing/whitespace Bearer token with 401
  const emptyBearer = await verifyUser(
    { headers: { authorization: "Bearer   " } },
    { authAdmin: { verifyIdToken: async () => ({ uid: "x" }) }, db: mockDb }
  );
  assert.equal(emptyBearer.ok, false);
  assert.equal(emptyBearer.status, 401);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Gate 2 Re-Verification Probes (Repairs for Phase A findings)
// ─────────────────────────────────────────────────────────────────────────────
test("6a. BYOK quota bypass guard: { isByok: true } without X-User-Groq-Key cannot bypass shared quota", async () => {
  process.env.GROQ_API_KEY = "server-shared-key";
  process.env.PI_QUOTA_MAX = "1";
  const db = createMockFirestore();
  activeMockDb = db;
  activeVerifyTokenFn = async () => ({ uid: "u_quota_probe", email: "stu@example.com", email_verified: true });

  const sentAuthHeaders = [];
  globalThis.fetch = async (_url, init) => {
    sentAuthHeaders.push(init?.headers?.Authorization || init?.headers?.authorization || "");
    const body = JSON.parse(init.body);
    const schemaProps = body?.response_format?.json_schema?.schema?.properties || {};
    if ("questions" in schemaProps) {
      const reqCount = JSON.parse(body.messages[1].content.split("\n")[1]).count;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: body.model,
          choices: [
            {
              message: {
                content: JSON.stringify({
                  questions: Array.from({ length: reqCount }, (_, idx) => ({
                    stem: `Quota probe question ${idx + 1} with mass ${idx + 2} kg.`,
                    questionType: "MCQ_SINGLE",
                    options: ["1", "2", "3", "4"],
                    answer: "B",
                    numericTolerance: 0.05,
                    solution: "Sol B",
                    hint: "Hint",
                    difficulty: "medium",
                    conceptIds: ["kinematics"],
                    estimatedTimeSec: 60,
                  })),
                }),
              },
            },
          ],
        }),
      };
    }
    const items = JSON.parse(body.messages[1].content.split("\n").pop()).questions;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: body.model,
        choices: [
          {
            message: {
              content: JSON.stringify({
                results: items.map((it) => ({
                  index: it.index,
                  solvedAnswer: "B",
                  isValid: true,
                  ambiguityFlag: false,
                  syllabusFit: true,
                  difficultyEstimate: "medium",
                  reason: "Ok",
                })),
              }),
            },
          },
        ],
      }),
    };
  };

  // 1) Spoofed { isByok: true } WITHOUT X-User-Groq-Key on handleGenerateTest consumes shared quota (1/1)
  const testRes1 = makeMockRes();
  await handleGenerateTest(
    {
      method: "POST",
      headers: { authorization: "Bearer tok" },
      body: { examId: "jee_main", count: 2, isByok: true },
    },
    testRes1,
    { method: "POST", query: {}, params: {}, corsHeaders: {} }
  );
  assert.equal(testRes1.statusCode, 200);
  const quotaAfter1 = await checkPiQuota(db, "u_quota_probe", { max: 1 });
  assert.equal(quotaAfter1.used, 1, "Spoofed isByok:true without X-User-Groq-Key must consume shared quota");
  assert.equal(quotaAfter1.allowed, false);
  assert.ok(sentAuthHeaders.every((h) => h === "Bearer server-shared-key"));

  // 2) Second spoofed { isByok: true } WITHOUT X-User-Groq-Key on handleGenerateQuestions is blocked 429
  const qResBlocked = makeMockRes();
  await handleGenerateQuestions(
    {
      method: "POST",
      headers: { authorization: "Bearer tok" },
      body: { examId: "jee_main", count: 1, isByok: true },
    },
    qResBlocked,
    { method: "POST", query: {}, params: {}, corsHeaders: {} }
  );
  assert.equal(qResBlocked.statusCode, 429);
  assert.equal(qResBlocked.json().code, "PI_QUOTA_EXCEEDED");

  // 3) Providing whitespace-only X-User-Groq-Key also fails closed (429)
  const qResWhitespace = makeMockRes();
  await handleGenerateQuestions(
    {
      method: "POST",
      headers: { authorization: "Bearer tok", "x-user-groq-key": "   " },
      body: { examId: "jee_main", count: 1, isByok: true },
    },
    qResWhitespace,
    { method: "POST", query: {}, params: {}, corsHeaders: {} }
  );
  assert.equal(qResWhitespace.statusCode, 429);

  // 4) Valid X-User-Groq-Key bypasses shared quota and uses the user's key
  sentAuthHeaders.length = 0;
  const qResValidByok = makeMockRes();
  await handleGenerateQuestions(
    {
      method: "POST",
      headers: { authorization: "Bearer tok", "x-user-groq-key": "gsk_user_own_key_999" },
      body: { examId: "jee_main", count: 1, skipVerify: true },
    },
    qResValidByok,
    { method: "POST", query: {}, params: {}, corsHeaders: {} }
  );
  assert.equal(qResValidByok.statusCode, 200);
  assert.deepEqual(sentAuthHeaders, ["Bearer gsk_user_own_key_999"]);
});

test("6b. Bulk promote (omitting collection) promotes variants via promoteQuestionToBank with zero skeleton docs", async () => {
  const db = createMockFirestore();
  activeMockDb = db;
  activeVerifyTokenFn = async () => ({
    uid: "admin_bulk_1",
    email: "admin@paperai.in",
    email_verified: true,
    role: "admin",
  });

  await db.collection("question_variants").doc("var_bulk_1").set({
    id: "var_bulk_1",
    stem: "Variant 1 stem about Ohm's law with resistance $5\\,\\Omega$.",
    questionType: "MCQ_SINGLE",
    options: ["1 A", "2 A", "3 A", "4 A"],
    answer: "B",
    examIds: ["jee_main"],
    subjectId: "physics",
    chapterId: "current_electricity",
    publicationStatus: "pending_review",
    promotedToMasterId: null,
    rights: { redistributionAllowed: true },
  });

  await db.collection("question_variants").doc("var_bulk_2").set({
    id: "var_bulk_2",
    stem: "Variant 2 stem about ideal gas law $PV = nRT$.",
    questionType: "MCQ_SINGLE",
    options: ["10 J", "20 J", "30 J", "40 J"],
    answer: "C",
    examIds: ["jee_main"],
    subjectId: "chemistry",
    chapterId: "thermodynamics",
    publicationStatus: "pending_review",
    promotedToMasterId: null,
    rights: { redistributionAllowed: true },
  });

  // 1) Direct bulkUpdateQuestions(db, "promote", ...) omitting opts.collection
  const directBulk = await bulkUpdateQuestions(db, "promote", ["var_bulk_1"], { actorUid: "admin_bulk_1" });
  assert.equal(directBulk.committed, 1);
  assert.equal(directBulk.promotedIds.length, 1);
  const m1Id = directBulk.promotedIds[0];

  // Must NOT create a skeleton doc at questions/var_bulk_1
  assert.equal((await db.collection("questions").doc("var_bulk_1").get()).exists, false);
  const m1Doc = (await db.collection("questions").doc(m1Id).get()).data();
  assert.equal(m1Doc.stem, "Variant 1 stem about Ohm's law with resistance $5\\,\\Omega$.");
  assert.equal(m1Doc.promotedFromVariantId, "var_bulk_1");
  assert.equal(m1Doc.publicationStatus, "approved");

  // 2) HTTP handler handleAdminQuestionsBulk with { action: "promote", ids: [...] } omitting collection
  const bulkRes = makeMockRes();
  await handleAdminQuestionsBulk(
    {
      method: "POST",
      headers: { authorization: "Bearer adm-tok" },
      body: { action: "promote", ids: ["var_bulk_2"] },
    },
    bulkRes,
    { method: "POST", query: {}, params: {}, corsHeaders: {} }
  );
  assert.equal(bulkRes.statusCode, 200);
  const bulkBody = bulkRes.json();
  assert.equal(bulkBody.committed, 1);
  assert.equal(bulkBody.promotedIds.length, 1);
  const m2Id = bulkBody.promotedIds[0];

  assert.equal((await db.collection("questions").doc("var_bulk_2").get()).exists, false);
  const m2Doc = (await db.collection("questions").doc(m2Id).get()).data();
  assert.equal(m2Doc.stem, "Variant 2 stem about ideal gas law $PV = nRT$.");
  assert.equal(m2Doc.promotedFromVariantId, "var_bulk_2");

  // Variant records updated with promotedToMasterId
  assert.equal((await db.collection("question_variants").doc("var_bulk_1").get()).data().promotedToMasterId, m1Id);
  assert.equal((await db.collection("question_variants").doc("var_bulk_2").get()).data().promotedToMasterId, m2Id);
});

test("6c. handleAdminQuestionsImport preserves explicit QBP id / question_id idempotently", async () => {
  const db = createMockFirestore();
  activeMockDb = db;
  activeVerifyTokenFn = async () => ({
    uid: "admin_imp_1",
    email: "admin@paperai.in",
    email_verified: true,
    role: "admin",
  });

  const qbpPayload = {
    format: "qbp",
    dryRun: false,
    target: "question_variants",
    records: [
      {
        id: "qbp_explicit_id_1",
        question: "Find the equivalent capacitance of two $4\\,\\mu\\text{F}$ capacitors in series.",
        options: ["1 uF", "2 uF", "4 uF", "8 uF"],
        correctAnswer: "B",
        exam: "jee_main",
        subject: "physics",
        chapter: "capacitance",
      },
      {
        question_id: "qbp_explicit_qid_2",
        question_text: "What is the hybridization of carbon in methane?",
        option_a: "sp",
        option_b: "sp2",
        option_c: "sp3",
        option_d: "dsp2",
        correct_answer: "C",
        exam: "jee_main",
        subject: "chemistry",
        topic: "chemical_bonding",
      },
    ],
  };

  // Import #1
  const res1 = makeMockRes();
  await handleAdminQuestionsImport(
    { method: "POST", headers: { authorization: "Bearer adm-tok" }, body: qbpPayload },
    res1,
    { method: "POST", query: {}, params: {}, corsHeaders: {} }
  );
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.json().committedCount, 2);

  assert.equal((await db.collection("question_variants").doc("qbp_explicit_id_1").get()).exists, true);
  assert.equal((await db.collection("question_variants").doc("qbp_explicit_qid_2").get()).exists, true);

  // Import #2 (replay -> idempotent, zero duplicate docs created)
  const res2 = makeMockRes();
  await handleAdminQuestionsImport(
    { method: "POST", headers: { authorization: "Bearer adm-tok" }, body: qbpPayload },
    res2,
    { method: "POST", query: {}, params: {}, corsHeaders: {} }
  );
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.json().committedCount, 2);

  const allVariants = (await db.collection("question_variants").get()).docs;
  assert.equal(allVariants.length, 2, "Idempotent re-import must keep exactly 2 docs with explicit IDs");
  assert.deepEqual(
    allVariants.map((d) => d.id).sort(),
    ["qbp_explicit_id_1", "qbp_explicit_qid_2"]
  );
});

test("6d. isValidFirestoreDocId rejects reserved/traversal IDs", () => {
  for (const reserved of [".", "..", "__proto__", "constructor", "prototype", "toString", "valueOf"]) {
    assert.equal(isValidFirestoreDocId(reserved), false, `Must reject reserved doc ID "${reserved}"`);
    assert.equal(isValidFirestoreDocId(`  ${reserved}  `), false, `Must reject padded reserved doc ID "${reserved}"`);
  }
  assert.equal(isValidFirestoreDocId("q_valid_123"), true);
});

test("6e. fromQbpRecord parses string 'false' / '0' / 'no' as false for rights.redistributionAllowed", () => {
  const baseQbp = {
    question_id: "qbp_flag_test",
    question_text: "Which law relates current and voltage in an ohmic conductor?",
    option_a: "Gauss law",
    option_b: "Ohm's law",
    option_c: "Faraday's law",
    option_d: "Ampere's law",
    correct_answer: "B",
    exam: "jee_main",
    subject: "physics",
    topic: "current_electricity",
  };

  for (const falsyStr of ["false", "FALSE", "0", "no", "No", ""]) {
    const mappedNested = fromQbpRecord({
      ...baseQbp,
      rights: { redistributionAllowed: falsyStr },
    });
    assert.equal(
      mappedNested.rights.redistributionAllowed,
      false,
      `Nested rights.redistributionAllowed="${falsyStr}" must parse to false`
    );

    const mappedTop = fromQbpRecord({
      ...baseQbp,
      redistributionAllowed: falsyStr,
    });
    assert.equal(
      mappedTop.rights.redistributionAllowed,
      false,
      `Top-level redistributionAllowed="${falsyStr}" must parse to false`
    );
  }

  for (const truthyStr of ["true", "TRUE", "1", "yes"]) {
    const mappedTrue = fromQbpRecord({
      ...baseQbp,
      rights: { redistributionAllowed: truthyStr },
    });
    assert.equal(
      mappedTrue.rights.redistributionAllowed,
      true,
      `rights.redistributionAllowed="${truthyStr}" must parse to true`
    );
  }
});

test("6f. queryAdminCollection index-error fallback applies .limit(...) and is never unbounded", async () => {
  const limitArgs = [];
  let unboundedGetCalled = false;

  function makeQueryMock(hasOrderBy = false, hasLimit = false) {
    return {
      where() {
        return makeQueryMock(hasOrderBy, hasLimit);
      },
      orderBy() {
        return makeQueryMock(true, hasLimit);
      },
      startAfter() {
        return makeQueryMock(hasOrderBy, hasLimit);
      },
      limit(n) {
        limitArgs.push(n);
        return makeQueryMock(hasOrderBy, true);
      },
      async get() {
        if (hasOrderBy) {
          const err = new Error("FAILED_PRECONDITION: The query requires an index.");
          err.code = 9;
          throw err;
        }
        if (!hasLimit) {
          unboundedGetCalled = true;
        }
        return {
          docs: [
            {
              id: "q_fb_1",
              exists: true,
              data: () => ({
                id: "q_fb_1",
                stem: "Fallback bounded query question",
                examIds: ["jee_main"],
                subjectId: "physics",
                chapterId: "kinematics",
                difficulty: "medium",
                publicationStatus: "approved",
                createdAt: "2026-12-21T00:00:00Z",
              }),
            },
          ],
        };
      },
    };
  }

  const indexErrorDb = {
    collection() {
      return makeQueryMock(false, false);
    },
  };

  const res = await listQuestionsAdmin(
    indexErrorDb,
    { examId: "jee_main", subjectId: "physics" },
    { limit: 25, offset: 0, sort: "newest" }
  );

  assert.equal(res.items.length, 1);
  assert.equal(unboundedGetCalled, false, "Index-error fallback query must NEVER run unbounded .get() without .limit()");
  assert.ok(limitArgs.length >= 2, "Both primary and fallback queries must call .limit()");
  const fallbackLimit = limitArgs[limitArgs.length - 1];
  assert.ok(Number.isInteger(fallbackLimit) && fallbackLimit > 0 && fallbackLimit <= 400);
});

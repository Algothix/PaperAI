import test, { before, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

import {
  QuestionSchema,
  QbpImportSchema,
  ReviewTaskResolveSchema,
  TaxonomyCreateSchema,
  TaxonomyUpdateSchema,
  normalizeDifficulty,
  normalizeQuestionDoc,
  fromQbpRecord,
} from "../lib/pi/schemas.js";
import {
  findDuplicates,
  runStage1Checks,
  verifyQuestionBatch,
} from "../lib/pi/verify.js";
import { verifyAdmin } from "../lib/pi/auth.js";
import { sanitizeForLlm, assertNoPii } from "../lib/pi/privacy.js";
import {
  callGroqJson,
  generateQuestionsWithGroq,
  interpretPromptWithGroq,
  blindVerifyWithQwen,
} from "../lib/pi/groq.js";
import {
  retrieveBankQuestions,
  listQuestionsAdmin,
  getKbKpiCounts,
  promoteQuestionToBank,
  batchImportQuestions,
} from "../lib/pi/kb.js";
import {
  checkAndConsumePiQuota,
  checkPiQuota,
  refundPiQuota,
} from "../lib/pi/quota.js";
import {
  createPiExamSession,
  getPiExamSession,
  recordSessionViolation,
  submitPiExamSession,
} from "../lib/pi/sessions.js";
import apiV1Handler from "../api/v1/index.js";
import adminApiHandler from "../api/v1/admin/index.js";
import { handleGenerateTest } from "../lib/pi/routes/tests.js";
import { handleGenerateQuestions, handleReportQuestion } from "../lib/pi/routes/questions.js";
import { handleInterpretRequest } from "../lib/pi/routes/requests.js";
import {
  handleCreateSession,
  handleGetSession,
  handleSessionViolation,
  handleSubmitSession,
} from "../lib/pi/routes/sessions.js";
import {
  handleAdminQuestionsBulk,
  handleAdminQuestionsVerify,
  handleAdminQuestionsImport,
} from "../lib/pi/routes/admin-questions.js";
import { handleAdminReviewTaskResolve } from "../lib/pi/routes/admin-review.js";
import { handleAdminTaxonomy } from "../lib/pi/routes/admin-taxonomy.js";
import { isValidFirestoreDocId } from "../api/_lib/http.js";
import { deleteAccountWithDeps } from "../api/delete-account.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// In-memory Firestore Mock (supports subcollections, where/orderBy/startAfter/
// limit/count, batch <= 400 tracking, runTransaction, recursiveDelete)
// ---------------------------------------------------------------------------
function createInMemoryDb(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    if (k.includes("/")) {
      store.set(k, structuredClone(v));
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [docId, docVal] of Object.entries(v)) {
        store.set(`${k}/${docId}`, structuredClone(docVal));
      }
    }
  }

  let autoIdSeq = 0;
  const batchCommitSizes = [];

  function deepMerge(target, patch) {
    const out = { ...(target || {}) };
    for (const [k, v] of Object.entries(patch || {})) {
      if (
        v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        out[k] &&
        typeof out[k] === "object" &&
        !Array.isArray(out[k])
      ) {
        out[k] = deepMerge(out[k], v);
      } else {
        out[k] = structuredClone(v);
      }
    }
    return out;
  }

  function getNested(obj, fieldPath) {
    return String(fieldPath)
      .split(".")
      .reduce((acc, part) => (acc && typeof acc === "object" ? acc[part] : undefined), obj);
  }

  function applyWhere(rows, filter) {
    const { field, op, val } = filter;
    return rows.filter((row) => {
      const data = row.data();
      const actual = getNested(data, field);
      if (op === "==") return actual === val;
      if (op === "!=") return actual !== val;
      if (op === ">=") return typeof actual === "number" && actual >= val;
      if (op === ">") return typeof actual === "number" && actual > val;
      if (op === "<=") return typeof actual === "number" && actual <= val;
      if (op === "<") return typeof actual === "number" && actual < val;
      if (op === "array-contains") return Array.isArray(actual) && actual.includes(val);
      return true;
    });
  }

  function makeQuery(prefix, { filters = [], orders = [], startAfterSnap = null, maxLimit = null } = {}) {
    async function execute() {
      let rows = [];
      for (const [p, val] of store.entries()) {
        if (!p.startsWith(prefix + "/")) continue;
        const rest = p.slice(prefix.length + 1);
        if (rest.includes("/")) continue;
        rows.push({
          id: rest,
          exists: true,
          data: () => structuredClone(val),
        });
      }

      for (const f of filters) {
        rows = applyWhere(rows, f);
      }

      if (orders.length > 0) {
        rows.sort((a, b) => {
          for (const { field, dir } of orders) {
            const va = getNested(a.data(), field);
            const vb = getNested(b.data(), field);
            if (va === vb) continue;
            if (va === undefined || va === null) return dir === "desc" ? 1 : -1;
            if (vb === undefined || vb === null) return dir === "desc" ? -1 : 1;
            const cmp = typeof va === "number" && typeof vb === "number"
              ? va - vb
              : String(va).localeCompare(String(vb));
            if (cmp !== 0) return dir === "desc" ? -cmp : cmp;
          }
          return 0;
        });
      }

      if (startAfterSnap) {
        const sid = startAfterSnap.id || startAfterSnap.data?.()?.id;
        const idx = rows.findIndex((r) => r.id === sid);
        if (idx !== -1) rows = rows.slice(idx + 1);
      }

      if (typeof maxLimit === "number" && maxLimit >= 0) {
        rows = rows.slice(0, maxLimit);
      }

      return {
        empty: rows.length === 0,
        size: rows.length,
        docs: rows,
      };
    }

    return {
      where(field, op, val) {
        return makeQuery(prefix, {
          filters: [...filters, { field, op, val }],
          orders,
          startAfterSnap,
          maxLimit,
        });
      },
      orderBy(field, dir = "asc") {
        return makeQuery(prefix, {
          filters,
          orders: [...orders, { field, dir: String(dir).toLowerCase() }],
          startAfterSnap,
          maxLimit,
        });
      },
      startAfter(snap) {
        return makeQuery(prefix, {
          filters,
          orders,
          startAfterSnap: snap,
          maxLimit,
        });
      },
      limit(n) {
        return makeQuery(prefix, {
          filters,
          orders,
          startAfterSnap,
          maxLimit: n,
        });
      },
      count() {
        return {
          async get() {
            const snap = await execute();
            return { data: () => ({ count: snap.size }) };
          },
        };
      },
      get: execute,
    };
  }

  function makeDocRef(docPath) {
    const id = docPath.split("/").pop();
    return {
      id,
      path: docPath,
      async get() {
        const d = store.get(docPath);
        return {
          id,
          exists: d !== undefined,
          data: () => (d !== undefined ? structuredClone(d) : undefined),
        };
      },
      async set(data, opts = {}) {
        const prev = opts.merge && store.has(docPath) ? store.get(docPath) : {};
        store.set(docPath, opts.merge ? deepMerge(prev, data) : structuredClone(data));
      },
      async update(patch) {
        if (!store.has(docPath)) {
          throw new Error(`Document not found: ${docPath}`);
        }
        const cur = store.get(docPath) || {};
        const next = structuredClone(cur);
        for (const [k, v] of Object.entries(patch || {})) {
          if (k.includes(".")) {
            const parts = k.split(".");
            let target = next;
            for (let i = 0; i < parts.length - 1; i++) {
              if (!target[parts[i]] || typeof target[parts[i]] !== "object") target[parts[i]] = {};
              target = target[parts[i]];
            }
            const leaf = parts[parts.length - 1];
            if (v && typeof v === "object" && v.constructor?.name === "NumericIncrementTransform") {
              target[leaf] = (Number(target[leaf]) || 0) + (Number(v.operand) || 1);
            } else {
              target[leaf] = structuredClone(v);
            }
          } else if (v && typeof v === "object" && v.constructor?.name === "NumericIncrementTransform") {
            next[k] = (Number(next[k]) || 0) + (Number(v.operand) || 1);
          } else {
            next[k] = structuredClone(v);
          }
        }
        store.set(docPath, next);
      },
      async delete() {
        store.delete(docPath);
      },
      collection(sub) {
        return makeColRef(`${docPath}/${sub}`);
      },
    };
  }

  function makeColRef(prefix) {
    return {
      ...makeQuery(prefix),
      doc(id) {
        const docId = id ? String(id) : `auto_${++autoIdSeq}`;
        return makeDocRef(`${prefix}/${docId}`);
      },
      async add(data) {
        const docId = `auto_${++autoIdSeq}`;
        const ref = makeDocRef(`${prefix}/${docId}`);
        await ref.set(data, { merge: false });
        return ref;
      },
    };
  }

  return {
    store,
    batchCommitSizes,
    collection: (name) => makeColRef(name),
    batch() {
      const ops = [];
      return {
        set(ref, data, opts = {}) {
          ops.push({ type: "set", ref, data, opts });
        },
        update(ref, data) {
          ops.push({ type: "update", ref, data });
        },
        delete(ref) {
          ops.push({ type: "delete", ref });
        },
        async commit() {
          batchCommitSizes.push(ops.length);
          for (const op of ops) {
            if (op.type === "set") await op.ref.set(op.data, op.opts);
            else if (op.type === "update") await op.ref.update(op.data);
            else if (op.type === "delete") await op.ref.delete();
          }
        },
      };
    },
    async runTransaction(fn) {
      const staged = [];
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, opts = {}) => staged.push({ op: "set", ref, data, opts }),
        update: (ref, data) => staged.push({ op: "update", ref, data }),
        delete: (ref) => staged.push({ op: "delete", ref }),
      };
      const out = await fn(tx);
      for (const s of staged) {
        if (s.op === "set") await s.ref.set(s.data, s.opts);
        else if (s.op === "update") await s.ref.update(s.data);
        else if (s.op === "delete") await s.ref.delete();
      }
      return out;
    },
    async recursiveDelete(docRef) {
      const prefix = `${docRef.path}/`;
      for (const k of [...store.keys()]) {
        if (k === docRef.path || k.startsWith(prefix)) store.delete(k);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Offline Firebase Admin Hook (intercepts getAuth() / getFirestore() calls
// made internally by route handlers without hitting any network)
// ---------------------------------------------------------------------------
let activeVerifyTokenFn = async () => ({ uid: "u_default", email: "student@example.com", email_verified: true });
let activeMockDb = createInMemoryDb();
let adminInitialized = false;
const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

function setupOfflineFirebaseAdmin() {
  if (adminInitialized) return;
  if (getApps().length === 0) {
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    initializeApp({
      credential: cert({
        projectId: "paper-ai-offline-test",
        clientEmail: "offline-test@paper-ai-offline-test.iam.gserviceaccount.com",
        privateKey: pem,
      }),
    });
  }
  const authInst = getAuth();
  const dbInst = getFirestore();
  authInst.verifyIdToken = async (tok, checkRevoked) => activeVerifyTokenFn(tok, checkRevoked);
  dbInst.collection = (name) => activeMockDb.collection(name);
  dbInst.batch = () => activeMockDb.batch();
  dbInst.runTransaction = (fn) => activeMockDb.runTransaction(fn);
  dbInst.recursiveDelete = (ref) => activeMockDb.recursiveDelete(ref);
  adminInitialized = true;
}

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
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(chunk) {
      if (chunk !== undefined) body += String(chunk);
      this.headersSent = true;
      return this;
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

function makeReq({ method = "POST", url = "/api/v1/tests/generate", headers = {}, body = undefined, query = {} } = {}) {
  return {
    method,
    url,
    headers: {
      authorization: "Bearer mock-valid-token",
      ...headers,
    },
    body,
    query,
  };
}

function makeCtx(extra = {}) {
  return {
    method: "POST",
    query: {},
    params: {},
    corsHeaders: { "Content-Type": "application/json; charset=utf-8" },
    ...extra,
  };
}

before(() => {
  setupOfflineFirebaseAdmin();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  activeMockDb = createInMemoryDb();
  activeVerifyTokenFn = async () => ({ uid: "u_default", email: "student@example.com", email_verified: true });
});

// ---------------------------------------------------------------------------
// 1. Syntax & ESM import checks
// ---------------------------------------------------------------------------
test("A1. Syntax & ESM import checks for lib/shared, lib/pi, api/v1, and scripts/*.mjs", async () => {
  const groups = [
    "lib/shared",
    "lib/pi",
    "api/v1",
    "scripts",
  ];
  const files = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(js|mjs)$/.test(ent.name)) files.push(full);
    }
  }
  for (const g of groups) {
    walk(path.join(REPO_ROOT, g));
  }
  assert.ok(files.length >= 20, "Expected at least 20 Pi/shared/api/script modules");

  for (const file of files) {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    if (!file.includes(`${path.sep}scripts${path.sep}`)) {
      const mod = await import(`file://${file}`);
      assert.ok(mod && typeof mod === "object", `Module should export an object: ${file}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. schemas.js + QBP adapter
// ---------------------------------------------------------------------------
test("A2. schemas.js & QBP adapter normalize moderate/challenging, rights, accuracyRate, searchTokens, promotedToMasterId", () => {
  assert.equal(normalizeDifficulty("moderate").difficulty, "medium");
  assert.equal(normalizeDifficulty("challenging").difficulty, "hard");

  const qMod = normalizeQuestionDoc({
    id: "q_mod_1",
    stem: "Calculate the acceleration of a 2 kg block under 10 N force.",
    questionType: "MCQ_SINGLE",
    options: ["2 m/s^2", "5 m/s^2", "10 m/s^2", "20 m/s^2"],
    answer: "B",
    examIds: ["jee_main"],
    subjectId: "physics",
    chapterId: "laws_of_motion",
    difficulty: "moderate",
    stats: { attempted: 8, correct: 6 },
    rights: { redistributionAllowed: true },
  });
  assert.equal(qMod.difficulty, "medium");
  assert.equal(qMod.rights.redistributionAllowed, true);
  assert.equal(qMod.accuracyRate, 75);
  assert.equal(qMod.promotedToMasterId, null);
  assert.ok(Array.isArray(qMod.searchTokens) && qMod.searchTokens.length > 0 && qMod.searchTokens.length <= 40);
  assert.ok(qMod.searchTokens.includes("q_mod_1"));
  assert.ok(qMod.searchTokens.includes("physics"));
  assert.equal(QuestionSchema.safeParse(qMod).success, true);

  const qbp = fromQbpRecord({
    question_id: "qbp_chal_1",
    question: "Find the equivalent resistance across the Wheatstone bridge.",
    option_a: "1 ohm",
    option_b: "2 ohm",
    option_c: "3 ohm",
    option_d: "4 ohm",
    correctAnswer: "B",
    explanation: "Balanced bridge yields 2 ohm.",
    exam: "jee_advanced",
    subject: "Physics",
    chapter: "Current Electricity",
    difficulty: "challenging",
    promotedToMasterId: "q_master_99",
  });
  assert.equal(qbp.difficulty, "hard");
  assert.equal(qbp.stem.includes("Wheatstone"), true);
  assert.equal(qbp.answer, "B");
  assert.equal(qbp.solution.includes("Balanced bridge"), true);
  assert.equal(qbp.rights.redistributionAllowed, false);
  assert.equal(qbp.accuracyRate, null);
  assert.equal(qbp.promotedToMasterId, "q_master_99");
  assert.equal(QuestionSchema.safeParse(qbp).success, true);

  assert.equal(ReviewTaskResolveSchema.safeParse({ action: "approve_variant" }).success, true);
  assert.equal(ReviewTaskResolveSchema.safeParse({ decision: "approve_and_promote" }).success, true);
  assert.equal(TaxonomyCreateSchema.safeParse({ collection: "chapters", name: "Optics" }).success, true);
  assert.equal(TaxonomyUpdateSchema.safeParse({ type: "exams", id: "jee_main", name: "JEE Main" }).success, true);
  assert.equal(
    QbpImportSchema.safeParse({ target: "questions", records: [{ stem: "Hello world" }] }).success,
    true
  );
});

// ---------------------------------------------------------------------------
// 3. verify.js: Stage 1 numeric-swap, Stage 2 BLIND_VERIFY_SCHEMA, Stage 3 persistence
// ---------------------------------------------------------------------------
test("A3. verify.js numeric-swap warning, BLIND_VERIFY_SCHEMA + zero answer/PII leak, Stage 3 persistence", async () => {
  const existing = [
    {
      id: "q_orig_1",
      stem: "A car accelerates uniformly from rest at 2 m/s^2 for 5 s. Find the distance covered.",
    },
  ];

  // Same numbers without parentQuestionId -> blocking duplicate
  const exactDup = runStage1Checks(
    {
      stem: "A car accelerates uniformly from rest at 2 m/s^2 for 5 s. Find the distance covered.",
      questionType: "NUMERICAL",
      answer: "25",
    },
    { existingQuestions: existing }
  );
  assert.equal(exactDup.passed, false);

  // Differing numeric constants -> non-blocking warning
  const numericSwapByConsts = runStage1Checks(
    {
      stem: "A car accelerates uniformly from rest at 4 m/s^2 for 6 s. Find the distance covered.",
      questionType: "NUMERICAL",
      answer: "72",
    },
    { existingQuestions: existing }
  );
  assert.equal(numericSwapByConsts.passed, true);
  assert.equal(numericSwapByConsts.duplicateWarning, true);
  assert.ok(numericSwapByConsts.warnings.includes("numeric_swap_variant"));

  // parentQuestionId != null -> non-blocking warning even when numbers match
  const numericSwapByParent = runStage1Checks(
    {
      parentQuestionId: "q_orig_1",
      stem: "A car accelerates uniformly from rest at 2 m/s^2 for 5 s. Find the distance covered.",
      questionType: "NUMERICAL",
      answer: "25",
    },
    { existingQuestions: existing }
  );
  assert.equal(numericSwapByParent.passed, true);
  assert.equal(numericSwapByParent.duplicateWarning, true);
  assert.ok(numericSwapByParent.warnings.includes("numeric_swap_variant"));
  assert.equal(findDuplicates({ parentQuestionId: "q_orig_1", stem: existing[0].stem }, existing)[0].isNumericSwapVariant, true);

  // Stage 2 + Stage 3 with mocked DB and blindVerifyFn
  const db = createInMemoryDb({
    questions: {
      q_master_untouched: {
        id: "q_master_untouched",
        stem: "Existing master stem that must never be overwritten.",
        publicationStatus: "approved",
        answer: "A",
      },
    },
  });

  let capturedBlind = null;
  const batchRes = await verifyQuestionBatch(
    [
      {
        id: "var_pass_1",
        stem: "What is the value of $\\sin(30^\\circ)$?",
        questionType: "MCQ_SINGLE",
        options: ["1/4", "1/2", "1", "0"],
        answer: "B",
        solution: "Secret solution B",
        examIds: ["jee_main"],
        subjectId: "maths",
        chapterId: "trigonometry",
        uid: "studentSecretUid1234567890",
        email: "leak@example.com",
      },
      {
        id: "var_uncertain_1",
        stem: "Find the root of $x^2 - 9 = 0$ in the positive domain.",
        questionType: "NUMERICAL",
        options: [],
        answer: "3",
        solution: "Secret 3",
        examIds: ["jee_main"],
        subjectId: "maths",
        chapterId: "quadratics",
      },
      {
        id: "q_master_untouched",
        stem: "Broken $latex",
        questionType: "MCQ_SINGLE",
        options: ["1", "2", "3", "4"],
        answer: "A",
        createdBy: "admin@paperai.in",
        source: { model: "openai/gpt-oss-120b" },
      },
      {
        id: "var_invalid_2",
        stem: "Determine the force when mass is 3 kg and acceleration is 4 m/s^2.",
        questionType: "NUMERICAL",
        options: [],
        answer: "12",
        solution: "F=ma=12",
        examIds: ["jee_main"],
        subjectId: "physics",
        chapterId: "laws_of_motion",
      },
    ],
    {
      db,
      apiKey: "mock-key",
      blindVerifyFn: async (items) => {
        capturedBlind = items;
        return {
          results: [
            {
              index: 0,
              solvedAnswer: "B",
              isValid: true,
              ambiguityFlag: false,
              syllabusFit: true,
              difficultyEstimate: "easy",
              reason: "sin 30 deg is 1/2.",
            },
            {
              index: 1,
              solvedAnswer: "3",
              isValid: true,
              ambiguityFlag: true,
              syllabusFit: true,
              difficultyEstimate: "medium",
              reason: "Ambiguous wording.",
            },
            {
              index: 3,
              solvedAnswer: "12",
              isValid: false,
              ambiguityFlag: false,
              syllabusFit: true,
              difficultyEstimate: "easy",
              reason: "Invalid framing.",
            },
          ],
        };
      },
    }
  );

  // Zero answer/solution/PII leak to blind solver
  assert.equal(capturedBlind.length, 3);
  for (const item of capturedBlind) {
    assert.deepEqual(Object.keys(item).sort(), ["index", "options", "questionType", "stem"]);
    assertNoPii(item);
  }

  assert.equal(batchRes.summary.passed, 1);
  assert.equal(batchRes.summary.uncertain, 1);
  assert.equal(batchRes.summary.failed, 2);

  // Stage 3 persistence checks
  const passedDoc = (await db.collection("question_variants").doc("var_pass_1").get()).data();
  assert.equal(passedDoc.publicationStatus, "approved");
  assert.equal(passedDoc.rights.redistributionAllowed, true);
  assert.ok(Array.isArray(passedDoc.searchTokens) && passedDoc.searchTokens.length > 0);

  const uncertainDoc = (await db.collection("question_variants").doc("var_uncertain_1").get()).data();
  assert.equal(uncertainDoc.publicationStatus, "pending_review");

  const tasksSnap = await db.collection("review_tasks").get();
  assert.equal(tasksSnap.size, 1);
  assert.equal(tasksSnap.docs[0].data().questionId, "var_uncertain_1");
  assert.equal(tasksSnap.docs[0].data().status, "open");

  const evalSnap = await db.collection("model_evaluations").get();
  assert.equal(evalSnap.size, 2);
  for (const d of evalSnap.docs) {
    assertNoPii(d.data());
  }

  // Master question must NEVER be overwritten by verifyQuestionBatch
  const untouchedMaster = (await db.collection("questions").doc("q_master_untouched").get()).data();
  assert.equal(untouchedMaster.stem, "Existing master stem that must never be overwritten.");
  assert.equal(untouchedMaster.publicationStatus, "approved");
});

// ---------------------------------------------------------------------------
// 4. auth.js: verifyAdmin email_verified, role === "admin", case-insensitive, 401/403
// ---------------------------------------------------------------------------
test("A4. auth.js verifyAdmin enforces email_verified === true, role === admin, case-insensitive ADMIN_EMAILS", async () => {
  const mockDb = createInMemoryDb();
  const mockAuth = (decoded) => ({ verifyIdToken: async () => decoded });

  // 401 when unauthenticated
  const unauth = await verifyAdmin({ headers: {} }, { authAdmin: mockAuth({}), db: mockDb });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.status, 401);

  // 403 when email matches ADMIN_EMAILS but email_verified is false or missing
  for (const email_verified of [false, undefined]) {
    const res = await verifyAdmin(
      { headers: { authorization: "Bearer tok" } },
      {
        authAdmin: mockAuth({ uid: "u1", email: "admin@paperai.in", email_verified }),
        db: mockDb,
        env: { ADMIN_EMAILS: "ADMIN@PAPERAI.IN" },
      }
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
  }

  // 200 when email_verified === true and case-insensitive match
  const okEmail = await verifyAdmin(
    { headers: { authorization: "Bearer tok" } },
    {
      authAdmin: mockAuth({ uid: "u2", email: "Admin@PaperAI.In", email_verified: true }),
      db: mockDb,
      env: { ADMIN_EMAILS: "admin@paperai.in" },
    }
  );
  assert.equal(okEmail.ok, true);

  // 200 when role === "admin"
  const okRole = await verifyAdmin(
    { headers: { authorization: "Bearer tok" } },
    {
      authAdmin: mockAuth({ uid: "u3", email: "other@example.com", role: "admin" }),
      db: mockDb,
      env: { ADMIN_EMAILS: "admin@paperai.in" },
    }
  );
  assert.equal(okRole.ok, true);
});

// ---------------------------------------------------------------------------
// 5. privacy.js: zero PII in all outbound Groq/Qwen payloads
// ---------------------------------------------------------------------------
test("A5. privacy.js strips all PII keys from generation, NL interpret, blind verify, and admin verify payloads", async () => {
  const dirtyRecord = {
    uid: "aBcDeFgHiJkLmNoPqRsTuVwXyZ12",
    email: "student@example.com",
    name: "Riya Verma",
    createdBy: "admin_uid_1",
    updatedBy: "admin_uid_2",
    adminNotes: "Internal moderator note",
    tenantId: "tenant_private",
    stats: { attempted: 10, correct: 4 },
    reportText: "Student complaint text",
    details: "Extra student report details",
    comment: "Student comment",
    stem: "Find the derivative of $x^2$.",
    questionType: "MCQ_SINGLE",
    options: ["1", "2x", "x", "0"],
    answer: "B",
    solution: "d/dx(x^2) = 2x",
  };

  const cleaned = sanitizeForLlm(dirtyRecord);
  for (const blocked of [
    "uid",
    "email",
    "name",
    "createdBy",
    "updatedBy",
    "adminNotes",
    "tenantId",
    "stats",
    "reportText",
    "details",
    "comment",
  ]) {
    assert.equal(blocked in cleaned, false, `Key ${blocked} must be stripped`);
  }
  assertNoPii(cleaned);

  // Inspect actual outbound HTTP bodies sent via fetch for all 4 flows
  const capturedBodies = [];
  globalThis.fetch = async (_url, init) => {
    const parsed = JSON.parse(init.body);
    capturedBodies.push(parsed);
    const schemaProps = parsed?.response_format?.json_schema?.schema?.properties || {};
    if ("questions" in schemaProps) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: parsed.model,
          choices: [{
            message: {
              content: JSON.stringify({
                questions: [{
                  stem: "What is the SI unit of force?",
                  questionType: "MCQ_SINGLE",
                  options: ["Joule", "Newton", "Watt", "Pascal"],
                  answer: "B",
                  numericTolerance: 0.05,
                  solution: "SI unit of force is Newton.",
                  hint: "F = ma",
                  difficulty: "easy",
                  conceptIds: ["laws_of_motion"],
                  estimatedTimeSec: 60,
                }],
              }),
            },
          }],
        }),
      };
    }
    if ("needsClarification" in schemaProps) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: parsed.model,
          choices: [{
            message: {
              content: JSON.stringify({
                examId: "jee_main",
                subjectIds: ["physics"],
                chapterIds: ["kinematics"],
                questionTypes: ["MCQ_SINGLE"],
                difficulty: "medium",
                count: 10,
                mode: "hybrid",
                needsClarification: false,
                clarificationPrompt: "",
                recommendation: "",
              }),
            },
          }],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: parsed.model,
        choices: [{
          message: {
            content: JSON.stringify({
              results: [{
                index: 0,
                solvedAnswer: "B",
                isValid: true,
                ambiguityFlag: false,
                syllabusFit: true,
                difficultyEstimate: "easy",
                reason: "Newton is the SI unit of force.",
              }],
            }),
          },
        }],
      }),
    };
  };

  process.env.GROQ_API_KEY = "test-groq-key-mock";

  // 1) Generation
  await generateQuestionsWithGroq(
    {
      examId: "jee_main",
      subjectIds: ["physics"],
      count: 1,
      uid: "aBcDeFgHiJkLmNoPqRsTuVwXyZ12",
      email: "student@example.com",
      adminNotes: "secret",
    },
    { apiKey: "test-groq-key-mock" }
  );

  // 2) NL Interpretation (prompt containing inline PII)
  await interpretPromptWithGroq(
    "My email is student@example.com and UID is aBcDeFgHiJkLmNoPqRsTuVwXyZ12, make a JEE Physics kinematics test",
    { explicitSelections: { uid: "aBcDeFgHiJkLmNoPqRsTuVwXyZ12", reportText: "leak" } },
    { apiKey: "test-groq-key-mock" }
  );

  // 3) Blind verification directly
  await blindVerifyWithQwen([dirtyRecord], { apiKey: "test-groq-key-mock" });

  // 4) Admin on-demand verification route
  activeVerifyTokenFn = async () => ({ uid: "admin_1", email: "admin@paperai.in", email_verified: true, role: "admin" });
  const adminRes = makeMockRes();
  await handleAdminQuestionsVerify(
    makeReq({ body: { questions: [dirtyRecord] } }),
    adminRes,
    makeCtx()
  );
  assert.equal(adminRes.statusCode, 200);

  // 5) Student report endpoint must NOT invoke Groq/LLM with report details/comment
  const beforeReportCount = capturedBodies.length;
  const repRes = makeMockRes();
  await handleReportQuestion(
    makeReq({
      body: {
        questionId: "q_rep_1",
        reason: "wrong_answer",
        details: "Student details with email me@test.com",
      },
    }),
    repRes,
    makeCtx()
  );
  assert.equal(repRes.statusCode, 201);
  assert.equal(capturedBodies.length, beforeReportCount);

  assert.ok(capturedBodies.length >= 4);
  for (const payload of capturedBodies) {
    const serialized = JSON.stringify(payload);
    for (const forbidden of [
      "student@example.com",
      "aBcDeFgHiJkLmNoPqRsTuVwXyZ12",
      "Riya Verma",
      "Internal moderator note",
      "tenant_private",
      "Student complaint text",
      "Extra student report details",
      "Student comment",
      "admin_uid_1",
      "admin_uid_2",
      "Secret solution",
    ]) {
      assert.equal(serialized.includes(forbidden), false, `Outbound LLM payload leaked "${forbidden}"`);
    }
    assertNoPii(payload);
  }
});

// ---------------------------------------------------------------------------
// 6. groq.js: reasoning_effort failover, AbortController budget/timeout, partial cap
// ---------------------------------------------------------------------------
test("A6. groq.js reasoning_effort stripped on Qwen failover, AbortController timeouts, and PI_MAX_AI_PER_INVOCATION cap", async () => {
  const prevMaxAi = process.env.PI_MAX_AI_PER_INVOCATION;
  const hadPrevMaxAi = Object.prototype.hasOwnProperty.call(process.env, "PI_MAX_AI_PER_INVOCATION");
  try {
    const sentPayloads = [];
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      sentPayloads.push(body);
      if (body.model.includes("gpt-oss")) {
        return { ok: false, status: 429, text: async () => "rate limited" };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: body.model,
          choices: [{ message: { content: JSON.stringify({ results: [] }) } }],
        }),
      };
    };

    const failoverRes = await callGroqJson({
      apiKey: "mock-key",
      model: "openai/gpt-oss-120b",
      failoverModels: ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"],
      reasoningEffort: "medium",
      maxRetriesPerModel: 0,
      messages: [{ role: "user", content: "Return {}" }],
    });

    assert.equal(failoverRes.model, "qwen/qwen3.8-27b");
    assert.equal(failoverRes.failoverUsed, true);
    assert.equal(sentPayloads[0].reasoning_effort, "medium");
    assert.equal(sentPayloads[1].reasoning_effort, "medium");
    assert.equal("reasoning_effort" in sentPayloads[2], false, "reasoning_effort must be stripped on qwen/qwen3.8-27b");

    // AbortController timeout prevents hang
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true }
        );
      });

    await assert.rejects(
      () =>
        callGroqJson({
          apiKey: "mock-key",
          failoverModels: ["openai/gpt-oss-120b"],
          maxRetriesPerModel: 0,
          timeoutMs: 260,
          budgetMs: 400,
          messages: [{ role: "user", content: "hang" }],
        }),
      (err) => err.code === "GROQ_BUDGET_EXCEEDED" || err.status === 504
    );

    // PI_MAX_AI_PER_INVOCATION caps single-invocation AI batch cleanly
    process.env.PI_MAX_AI_PER_INVOCATION = "4";
    let fetchCalls = 0;
    globalThis.fetch = async (_url, init) => {
      fetchCalls += 1;
      const body = JSON.parse(init.body);
      const reqBatch = JSON.parse(body.messages[1].content.split("\n")[1]);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: body.model,
          choices: [{
            message: {
              content: JSON.stringify({
                questions: Array.from({ length: reqBatch.count }, (_, idx) => ({
                  stem: `Generated capped physics question ${fetchCalls}-${idx}?`,
                  questionType: "MCQ_SINGLE",
                  options: ["1", "2", "3", "4"],
                  answer: "A",
                  numericTolerance: 0.05,
                  solution: "Sol",
                  hint: "Hint",
                  difficulty: "medium",
                  conceptIds: ["kinematics"],
                  estimatedTimeSec: 120,
                })),
              }),
            },
          }],
        }),
      };
    };

    const capped = await generateQuestionsWithGroq(
      { examId: "jee_main", subjectIds: ["physics"], count: 30 },
      { apiKey: "mock-key", chunkSize: 2 }
    );
    assert.equal(capped.count, 4);
    assert.equal(capped.cappedByInvocation, true);
    assert.equal(capped.partial, true);
    assert.equal(fetchCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (hadPrevMaxAi) {
      process.env.PI_MAX_AI_PER_INVOCATION = prevMaxAi;
    } else {
      delete process.env.PI_MAX_AI_PER_INVOCATION;
    }
  }
});

// ---------------------------------------------------------------------------
// 7. tests/generate + kb.js + quota.js
// ---------------------------------------------------------------------------
test("A7. tests/generate 70/30 split, shortfallShifted, variants retrieval, quota skip/refund, SSE + JSON", async () => {
  // 1) retrieveBankQuestions returns approved questions AND approved + redistributable variants only
  const bankDb = createInMemoryDb({
    questions: {
      q_m1: {
        id: "q_m1",
        stem: "Master approved question 1 on projectile motion.",
        examIds: ["jee_main"],
        subjectId: "physics",
        chapterId: "kinematics",
        publicationStatus: "approved",
      },
      q_m_draft: {
        id: "q_m_draft",
        stem: "Draft master question must not be retrieved.",
        examIds: ["jee_main"],
        subjectId: "physics",
        publicationStatus: "draft",
      },
    },
    question_variants: {
      var_ok: {
        id: "var_ok",
        stem: "Approved redistributable variant on kinematics.",
        examIds: ["jee_main"],
        subjectId: "physics",
        publicationStatus: "approved",
        rights: { redistributionAllowed: true },
      },
      var_restricted: {
        id: "var_restricted",
        stem: "Approved non-redistributable variant must not be retrieved.",
        examIds: ["jee_main"],
        subjectId: "physics",
        publicationStatus: "approved",
        rights: { redistributionAllowed: false },
      },
    },
  });

  const retrieved = await retrieveBankQuestions(bankDb, { examId: "jee_main", count: 10 });
  const retrievedIds = retrieved.map((q) => q.id).sort();
  assert.deepEqual(retrievedIds, ["q_m1", "var_ok"]);

  // 2) quota.js skips BYOK/bankOnly and refunds on failure
  const qDb = createInMemoryDb();
  const byokQ = await checkAndConsumePiQuota(qDb, "u1", { isByok: true });
  assert.equal(byokQ.skipped, true);
  assert.equal(byokQ.reason, "byok");
  const bankOnlyQ = await checkAndConsumePiQuota(qDb, "u1", { bankOnly: true });
  assert.equal(bankOnlyQ.skipped, true);
  assert.equal(bankOnlyQ.reason, "bank_only");

  const c1 = await checkAndConsumePiQuota(qDb, "u1", { max: 2 });
  assert.equal(c1.allowed, true);
  assert.equal(c1.used, 1);
  const r1 = await refundPiQuota(qDb, "u1", { max: 2 });
  assert.equal(r1.refunded, true);
  assert.equal(r1.used, 0);
  const checkAfter = await checkPiQuota(qDb, "u1", { max: 2 });
  assert.equal(checkAfter.used, 0);

  // 3) handleGenerateTest: 70/30 hybrid split + shortfallShifted + SSE events
  process.env.GROQ_API_KEY = "test-groq-key-mock";
  const initialQuestions = {};
  for (let i = 1; i <= 4; i++) {
    initialQuestions[`q_bank_${i}`] = {
      id: `q_bank_${i}`,
      stem: `Verified bank question #${i} about rotational inertia.`,
      questionType: "MCQ_SINGLE",
      options: ["A1", "B1", "C1", "D1"],
      answer: "A",
      solution: "Sol",
      examIds: ["jee_main"],
      subjectId: "physics",
      chapterId: "rotational_motion",
      publicationStatus: "approved",
    };
  }
  activeMockDb = createInMemoryDb({ questions: initialQuestions });

  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const schemaProps = body?.response_format?.json_schema?.schema?.properties || {};
    if ("questions" in schemaProps) {
      const reqCount = JSON.parse(body.messages[1].content.split("\n")[1]).count;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: body.model,
          choices: [{
            message: {
              content: JSON.stringify({
                questions: Array.from({ length: reqCount }, (_, idx) => ({
                  stem: `Unique AI kinematics problem ${idx + 1} with velocity ${10 + idx * 3} m/s.`,
                  questionType: "MCQ_SINGLE",
                  options: ["10", "20", "30", "40"],
                  answer: "B",
                  numericTolerance: 0.05,
                  solution: "Answer is B.",
                  hint: "Use v = u + at",
                  difficulty: "medium",
                  conceptIds: ["kinematics"],
                  estimatedTimeSec: 120,
                })),
              }),
            },
          }],
        }),
      };
    }
    // Blind verify
    const items = JSON.parse(body.messages[1].content.split("\n").pop()).questions;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: body.model,
        choices: [{
          message: {
            content: JSON.stringify({
              results: items.map((it) => ({
                index: it.index,
                solvedAnswer: "B",
                isValid: true,
                ambiguityFlag: false,
                syllabusFit: true,
                difficultyEstimate: "medium",
                reason: "Verified.",
              })),
            }),
          },
        }],
      }),
    };
  };

  // Requested 10, 70% targetBank = 7, only 4 available -> shortfallShifted = 3, targetAi = 6
  const sseRes = makeMockRes();
  await handleGenerateTest(
    makeReq({
      headers: { accept: "text/event-stream", authorization: "Bearer tok" },
      body: { examId: "jee_main", count: 10, stream: true },
    }),
    sseRes,
    makeCtx()
  );
  assert.match(sseRes.getHeader("content-type"), /text\/event-stream/);
  for (const evt of ["selecting", "generating", "verifying", "ready"]) {
    assert.ok(sseRes.body.includes(`event: ${evt}`), `Missing SSE event: ${evt}`);
  }
  const readyLine = sseRes.body
    .split("\n\n")
    .find((chunk) => chunk.startsWith("event: ready"));
  const readyPayload = JSON.parse(readyLine.split("data: ")[1]);
  assert.equal(readyPayload.composition.bankCount, 4);
  assert.equal(readyPayload.composition.aiCount, 6);
  assert.equal(readyPayload.composition.shortfallShifted, 3);
  assert.equal(readyPayload.composition.targetBank, 7);
  assert.equal(readyPayload.composition.targetAi, 6);

  // Quota should now be 1; test Groq 429 fallback refunds quota back to 1 (does not burn to 2)
  globalThis.fetch = async () => ({ ok: false, status: 429, text: async () => "429 rate limit" });
  const jsonRes429 = makeMockRes();
  await handleGenerateTest(
    makeReq({
      body: { examId: "jee_main", count: 4 },
    }),
    jsonRes429,
    makeCtx()
  );
  assert.equal(jsonRes429.statusCode, 200);
  const body429 = jsonRes429.json();
  assert.equal(body429.fallbackMode, "bank_only");
  assert.equal(body429.bankOnly, true);
  assert.equal(body429.questions.length, 4);
  const quotaAfter429 = await checkPiQuota(activeMockDb, "u_default");
  assert.equal(quotaAfter429.used, 1, "Quota must be refunded when Groq 429 falls back to bank_only");
});

// ---------------------------------------------------------------------------
// 8. sessions.js + routes: private answerKeyMap, strict stripping, server violations,
//    transactional single-submit (409), BKT + legacy stats + topicAnalytics + testHistory + accuracyRate
// ---------------------------------------------------------------------------
test("A8. sessions.js private answerKeyMap, strict strip, server violations, single-submit 409, BKT + legacy sync", async () => {
  const db = createInMemoryDb({
    questions: {
      q_s1: {
        id: "q_s1",
        stem: "What is 2 + 2?",
        questionType: "MCQ_SINGLE",
        options: ["2", "3", "4", "5"],
        answer: "C",
        solution: "2 + 2 = 4",
        examIds: ["jee_main"],
        subjectId: "maths",
        chapterId: "algebra",
        conceptIds: ["addition"],
        stats: { attempted: 1, correct: 0, wrong: 1, skipped: 0, served: 1, totalTimeSec: 10 },
        accuracyRate: 0,
      },
    },
    users: {
      u_stu: {
        uid: "u_stu",
        testHistory: Array.from({ length: 20 }, (_, i) => ({ id: `old_${i}` })),
      },
    },
  });
  activeMockDb = db;
  activeVerifyTokenFn = async () => ({ uid: "u_stu", email: "stu@example.com", email_verified: true });

  const createRes = makeMockRes();
  await handleCreateSession(
    makeReq({
      body: {
        examId: "jee_main",
        examMode: "strict",
        shuffle: false,
        questions: [
          {
            id: "q_s1",
            stem: "What is 2 + 2?",
            questionType: "MCQ_SINGLE",
            options: ["2", "3", "4", "5"],
            answer: "C",
            solution: "2 + 2 = 4",
            subjectId: "maths",
            chapterId: "algebra",
            conceptIds: ["addition"],
          },
        ],
      },
    }),
    createRes,
    makeCtx()
  );
  assert.equal(createRes.statusCode, 201);
  const created = createRes.json();
  const sid = created.sessionId;
  assert.equal("answer" in created.questions[0], false);
  assert.equal("solution" in created.questions[0], false);

  // Verify exam_sessions has NO answerKeyMap and exam_sessions_private DOES
  const pubSession = (await db.collection("exam_sessions").doc(sid).get()).data();
  const privSession = (await db.collection("exam_sessions_private").doc(sid).get()).data();
  assert.equal("answerKeyMap" in pubSession, false);
  assert.equal(pubSession.questions[0].answer, undefined);
  assert.equal(privSession.answerKeyMap.q_s1.answer, "C");

  // GET /api/v1/sessions/:id strips answers/solutions for active strict session
  const getRes = makeMockRes();
  await handleGetSession(
    makeReq({ method: "GET" }),
    getRes,
    makeCtx({ method: "GET", params: { id: sid } })
  );
  assert.equal(getRes.statusCode, 200);
  assert.equal("answer" in getRes.json().session.questions[0], false);
  assert.equal("solution" in getRes.json().session.questions[0], false);

  // Record 3 violations server-side
  for (let i = 0; i < 3; i++) {
    const vRes = makeMockRes();
    await handleSessionViolation(
      makeReq({ body: { type: "tab_switch", detail: `blur_${i}` } }),
      vRes,
      makeCtx({ params: { id: sid } })
    );
    assert.equal(vRes.statusCode, 200);
    assert.equal(vRes.json().violationCount, i + 1);
  }

  // Submit with forged client violations: 0 & isCorrect: false -> server must ignore client tampering
  const subRes1 = makeMockRes();
  await handleSubmitSession(
    makeReq({
      body: {
        answers: { q_s1: "C" },
        timeByQuestionSec: { q_s1: 30 },
        violations: [],
        violationCount: 0,
        isCorrect: false,
      },
    }),
    subRes1,
    makeCtx({ params: { id: sid } })
  );
  assert.equal(subRes1.statusCode, 200);
  const s1Body = subRes1.json();
  assert.equal(s1Body.result.score, 4);
  assert.equal(s1Body.result.integrity.violationCount, 3);
  assert.ok(s1Body.result.integrity.flags.includes("excessive_focus_violations"));

  // Double submit returns 409 and does NOT duplicate stats, testHistory, or mastery
  const subRes2 = makeMockRes();
  await handleSubmitSession(
    makeReq({
      body: { answers: { q_s1: "C" }, timeByQuestionSec: { q_s1: 30 } },
    }),
    subRes2,
    makeCtx({ params: { id: sid } })
  );
  assert.equal(subRes2.statusCode, 409);

  const userDoc = (await db.collection("users").doc("u_stu").get()).data();
  assert.equal(userDoc.stats.jee.testsCompleted, 1);
  assert.equal(userDoc.stats.jee.totalQuestionsAttempted, 1);
  assert.equal(userDoc.stats.jee.totalCorrect, 1);
  assert.equal(userDoc.stats.jee.totalTimeSpentSeconds, 30);
  assert.equal(userDoc.stats.jee.totalQuestions, 1);
  assert.ok(userDoc.topicAnalytics.Maths_algebra);
  assert.equal(userDoc.topicAnalytics.Maths_algebra.correct, 1);
  assert.equal(userDoc.testHistory.length, 20, "testHistory must remain capped at 20");
  assert.equal(userDoc.testHistory[0].sessionId, sid);

  const masteryDoc = (await db.collection("users").doc("u_stu").collection("mastery").doc("addition").get()).data();
  assert.equal(masteryDoc.attempts, 1);
  assert.equal(masteryDoc.correct, 1);

  const qDoc = (await db.collection("questions").doc("q_s1").get()).data();
  assert.equal(qDoc.stats.attempted, 2);
  assert.equal(qDoc.stats.correct, 1);
  assert.equal(qDoc.accuracyRate, 50);

  // Also check GET after submit reveals solution
  const getAfter = makeMockRes();
  await handleGetSession(
    makeReq({ method: "GET" }),
    getAfter,
    makeCtx({ method: "GET", params: { id: sid } })
  );
  assert.equal(getAfter.json().session.questions[0].answer, "C");
  assert.equal(getAfter.json().session.questions[0].solution, "2 + 2 = 4");
});

// ---------------------------------------------------------------------------
// 9. admin/* + scripts/import-qbp.mjs
// ---------------------------------------------------------------------------
test("A9. admin/* Spark-safe listing, idempotent promote, verify cap<=10, review-tasks, import <=400 + rights, taxonomy", async () => {
  const db = createInMemoryDb({
    questions: {
      q_null_acc: {
        id: "q_null_acc",
        stem: "Unattempted question has null accuracyRate",
        examIds: ["jee_main"],
        subjectId: "physics",
        publicationStatus: "approved",
        accuracyRate: null,
        stats: { attempted: 0, correct: 0 },
        createdAt: "2026-12-01T00:00:00Z",
      },
      q_acc_20: {
        id: "q_acc_20",
        stem: "Hard question 20% accuracy",
        examIds: ["jee_main"],
        subjectId: "physics",
        publicationStatus: "approved",
        accuracyRate: 20,
        stats: { attempted: 5, correct: 1 },
        createdAt: "2026-12-02T00:00:00Z",
      },
      q_acc_80: {
        id: "q_acc_80",
        stem: "Easy question 80% accuracy",
        examIds: ["jee_main"],
        subjectId: "physics",
        publicationStatus: "approved",
        accuracyRate: 80,
        stats: { attempted: 5, correct: 4 },
        createdAt: "2026-12-03T00:00:00Z",
      },
    },
    question_variants: {
      var_rt_1: {
        id: "var_rt_1",
        stem: "Variant for approve_variant",
        questionType: "MCQ_SINGLE",
        options: ["A", "B", "C", "D"],
        answer: "A",
        examIds: ["jee_main"],
        subjectId: "physics",
        chapterId: "kinematics",
        publicationStatus: "pending_review",
        rights: { redistributionAllowed: true },
      },
      var_rt_2: {
        id: "var_rt_2",
        stem: "Variant for approve_and_promote",
        questionType: "MCQ_SINGLE",
        options: ["1", "2", "3", "4"],
        answer: "B",
        examIds: ["jee_main"],
        subjectId: "chemistry",
        chapterId: "electrochemistry",
        publicationStatus: "pending_review",
        rights: { redistributionAllowed: true },
      },
    },
    review_tasks: {
      rt_1: { id: "rt_1", type: "ai_uncertain", collection: "question_variants", questionId: "var_rt_1", status: "open" },
      rt_2: { id: "rt_2", type: "ai_uncertain", collection: "question_variants", questionId: "var_rt_2", status: "open" },
    },
  });
  activeMockDb = db;
  activeVerifyTokenFn = async () => ({ uid: "admin_1", email: "admin@paperai.in", email_verified: true, role: "admin" });

  // lowest_accuracy excludes null & cursor pagination works
  const lowPage1 = await listQuestionsAdmin(db, {}, { sort: "lowest_accuracy", limit: 1 });
  assert.equal(lowPage1.items.length, 1);
  assert.equal(lowPage1.items[0].id, "q_acc_20");
  assert.equal(lowPage1.hasMore, true);
  assert.equal(lowPage1.nextCursor, "q_acc_20");

  const lowPage2 = await listQuestionsAdmin(db, {}, { sort: "lowest_accuracy", limit: 2, cursor: lowPage1.nextCursor });
  assert.equal(lowPage2.items.length, 1);
  assert.equal(lowPage2.items[0].id, "q_acc_80");

  // KPIs via .count()
  const kpis = await getKbKpiCounts(db);
  assert.equal(kpis.totalQuestions, 3);
  assert.equal(kpis.totalVariants, 2);
  assert.equal(kpis.openReviewTasks, 2);

  // review-tasks/:id approve_variant vs approve_and_promote
  const rt1Res = makeMockRes();
  await handleAdminReviewTaskResolve(
    makeReq({ method: "PATCH", body: { action: "approve_variant", notes: "Variant ok" } }),
    rt1Res,
    makeCtx({ method: "PATCH", params: { id: "rt_1" } })
  );
  assert.equal(rt1Res.statusCode, 200);
  assert.equal((await db.collection("question_variants").doc("var_rt_1").get()).data().publicationStatus, "approved");
  assert.equal((await db.collection("question_variants").doc("var_rt_1").get()).data().promotedToMasterId, undefined);

  const rt2Res = makeMockRes();
  await handleAdminReviewTaskResolve(
    makeReq({ method: "PATCH", body: { action: "approve_and_promote", notes: "Promote it" } }),
    rt2Res,
    makeCtx({ method: "PATCH", params: { id: "rt_2" } })
  );
  assert.equal(rt2Res.statusCode, 200);
  const masterId = rt2Res.json().masterId;
  assert.ok(masterId);
  assert.equal((await db.collection("questions").doc(masterId).get()).exists, true);
  assert.equal((await db.collection("question_variants").doc("var_rt_2").get()).data().promotedToMasterId, masterId);

  // Idempotent promoteQuestionToBank does not overwrite master
  await db.collection("questions").doc(masterId).set({ customMasterMarker: "keep_me" }, { merge: true });
  const secondPromote = await promoteQuestionToBank(db, "var_rt_2", { actorUid: "admin_2" });
  assert.equal(secondPromote.alreadyPromoted, true);
  assert.equal(secondPromote.masterId, masterId);
  assert.equal((await db.collection("questions").doc(masterId).get()).data().customMasterMarker, "keep_me");

  // admin/questions/verify cap <= 10
  process.env.GROQ_API_KEY = "test-groq-key-mock";
  globalThis.fetch = async (_url, init) => {
    const items = JSON.parse(JSON.parse(init.body).messages[1].content.split("\n").pop()).questions;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: "qwen/qwen3.8-27b",
        choices: [{
          message: {
            content: JSON.stringify({
              results: items.map((it) => ({
                index: it.index,
                solvedAnswer: "A",
                isValid: true,
                ambiguityFlag: false,
                syllabusFit: true,
                difficultyEstimate: "medium",
                reason: "ok",
              })),
            }),
          },
        }],
      }),
    };
  };
  const manyQuestions = Array.from({ length: 15 }, (_, i) => ({
    id: `v_cap_${i}`,
    stem: `Verification cap question ${i} with balanced $x = ${i}$?`,
    questionType: "MCQ_SINGLE",
    options: ["1", "2", "3", "4"],
    answer: "A",
  }));
  const verifyRes = makeMockRes();
  await handleAdminQuestionsVerify(
    makeReq({ body: { questions: manyQuestions } }),
    verifyRes,
    makeCtx()
  );
  assert.equal(verifyRes.statusCode, 200);
  assert.equal(verifyRes.json().outcomes.length, 10);

  // admin/questions/import enforces rights.redistributionAllowed === true for questions + <= 400 writes per batch
  const importRes = makeMockRes();
  await handleAdminQuestionsImport(
    makeReq({
      body: {
        dryRun: false,
        target: "questions",
        records: [
          {
            stem: "Blocked rights question without redistributionAllowed.",
            options: ["A", "B", "C", "D"],
            answer: "A",
            rights: { redistributionAllowed: false },
          },
          {
            stem: "Allowed rights question with redistributionAllowed true.",
            options: ["A", "B", "C", "D"],
            answer: "B",
            rights: { redistributionAllowed: true },
          },
        ],
      },
    }),
    importRes,
    makeCtx()
  );
  assert.equal(importRes.statusCode, 200);
  assert.equal(importRes.json().rejectedRightsCount, 1);
  assert.equal(importRes.json().committedCount, 1);

  // > 400 records batchImportQuestions splits commits to <= 400 ops each and is idempotent
  const batchDb = createInMemoryDb();
  const largeRecords = Array.from({ length: 450 }, (_, i) => ({
    stem: `Batch import physics question number ${i} with $m=${i + 1}$ kg.`,
    options: ["1", "2", "3", "4"],
    answer: "A",
    rights: { redistributionAllowed: true },
  }));
  const r1 = await batchImportQuestions(batchDb, largeRecords, { target: "questions", dryRun: false });
  assert.equal(r1.committed, 450);
  assert.deepEqual(batchDb.batchCommitSizes, [400, 50]);
  assert.ok(batchDb.batchCommitSizes.every((s) => s <= 400));

  // Re-importing same records yields same deterministic doc count (idempotent)
  const r2 = await batchImportQuestions(batchDb, largeRecords, { target: "questions", dryRun: false });
  assert.equal(r2.committed, 450);
  const storedCount = (await batchDb.collection("questions").get()).size;
  assert.equal(storedCount, 450);

  // scripts/import-qbp.mjs CLI --dry-run enforces rights on --target=questions
  const tmpFile = path.join("/tmp", `qbp-test-${Date.now()}.jsonl`);
  fs.writeFileSync(
    tmpFile,
    [
      JSON.stringify({ question: "QBP CLI denied rights question?", option_a: "1", option_b: "2", option_c: "3", option_d: "4", correct_answer: "A", redistributionAllowed: false }),
      JSON.stringify({ question: "QBP CLI allowed rights question?", option_a: "1", option_b: "2", option_c: "3", option_d: "4", correct_answer: "B", redistributionAllowed: true }),
    ].join("\n"),
    "utf8"
  );
  try {
    const cliOut = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/import-qbp.mjs"), "--file", tmpFile, "--dry-run", "--target=questions"],
      { encoding: "utf8" }
    );
    assert.match(cliOut, /importable=1,\s*skipped=1,\s*rejectedRights=1/);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }

  // taxonomy kind || type || collection + DELETE
  const taxCreateRes = makeMockRes();
  await handleAdminTaxonomy(
    makeReq({ body: { type: "concepts", id: "c_test_1", name: "Gauss Law", examId: "jee_main" } }),
    taxCreateRes,
    makeCtx({ method: "POST" })
  );
  assert.equal(taxCreateRes.statusCode, 201);
  assert.equal((await db.collection("concepts").doc("c_test_1").get()).exists, true);

  const taxDelRes = makeMockRes();
  await handleAdminTaxonomy(
    makeReq({ method: "DELETE", body: { collection: "concepts", id: "c_test_1" } }),
    taxDelRes,
    makeCtx({ method: "DELETE" })
  );
  assert.equal(taxDelRes.statusCode, 200);
  assert.equal(taxDelRes.json().deleted, true);
  assert.equal((await db.collection("concepts").doc("c_test_1").get()).exists, false);
});

// ---------------------------------------------------------------------------
// 10. api/delete-account.js deletes users/{uid}/mastery, exam_sessions, exam_sessions_private
// ---------------------------------------------------------------------------
test("A10. delete-account.js cleans up users/{uid}/mastery, exam_sessions, and exam_sessions_private", async () => {
  const nowMs = Date.parse("2026-12-22T05:00:00Z");
  const nowSec = Math.floor(nowMs / 1000);

  const seed = {
    "users/u_del": { uid: "u_del" },
    "users/u_del/mastery/kinematics": { conceptId: "kinematics", pKnown: 0.8 },
    "users/u_del/attempts/pi_s1": { sessionId: "pi_s1" },
    "exam_sessions/pi_s1": { id: "pi_s1", uid: "u_del" },
    "exam_sessions_private/pi_s1": { sessionId: "pi_s1", uid: "u_del", answerKeyMap: { q1: { answer: "A" } } },
    "exam_sessions_private/pi_orphan": { sessionId: "pi_orphan", uid: "u_del" },
    "exam_sessions/pi_other": { id: "pi_other", uid: "u_keep" },
  };

  // Both recursiveDelete path and fallback deleteSubcollectionFallback path
  for (const disableRecursive of [false, true]) {
    const db = createInMemoryDb(seed);
    if (disableRecursive) {
      delete db.recursiveDelete;
    }
    const res = await deleteAccountWithDeps(
      {
        db,
        authAdmin: { revokeRefreshTokens: async () => {}, deleteUser: async () => {} },
        uid: "u_del",
        token: { auth_time: nowSec },
        nowMs,
      },
      { confirmText: "DELETE" }
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.done, true);
    assert.equal(db.store.has("users/u_del/mastery/kinematics"), false);
    assert.equal(db.store.has("users/u_del/attempts/pi_s1"), false);
    assert.equal(db.store.has("exam_sessions/pi_s1"), false);
    assert.equal(db.store.has("exam_sessions_private/pi_s1"), false);
    assert.equal(db.store.has("exam_sessions_private/pi_orphan"), false);
    assert.equal(db.store.has("exam_sessions/pi_other"), true, "Must not delete another user's session");
  }
});

// ---------------------------------------------------------------------------
// 11. firestore.rules structural security checks
// ---------------------------------------------------------------------------
test("A11. firestore.rules denies exam_sessions_private, enforces users/{uid} allowlists & blocklist, split get/list, isAdmin", () => {
  const rules = fs.readFileSync(path.join(REPO_ROOT, "firestore.rules"), "utf8");

  // Explicit deny on exam_sessions_private
  assert.match(rules, /match\s+\/exam_sessions_private\/\{sessionId\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;\s*\}/);

  // isAdmin checks role == "admin" and email.lower()
  assert.match(rules, /function\s+isAdmin\(\)\s*\{[\s\S]*?request\.auth\.token\.role\s*==\s*"admin"[\s\S]*?request\.auth\.token\.email\.lower\(\)\s+in/);

  // users/{uid} split allow get / allow list + create/update allowlists + protected blocklist
  assert.match(rules, /match\s+\/users\/\{uid\}\s*\{[\s\S]*?allow\s+get:\s*if\s+isOwner\(uid\)\s*\|\|\s*isAdmin\(\);/);
  assert.match(rules, /match\s+\/users\/\{uid\}\s*\{[\s\S]*?allow\s+list:\s*if\s+isAdmin\(\);/);
  assert.match(rules, /allow\s+create:\s*if\s+isOwner\(uid\)\s*&&\s*noProtectedUserFieldsOnCreate\(\)\s*&&\s*allowedUserWriteFieldsOnCreate\(\);/);
  assert.match(rules, /allow\s+update:\s*if\s+isOwner\(uid\)\s*&&\s*protectedUserFieldsUnchanged\(\)\s*&&\s*allowedUserWriteFieldsOnUpdate\(\);/);
  assert.match(rules, /request\.resource\.data\.keys\(\)\s*\.hasOnly\(\[/);
  assert.match(rules, /request\.resource\.data\.diff\(resource\.data\)\.affectedKeys\(\)\s*\.hasOnly\(\[/);

  for (const protectedField of ["stats", "topicAnalytics", "testHistory", "league", "tenantId", "role"]) {
    assert.ok(
      rules.includes(`'${protectedField}'`),
      `Protected field '${protectedField}' missing from firestore.rules blocklist`
    );
  }
});

// ---------------------------------------------------------------------------
// 12. Full router smoke (api/v1/index.js & api/v1/admin/index.js)
// ---------------------------------------------------------------------------
test("A12. api/v1/index.js & api/v1/admin/index.js enforce auth and route cleanly end-to-end", async () => {
  activeVerifyTokenFn = async () => ({ uid: "u_non_admin", email: "user@example.com", email_verified: true });
  const adminForbidden = makeMockRes();
  await adminApiHandler(
    makeReq({ method: "GET", headers: { authorization: "Bearer user-tok" }, query: { __piPath: "questions" } }),
    adminForbidden
  );
  assert.equal(adminForbidden.statusCode, 403);

  const piRes = makeMockRes();
  await apiV1Handler(
    makeReq({
      method: "POST",
      headers: { authorization: "Bearer user-tok" },
      query: { __piPath: "requests/interpret" },
      body: { examId: "jee_main", count: 10 },
    }),
    piRes
  );
  assert.equal(piRes.statusCode, 200);
  assert.equal(piRes.json().source, "deterministic");
  assert.equal(piRes.json().spec.examId, "jee_main");
});

// ---------------------------------------------------------------------------
// 13. Gate 2 repair regressions
// ---------------------------------------------------------------------------
test("A13. Gate 2 regressions: BYOK body bypass blocked, adaptive NBQ mastery, bulk promote, import ID, currentSpec, docId & bool string", async () => {
  // a) { isByok: true } in body WITHOUT x-user-groq-key header MUST NOT skip shared quota
  process.env.GROQ_API_KEY = "test-groq-key-mock";
  process.env.PI_QUOTA_MAX = "1";
  activeVerifyTokenFn = async () => ({ uid: "u_quota_spoof", email: "spoof@example.com", email_verified: true });
  activeMockDb = createInMemoryDb({
    questions: {
      q_bank_q1: {
        id: "q_bank_q1",
        stem: "Verified bank question for quota test.",
        questionType: "MCQ_SINGLE",
        options: ["A", "B", "C", "D"],
        answer: "A",
        examIds: ["jee_main"],
        subjectId: "physics",
        chapterId: "kinematics",
        publicationStatus: "approved",
      },
    },
  });

  try {
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      const schemaProps = body?.response_format?.json_schema?.schema?.properties || {};
      if ("questions" in schemaProps) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            model: body.model,
            choices: [{
              message: {
                content: JSON.stringify({
                  questions: [{
                    stem: "Quota check generated question with velocity $12\\,\\text{m/s}$?",
                    questionType: "MCQ_SINGLE",
                    options: ["1", "2", "3", "4"],
                    answer: "A",
                    numericTolerance: 0.05,
                    solution: "Sol",
                    hint: "Hint",
                    difficulty: "medium",
                    conceptIds: ["kinematics"],
                    estimatedTimeSec: 120,
                  }],
                }),
              },
            }],
          }),
        };
      }
      const items = JSON.parse(body.messages[1].content.split("\n").pop()).questions;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: body.model,
          choices: [{
            message: {
              content: JSON.stringify({
                results: items.map((it) => ({
                  index: it.index,
                  solvedAnswer: "A",
                  isValid: true,
                  ambiguityFlag: false,
                  syllabusFit: true,
                  difficultyEstimate: "medium",
                  reason: "ok",
                })),
              }),
            },
          }],
        }),
      };
    };

    // Call 1: handleGenerateTest with spoofed body.isByok = true and NO x-user-groq-key header consumes shared quota (1/1)
    const testRes1 = makeMockRes();
    await handleGenerateTest(
      makeReq({ body: { examId: "jee_main", count: 2, bankRatio: 0.5, isByok: true } }),
      testRes1,
      makeCtx()
    );
    assert.equal(testRes1.statusCode, 200);
    assert.equal(testRes1.json().composition.aiCount, 1);
    const quotaAfterFirst = await checkPiQuota(activeMockDb, "u_quota_spoof", { max: 1 });
    assert.equal(quotaAfterFirst.used, 1, "Spoofed body.isByok must still consume shared quota");

    // Call 2: handleGenerateQuestions with spoofed body.isByok = true and NO x-user-groq-key header hits 429
    const qGenRes2 = makeMockRes();
    await handleGenerateQuestions(
      makeReq({ body: { examId: "jee_main", count: 1, isByok: true } }),
      qGenRes2,
      makeCtx()
    );
    assert.equal(qGenRes2.statusCode, 429);
    assert.equal(qGenRes2.json().code, "PI_QUOTA_EXCEEDED");

    // Call 3: handleGenerateTest when quota exceeded with spoofed body.isByok = true falls back to bank_only
    const testRes3 = makeMockRes();
    await handleGenerateTest(
      makeReq({ body: { examId: "jee_main", count: 2, bankRatio: 0.5, isByok: true } }),
      testRes3,
      makeCtx()
    );
    assert.equal(testRes3.statusCode, 200);
    assert.equal(testRes3.json().fallbackMode, "bank_only");
    assert.equal(testRes3.json().composition.aiCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // b) handleGenerateTest uses NBQ/BKT ranking (users/{uid}/mastery) in adaptive mode
  activeVerifyTokenFn = async () => ({ uid: "u_adaptive", email: "adapt@example.com", email_verified: true });
  activeMockDb = createInMemoryDb({
    questions: {
      q_mastered: {
        id: "q_mastered",
        stem: "Mastered electrostatics problem.",
        questionType: "MCQ_SINGLE",
        options: ["A", "B", "C", "D"],
        answer: "A",
        examIds: ["jee_main"],
        subjectId: "physics",
        chapterId: "electrostatics",
        conceptIds: ["c_mastered"],
        difficulty: "medium",
        publicationStatus: "approved",
      },
      q_weak: {
        id: "q_weak",
        stem: "Weak rotational dynamics problem.",
        questionType: "MCQ_SINGLE",
        options: ["A", "B", "C", "D"],
        answer: "B",
        examIds: ["jee_main"],
        subjectId: "physics",
        chapterId: "rotational_motion",
        conceptIds: ["c_weak"],
        difficulty: "medium",
        publicationStatus: "approved",
      },
    },
    "users/u_adaptive/mastery/c_mastered": { conceptId: "c_mastered", pKnown: 0.98, attempts: 12, correct: 12 },
    "users/u_adaptive/mastery/c_weak": { conceptId: "c_weak", pKnown: 0.08, attempts: 8, correct: 1, wrong: 7 },
  });

  const adaptRes = makeMockRes();
  await handleGenerateTest(
    makeReq({
      body: {
        examId: "jee_main",
        learningMode: "adaptive",
        count: 1,
        bankOnly: true,
      },
    }),
    adaptRes,
    makeCtx()
  );
  assert.equal(adaptRes.statusCode, 200);
  assert.equal(adaptRes.json().questions.length, 1);
  assert.equal(adaptRes.json().questions[0].id, "q_weak", "Adaptive mode must prioritize weak concept from users/{uid}/mastery");

  // c) handleAdminQuestionsBulk with action: "promote" (no collection passed) promotes variants cleanly without skeleton docs
  activeVerifyTokenFn = async () => ({ uid: "admin_1", email: "admin@paperai.in", email_verified: true, role: "admin" });
  activeMockDb = createInMemoryDb({
    question_variants: {
      var_bulk_1: {
        id: "var_bulk_1",
        stem: "Bulk promote variant 1 stem.",
        questionType: "MCQ_SINGLE",
        options: ["1", "2", "3", "4"],
        answer: "A",
        examIds: ["jee_main"],
        subjectId: "physics",
        chapterId: "kinematics",
        publicationStatus: "pending_review",
        rights: { redistributionAllowed: true },
      },
    },
  });

  const bulkPromRes = makeMockRes();
  await handleAdminQuestionsBulk(
    makeReq({ body: { action: "promote", ids: ["var_bulk_1"] } }),
    bulkPromRes,
    makeCtx()
  );
  assert.equal(bulkPromRes.statusCode, 200);
  const bulkPromBody = bulkPromRes.json();
  assert.equal(bulkPromBody.committed, 1);
  assert.equal(bulkPromBody.promotedIds.length, 1);
  const promotedMasterId = bulkPromBody.promotedIds[0];
  assert.notEqual(promotedMasterId, "var_bulk_1");
  assert.equal((await activeMockDb.collection("questions").doc("var_bulk_1").get()).exists, false, "Must NOT create skeleton doc at questions/{variantId}");
  const promotedMaster = (await activeMockDb.collection("questions").doc(promotedMasterId).get()).data();
  assert.equal(promotedMaster.stem, "Bulk promote variant 1 stem.");
  const updatedVar = (await activeMockDb.collection("question_variants").doc("var_bulk_1").get()).data();
  assert.equal(updatedVar.promotedToMasterId, promotedMasterId);

  // d) handleAdminQuestionsImport preserves explicit id / question_id idempotently
  const impRes1 = makeMockRes();
  await handleAdminQuestionsImport(
    makeReq({
      body: {
        dryRun: false,
        target: "questions",
        records: [
          {
            id: "custom_id_alpha",
            stem: "Explicit ID question one.",
            options: ["A", "B", "C", "D"],
            answer: "A",
            rights: { redistributionAllowed: true },
          },
          {
            question_id: "qbp_explicit_beta",
            question: "Explicit question_id QBP question two.",
            option_a: "1",
            option_b: "2",
            option_c: "3",
            option_d: "4",
            correctAnswer: "B",
            redistributionAllowed: true,
          },
        ],
      },
    }),
    impRes1,
    makeCtx()
  );
  assert.equal(impRes1.statusCode, 200);
  assert.equal(impRes1.json().committedCount, 2);
  assert.equal((await activeMockDb.collection("questions").doc("custom_id_alpha").get()).exists, true);
  assert.equal((await activeMockDb.collection("questions").doc("qbp_explicit_beta").get()).exists, true);

  // Re-import same explicit IDs with updated stem -> idempotent overwrite of those exact IDs, no duplicate docs
  const impRes2 = makeMockRes();
  await handleAdminQuestionsImport(
    makeReq({
      body: {
        dryRun: false,
        target: "questions",
        records: [
          {
            id: "custom_id_alpha",
            stem: "Explicit ID question one updated.",
            options: ["A", "B", "C", "D"],
            answer: "A",
            rights: { redistributionAllowed: true },
          },
        ],
      },
    }),
    impRes2,
    makeCtx()
  );
  assert.equal(impRes2.statusCode, 200);
  assert.equal((await activeMockDb.collection("questions").doc("custom_id_alpha").get()).data().stem, "Explicit ID question one updated.");
  assert.equal((await activeMockDb.collection("questions").get()).size, 3); // promotedMasterId + custom_id_alpha + qbp_explicit_beta

  // e) handleInterpretRequest honors body.currentSpec (deterministic and NL mode)
  activeVerifyTokenFn = async () => ({ uid: "u_interp", email: "interp@example.com", email_verified: true });
  const interpDetRes = makeMockRes();
  await handleInterpretRequest(
    makeReq({
      body: {
        currentSpec: {
          examId: "neet_ug",
          subjectId: "biology",
          count: 15,
          difficulty: "hard",
        },
      },
    }),
    interpDetRes,
    makeCtx()
  );
  assert.equal(interpDetRes.statusCode, 200);
  assert.equal(interpDetRes.json().source, "deterministic");
  assert.equal(interpDetRes.json().spec.examId, "neet_ug");
  assert.equal(interpDetRes.json().spec.subjectId, "biology");
  assert.equal(interpDetRes.json().spec.count, 15);
  assert.equal(interpDetRes.json().spec.difficulty, "hard");

  try {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: "openai/gpt-oss-20b",
        choices: [{
          message: {
            content: JSON.stringify({
              examId: "jee_main",
              subjectIds: ["physics"],
              chapterIds: ["kinematics"],
              questionTypes: ["MCQ_SINGLE"],
              difficulty: "easy",
              count: 5,
              mode: "hybrid",
              needsClarification: false,
              clarificationPrompt: "",
              recommendation: "",
            }),
          },
        }],
      }),
    });
    const interpNlRes = makeMockRes();
    await handleInterpretRequest(
      makeReq({
        body: {
          prompt: "Give me kinematics practice questions",
          currentSpec: { examId: "mht_cet", count: 25, difficulty: "hard" },
        },
      }),
      interpNlRes,
      makeCtx()
    );
    assert.equal(interpNlRes.statusCode, 200);
    assert.equal(interpNlRes.json().source, "llm_fast");
    assert.equal(interpNlRes.json().spec.examId, "mht_cet", "body.currentSpec.examId must override inferred examId");
    assert.equal(interpNlRes.json().spec.count, 25, "body.currentSpec.count must override inferred count");
    assert.equal(interpNlRes.json().spec.difficulty, "hard", "body.currentSpec.difficulty must override inferred difficulty");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // f) isValidFirestoreDocId(".") / ("__proto__") === false, and fromQbpRecord redistributionAllowed: "false" === false
  assert.equal(isValidFirestoreDocId("."), false);
  assert.equal(isValidFirestoreDocId(".."), false);
  assert.equal(isValidFirestoreDocId("__proto__"), false);
  assert.equal(isValidFirestoreDocId("constructor"), false);
  assert.equal(isValidFirestoreDocId("valid_doc_1"), true);

  const qbpStrFalse1 = fromQbpRecord({
    question: "String false redistribution test 1",
    options: ["A", "B", "C", "D"],
    correctAnswer: "A",
    redistributionAllowed: "false",
  });
  assert.equal(qbpStrFalse1.rights.redistributionAllowed, false);

  const qbpStrFalse2 = fromQbpRecord({
    question: "String false redistribution test 2",
    options: ["A", "B", "C", "D"],
    correctAnswer: "A",
    rights: { redistributionAllowed: "false" },
  });
  assert.equal(qbpStrFalse2.rights.redistributionAllowed, false);
});

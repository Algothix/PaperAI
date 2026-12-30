/**
 * Offline unit & contract tests for Admin Question Bank CRUD & JSON Import.
 * Zero live Firebase/AI calls.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  normalizeBankQuestionInput,
  listBankQuestionsAdmin,
  getBankQuestionAdmin,
  createBankQuestionAdmin,
  updateBankQuestionAdmin,
  deleteBankQuestionsAdmin,
  bulkVerifyBankQuestionsAdmin,
  importBankQuestionsAdmin,
  buildChapterKeyLocal,
} from "../api/_lib/admin-bank-ops.js";
import {
  parseImportedQuestionsJson,
  validateImportPreview,
  buildSampleBankJson,
} from "../js/admin/admin-bank-ui.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function createFakeDb() {
  const store = new Map();
  const getMap = (col) => {
    if (!store.has(col)) store.set(col, new Map());
    return store.get(col);
  };
  const makeRef = (col, id) => ({
    id,
    col,
    async get() {
      const data = getMap(col).get(id);
      return { exists: data !== undefined, id, data: () => (data ? { ...data } : undefined) };
    },
    async set(data, opts = {}) {
      const prev = getMap(col).get(id);
      getMap(col).set(id, opts.merge && prev ? { ...prev, ...data } : { ...data });
    },
    async delete() {
      getMap(col).delete(id);
    },
  });
  return {
    store,
    collection(col) {
      return {
        doc(id) { return makeRef(col, id); },
        limit() { return this; },
        async get() {
          const docs = [];
          for (const [id, data] of getMap(col).entries()) {
            docs.push({ id, data: () => ({ ...data }) });
          }
          return { docs, size: docs.length, empty: docs.length === 0 };
        },
      };
    },
    async getAll(...refs) {
      return Promise.all(refs.map((r) => r.get()));
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) { ops.push(() => ref.set(data, opts)); },
        delete(ref) { ops.push(() => ref.delete()); },
        async commit() { for (const fn of ops) await fn(); },
      };
    },
  };
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [pass] ${name}`);
  } catch (err) {
    console.error(`  [fail] ${name}:`, err?.message || err);
    process.exitCode = 1;
  }
}

console.log("Running Admin Question Bank CRUD & Import tests...");

await test("normalizeBankQuestionInput supports MCQ, object options, NUMERICAL, and rejects bad rows", () => {
  const mcq = normalizeBankQuestionInput({
    exam: "JEE",
    class: "12",
    subject: "Physics",
    topic: "Electrostatics",
    question: "What is the SI unit of electric flux?",
    options: { A: "N·m²/C", B: "N/C", C: "V/m", D: "J/C" },
    answer: "A",
    explanation: "Flux = E·A",
  });
  assert.equal(mcq.ok, true);
  assert.equal(mcq.doc.chapterKey, buildChapterKeyLocal("jee_main", "12", "Physics", "Electrostatics"));
  assert.equal(mcq.doc.options.length, 4);
  assert.equal(mcq.doc.correctAnswer, "A");

  const num = normalizeBankQuestionInput({
    exam: "jee",
    class: "11",
    subject: "Maths",
    topic: "Algebra",
    type: "NUMERICAL",
    question: "Compute the value of 3 factorial plus 4.",
    correctAnswer: 10,
  });
  assert.equal(num.ok, true);
  assert.deepEqual(num.doc.options, []);
  assert.equal(num.doc.correctAnswer, "10");

  const bad = normalizeBankQuestionInput({ exam: "upsc", subject: "", question: "hi", options: ["A"] });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length >= 3);
});

await test("CRUD: create, duplicate 409, overwrite preserving stats, get, list, update, verify toggle, delete", async () => {
  const db = createFakeDb();
  const baseQ = {
    exam: "jee",
    class: "12",
    subject: "Physics",
    topic: "Optics",
    difficulty: "Moderate",
    type: "MCQ_SINGLE",
    question: "What is the refractive index of a medium if light speed halves?",
    options: ["1", "1.5", "2", "2.5"],
    correctAnswer: "C",
    explanation: "n = c / v = 2.",
  };

  const c1 = await createBankQuestionAdmin(db, baseQ, { nowMs: 1000, adminEmail: "admin@test" });
  assert.equal(c1.statusCode, 200);
  const id = c1.body.id;

  // Duplicate rejected without overwrite
  const dup = await createBankQuestionAdmin(db, baseQ, { nowMs: 2000 });
  assert.equal(dup.statusCode, 409);

  // Overwrite preserves createdAt & stats
  await db.collection("questionBank").doc(id).set({ stats: { served: 9, attempted: 5, correct: 4, avgTimeSec: 30 } }, { merge: true });
  const ov = await createBankQuestionAdmin(db, { ...baseQ, difficulty: "Hard", overwrite: true }, { nowMs: 3000 });
  assert.equal(ov.statusCode, 200);
  assert.equal(ov.body.overwritten, true);
  assert.equal(ov.body.item.createdAt, 1000);
  assert.equal(ov.body.item.stats.served, 9);

  const got = await getBankQuestionAdmin(db, id);
  assert.equal(got.statusCode, 200);
  assert.equal(got.body.item.difficulty, "Hard");

  const updated = await updateBankQuestionAdmin(db, id, { topic: "Ray Optics" }, { nowMs: 4000 });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.body.item.chapterKey, "jee_main:12:physics:ray_optics");

  const toggled = await updateBankQuestionAdmin(db, id, { verifiedOnly: true, verified: false }, { nowMs: 5000 });
  assert.equal(toggled.body.item.verified, false);

  const listed = await listBankQuestionsAdmin(db, { status: "pending", search: "refractive" });
  assert.equal(listed.items.length, 1);

  const bv = await bulkVerifyBankQuestionsAdmin(db, [id], true, { nowMs: 6000 });
  assert.equal(bv.body.updatedCount, 1);

  const del = await deleteBankQuestionsAdmin(db, [id]);
  assert.equal(del.body.deletedCount, 1);
  assert.equal(db.store.get("questionBank").size, 0);
});

await test("importBankQuestionsAdmin deduplicates, skips or overwrites existing, and reports invalid rows", async () => {
  const db = createFakeDb();
  const qA = {
    exam: "neet",
    class: "Class 12th",
    subject: "Botany",
    topic: "Genetics",
    type: "MCQ_SINGLE",
    question: "Which enzyme synthesizes RNA from a DNA template during transcription?",
    options: ["DNA helicase", "RNA polymerase", "Ligase", "Primase"],
    correctAnswer: "B",
    explanation: "RNA polymerase catalyzes transcription.",
  };
  const qB = {
    exam: "neet",
    class: "Class 11th",
    subject: "Zoology",
    topic: "Cell Biology",
    type: "MCQ_SINGLE",
    question: "Which organelle is commonly referred to as the powerhouse of the cell?",
    options: ["Ribosome", "Golgi apparatus", "Mitochondria", "Lysosome"],
    correctAnswer: "C",
  };

  const r1 = await importBankQuestionsAdmin(db, [qA, qA, qB, { question: "bad" }], { nowMs: 1000 });
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.body.inserted, 2);
  assert.equal(r1.body.duplicateInBatch, 1);
  assert.equal(r1.body.invalidCount, 1);

  // Re-import without overwrite -> skips 2
  const r2 = await importBankQuestionsAdmin(db, [qA, qB], { overwriteDuplicates: false, nowMs: 2000 });
  assert.equal(r2.body.skippedExisting, 2);
  assert.equal(r2.body.inserted, 0);

  // Re-import with overwrite -> updates 2
  const r3 = await importBankQuestionsAdmin(db, [qA, qB], { overwriteDuplicates: true, nowMs: 3000 });
  assert.equal(r3.body.updated, 2);
});

await test("UI helpers parse JSON template and validate preview cleanly", () => {
  const sample = buildSampleBankJson();
  const parsed = parseImportedQuestionsJson(sample);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.questions.length, 2);

  const preview = validateImportPreview([...parsed.questions, { exam: "bad", question: "x" }]);
  assert.equal(preview.valid.length, 2);
  assert.equal(preview.invalid.length, 1);

  assert.equal(parseImportedQuestionsJson("{broken").ok, false);
  assert.equal(parseImportedQuestionsJson('{"foo":1}').ok, false);
});

await test("contracts: admin-bank route wired, server-gated, recent auth on delete, zero backdrop-blur", () => {
  const handlerSrc = fs.readFileSync(path.join(ROOT, "api/_handlers/admin-bank.js"), "utf8");
  assert.ok(handlerSrc.includes("checkRevoked: true"));
  assert.ok(handlerSrc.includes("isAdminIdentity(auth)"));
  assert.ok(handlerSrc.includes('hasRecentAuthTime(token, 1800)'));
  assert.ok(handlerSrc.includes("recordAdminAudit"));

  const routeSrc = fs.readFileSync(path.join(ROOT, "api/[route].js"), "utf8");
  assert.ok(routeSrc.includes('"admin-bank"'));

  const cssSrc = fs.readFileSync(path.join(ROOT, "css/admin-v2.css"), "utf8");
  assert.ok(!/backdrop-filter\s*:/.test(cssSrc));

  const swSrc = fs.readFileSync(path.join(ROOT, "sw.js"), "utf8");
  assert.ok(/CACHE_NAME\s*=\s*"paper-ai-cache-v22"/.test(swSrc));
});

await test("JEE Main vs JEE Advanced separation in admin-bank-ops (isolation, MCQ_MULTIPLE guard, cross-bank 409)", async () => {
  const db = createFakeDb();
  // Reject MCQ_MULTIPLE in jee_main
  const badMain = await createBankQuestionAdmin(db, {
    exam: "jee_main",
    class: "12",
    subject: "Physics",
    topic: "Optics",
    type: "MCQ_MULTIPLE",
    question: "Which statements are true about diffraction gratings?",
    options: ["A", "B", "C", "D"],
    correctAnswer: "A,C",
  });
  assert.equal(badMain.statusCode, 400);

  // Create Advanced MCQ_MULTIPLE
  const adv = await createBankQuestionAdmin(db, {
    exam: "jee_advanced",
    class: "12",
    subject: "Physics",
    topic: "Optics",
    type: "MCQ_MULTIPLE",
    question: "Which statements are true about diffraction gratings?",
    options: ["A", "B", "C", "D"],
    correctAnswer: "A,C",
  });
  assert.equal(adv.statusCode, 200);
  assert.equal(adv.body.item.bankKey, "jee_advanced");
  assert.equal(adv.body.item.paper, "advanced");
  assert.equal(adv.body.item.chapterKey, "jee_advanced:12:physics:optics");

  // Cross-bank conflict blocked
  const conflict = await createBankQuestionAdmin(db, {
    exam: "jee_main",
    class: "12",
    subject: "Physics",
    topic: "Optics",
    type: "MCQ_SINGLE",
    question: "Which statements are true about diffraction gratings?",
    options: ["A", "B", "C", "D"],
    correctAnswer: "A",
    overwrite: true,
  });
  assert.equal(conflict.statusCode, 409);

  // List filter separates jee_main vs jee_advanced
  const advList = await listBankQuestionsAdmin(db, { exam: "jee_advanced" });
  const mainList = await listBankQuestionsAdmin(db, { exam: "jee_main" });
  assert.equal(advList.items.length, 1);
  assert.equal(mainList.items.length, 0);
});

console.log(`\nAdmin Bank tests complete: ${passed} passed.`);

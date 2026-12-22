import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import { runTeacherTestPublish } from "../../api/teacher/_handlers/teacher-test-publish.js";
import { runTeacherBankSubmit } from "../../api/teacher/_handlers/teacher-bank-submit.js";
import { promoteSubmissionToBank } from "../../api/teacher/_lib/teacher-bank.js";
import { hashQuestion } from "../../api/_lib/bank.js";
import { TEACHER_COLLECTIONS } from "../../api/teacher/_lib/teacher-config.js";

function createPhase7MockDb(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, structuredClone(v));
  }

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
      async delete() {
        store.delete(docPath);
      },
      collection(sub) {
        return makeColRef(`${docPath}/${sub}`);
      },
    };
  }

  function makeColRef(prefix) {
    const filters = [];
    let lim = Infinity;
    const colObj = {
      doc(id) {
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
        const prefixSlash = `${prefix}/`;
        const docs = [];
        for (const [k, v] of store.entries()) {
          if (!k.startsWith(prefixSlash)) continue;
          const rest = k.slice(prefixSlash.length);
          if (rest.includes("/")) continue;
          let matched = true;
          for (const f of filters) {
            const actual = f.field.split(".").reduce((acc, p) => (acc ? acc[p] : undefined), v);
            if (f.op === "==" && actual !== f.val) matched = false;
          }
          if (matched) {
            docs.push({ id: rest, exists: true, data: () => structuredClone(v) });
          }
        }
        return { docs: docs.slice(0, lim) };
      },
    };
    return colObj;
  }

  return {
    _store: store,
    collection(name) {
      return makeColRef(name);
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) {
          ops.push(() => ref.set(data, opts));
        },
        delete(ref) {
          ops.push(() => ref.delete());
        },
        async commit() {
          for (const fn of ops) await fn();
        },
      };
    },
  };
}

test("Publishing with saveToBank requires consent, runs blind-solve verification, and never inserts directly into questionBank", async () => {
  const now = 1_800_000_000_000;
  const testId = "test_bank_pub_1";

  const db = createPhase7MockDb({
    [`${TEACHER_COLLECTIONS.TEACHERS}/teacher_b`]: { name: "Prof. Meera", status: "approved" },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}`]: {
      ownerUid: "teacher_b",
      title: "Electrostatics Mix",
      exam: "jee",
      classLevel: "12",
      status: "draft",
      counts: { started: 0, submitted: 0 },
    },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/questions/q_valid`]: {
      id: "q_valid",
      order: 0,
      subject: "Physics",
      topic: "Electrostatics",
      type: "MCQ_SINGLE",
      difficulty: "Moderate",
      question: "What is the SI unit of electric charge?",
      options: ["Coulomb", "Volt", "Ampere", "Ohm"],
      correctAnswer: "A",
      explanation: "Electric charge is measured in coulombs.",
      origin: "manual",
    },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/questions/q_badkey`]: {
      id: "q_badkey",
      order: 1,
      subject: "Physics",
      topic: "Electrostatics",
      type: "MCQ_SINGLE",
      difficulty: "Easy",
      question: "SI unit of electric potential difference is?",
      options: ["Volt", "Watt", "Tesla", "Weber"],
      correctAnswer: "B", // Wrong claimed answer; blind solve returns A
      explanation: "Incorrect claimed option.",
      origin: "manual",
    },
  });

  // 1. Ticking saveToBank without bankConsent is blocked
  const noConsent = await runTeacherTestPublish({
    db,
    uid: "teacher_b",
    nowMs: now,
    body: {
      testId,
      title: "Electrostatics Mix",
      durationMin: 30,
      saveToBank: true,
      bankConsent: false,
      window: { opensAt: now + 60_000, closesAt: now + 3600_000 },
    },
  });
  assert.equal(noConsent.status, 400);

  // 2. With bankConsent, publish succeeds & routes through blind-solve verification
  const mockVerify = async () => ({
    results: [
      { index: 0, solvedAnswer: "A", verdict: "accept", reason: "" },
      { index: 1, solvedAnswer: "A", verdict: "reject", reason: "Correct option is A (Volt)." },
    ],
  });

  const pubRes = await runTeacherTestPublish({
    db,
    uid: "teacher_b",
    nowMs: now,
    verifyFn: mockVerify,
    body: {
      testId,
      title: "Electrostatics Mix",
      durationMin: 30,
      saveToBank: true,
      bankConsent: true,
      window: { opensAt: now + 60_000, closesAt: now + 3600_000 },
    },
  });
  assert.equal(pubRes.status, 200);
  assert.equal(pubRes.body.bankSummary.queuedForReview, 1);
  assert.equal(pubRes.body.bankSummary.rejectedVerification, 1);

  // CRITICAL: Nothing entered questionBank automatically!
  const bankDocs = [...db._store.keys()].filter((k) => k.startsWith("questionBank/"));
  assert.equal(bankDocs.length, 0);

  const subRes = await runTeacherBankSubmit({ db, uid: "teacher_b", method: "GET", query: { testId } });
  assert.equal(subRes.status, 200);
  assert.equal(subRes.body.counts.pendingReview, 1);
  assert.equal(subRes.body.counts.rejectedVerification, 1);
});

test("Bank helper promotes verified submissions with hash deduplication, sets source:'teacher' without leaking teacher name, and supports withdraw/removal", async () => {
  const now = 1_800_000_000_000;
  const testId = "test_bank_mod_2";

  const db = createPhase7MockDb({
    [`${TEACHER_COLLECTIONS.TEACHERS}/teacher_c`]: { name: "Secret Teacher Name", status: "approved" },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}`]: {
      ownerUid: "teacher_c",
      title: "Organic Chem Drill",
      exam: "neet",
      classLevel: "12",
      status: "live",
    },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/questions/q1`]: {
      id: "q1",
      order: 0,
      subject: "Chemistry",
      topic: "Aldehydes",
      type: "MCQ_SINGLE",
      difficulty: "Moderate",
      question: "Which reagent distinguishes aldehydes from ketones using a silver mirror?",
      options: ["Tollens reagent", "Grignard reagent", "Lucas reagent", "Hinsberg reagent"],
      correctAnswer: "A",
      explanation: "Ammoniacal silver nitrate reduces aldehydes cleanly.",
      origin: "manual",
    },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/questions/q2`]: {
      id: "q2",
      order: 1,
      subject: "Chemistry",
      topic: "Alcohols",
      type: "MCQ_SINGLE",
      difficulty: "Easy",
      question: "Lucas reagent reacts fastest with which class of alcohol?",
      options: ["Tertiary alcohol", "Primary alcohol", "Methanol", "Phenol"],
      correctAnswer: "B", // Initially unverified
      explanation: "Mistake to fix on re-verify.",
      origin: "manual",
    },
  });

  // Teacher submits both items; q1 passes blind solve, q2 fails blind solve
  await runTeacherBankSubmit({
    db,
    uid: "teacher_c",
    method: "POST",
    nowMs: now,
    verifyFn: async () => ({
      results: [
        { index: 0, solvedAnswer: "A", verdict: "accept" },
        { index: 1, solvedAnswer: "A", verdict: "reject", reason: "Tertiary reacts fastest." },
      ],
    }),
    body: { testId, action: "submit", bankConsent: true },
  });

  const subRes = await runTeacherBankSubmit({ db, uid: "teacher_c", method: "GET", query: { testId } });
  assert.equal(subRes.status, 200);
  const subGood = subRes.body.submissions.find((s) => s.status === "pending_review");
  const subBad = subRes.body.submissions.find((s) => s.status === "rejected_verification");
  assert.ok(subGood);
  assert.ok(subBad);

  const subGoodDoc = (await db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).doc(subGood.subId).get()).data();
  const editedText = "Which test produces a silver mirror specifically with aldehydes (Tollens test)?";
  const promoted = await promoteSubmissionToBank({
    db,
    subId: subGood.subId,
    submissionDoc: subGoodDoc,
    edits: { question: editedText, difficulty: "Easy" },
    reviewerEmail: "blind_verifier",
    reviewNote: "Verified clarity",
    nowMs: now + 1000,
  });
  assert.equal(promoted.ok, true);
  const expectedHash = hashQuestion(editedText);
  assert.equal(promoted.bankQuestionId, expectedHash);

  const qbDoc = (await db.collection("questionBank").doc(expectedHash).get()).data();
  assert.equal(qbDoc.source, "teacher");
  assert.equal(qbDoc.verified, true);
  assert.equal(qbDoc.subject, "Chemistry");
  assert.equal(qbDoc.topic, "Aldehydes");
  assert.equal(qbDoc.difficulty, "Easy");
  assert.equal(qbDoc.teacherName, undefined, "Teacher identity must stay hidden from student bank");
  assert.equal(qbDoc.ownerUid, undefined, "Teacher UID must not appear in questionBank");

  // Deduplication check: promoting another submission with same text does not overwrite existing bank item
  const dupDoc = {
    subId: "bsub_abcdef1234567890",
    ownerUid: "teacher_other",
    testId: "test_other",
    questionHash: expectedHash,
    status: "pending_review",
    verificationStatus: "verified",
    snapshot: {
      exam: "neet",
      classLevel: "12",
      subject: "Chemistry",
      topic: "Aldehydes",
      type: "MCQ_SINGLE",
      difficulty: "Hard",
      question: editedText,
      options: ["A", "B", "C", "D"],
      correctAnswer: "A",
    },
  };
  await db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).doc(dupDoc.subId).set(dupDoc);
  const dupPromo = await promoteSubmissionToBank({ db, subId: dupDoc.subId, submissionDoc: dupDoc, nowMs: now + 2000 });
  assert.equal(dupPromo.ok, true);
  assert.equal(dupPromo.duplicate, true);
  const qbAfterDup = (await db.collection("questionBank").doc(expectedHash).get()).data();
  assert.equal(qbAfterDup.difficulty, "Easy", "Existing deduplicated bank doc should not be overwritten");

  // Teacher CANNOT withdraw an already approved question; must use request_removal
  const withdrawApproved = await runTeacherBankSubmit({
    db,
    uid: "teacher_c",
    method: "POST",
    body: { action: "withdraw", subId: subGood.subId },
  });
  assert.equal(withdrawApproved.status, 409);

  // Teacher can withdraw unapproved subBad cleanly
  const withdrawUnapproved = await runTeacherBankSubmit({
    db,
    uid: "teacher_c",
    method: "POST",
    body: { action: "withdraw", subId: subBad.subId },
  });
  assert.equal(withdrawUnapproved.status, 200);
  assert.equal(withdrawUnapproved.body.status, "withdrawn");

  const reqRem = await runTeacherBankSubmit({
    db,
    uid: "teacher_c",
    method: "POST",
    body: { action: "request_removal", subId: subGood.subId, reason: "Replacing with updated version <b>clean</b>" },
  });
  assert.equal(reqRem.status, 200);
});

test("Phase 7 UI hygiene: zero syntax errors, strict CSP, zero inline scripts, sorted icon_names", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const jsFiles = [
    "api/teacher/_lib/teacher-bank.js",
    "api/teacher/_handlers/teacher-bank-submit.js",
    "api/teacher/_handlers/teacher-test-publish.js",
    "api/teacher/[route].js",
    "teacher/js/teacher-test.js",
    "teacher/js/teacher-create.js",
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ["--check", path.join(root, rel)], { stdio: "pipe" });
  }

  for (const page of ["teacher/test.html"]) {
    const html = fs.readFileSync(path.join(root, page), "utf8");
    assert.ok(html.includes('http-equiv="Content-Security-Policy"'));
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false);
    const iconMatch = html.match(/icon_names=([^&"']+)/);
    assert.ok(iconMatch);
    const icons = iconMatch[1].split(",");
    const sorted = [...icons].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(icons, sorted, `Material Symbols icon_names in ${page} must stay sorted`);
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import { runTeacherPurgeExpired } from "../../api/teacher/_handlers/teacher-purge-expired.js";
import { runTeacherExportData } from "../../api/teacher/_handlers/teacher-export-data.js";
import { deleteTeacherAccountDataWithDeps } from "../../api/teacher/_handlers/teacher-delete-account-data.js";
import { runTeacherApply } from "../../api/teacher/_handlers/teacher-apply.js";
import { ensureAutoVerifiedTeacher } from "../../api/teacher/_lib/teacher-auth.js";
import { runTeacherDraftSave } from "../../api/teacher/_handlers/teacher-draft-save.js";
import { runTeacherTestPublish } from "../../api/teacher/_handlers/teacher-test-publish.js";
import { runTestJoin } from "../../api/teacher/_handlers/test-join.js";
import { runTeacherExamStart } from "../../api/teacher/_handlers/teacher-exam-start.js";
import { runTeacherExamSync } from "../../api/teacher/_handlers/teacher-exam-sync.js";
import { runTeacherExamSubmit } from "../../api/teacher/_handlers/teacher-exam-submit.js";
import { runResultView } from "../../api/teacher/_handlers/result-view.js";
import { runTeacherResults } from "../../api/teacher/_handlers/teacher-results.js";
import { TEACHER_ROUTES } from "../../api/teacher/[route].js";
import {
  TEACHER_COLLECTIONS,
  TEACHER_RESULT_RETENTION_MS,
} from "../../api/teacher/_lib/teacher-config.js";

function createPhase8MockDb(initial = {}) {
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
        return { docs: docs.slice(0, lim), empty: docs.length === 0 };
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
    async runTransaction(fn) {
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, opts) => ref.set(data, opts),
        delete: (ref) => ref.delete(),
      };
      return fn(tx);
    },
  };
}

test("teacher-purge-expired finalizes abandoned expired sessions and removes retention-expired results", async () => {
  const now = 2_000_000_000_000;
  const expiredResTs = now - TEACHER_RESULT_RETENTION_MS - 10_000;
  const recentResTs = now - 60_000;
  const testId = "test_purge_1";

  const db = createPhase8MockDb({
    [`${TEACHER_COLLECTIONS.TEACHERS}/teacher_p`]: { name: "Prof. P", status: "approved" },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}`]: {
      ownerUid: "teacher_p",
      title: "Retention Sweep Test",
      exam: "jee",
      counts: { started: 2, submitted: 2, scorePctSum: 150 },
      window: { opensAt: now - 10_000_000, closesAt: now - 5_000_000, resultsReleaseAt: now - 4_000_000 },
    },
    [`${TEACHER_COLLECTIONS.TESTS}/other_test`]: { ownerUid: "other_teacher", title: "Other" },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/results/oldhash`]: {
      name: "Old Student",
      submittedAt: expiredResTs,
      resultTokenHash: "resold123",
    },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/results/newhash`]: {
      name: "Recent Student",
      submittedAt: recentResTs,
      resultTokenHash: "resnew123",
    },
    [`${TEACHER_COLLECTIONS.EXAM_KEYS}/resptr_resold123`]: { testId, emailHash: "oldhash" },
    [`${TEACHER_COLLECTIONS.EXAM_KEYS}/tomb_oldtok`]: { testId, emailHash: "oldhash" },
    [`${TEACHER_COLLECTIONS.EXAM_SESSIONS}/sess_stale`]: {
      testId,
      status: "expired",
      expireAt: now - 5000,
    },
    [`${TEACHER_COLLECTIONS.EXAM_KEYS}/sess_stale`]: { testId },
    [`${TEACHER_COLLECTIONS.EXAM_SESSIONS}/sess_other`]: {
      testId: "other_test",
      status: "expired",
      expireAt: now - 5000,
    },
  });

  // Teacher purge only removes teacher_p's owned expired items, NOT other_test's session
  const purgeRes = await runTeacherPurgeExpired({
    db,
    auth: { ok: true, uid: "teacher_p", email: "p@school.edu", token: { email_verified: true } },
    nowMs: now,
  });
  assert.equal(purgeRes.status, 200);
  assert.equal(purgeRes.body.sessionsDeleted, 1);
  assert.equal(purgeRes.body.resultsPurged, 1);
  assert.equal(db._store.has(`${TEACHER_COLLECTIONS.TESTS}/${testId}/results/oldhash`), false);
  assert.equal(db._store.has(`${TEACHER_COLLECTIONS.TESTS}/${testId}/results/newhash`), true);
  assert.equal(db._store.has(`${TEACHER_COLLECTIONS.EXAM_KEYS}/resptr_resold123`), false);
  assert.equal(db._store.has(`${TEACHER_COLLECTIONS.EXAM_SESSIONS}/sess_other`), true);
});

test("teacher-export-data strips secrets & isolates ownership; teacher-delete-account-data deletes teacher tree while anonymizing approved bank items", async () => {
  const now = 2_000_000_000_000;
  const testId = "test_exp_1";
  const db = createPhase8MockDb({
    [`${TEACHER_COLLECTIONS.TEACHERS}/teacher_e`]: { name: "Prof. E", status: "approved", email: "e@school.edu" },
    [`${TEACHER_COLLECTIONS.DRAFT_QUOTAS}/teacher_e`]: { uid: "teacher_e", used: 2 },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}`]: {
      ownerUid: "teacher_e",
      title: "Export Check",
      exam: "neet",
      shareCode: "EXPCODE1234",
      pinConfig: { hasPin: true, pinHash: "TOP_SECRET_PIN_HASH", deadlineAt: now + 10_000 },
    },
    [`${TEACHER_COLLECTIONS.PAPERS}/${testId}`]: { testId, ownerUid: "teacher_e" },
    [`${TEACHER_COLLECTIONS.SHARE_CODES}/EXPCODE1234`]: { testId, ownerUid: "teacher_e" },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/questions/q1`]: { question: "Mitochondria role?", correctAnswer: "A" },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/results/eh1`]: { name: "S", email: "s@s.com", score: 4, resultTokenHash: "SECRET_TOK_HASH" },
    [`${TEACHER_COLLECTIONS.BANK_SUBMISSIONS}/bsub_approved1`]: {
      ownerUid: "teacher_e",
      testId,
      status: "approved",
      bankQuestionId: "qb_hash_1",
      snapshot: { question: "Live approved bank Q" },
    },
    [`${TEACHER_COLLECTIONS.BANK_SUBMISSIONS}/bsub_pending1`]: {
      ownerUid: "teacher_e",
      testId,
      status: "pending_review",
      snapshot: { question: "Pending Q" },
    },
    "questionBank/qb_hash_1": { question: "Live approved bank Q", source: "teacher", verified: true },
  });

  // Cross-uid export rejected
  const crossExp = await runTeacherExportData({ db, uid: "teacher_e", query: { targetUid: "someone_else" } });
  assert.equal(crossExp.status, 403);

  const exp = await runTeacherExportData({ db, uid: "teacher_e", nowMs: now });
  assert.equal(exp.status, 200);
  assert.equal(exp.body.tests.length, 1);
  assert.equal(exp.body.tests[0].hasPin, true);
  assert.equal(JSON.stringify(exp.body).includes("TOP_SECRET_PIN_HASH"), false);
  assert.equal(JSON.stringify(exp.body).includes("SECRET_TOK_HASH"), false);

  // Wrong confirmation rejected
  const badDel = await deleteTeacherAccountDataWithDeps({ db, uid: "teacher_e", payload: { confirmText: "NO" } });
  assert.equal(badDel.status, 400);

  // Full deletion succeeds
  const del = await deleteTeacherAccountDataWithDeps({ db, uid: "teacher_e", payload: { confirmText: "DELETE" }, nowMs: now });
  assert.equal(del.status, 200);
  assert.equal(del.body.deletedTests, 1);
  assert.equal(del.body.deletedBankSubmissions, 1);
  assert.equal(del.body.anonymizedApprovedBankSubmissions, 1);

  assert.equal(db._store.has(`${TEACHER_COLLECTIONS.TEACHERS}/teacher_e`), false);
  assert.equal(db._store.has(`${TEACHER_COLLECTIONS.TESTS}/${testId}`), false);
  assert.equal(db._store.has(`${TEACHER_COLLECTIONS.SHARE_CODES}/EXPCODE1234`), false);
  assert.equal(db._store.has(`${TEACHER_COLLECTIONS.BANK_SUBMISSIONS}/bsub_pending1`), false);
  assert.equal(db._store.get(`${TEACHER_COLLECTIONS.BANK_SUBMISSIONS}/bsub_approved1`)?.ownerUid, "deleted_author");
  assert.equal(db._store.has("questionBank/qb_hash_1"), true, "Approved public bank item stays intact cleanly");
});

test("End-to-end Teacher Platform lifecycle: auto-verify -> save draft -> publish -> join/start -> sync -> submit -> delayed release", async () => {
  const now = 2_100_000_000_000;
  const db = createPhase8MockDb();

  // 1. Signed-in user is auto-verified immediately as an approved educator without admin approval
  const autoProfile = await ensureAutoVerifiedTeacher(
    db,
    { uid: "e2e_teacher", email: "e2e@school.edu", token: { name: "Dr. Sharma" } },
    now
  );
  assert.equal(autoProfile.status, "approved");

  const profRes = await runTeacherApply({
    db,
    uid: "e2e_teacher",
    email: "e2e@school.edu",
    method: "POST",
    nowMs: now + 500,
    body: {
      name: "Dr. Sharma",
      institute: "Kota Scholars",
      exams: ["jee"],
      subjects: ["Physics"],
      note: "Teaching kinematics & optics",
    },
  });
  assert.equal(profRes.status, 200);
  assert.equal(profRes.body.application.status, "approved");

  // 2. Save Draft + Publish
  const draftRes = await runTeacherDraftSave({
    db,
    uid: "e2e_teacher",
    nowMs: now + 2000,
    body: {
      title: "Kinematics Pop Quiz",
      exam: "jee",
      classLevel: "11",
      topicsBySubject: { Physics: ["Kinematics"] },
      method: "manual",
      questions: [
        {
          id: "q_k1",
          subject: "Physics",
          topic: "Kinematics",
          type: "MCQ_SINGLE",
          difficulty: "Easy",
          question: "Area under velocity-time graph gives?",
          options: ["Displacement", "Acceleration", "Force", "Momentum"],
          correctAnswer: "A",
          explanation: "Integral of v dt equals displacement.",
          origin: "manual",
        },
      ],
    },
  });
  assert.equal(draftRes.status, 200);
  const testId = draftRes.body.test.id;

  const opensAt = now + 5000;
  const closesAt = opensAt + 3600_000;
  const pubRes = await runTeacherTestPublish({
    db,
    uid: "e2e_teacher",
    userEmail: "e2e@school.edu",
    nowMs: now + 3000,
    body: {
      testId,
      title: "Kinematics Pop Quiz",
      durationMin: 30,
      accessMode: "open",
      window: { opensAt, closesAt, hardStop: true },
    },
  });
  assert.equal(pubRes.status, 200);
  const shareCode = pubRes.body.test.shareCode;

  // 3. Guest joins before opening -> not_open_yet; joins inside window -> ready
  const earlyJoin = await runTestJoin({ db, query: { code: shareCode }, nowMs: opensAt - 1000 });
  assert.equal(earlyJoin.status, 200);
  assert.equal(earlyJoin.body.state, "not_open_yet");

  const startRes = await runTeacherExamStart({
    db,
    nowMs: opensAt + 10_000,
    body: { code: shareCode, name: "Ananya Verma", email: "ananya@student.org", acceptedNotice: true },
  });
  assert.equal(startRes.status, 200);
  const attToken = decodeURIComponent(String(startRes.headers["Set-Cookie"]).split(";")[0].split("=").slice(1).join("="));
  const sess = startRes.body.session;

  // Verify zero answer leaks in exam start payload
  assert.equal("correctAnswer" in sess.questions[0], false);
  assert.equal("explanation" in sess.questions[0], false);
  const optIdx = sess.questions[0].options.indexOf("Displacement");
  assert.ok(optIdx >= 0);
  const correctLetter = ["A", "B", "C", "D"][optIdx];

  const syncRes = await runTeacherExamSync({
    db,
    attemptToken: attToken,
    nowMs: opensAt + 30_000,
    body: {
      sessionId: sess.sessionId,
      testId,
      seq: 1,
      answers: { [sess.questions[0].qId]: correctLetter },
    },
  });
  assert.equal(syncRes.status, 200);

  const subRes = await runTeacherExamSubmit({
    db,
    attemptToken: attToken,
    nowMs: opensAt + 40_000,
    body: {
      sessionId: sess.sessionId,
      testId,
      seq: 2,
      answers: { [sess.questions[0].qId]: correctLetter },
    },
  });
  assert.equal(subRes.status, 200);
  assert.equal(subRes.body.score, undefined);

  // 4. Student blocked before release; sees full result + answer key after closesAt (hardStop:true)
  const lockedResult = await runResultView({ db, query: { k: subRes.body.resultToken }, nowMs: closesAt - 1000 });
  assert.equal(lockedResult.body.released, false);

  const openResult = await runResultView({ db, query: { k: subRes.body.resultToken }, nowMs: closesAt + 1000 });
  assert.equal(openResult.body.released, true);
  assert.equal(openResult.body.result.score, 4);
  assert.equal(openResult.body.answerKey.length, 1);

  // 5. Teacher views analytics at any time
  const teacherAnalytics = await runTeacherResults({ db, uid: "e2e_teacher", method: "GET", query: { testId }, nowMs: opensAt + 45_000 });
  assert.equal(teacherAnalytics.status, 200);
  assert.equal(teacherAnalytics.body.overview.attempts, 1);
  assert.equal(teacherAnalytics.body.analytics.questions[0].correct, 1);
});

test("Final Security & Router Audit: all 20 routes registered (teacher-admin deleted), zero syntax/CSP/icon violations, zero token logging", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

  assert.equal(TEACHER_ROUTES["teacher-admin"], undefined, "teacher-admin route must be removed");

  // Confirm all 20 active Teacher Platform handlers are mounted in api/teacher/[route].js
  const expectedSlugs = [
    "teacher-apply",
    "teacher-tests-list",
    "teacher-test-update",
    "teacher-test-delete",
    "teacher-draft-save",
    "teacher-draft-load",
    "teacher-generate",
    "teacher-test-publish",
    "teacher-invites",
    "test-join",
    "teacher-exam-start",
    "teacher-exam-sync",
    "teacher-exam-submit",
    "result-view",
    "teacher-results",
    "teacher-reset-attempt",
    "teacher-bank-submit",
    "teacher-purge-expired",
    "teacher-export-data",
    "teacher-delete-account-data",
  ];
  for (const slug of expectedSlugs) {
    assert.ok(typeof TEACHER_ROUTES[slug] === "function", `Route missing from router: ${slug}`);
  }

  // Verify every HTML file in teacher/ and t/ passes strict CSP, zero inline scripts, and sorted Material Symbols
  const htmlFiles = [
    "teacher/index.html",
    "teacher/apply.html",
    "teacher/tests.html",
    "teacher/create.html",
    "teacher/test.html",
    "teacher/profile.html",
    "t/index.html",
    "t/result/index.html",
  ];
  for (const rel of htmlFiles) {
    const html = fs.readFileSync(path.join(root, rel), "utf8");
    assert.ok(html.includes('http-equiv="Content-Security-Policy"'), `${rel} missing CSP meta tag`);
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, `${rel} contains disallowed inline script`);
    const iconMatch = html.match(/icon_names=([^&"']+)/);
    if (iconMatch) {
      const icons = iconMatch[1].split(",");
      const sorted = [...icons].sort((a, b) => a.localeCompare(b));
      assert.deepEqual(icons, sorted, `Unsorted icon_names in ${rel}`);
    }
  }

  // Syntax check all JS files under api/teacher, teacher/js, t/js & verify no raw token/student PII logging
  const scanDirs = ["api/teacher", "teacher/js", "t/js"];
  for (const dirRel of scanDirs) {
    const stack = [path.join(root, dirRel)];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.name.endsWith(".js")) {
          execFileSync(process.execPath, ["--check", full], { stdio: "pipe" });
          const src = fs.readFileSync(full, "utf8");
          if (full.includes(`${path.sep}api${path.sep}teacher${path.sep}`)) {
            assert.equal(/console\.(log|info|debug)\(/.test(src), false, `Disallowed console.log in server file ${full}`);
          }
        }
      }
    }
  }
});

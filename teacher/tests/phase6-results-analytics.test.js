import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import { runTeacherResults } from "../../api/teacher/_handlers/teacher-results.js";
import { runTeacherResetAttempt } from "../../api/teacher/_handlers/teacher-reset-attempt.js";
import { runTeacherExamStart } from "../../api/teacher/_handlers/teacher-exam-start.js";
import { runTeacherExamSubmit } from "../../api/teacher/_handlers/teacher-exam-submit.js";
import { formatStudentCardModel, formatClassCardModel } from "../js/teacher-result-cards.js";
import { csvEscapeCell } from "../js/teacher-csv.js";
import { hashInviteCode } from "../../api/teacher/_lib/teacher-invites.js";
import { emailResultDocId } from "../../api/teacher/_lib/teacher-attempts.js";
import { sha256Hex } from "../../api/teacher/_lib/teacher-auth.js";
import { TEACHER_COLLECTIONS } from "../../api/teacher/_lib/teacher-config.js";

function createPhase6MockDb(initial = {}) {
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

test("teacher-results enforces ownership, computes overview/question analytics, notes, and deletes results cleanly", async () => {
  const now = 1_800_000_000_000;
  const testId = "test_res_1";
  const eh1 = sha256Hex("email:student1@test.com");
  const eh2 = sha256Hex("email:student2@test.com");

  const db = createPhase6MockDb({
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}`]: {
      ownerUid: "owner_t",
      title: "Thermodynamics Review",
      exam: "jee",
      status: "closed",
      maxMarks: 8,
      questionCount: 2,
      counts: { started: 3, submitted: 2, scorePctSum: 125 },
      window: { opensAt: now - 7200_000, closesAt: now - 1000, resultsReleaseAt: now },
    },
    [`${TEACHER_COLLECTIONS.PAPERS}/${testId}`]: {
      testId,
      ownerUid: "owner_t",
      maxMarks: 8,
      questions: [
        { qId: "q1", subject: "Physics", topic: "Thermo", type: "MCQ_SINGLE", question: "First law relates?", correctAnswer: "A" },
        { qId: "q2", subject: "Chemistry", topic: "Entropy", type: "MCQ_SINGLE", question: "Spontaneous delta G?", correctAnswer: "B" },
      ],
    },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/results/${eh1}`]: {
      name: "Asha Rao",
      email: "student1@test.com",
      score: 8,
      maxMarks: 8,
      scorePct: 100,
      correct: 2,
      wrong: 0,
      unattempted: 0,
      subjectMarks: { Physics: { marks: 4, maxMarks: 4, correct: 1, wrong: 0 }, Chemistry: { marks: 4, maxMarks: 4, correct: 1, wrong: 0 } },
      timeTakenSec: 600,
      violationCounts: { total: 0 },
      integrityLabel: "verified",
      submittedAt: now - 5000,
      resultTokenHash: sha256Hex("res:tok1"),
    },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/results/${eh2}`]: {
      name: "Bala Nair",
      email: "student2@test.com",
      score: 2,
      maxMarks: 8,
      scorePct: 25,
      correct: 1,
      wrong: 1,
      unattempted: 0,
      subjectMarks: { Physics: { marks: -2, maxMarks: 4, correct: 0, wrong: 1 }, Chemistry: { marks: 4, maxMarks: 4, correct: 1, wrong: 0 } },
      timeTakenSec: 800,
      violationCounts: { total: 2, tabSwitch: 2 },
      integrityLabel: "verification_pending",
      submittedAt: now - 2000,
      resultTokenHash: sha256Hex("res:tok2"),
    },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/stats/summary`]: {
      attempts: 2,
      scoreSum: 10,
      totalTimeSec: 1400,
      histogram: (() => {
        const h = new Array(20).fill(0);
        h[5] = 1;
        h[19] = 1;
        return h;
      })(),
      questions: {
        q1: { correct: 0, wrong: 2, skipped: 0, totalTimeSec: 120, optionCounts: { B: 2 } }, // 0% -> mostMissed
        q2: { correct: 2, wrong: 0, skipped: 0, totalTimeSec: 80, optionCounts: { B: 2 } },  // 100%
      },
    },
  });

  // Non-owner blocked
  const forbidden = await runTeacherResults({ db, uid: "stranger_t", method: "GET", query: { testId }, nowMs: now });
  assert.equal(forbidden.status, 403);

  // Owner GET overview + pagination + analytics
  const res = await runTeacherResults({ db, uid: "owner_t", method: "GET", query: { testId }, nowMs: now });
  assert.equal(res.status, 200);
  assert.equal(res.body.overview.attempts, 2);
  assert.equal(res.body.overview.averageScore, 5);
  assert.equal(res.body.overview.highestScore, 8);
  assert.equal(res.body.overview.lowestScore, 2);
  assert.equal(res.body.overview.completionRatePct, 66.7);
  assert.equal(res.body.results[0].rank, 1);
  assert.equal(res.body.results[0].name, "Asha Rao");
  assert.equal(res.body.results[1].rank, 2);
  assert.equal(res.body.analytics.questions[0].mostMissed, true);
  assert.equal(res.body.analytics.questions[1].mostMissed, false);

  // Search filter
  const searchRes = await runTeacherResults({ db, uid: "owner_t", method: "GET", query: { testId, search: "bala" }, nowMs: now });
  assert.equal(searchRes.body.results.length, 1);
  assert.equal(searchRes.body.results[0].name, "Bala Nair");

  // Save private teacher note
  const noteRes = await runTeacherResults({
    db,
    uid: "owner_t",
    method: "POST",
    body: { testId, action: "save_note", emailHash: eh2, note: "  Reviewed tab alerts <b>safe</b>  " },
    nowMs: now,
  });
  assert.equal(noteRes.status, 200);
  assert.equal(noteRes.body.teacherNote, "Reviewed tab alerts safe");

  // Delete result requires confirm: true
  const noConf = await runTeacherResults({
    db,
    uid: "owner_t",
    method: "POST",
    body: { testId, action: "delete_result", emailHash: eh2, confirm: false },
  });
  assert.equal(noConf.status, 400);

  const delRes = await runTeacherResults({
    db,
    uid: "owner_t",
    method: "POST",
    body: { testId, action: "delete_result", emailHash: eh2, confirm: true },
  });
  assert.equal(delRes.status, 200);
  const afterRes = await runTeacherResults({ db, uid: "owner_t", method: "GET", query: { testId }, nowMs: now });
  assert.equal(afterRes.body.overview.attempts, 1);
});

test("teacher-reset-attempt clears cookie tombstones + result + reactivates invite, logs audit, and allows exactly one retest", async () => {
  const now = 1_800_000_000_000;
  const testId = "test_rst_1";
  const shareCode = "RESET67890";
  const invCode = "RETESTINV999";

  const db = createPhase6MockDb({
    [`${TEACHER_COLLECTIONS.TEACHERS}/owner_t`]: { name: "Prof. K", status: "approved" },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}`]: {
      ownerUid: "owner_t",
      title: "Optics Retest Check",
      exam: "neet",
      status: "live",
      shareCode,
      linkEnabled: true,
      accessMode: "invite",
      counts: { started: 0, submitted: 0, scorePctSum: 0 },
      settings: { durationSec: 3600, examMode: "strict" },
      window: { opensAt: now - 60_000, closesAt: now + 7200_000, hardStop: true, resultsReleaseAt: now + 7200_000 },
    },
    [`${TEACHER_COLLECTIONS.SHARE_CODES}/${shareCode}`]: { testId, ownerUid: "owner_t", linkEnabled: true, accessMode: "invite" },
    [`${TEACHER_COLLECTIONS.INVITES}/inv_r1`]: {
      testId,
      ownerUid: "owner_t",
      inviteHash: hashInviteCode(invCode),
      studentName: "Dev Patel",
      studentEmail: "dev@student.edu",
      status: "consumed",
    },
    [`${TEACHER_COLLECTIONS.PAPERS}/${testId}`]: {
      testId,
      ownerUid: "owner_t",
      title: "Optics Retest Check",
      exam: "neet",
      status: "live",
      linkEnabled: true,
      shareCode,
      accessMode: "invite",
      settings: { durationSec: 3600, examMode: "strict" },
      marking: { correct: 4, wrong: -1, unattempted: 0 },
      window: { opensAt: now - 60_000, closesAt: now + 7200_000, hardStop: true, resultsReleaseAt: now + 7200_000 },
      questions: [{ qId: "q1", order: 0, subject: "Physics", topic: "Optics", type: "MCQ_SINGLE", question: "Speed of light?", options: ["3e8", "2e8", "1e8", "0"], correctAnswer: "A" }],
    },
  });

  // Reactivate invite initially for first attempt
  await db.collection(TEACHER_COLLECTIONS.INVITES).doc("inv_r1").set({ status: "active" }, { merge: true });

  const start1 = await runTeacherExamStart({
    db,
    nowMs: now,
    body: { code: shareCode, name: "Dev Patel", email: "dev@student.edu", inviteCode: invCode, acceptedNotice: true },
  });
  assert.equal(start1.status, 200);
  const cookieTok1 = decodeURIComponent(String(start1.headers["Set-Cookie"]).split(";")[0].split("=").slice(1).join("="));

  await runTeacherExamSubmit({
    db,
    attemptToken: cookieTok1,
    nowMs: now + 10_000,
    body: { sessionId: start1.body.session.sessionId, testId, seq: 1, answers: {} },
  });

  // Locked with cookie
  const blocked = await runTeacherExamStart({
    db,
    cookieTokenForTestFn: () => cookieTok1,
    nowMs: now + 20_000,
    body: { code: shareCode, acceptedNotice: true },
  });
  assert.equal(blocked.status, 409);

  // Teacher resets attempt (writes audit log + clears tombstone + reactivates invite)
  const emailHash = emailResultDocId("dev@student.edu");
  const resetRes = await runTeacherResetAttempt({
    db,
    uid: "owner_t",
    email: "prof@school.edu",
    nowMs: now + 30_000,
    body: { testId, emailHash, confirm: true, reason: "Power cut during attempt" },
  });
  assert.equal(resetRes.status, 200);
  assert.ok(resetRes.body.auditId);

  const auditDoc = (await db.collection(TEACHER_COLLECTIONS.RESET_AUDIT).doc(resetRes.body.auditId).get()).data();
  assert.equal(auditDoc.studentName, "Dev Patel");
  assert.equal(auditDoc.reason, "Power cut during attempt");

  // Same browser cookie + invite NOW starts exactly ONE fresh attempt!
  const start2 = await runTeacherExamStart({
    db,
    cookieTokenForTestFn: () => cookieTok1,
    nowMs: now + 40_000,
    body: { code: shareCode, name: "Dev Patel", email: "dev@student.edu", inviteCode: invCode, acceptedNotice: true },
  });
  assert.equal(start2.status, 200);
  assert.equal(start2.body.resumed, false);
});

test("Result cards format models cleanly and CSV export prevents spreadsheet formula injection", () => {
  const sCardAnon = formatStudentCardModel({
    testTitle: "Chem Unit Test",
    student: { name: "Secret Name", rank: 2, percentile: 95, score: 36, maxMarks: 40, accuracy: 90 },
    includeName: false,
    includeRank: false,
  });
  assert.equal(sCardAnon.displayName, "Candidate");
  assert.equal(sCardAnon.rankBadge, "");

  const sCardFull = formatStudentCardModel({
    testTitle: "Chem Unit Test",
    student: { name: "Riya", rank: 1, percentile: 100, score: 40, maxMarks: 40 },
    includeName: true,
    includeRank: true,
  });
  assert.equal(sCardFull.displayName, "Riya");
  assert.ok(sCardFull.rankBadge.includes("#1"));

  const cCard = formatClassCardModel({
    testTitle: "Class Test",
    overview: { attempts: 12, averageScore: 28, highestScore: 40, maxMarks: 40 },
    topPerformers: [{ name: "Aarav", score: 40, maxMarks: 40, accuracy: 100 }],
    includeName: false,
  });
  assert.equal(cCard.rows[0].name, "Top Performer 1");

  // CSV formula neutralization check
  assert.equal(csvEscapeCell("=SUM(A1:A10)"), `"'=SUM(A1:A10)"`);
  assert.equal(csvEscapeCell("+cmd|'/C calc'!A0"), `"'${"+cmd|'/C calc'!A0"}"`);
  assert.equal(csvEscapeCell("-1+1"), `"'${"-1+1"}"`);
  assert.equal(csvEscapeCell("@RISK"), `"'@RISK"`);
  assert.equal(csvEscapeCell('Normal "Name"'), `"Normal ""Name"""`);
});

test("Phase 6 UI hygiene: zero syntax errors, strict CSP, zero inline scripts, sorted icon_names", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const jsFiles = [
    "teacher/js/teacher-result-cards.js",
    "teacher/js/teacher-test.js",
    "api/teacher/_handlers/teacher-results.js",
    "api/teacher/_handlers/teacher-reset-attempt.js",
    "api/teacher/[route].js",
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ["--check", path.join(root, rel)], { stdio: "pipe" });
  }

  const html = fs.readFileSync(path.join(root, "teacher/test.html"), "utf8");
  assert.ok(html.includes('http-equiv="Content-Security-Policy"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false);

  const iconMatch = html.match(/icon_names=([^&"']+)/);
  assert.ok(iconMatch);
  const icons = iconMatch[1].split(",");
  const sorted = [...icons].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(icons, sorted, "Material Symbols icon_names must remain alphabetically sorted");
});

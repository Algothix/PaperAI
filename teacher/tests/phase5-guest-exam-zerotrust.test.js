import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import { runTestJoin } from "../../api/teacher/_handlers/test-join.js";
import { runTeacherExamStart } from "../../api/teacher/_handlers/teacher-exam-start.js";
import { runTeacherExamSync } from "../../api/teacher/_handlers/teacher-exam-sync.js";
import { runTeacherExamSubmit } from "../../api/teacher/_handlers/teacher-exam-submit.js";
import { runResultView } from "../../api/teacher/_handlers/result-view.js";
import { hashInviteCode, hashLivePin } from "../../api/teacher/_lib/teacher-invites.js";
import {
  TEACHER_COLLECTIONS,
  TEACHER_EXAM_GRACE_SEC,
  TEACHER_HEARTBEAT_GAP_MS,
} from "../../api/teacher/_lib/teacher-config.js";

function createPhase5MockDb(initial = {}) {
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

function seedPublishedTest({ now = 1_800_000_000_000, opensAtOffset = -60_000, closesAtOffset = 7200_000, hardStop = false, accessMode = "open", releaseAnswerKey = true } = {}) {
  const testId = "test_p5_1";
  const shareCode = "SHARE98765";
  const opensAt = now + opensAtOffset;
  const closesAt = now + closesAtOffset;
  const durationSec = 3600;
  const resultsReleaseAt = hardStop ? closesAt : closesAt + durationSec * 1000;

  return createPhase5MockDb({
    [`${TEACHER_COLLECTIONS.TEACHERS}/teacher_1`]: {
      name: "Prof. Deshmukh",
      institute: "Pinnacle Coaching",
      status: "approved",
    },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}`]: {
      ownerUid: "teacher_1",
      title: "Electrostatics Strict Test",
      exam: "jee",
      status: "live",
      shareCode,
      linkEnabled: true,
      accessMode,
      counts: { started: 0, submitted: 0, scorePctSum: 0 },
      settings: { durationSec, examMode: "strict", releaseAnswerKey },
      window: { opensAt, closesAt, hardStop, resultsReleaseAt },
    },
    [`${TEACHER_COLLECTIONS.SHARE_CODES}/${shareCode}`]: {
      testId,
      ownerUid: "teacher_1",
      linkEnabled: true,
      accessMode,
    },
    [`${TEACHER_COLLECTIONS.PAPERS}/${testId}`]: {
      testId,
      ownerUid: "teacher_1",
      teacherName: "Prof. Deshmukh",
      teacherInstitute: "Pinnacle Coaching",
      title: "Electrostatics Strict Test",
      exam: "jee",
      status: "live",
      linkEnabled: true,
      shareCode,
      accessMode,
      pinHash: accessMode.includes("pin") ? hashLivePin("PHYS99") : "",
      pinDeadlineAt: accessMode.includes("pin") ? now + 1800_000 : null,
      settings: { durationSec, examMode: "strict", releaseAnswerKey },
      marking: { correct: 5, wrong: -2, unattempted: 0, numericalCorrect: 5, numericalWrong: 0 },
      window: { opensAt, closesAt, hardStop, resultsReleaseAt },
      questionCount: 2,
      maxMarks: 10,
      questions: [
        {
          qId: "canon_q_alpha",
          order: 0,
          subject: "Physics",
          topic: "Electrostatics",
          type: "MCQ_SINGLE",
          question: "Unit of permittivity?",
          options: ["C^2 N^-1 m^-2", "N m^2 C^-2", "V m^-1", "J C^-1"],
          correctAnswer: "A",
          explanation: "From Coulomb Force formula.",
          marksOverride: 5,
        },
        {
          qId: "canon_q_beta",
          order: 1,
          subject: "Physics",
          topic: "Capacitance",
          type: "NUMERICAL",
          question: "Equivalent capacitance of two 84 uF capacitors in series (uF)?",
          options: [],
          correctAnswer: "42",
          explanation: "84 / 2 = 42.",
          marksOverride: 5,
        },
      ],
    },
  });
}

test("Uniform 404 for unknown/disabled/archived share codes + schedule states", async () => {
  const now = 1_800_000_000_000;
  const db = seedPublishedTest({ now });

  const unknown = await runTestJoin({ db, query: { code: "NOPE000000" }, nowMs: now });
  const badFmt = await runTestJoin({ db, query: { code: "12" }, nowMs: now });
  assert.equal(unknown.status, 404);
  assert.equal(badFmt.status, 404);
  assert.equal(unknown.body.error, badFmt.body.error);

  // Disabled link -> uniform 404
  await db.collection(TEACHER_COLLECTIONS.TESTS).doc("test_p5_1").set({ linkEnabled: false }, { merge: true });
  const disabledRes = await runTestJoin({ db, query: { code: "SHARE98765" }, nowMs: now });
  assert.equal(disabledRes.status, 404);
  assert.equal(disabledRes.body.error, unknown.body.error);

  // Restore approved teacher & test not_open_yet / closed states
  const dbFuture = seedPublishedTest({ now, opensAtOffset: 600_000, closesAtOffset: 7200_000 });
  const earlyJoin = await runTestJoin({ db: dbFuture, query: { code: "SHARE98765" }, nowMs: now });
  assert.equal(earlyJoin.status, 200);
  assert.equal(earlyJoin.body.state, "not_open_yet");

  const earlyStart = await runTeacherExamStart({
    db: dbFuture,
    nowMs: now,
    body: { code: "SHARE98765", name: "Rohan", email: "rohan@test.com", acceptedNotice: true },
  });
  assert.equal(earlyStart.status, 403);
});

test("Zero-trust paper generation, opaque IDs per attempt, zero answer leaks, sequence replay guard, and late-submit isolation", async () => {
  const now = 1_800_000_000_000;
  const db = seedPublishedTest({ now });

  // Student A starts
  const startA = await runTeacherExamStart({
    db,
    nowMs: now,
    body: { code: "SHARE98765", name: "Aarav Sharma", email: "Aarav@Example.com", acceptedNotice: true },
  });
  assert.equal(startA.status, 200);
  assert.ok(startA.headers["Set-Cookie"].includes("HttpOnly; SameSite=Lax; Secure"));
  assert.equal(startA.body.attemptToken, undefined);
  const attTokenA = decodeURIComponent(String(startA.headers["Set-Cookie"]).split(";")[0].split("=").slice(1).join("="));
  const serializedA = JSON.stringify(startA.body);
  assert.equal(serializedA.includes("correctAnswer"), false);
  assert.equal(serializedA.includes("explanation"), false);
  assert.equal(serializedA.includes("canon_q_alpha"), false);
  assert.equal(serializedA.includes("From Coulomb"), false);

  // Student B starts -> opaque Q IDs differ from Student A
  const startB = await runTeacherExamStart({
    db,
    nowMs: now + 1000,
    body: { code: "SHARE98765", name: "Diya Nair", email: "diya@example.com", acceptedNotice: true },
  });
  assert.equal(startB.status, 200);
  assert.notEqual(startA.body.session.questions[0].qId, startB.body.session.questions[0].qId);

  // Find which shown index on Student A's shuffled paper corresponds to MCQ vs NUMERICAL
  const numIdx = startA.body.session.questions.findIndex((q) => q.type === "NUMERICAL");
  const mcqIdx = startA.body.session.questions.findIndex((q) => q.type === "MCQ_SINGLE");
  const mcqPerm = startA.body.session.questions[mcqIdx].options;
  const correctLetterA = ["A", "B", "C", "D"][mcqPerm.findIndex((o) => o === "C^2 N^-1 m^-2")];

  // Forged question ID outside attempt rejected
  const forgedSync = await runTeacherExamSync({
    db,
    attemptToken: attTokenA,
    nowMs: now + 30_000,
    body: {
      sessionId: startA.body.session.sessionId,
      testId: "test_p5_1",
      seq: 1,
      answers: { oq_fake_foreign_id: "A" },
    },
  });
  assert.equal(forgedSync.status, 400);

  // Valid sync with seq=1
  const okSync = await runTeacherExamSync({
    db,
    attemptToken: attTokenA,
    nowMs: now + 60_000,
    body: {
      sessionId: startA.body.session.sessionId,
      testId: "test_p5_1",
      seq: 1,
      answers: { [numIdx]: "42" },
      perQuestionTimeSec: { [numIdx]: 35 },
    },
  });
  assert.equal(okSync.status, 200);

  // Replay seq=1 rejected with 409 STALE_SEQUENCE
  const replay = await runTeacherExamSync({
    db,
    attemptToken: attTokenA,
    nowMs: now + 65_000,
    body: {
      sessionId: startA.body.session.sessionId,
      testId: "test_p5_1",
      seq: 1,
      answers: { [mcqIdx]: correctLetterA },
    },
  });
  assert.equal(replay.status, 409);
  assert.equal(replay.body.code, "STALE_SEQUENCE");

  // Past server deadline + grace: late client answer for MCQ MUST BE IGNORED, only synced NUMERICAL 42 is graded!
  const lateSubmitTime = startA.body.session.deadlineAt + (TEACHER_EXAM_GRACE_SEC + 5) * 1000;
  const subA = await runTeacherExamSubmit({
    db,
    attemptToken: attTokenA,
    nowMs: lateSubmitTime,
    body: {
      sessionId: startA.body.session.sessionId,
      testId: "test_p5_1",
      seq: 2,
      answers: { [numIdx]: "42", [mcqIdx]: correctLetterA },
    },
  });
  assert.equal(subA.status, 200);
  assert.equal(subA.body.submitted, true);
  assert.equal(subA.body.lateFinalized, true);
  // Submit response MUST NOT expose score, correct/wrong, or answerKey!
  const subJson = JSON.stringify(subA.body);
  assert.equal(subJson.includes("score"), false);
  assert.equal(subJson.includes("correct"), false);
  assert.equal(subJson.includes("answerKey"), false);

  // Verify transient session & keys are DELETED after submit
  assert.equal(
    (await db.collection(TEACHER_COLLECTIONS.EXAM_SESSIONS).doc(startA.body.session.sessionId).get()).exists,
    false
  );
  assert.equal(
    (await db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(startA.body.session.sessionId).get()).exists,
    false
  );

  // Verify delayed results BEFORE resultsReleaseAt leak zero marks
  const earlyResult = await runResultView({
    db,
    query: { k: subA.body.resultToken },
    nowMs: subA.body.resultsReleaseAt - 5000,
  });
  assert.equal(earlyResult.status, 200);
  assert.equal(earlyResult.body.released, false);
  assert.equal(earlyResult.body.result, undefined);
  assert.equal(earlyResult.body.answerKey, undefined);

  // After resultsReleaseAt: exact custom marks = 5 (only synced numerical 42 counted; late MCQ ignored!)
  const releasedResult = await runResultView({
    db,
    query: { k: subA.body.resultToken },
    nowMs: subA.body.resultsReleaseAt + 1000,
  });
  assert.equal(releasedResult.status, 200);
  assert.equal(releasedResult.body.released, true);
  assert.equal(releasedResult.body.result.score, 5);
  assert.equal(releasedResult.body.result.maxMarks, 10);
  assert.equal(releasedResult.body.result.unattempted, 1);
  assert.equal(releasedResult.body.answerKey.length, 2);

  // Inspect stored result doc for minimal-data whitelist compliance
  const storedResults = [...db._store.entries()].filter(([k]) => k.startsWith("teacherTests/test_p5_1/results/"));
  assert.equal(storedResults.length, 1);
  const resKeys = Object.keys(storedResults[0][1]);
  assert.equal(resKeys.includes("answers"), false);
  assert.equal(resKeys.includes("ip"), false);
  assert.equal(resKeys.includes("uid"), false);
});

test("Single attempt per device (HttpOnly cookie), resume active session, email lock, and duplicate-name detection", async () => {
  const now = 1_800_000_000_000;
  const db = seedPublishedTest({ now });

  const start = await runTeacherExamStart({
    db,
    nowMs: now,
    body: { code: "SHARE98765", name: "Karan Joshi", email: "karan@one.com", acceptedNotice: true },
  });
  const cookieTok = decodeURIComponent(String(start.headers["Set-Cookie"]).split(";")[0].split("=").slice(1).join("="));

  // Refresh while running resumes cleanly
  const joinResumable = await runTestJoin({
    db,
    query: { code: "SHARE98765" },
    cookieTokenForTestFn: () => cookieTok,
    nowMs: now + 20_000,
  });
  assert.equal(joinResumable.body.state, "resumable");

  const resumed = await runTeacherExamStart({
    db,
    cookieTokenForTestFn: () => cookieTok,
    nowMs: now + 25_000,
    body: { code: "SHARE98765", acceptedNotice: true },
  });
  assert.equal(resumed.body.resumed, true);
  assert.equal(resumed.body.session.sessionId, start.body.session.sessionId);

  // Submit attempt
  await runTeacherExamSubmit({
    db,
    attemptToken: cookieTok,
    nowMs: now + 30_000,
    body: { sessionId: start.body.session.sessionId, testId: "test_p5_1", seq: 1, answers: {} },
  });

  // Same cookie, DIFFERENT name + DIFFERENT email -> blocked with ALREADY_ATTEMPTED
  const retryDiffEmail = await runTeacherExamStart({
    db,
    cookieTokenForTestFn: () => cookieTok,
    nowMs: now + 40_000,
    body: { code: "SHARE98765", name: "Another Alias", email: "alias@two.com", acceptedNotice: true },
  });
  assert.equal(retryDiffEmail.status, 409);
  assert.equal(retryDiffEmail.body.code, "ALREADY_ATTEMPTED");

  // Cookie present -> test-join shows already_submitted even with cleared local storage
  const joinAfterSubmit = await runTestJoin({
    db,
    query: { code: "SHARE98765" },
    cookieTokenForTestFn: () => cookieTok,
    nowMs: now + 45_000,
  });
  assert.equal(joinAfterSubmit.body.state, "already_submitted");

  // Cookie deleted, SAME email (mixed case + spaces) -> blocked by email lock
  const retrySameEmail = await runTeacherExamStart({
    db,
    cookieTokenForTestFn: () => "",
    nowMs: now + 50_000,
    body: { code: "SHARE98765", name: "Karan Joshi", email: "  KARAN@ONE.COM ", acceptedNotice: true },
  });
  assert.equal(retrySameEmail.status, 409);
  assert.equal(retrySameEmail.body.code, "ALREADY_ATTEMPTED");

  // Cookie deleted, DIFFERENT email, SAME normalized name -> allowed with possibleDuplicate=true flag!
  const dupNameStart = await runTeacherExamStart({
    db,
    cookieTokenForTestFn: () => "",
    nowMs: now + 55_000,
    body: { code: "SHARE98765", name: " karan   joshi ", email: "karan2@other.com", acceptedNotice: true },
  });
  assert.equal(dupNameStart.status, 200);
  const dupTok = decodeURIComponent(String(dupNameStart.headers["Set-Cookie"]).split(";")[0].split("=").slice(1).join("="));
  await runTeacherExamSubmit({
    db,
    attemptToken: dupTok,
    nowMs: now + 60_000,
    body: { sessionId: dupNameStart.body.session.sessionId, testId: "test_p5_1", seq: 1, answers: {} },
  });

  const allResults = [...db._store.entries()]
    .filter(([k]) => k.startsWith("teacherTests/test_p5_1/results/"))
    .map(([, v]) => v);
  assert.equal(allResults.some((r) => r.possibleDuplicate === true), true);
});

test("Server heartbeat gap violation & 3-strike auto-submit without client violation reports", async () => {
  const now = 1_800_000_000_000;
  const db = seedPublishedTest({ now });

  const start = await runTeacherExamStart({
    db,
    nowMs: now,
    body: { code: "SHARE98765", name: "Simran Gill", email: "simran@test.com", acceptedNotice: true },
  });
  const sid = start.body.session.sessionId;
  const tok = decodeURIComponent(String(start.headers["Set-Cookie"]).split(";")[0].split("=").slice(1).join("="));

  // Send ZERO violation events from client, but jump past heartbeat tolerance 3 times -> 3 strikes -> autoSubmit!
  const t1 = now + TEACHER_HEARTBEAT_GAP_MS + 5000;
  const s1 = await runTeacherExamSync({ db, attemptToken: tok, nowMs: t1, body: { sessionId: sid, testId: "test_p5_1", seq: 1 } });
  assert.equal(s1.body.violations.total, 1);
  assert.equal(s1.body.autoSubmitted, false);

  const t2 = t1 + TEACHER_HEARTBEAT_GAP_MS + 5000;
  const s2 = await runTeacherExamSync({ db, attemptToken: tok, nowMs: t2, body: { sessionId: sid, testId: "test_p5_1", seq: 2 } });
  assert.equal(s2.body.violations.total, 2);

  const t3 = t2 + TEACHER_HEARTBEAT_GAP_MS + 5000;
  const s3 = await runTeacherExamSync({ db, attemptToken: tok, nowMs: t3, body: { sessionId: sid, testId: "test_p5_1", seq: 3 } });
  assert.equal(s3.body.autoSubmitted, true);
  assert.equal(s3.body.reason, "max_violations");
});

test("Combined Invite + Live PIN access mode enforces single-use invite consumption and PIN deadline", async () => {
  const now = 1_800_000_000_000;
  const db = seedPublishedTest({ now, accessMode: "invite_pin" });
  const invCode = "INVITE123456";
  await db.collection(TEACHER_COLLECTIONS.INVITES).doc("inv_1").set({
    testId: "test_p5_1",
    ownerUid: "teacher_1",
    inviteHash: hashInviteCode(invCode),
    studentName: "Meera Nair",
    studentEmail: "",
    status: "active",
  });

  // Wrong PIN refused
  const badPin = await runTeacherExamStart({
    db,
    nowMs: now,
    body: { code: "SHARE98765", name: "Meera", inviteCode: invCode, pin: "WRONG", acceptedNotice: true },
  });
  assert.equal(badPin.status, 403);
  assert.equal(badPin.body.code, "INVALID_PIN");

  // Valid invite + valid PIN succeeds and consumes invite (even without email!)
  const okStart = await runTeacherExamStart({
    db,
    nowMs: now,
    body: { code: "SHARE98765", name: "Meera", inviteCode: invCode, pin: "PHYS99", acceptedNotice: true },
  });
  assert.equal(okStart.status, 200);
  assert.equal((await db.collection(TEACHER_COLLECTIONS.INVITES).doc("inv_1").get()).data().status, "consumed");

  // Same invite cannot be reused
  const reuse = await runTeacherExamStart({
    db,
    nowMs: now + 5000,
    body: { code: "SHARE98765", name: "Impostor", inviteCode: invCode, pin: "PHYS99", acceptedNotice: true },
  });
  assert.equal(reuse.status, 403);
  assert.equal(reuse.body.code, "INVITE_UNAVAILABLE");

  // Expired PIN rejected
  const latePin = await runTeacherExamStart({
    db,
    nowMs: now + 1900_000,
    body: { code: "SHARE98765", name: "Late", inviteCode: invCode, pin: "PHYS99", acceptedNotice: true },
  });
  assert.equal(latePin.status, 403);
  assert.equal(latePin.body.code, "PIN_EXPIRED");
});

test("Phase 5 UI hygiene: zero syntax errors, strict CSP, zero inline scripts, sorted icon_names", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const jsFiles = [
    "t/js/guest-exam.js",
    "t/result/js/guest-result.js",
    "api/teacher/_lib/teacher-attempts.js",
    "api/teacher/_handlers/test-join.js",
    "api/teacher/_handlers/teacher-exam-start.js",
    "api/teacher/_handlers/teacher-exam-sync.js",
    "api/teacher/_handlers/teacher-exam-submit.js",
    "api/teacher/_handlers/result-view.js",
    "api/teacher/[route].js",
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ["--check", path.join(root, rel)], { stdio: "pipe" });
  }

  for (const page of ["t/index.html", "t/result/index.html"]) {
    const html = fs.readFileSync(path.join(root, page), "utf8");
    assert.ok(html.includes('http-equiv="Content-Security-Policy"'), `Missing CSP meta tag in ${page}`);
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, `Inline script forbidden in ${page}`);

    const iconMatch = html.match(/icon_names=([^&"']+)/);
    assert.ok(iconMatch, `Missing Material Symbols icon_names in ${page}`);
    const icons = iconMatch[1].split(",");
    const sorted = [...icons].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(icons, sorted, `Material Symbols icon_names must be strictly alphabetical in ${page}`);
  }
});

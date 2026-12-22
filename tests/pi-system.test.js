import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { depSources } from "../lib/pi/deps.js";
import {
  QuestionSchema,
  GenerationSpecSchema,
  QbpImportSchema,
  ReportQuestionSchema,
  normalizeQuestionDoc,
  fromQbpRecord,
} from "../lib/pi/schemas.js";
import {
  checkLatexBalanced,
  checkNumericAnswer,
  checkOptionsFormat,
  findDuplicates,
  runStage1Checks,
  verifyQuestionBatch,
} from "../lib/pi/verify.js";
import { sanitizeForLlm, assertNoPii } from "../lib/pi/privacy.js";
import {
  verifyUser,
  verifyAdmin,
  getAllowedAdminEmails,
} from "../lib/pi/auth.js";
import { scorePiQuestion, scorePiExam } from "../lib/shared/marking.js";
import {
  updateBktMastery,
  mapMasteryState,
  applyAttemptToMastery,
} from "../lib/pi/bkt.js";
import {
  LEARNING_MODES,
  rankCandidates,
  selectNextQuestion,
  buildRecommendations,
} from "../lib/pi/nbq.js";
import apiV1Handler, { resolvePiRoute } from "../api/v1/index.js";
import adminApiHandler, { resolveAdminPiRoute } from "../api/v1/admin/index.js";
import { csvEscapeCell } from "../lib/pi/routes/admin-questions.js";
import {
  ENGINE_MODE,
  BANK_RATIO,
  API_BASE,
  ALLOW_BANK_ONLY_FALLBACK,
} from "../js/pi-config.js";
import {
  parseSseChunk,
  normalizePiGenerationResponse,
  formatCompositionText,
} from "../js/pi-client.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function makeMockAuth(verifyFn) {
  return {
    verifyIdToken: verifyFn,
  };
}

function makeMockRes() {
  const headers = {};
  let body = "";
  const res = {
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
  return res;
}

test("1. Zod schemas validate canonical + QBP records and reject malformed questions", () => {
  // Rejects malformed question (stem too short, empty examIds, missing answer)
  const bad = QuestionSchema.safeParse({
    stem: "x",
    questionType: "MCQ_SINGLE",
    examIds: [],
    subjectId: "",
    chapterId: "",
  });
  assert.equal(bad.success, false, "Malformed question must be rejected");

  // Rejects invalid questionType
  const badType = QuestionSchema.safeParse({
    stem: "Valid stem with enough length?",
    questionType: "ESSAY_INVALID",
    answer: "A",
    examIds: ["jee_main"],
    subjectId: "physics",
    chapterId: "kinematics",
  });
  assert.equal(badType.success, false, "Invalid questionType must be rejected");

  // Accepts valid canonical record
  const canonical = normalizeQuestionDoc({
    id: "q_canon_1",
    stem: "A particle moves with constant acceleration $a = 2\\,\\text{m/s}^2$. What is velocity after $3\\,\\text{s}$?",
    questionType: "MCQ_SINGLE",
    options: ["2 m/s", "4 m/s", "6 m/s", "8 m/s"],
    answer: "C",
    solution: "Using $v = u + at = 0 + 2 \\times 3 = 6\\,\\text{m/s}$.",
    examIds: ["jee_main"],
    subjectId: "physics",
    chapterId: "kinematics",
    difficulty: "easy",
    publicationStatus: "approved",
  });
  const okCanonical = QuestionSchema.safeParse(canonical);
  assert.equal(okCanonical.success, true, "Canonical question must pass schema");
  assert.equal(okCanonical.data.stem.startsWith("A particle"), true);
  assert.equal(okCanonical.data.answer, "C");
  assert.equal(okCanonical.data.solution.includes("v = u + at"), true);

  // Maps legacy aliases question <-> stem, correctAnswer <-> answer, explanation <-> solution
  const legacy = normalizeQuestionDoc({
    question: "What is the derivative of $x^3$ with respect to $x$?",
    type: "MCQ_SINGLE",
    options: ["$x^2$", "$2x$", "$3x^2$", "$3x$"],
    correctAnswer: "C",
    explanation: "By power rule, $\\frac{d}{dx} x^3 = 3x^2$.",
    exam: "JEE Main",
    subject: "Mathematics",
    chapter: "Differentiation",
  });
  const okLegacy = QuestionSchema.safeParse(legacy);
  assert.equal(okLegacy.success, true, "Legacy aliased record must normalize and pass");
  assert.equal(okLegacy.data.stem, "What is the derivative of $x^3$ with respect to $x$?");
  assert.equal(okLegacy.data.answer, "C");
  assert.equal(okLegacy.data.solution, "By power rule, $\\frac{d}{dx} x^3 = 3x^2$.");
  assert.deepEqual(okLegacy.data.examIds, ["jee_main"]);

  // Maps QBP record
  const qbp = fromQbpRecord({
    question_id: "qbp_101",
    question_text: "Find the pH of a $10^{-3}\\,\\text{M}$ HCl solution.",
    option_a: "1",
    option_b: "2",
    option_c: "3",
    option_d: "4",
    correct_answer: "C",
    detailed_solution: "$\\text{pH} = -\\log_{10}(10^{-3}) = 3$.",
    exam: "neet",
    subject: "Chemistry",
    topic: "Ionic Equilibrium",
    is_pyq: true,
    year: 2022,
  });
  const okQbp = QuestionSchema.safeParse(qbp);
  assert.equal(okQbp.success, true, "QBP record must normalize and pass schema");
  assert.equal(okQbp.data.id, "qbp_101");
  assert.equal(okQbp.data.options.length, 4);
  assert.equal(okQbp.data.isPyq, true);
  assert.equal(okQbp.data.pyqYear, 2022);
  assert.deepEqual(okQbp.data.examIds, ["neet_ug"]);

  // Smoke check companion schemas
  assert.equal(GenerationSpecSchema.safeParse({ examId: "jee_main", count: 10 }).success, true);
  assert.equal(QbpImportSchema.safeParse({ records: [] }).success, false);
  assert.equal(
    ReportQuestionSchema.safeParse({ questionId: "q1", reason: "wrong_answer", details: "Should be B" }).success,
    true
  );
  assert.ok(["npm", "fallback"].includes(depSources.zod));
});

test("2. Stage 1 checks: mathjs numerical, balanced unescaped LaTeX, options, and fuzzball duplicates (>87)", async () => {
  // Balanced unescaped $...$ LaTeX
  assert.equal(checkLatexBalanced("Cost is \\$5 and $x^2 + y^2 = r^2$.").ok, true);
  assert.equal(checkLatexBalanced("Unbalanced $x^2 + 1 = 0").ok, false);
  assert.equal(checkLatexBalanced("Block $$a^2 + b^2 = c^2$$ ok").ok, true);
  assert.equal(checkLatexBalanced("Unbalanced block $$a^2").ok, false);

  // Numerical check via mathjs / safe parser
  const n1 = checkNumericAnswer("\\frac{3}{2} + sqrt(4)");
  assert.equal(n1.ok, true);
  assert.ok(Math.abs(n1.value - 3.5) < 1e-6);

  const n2 = checkNumericAnswer("2 * pi");
  assert.equal(n2.ok, true);
  assert.ok(Math.abs(n2.value - 2 * Math.PI) < 1e-6);

  const nBad = checkNumericAnswer("process.exit(1)");
  assert.equal(nBad.ok, false, "Disallowed expression must fail numeric check");

  // Options format
  assert.equal(
    checkOptionsFormat({ questionType: "MCQ_SINGLE", options: ["A1", "B2", "C3", "D4"] }).ok,
    true
  );
  assert.equal(
    checkOptionsFormat({ questionType: "MCQ_SINGLE", options: ["Only", "Two"] }).ok,
    false
  );
  assert.equal(
    checkOptionsFormat({ questionType: "MCQ_SINGLE", options: ["Same", "Same", "C", "D"] }).ok,
    false
  );
  assert.equal(
    checkOptionsFormat({ questionType: "NUMERICAL", options: [] }).ok,
    true
  );

  // Duplicate detection (>87 flagged)
  const existing = [
    {
      id: "existing_1",
      stem: "A body of mass 2 kg is thrown vertically upward with initial speed 20 m/s. Find the maximum height reached.",
    },
  ];
  const nearDup = {
    id: "cand_1",
    stem: "A body of mass 2 kg is thrown vertically upward with initial speed 20 m/s. Calculate the maximum height reached.",
  };
  const distinct = {
    id: "cand_2",
    stem: "Calculate the molar conductivity of acetic acid at infinite dilution using Kohlrausch law.",
  };
  const dups = findDuplicates(nearDup, existing, 87);
  assert.equal(dups.length, 1, "Near-duplicate must be flagged above threshold 87");
  assert.equal(dups[0].id, "existing_1");
  assert.ok(dups[0].score >= 87);
  assert.equal(findDuplicates(distinct, existing, 87).length, 0);

  // Stage 1 combined check
  const s1Fail = runStage1Checks(
    {
      stem: "Broken $latex stem with missing dollar",
      questionType: "MCQ_SINGLE",
      options: ["1", "2", "3", "4"],
      answer: "A",
    },
    { existingQuestions: [] }
  );
  assert.equal(s1Fail.passed, false);

  // Stage 2 blind verifier receives ONLY index, questionType, stem, options (NEVER answer/solution)
  let capturedBlindPayload = null;
  const batchOut = await verifyQuestionBatch(
    [
      {
        id: "q_ok",
        questionType: "MCQ_SINGLE",
        stem: "What is the SI unit of electric charge?",
        options: ["Volt", "Coulomb", "Ampere", "Ohm"],
        answer: "B",
        solution: "Secret solution must never reach verifier",
      },
      {
        id: "q_uncertain",
        questionType: "NUMERICAL",
        stem: "Find the value of $3 + 4$.",
        options: [],
        answer: "7",
        solution: "Secret 7",
      },
    ],
    {
      apiKey: "test-key-mock",
      blindVerifyFn: async (items) => {
        capturedBlindPayload = items;
        return {
          results: [
            { index: 0, answer: "B", confidence: 0.95 },
            { index: 1, answer: "8", confidence: 0.55 },
          ],
        };
      },
    }
  );
  assert.ok(Array.isArray(capturedBlindPayload));
  for (const item of capturedBlindPayload) {
    assert.deepEqual(Object.keys(item).sort(), ["index", "options", "questionType", "stem"]);
    assert.equal("answer" in item, false);
    assert.equal("solution" in item, false);
  }
  assert.equal(batchOut.outcomes[0].status, "PASSED");
  assert.equal(batchOut.outcomes[0].publicationStatus, "approved");
  assert.equal(batchOut.outcomes[1].status, "UNCERTAIN");
  assert.equal(batchOut.outcomes[1].publicationStatus, "pending_review");
  assert.equal(batchOut.reviewTasks.length, 1);
});

test("3. Privacy guard: sanitizeForLlm and assertNoPii strip all student PII and tokens", () => {
  const dirty = {
    uid: "aBcDeFgHiJkLmNoPqRsTuVwXyZ12",
    email: "student@example.com",
    name: "Aarav Sharma",
    displayName: "Aarav",
    photoURL: "https://lh3.googleusercontent.com/avatar.png",
    phone: "+91 9876543210",
    token: "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIz",
    authorization: "Bearer secret_token_123456",
    accountMetadata: { createdAt: "2026-01-01" },
    nested: {
      prompt: "Help me john.doe@gmail.com with token Bearer mySecretToken123 and UID aBcDeFgHiJkLmNoPqRsTuVwXyZ12",
      examId: "jee_main",
      count: 5,
    },
  };

  assert.throws(() => assertNoPii(dirty), /PII guard blocked/i);

  const cleaned = sanitizeForLlm(dirty);
  assert.equal("uid" in cleaned, false);
  assert.equal("email" in cleaned, false);
  assert.equal("name" in cleaned, false);
  assert.equal("displayName" in cleaned, false);
  assert.equal("photoURL" in cleaned, false);
  assert.equal("phone" in cleaned, false);
  assert.equal("token" in cleaned, false);
  assert.equal("authorization" in cleaned, false);
  assert.equal("accountMetadata" in cleaned, false);
  assert.equal(cleaned.nested.examId, "jee_main");
  assert.equal(cleaned.nested.count, 5);
  assert.equal(cleaned.nested.prompt.includes("john.doe@gmail.com"), false);
  assert.equal(cleaned.nested.prompt.includes("mySecretToken123"), false);
  assert.equal(cleaned.nested.prompt.includes("aBcDeFgHiJkLmNoPqRsTuVwXyZ12"), false);
  assert.equal(assertNoPii(cleaned), true);
});

test("4. Auth: verifyUser & verifyAdmin handle 401/403/ok/case-insensitive/role claim/fail-closed prod", async () => {
  const mockDb = { collection: () => ({}) };

  // Unauthenticated
  const noTok = await verifyUser({ headers: {} }, { authAdmin: makeMockAuth(async () => ({})), db: mockDb });
  assert.equal(noTok.ok, false);
  assert.equal(noTok.status, 401);

  // Invalid token
  const badTok = await verifyUser(
    { headers: { authorization: "Bearer bad" } },
    {
      authAdmin: makeMockAuth(async () => {
        throw new Error("expired");
      }),
      db: mockDb,
    }
  );
  assert.equal(badTok.ok, false);
  assert.equal(badTok.status, 401);

  // Admin unauthenticated -> 401
  const admNoTok = await verifyAdmin({ headers: {} }, { authAdmin: makeMockAuth(async () => ({})), db: mockDb });
  assert.equal(admNoTok.ok, false);
  assert.equal(admNoTok.status, 401);

  // Non-admin email -> 403
  const nonAdmin = await verifyAdmin(
    { headers: { authorization: "Bearer user-tok" } },
    {
      authAdmin: makeMockAuth(async () => ({
        uid: "u1",
        email: "student@example.com",
        email_verified: true,
      })),
      db: mockDb,
      env: { ADMIN_EMAILS: "admin@paperai.in" },
    }
  );
  assert.equal(nonAdmin.ok, false);
  assert.equal(nonAdmin.status, 403);

  // Admin email case-insensitive -> ok
  const okAdminEmail = await verifyAdmin(
    { headers: { authorization: "Bearer admin-tok" } },
    {
      authAdmin: makeMockAuth(async () => ({
        uid: "u2",
        email: "AdMiN@PaperAI.IN",
        email_verified: true,
        name: "Owner",
      })),
      db: mockDb,
      env: { ADMIN_EMAILS: "admin@paperai.in" },
    }
  );
  assert.equal(okAdminEmail.ok, true);
  assert.equal(okAdminEmail.uid, "u2");

  // role: "admin" claim -> ok even if email not in list
  const okAdminClaim = await verifyAdmin(
    { headers: { authorization: "Bearer claim-tok" } },
    {
      authAdmin: makeMockAuth(async () => ({
        uid: "u3",
        email: "staff@other.org",
        role: "admin",
      })),
      db: mockDb,
      env: { ADMIN_EMAILS: "admin@paperai.in" },
    }
  );
  assert.equal(okAdminClaim.ok, true);

  // Fail-closed in production when ADMIN_EMAILS is unset
  assert.deepEqual(getAllowedAdminEmails({ NODE_ENV: "production" }), []);
  assert.deepEqual(getAllowedAdminEmails({ VERCEL_ENV: "production" }), []);
  const prodFailClosed = await verifyAdmin(
    { headers: { authorization: "Bearer dev-default-tok" } },
    {
      authAdmin: makeMockAuth(async () => ({
        uid: "u4",
        email: "adityagawande2709@gmail.com",
        email_verified: true,
      })),
      db: mockDb,
      env: { VERCEL_ENV: "production" },
    }
  );
  assert.equal(prodFailClosed.ok, false);
  assert.equal(prodFailClosed.status, 403);
});

test("5. marking.js scores MCQ_SINGLE, MCQ_MULTIPLE (partial/negative), and NUMERICAL tolerance", () => {
  // MCQ_SINGLE (JEE Main: +4 / -1 / 0)
  const mcq = { questionType: "MCQ_SINGLE", answer: "B", options: ["1", "2", "3", "4"] };
  assert.equal(scorePiQuestion("jee_main", mcq, "B").marks, 4);
  assert.equal(scorePiQuestion("jee_main", mcq, "A").marks, -1);
  assert.equal(scorePiQuestion("jee_main", mcq, "").marks, 0);

  // MHT-CET Maths (+2 / 0) vs Physics (+1 / 0)
  assert.equal(scorePiQuestion("mht_cet", { ...mcq, subjectId: "mathematics" }, "B").marks, 2);
  assert.equal(scorePiQuestion("mht_cet", { ...mcq, subjectId: "physics" }, "A").marks, 0);

  // MCQ_MULTIPLE (JEE Advanced: +4 full, partial +1/+2/+3, -2 wrong)
  const msq = { questionType: "MCQ_MULTIPLE", answer: ["A", "B", "C"], options: ["1", "2", "3", "4"] };
  assert.equal(scorePiQuestion("jee_advanced", msq, ["A", "B", "C"]).marks, 4);
  const partial1 = scorePiQuestion("jee_advanced", msq, ["A"]);
  assert.equal(partial1.partial, true);
  assert.equal(partial1.marks, 1);
  const partial2 = scorePiQuestion("jee_advanced", msq, ["A", "B"]);
  assert.equal(partial2.partial, true);
  assert.equal(partial2.marks, 2);
  const msqWrong = scorePiQuestion("jee_advanced", msq, ["A", "D"]);
  assert.equal(msqWrong.result, "wrong");
  assert.equal(msqWrong.marks, -2);

  // NUMERICAL tolerance via mathjs / safe parser
  const num = { questionType: "NUMERICAL", answer: "3.14", numericTolerance: 0.05 };
  assert.equal(scorePiQuestion("jee_main", num, "3.18").result, "correct");
  assert.equal(scorePiQuestion("jee_main", num, "pi").result, "correct");
  assert.equal(scorePiQuestion("jee_main", num, "3.5").marks, -1);
  assert.equal(scorePiQuestion("jee_advanced", num, "3.5").marks, 0);

  // Aggregate exam scoring
  const examRes = scorePiExam(
    "jee_main",
    [
      { id: "q1", subjectId: "physics", ...mcq },
      { id: "q2", subjectId: "chemistry", ...num },
    ],
    { q1: "B", q2: "3.15" }
  );
  assert.equal(examRes.score, 8);
  assert.equal(examRes.maxMarks, 8);
  assert.equal(examRes.accuracy, 100);
});

test("6. bkt.js updates probability and maps all 5 heat-map states", () => {
  const afterCorrect = updateBktMastery(0.25, true);
  const afterWrong = updateBktMastery(0.5, false);
  assert.ok(afterCorrect > 0.25, "Correct answer must raise mastery");
  assert.ok(afterWrong < 0.5, "Wrong answer must lower mastery");

  // All 5 states
  assert.equal(mapMasteryState(0.5, 0), "untouched");
  assert.equal(mapMasteryState(0.2, 2), "weak");
  assert.equal(mapMasteryState(0.52, 2), "improving");
  assert.equal(mapMasteryState(0.75, 2), "strong");
  assert.equal(mapMasteryState(0.9, 3), "mastered");
  assert.equal(mapMasteryState(0.9, 2), "strong", "Need >= 3 attempts for mastered");

  let m = null;
  for (let i = 0; i < 4; i++) {
    m = applyAttemptToMastery(m, {
      conceptId: "newtons_laws",
      subjectId: "physics",
      chapterId: "laws_of_motion",
      isCorrect: true,
      timeSec: 45,
      attemptedAt: "2026-12-20T10:00:00Z",
    });
  }
  assert.equal(m.attempts, 4);
  assert.equal(m.correct, 4);
  assert.equal(m.state, "mastered");
  assert.ok(m.pKnown >= 0.85);
});

test("7. nbq.js ranks candidates across all 6 learning modes", () => {
  const nowMs = Date.parse("2026-12-21T08:00:00Z");
  const candidates = [
    {
      id: "q_weak_high",
      examIds: ["jee_main"],
      subjectId: "physics",
      chapterId: "rotational_motion",
      conceptIds: ["c_weak"],
      difficulty: "easy",
      difficultyScore: 0.3,
      examWeightage: 0.95,
    },
    {
      id: "q_mastered_target",
      examIds: ["jee_main"],
      subjectId: "chemistry",
      chapterId: "electrochemistry",
      conceptIds: ["c_strong"],
      difficulty: "hard",
      difficultyScore: 0.85,
      examWeightage: 0.4,
    },
    {
      id: "q_due_mistake",
      examIds: ["jee_main"],
      subjectId: "mathematics",
      chapterId: "integration",
      conceptIds: ["c_due"],
      difficulty: "medium",
      difficultyScore: 0.55,
      examWeightage: 0.7,
    },
  ];
  const masteryMap = {
    c_weak: { conceptId: "c_weak", pKnown: 0.15, state: "weak", attempts: 3 },
    c_strong: { conceptId: "c_strong", pKnown: 0.92, state: "mastered", attempts: 6 },
    c_due: {
      conceptId: "c_due",
      pKnown: 0.45,
      state: "improving",
      attempts: 3,
      wrong: 2,
      nextReviewAt: "2026-12-10T00:00:00Z",
    },
  };
  const recentAttempts = [
    { questionId: "q_due_mistake", isCorrect: false, attemptedAt: "2026-12-15T00:00:00Z" },
  ];

  assert.equal(LEARNING_MODES.length, 6);
  for (const mode of LEARNING_MODES) {
    const ranked = rankCandidates(candidates, {
      mode,
      masteryMap,
      recentAttempts,
      target: { examId: "jee_main", subjectId: "chemistry", chapterId: "electrochemistry", difficulty: "hard" },
      nowMs,
    });
    assert.equal(ranked.length, 3, `Mode ${mode} must rank all candidates`);
    assert.ok(ranked[0].score >= ranked[1].score && ranked[1].score >= ranked[2].score);
    const next = selectNextQuestion(candidates, { mode, masteryMap, recentAttempts, nowMs });
    assert.ok(next && next.question && next.mode === mode);
  }

  // Specific mode signals
  const mistakeTop = selectNextQuestion(candidates, {
    mode: "mistake_focused",
    masteryMap,
    recentAttempts,
    nowMs,
  });
  assert.equal(mistakeTop.question.id, "q_due_mistake");

  const adaptiveTop = selectNextQuestion(candidates, {
    mode: "adaptive",
    masteryMap,
    recentAttempts,
    nowMs,
  });
  assert.equal(adaptiveTop.question.id, "q_weak_high");

  const recs = buildRecommendations({ candidates, masteryMap, recentAttempts, nowMs });
  assert.ok(LEARNING_MODES.includes(recs.recommendedMode));
  assert.ok(recs.weakConcepts.length >= 1);
  assert.ok(recs.dueRevisions.length >= 1);
});

test("8. api/v1/index.js & api/v1/admin/index.js resolve static routes before :id, reject traversal, return 404/401", async () => {
  // Student/Pi router (api/v1/index.js) must NOT match admin/* routes
  assert.equal(resolvePiRoute({ query: { __piPath: "admin/questions" } }), null);
  assert.equal(resolvePiRoute({ query: { __piPath: "admin/questions/promote" } }), null);
  assert.equal(resolvePiRoute({ query: { __piPath: "admin/review-tasks" } }), null);
  assert.equal(resolvePiRoute({ query: { __piPath: "admin/taxonomy" } }), null);

  // Student/Pi static and parameterized session routes
  for (const p of [
    "requests/interpret",
    "questions/retrieve",
    "questions/generate",
    "questions/verify",
    "questions/report",
    "tests/generate",
    "sessions",
    "sessions/start",
    "students/profile",
    "students/attempts",
    "students/mastery",
    "learning/next-question",
    "learning/recommendations",
  ]) {
    const m = resolvePiRoute({ query: { __piPath: p } });
    assert.ok(m, `Expected student Pi match for ${p}`);
    assert.equal(m.route, p);
  }
  const sessGet = resolvePiRoute({ query: { __piPath: "sessions/sess_123" } });
  assert.equal(sessGet?.route, "sessions/:id");
  assert.equal(sessGet?.params.id, "sess_123");
  const sessViolation = resolvePiRoute({ query: { __piPath: "sessions/sess_123/violation" } });
  assert.equal(sessViolation?.route, "sessions/:id/violation");
  const sessSubmit = resolvePiRoute({ query: { __piPath: "sessions/sess_123/submit" } });
  assert.equal(sessSubmit?.route, "sessions/:id/submit");

  assert.equal(resolvePiRoute({ query: { __piPath: "does/not/exist" } }), null);
  assert.equal(resolvePiRoute({ query: { __piPath: "sessions/../secret" } }), null);
  assert.equal(resolvePiRoute({ query: { __piPath: "sessions/__proto__" } }), null);

  const pi404 = makeMockRes();
  await apiV1Handler({ method: "GET", headers: {}, query: { __piPath: "unknown/route" } }, pi404);
  assert.equal(pi404.statusCode, 404);

  const pi401 = makeMockRes();
  await apiV1Handler({ method: "POST", headers: {}, query: { __piPath: "tests/generate" } }, pi401);
  assert.equal(pi401.statusCode, 401);

  // Admin router (api/v1/admin/index.js) resolves static routes before :id
  for (const action of ["promote", "bulk", "verify", "import", "export"]) {
    const m = resolveAdminPiRoute({ query: { __piPath: `questions/${action}` } });
    assert.ok(m, `Expected admin match for questions/${action}`);
    assert.equal(m.route, `admin/questions/${action}`);
    assert.equal(Object.keys(m.params).length, 0);
  }

  const item = resolveAdminPiRoute({ query: { __piPath: "questions/q_12345" } });
  assert.equal(item?.route, "admin/questions/:id");
  assert.equal(item?.params.id, "q_12345");

  assert.equal(resolveAdminPiRoute({ query: { __piPath: "review-tasks" } })?.route, "admin/review-tasks");
  assert.equal(resolveAdminPiRoute({ query: { __piPath: "review-tasks/rt_1" } })?.route, "admin/review-tasks/:id");
  assert.equal(resolveAdminPiRoute({ query: { __piPath: "taxonomy" } })?.route, "admin/taxonomy");
  assert.equal(resolveAdminPiRoute({ query: { __piPath: "taxonomy/exams" } })?.route, "admin/taxonomy/:kind");
  assert.equal(resolveAdminPiRoute({ query: { __piPath: "sources/src_1" } })?.route, "admin/sources/:id");

  assert.equal(resolveAdminPiRoute({ query: { __piPath: "does/not/exist" } }), null);
  assert.equal(resolveAdminPiRoute({ query: { __piPath: "questions/../secret" } }), null);
  assert.equal(resolveAdminPiRoute({ query: { __piPath: "questions/__proto__" } }), null);

  // Unknown admin route returns 404
  const res404 = makeMockRes();
  await adminApiHandler({ method: "GET", headers: {}, query: { __piPath: "unknown/route" } }, res404);
  assert.equal(res404.statusCode, 404);

  // Unauthenticated admin route returns 401
  const res401 = makeMockRes();
  await adminApiHandler({ method: "GET", headers: {}, query: { __piPath: "questions" } }, res401);
  assert.equal(res401.statusCode, 401);

  // CSV formula injection escaping
  assert.equal(csvEscapeCell("=SUM(A1:A2)"), `"'=SUM(A1:A2)"`);
  assert.equal(csvEscapeCell("  +cmd|'/C calc'"), `"'  +cmd|'/C calc'"`);
  assert.equal(csvEscapeCell("@evil"), `"'@evil"`);
  assert.equal(csvEscapeCell("normal \"text\""), `"normal ""text"""`);
});

test("9. vercel.json rewrite order, function count <= 12, and strict CSP SHA-256 script hashes", () => {
  const vj = JSON.parse(readRepoFile("vercel.json"));
  const rewrites = vj.rewrites || [];
  const adminWildcardIdx = rewrites.findIndex(
    (r) => r.source === "/api/v1/admin/(.*)" && String(r.destination).includes("/api/v1/admin/index")
  );
  const piWildcardIdx = rewrites.findIndex(
    (r) => r.source === "/api/v1/(.*)" && String(r.destination).includes("/api/v1/index")
  );
  assert.ok(adminWildcardIdx !== -1, "vercel.json must rewrite /api/v1/admin/(.*) to /api/v1/admin/index");
  assert.ok(piWildcardIdx !== -1, "vercel.json must rewrite /api/v1/(.*) to /api/v1/index");
  assert.ok(adminWildcardIdx < piWildcardIdx, "/api/v1/admin/(.*) rewrite MUST precede /api/v1/(.*)");
  assert.equal(vj.functions?.["api/v1/index.js"]?.maxDuration, 60);
  assert.equal(vj.functions?.["api/v1/admin/index.js"]?.maxDuration, 60);

  // Count Vercel functions (exclude _lib and _handlers dirs which Vercel ignores)
  const apiFiles = [];
  function walkApi(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith("_")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkApi(full);
      else if (/\.(js|mjs|cjs)$/.test(ent.name)) apiFiles.push(path.relative(REPO_ROOT, full));
    }
  }
  walkApi(path.join(REPO_ROOT, "api"));
  assert.ok(apiFiles.length <= 12, `Expected <= 12 Vercel functions, found ${apiFiles.length}: ${apiFiles.join(", ")}`);

  const csp = vj.headers[0].headers.find((h) => h.key === "Content-Security-Policy")?.value || "";
  const scriptSrc = csp.match(/script-src[^;]+/)?.[0] || "";
  assert.equal(scriptSrc.includes("'unsafe-inline'"), false, "CSP script-src must forbid 'unsafe-inline'");
  const hashes = new Set([...scriptSrc.matchAll(/'(sha256-[^']+)'/g)].map((m) => m[1]));
  assert.ok(hashes.size >= 30, "CSP must preserve sha256 script hashes");

  // Verify every inline <script> in admin.html and generator/practice HTMLs matches a CSP hash
  for (const file of ["admin.html", "jee-generator.html", "neet-generator.html", "mht-cet-generator.html", "practice.html"]) {
    const html = readRepoFile(file);
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m;
    let count = 0;
    while ((m = re.exec(html)) !== null) {
      const attrs = m[1];
      const body = m[2];
      if (!/\bsrc\s*=/i.test(attrs) && body.trim().length > 0) {
        count += 1;
        const hash = "sha256-" + crypto.createHash("sha256").update(body, "utf8").digest("base64");
        assert.equal(hashes.has(hash), true, `Broken CSP hash in ${file}: ${hash}`);
      }
    }
    assert.ok(count >= 1, `Expected inline scripts checked in ${file}`);
  }
});

test("10. firestore.rules locks new collections and firestore.indexes.json has new composite indexes", () => {
  const rules = readRepoFile("firestore.rules");
  const lockedCollections = [
    "exams",
    "subjects",
    "chapters",
    "concepts",
    "syllabus_versions",
    "questions",
    "question_variants",
    "sources",
    "review_tasks",
    "model_evaluations",
    "exam_sessions",
  ];
  for (const col of lockedCollections) {
    const re = new RegExp(`match\\s+/${col}/\\{[^}]+\\}\\s*\\{[\\s\\S]*?allow\\s+write:\\s*if\\s*false;`);
    assert.equal(re.test(rules), true, `firestore.rules must deny client writes on /${col}`);
  }
  assert.match(rules, /match\s+\/mastery\/\{conceptId\}[\s\S]*?allow\s+write:\s*if\s*false;/);
  assert.match(rules, /match\s+\/answerKeyMap\/\{docId\}[\s\S]*?allow\s+read,\s*write:\s*if\s*false;/);
  assert.match(rules, /allow\s+list:\s*if\s+isAdmin\(\);/);
  // Existing protections preserved
  assert.match(rules, /match\s+\/questionBank\/\{hash\}[\s\S]*?allow\s+read,\s*write:\s*if\s*false;/);
  assert.match(rules, /match\s+\/\{document=\*\*\}[\s\S]*?allow\s+read,\s*write:\s*if\s*false;/);

  const indexes = JSON.parse(readRepoFile("firestore.indexes.json"));
  const groups = new Set((indexes.indexes || []).map((i) => i.collectionGroup));
  assert.equal(groups.has("questionBank"), true);
  assert.equal(groups.has("questions"), true);
  assert.equal(groups.has("question_variants"), true);
  assert.equal(groups.has("review_tasks"), true);
  const hasFullQuestionsIndex = indexes.indexes.some(
    (i) =>
      i.collectionGroup === "questions" &&
      i.fields.some((f) => f.fieldPath === "examIds" && f.arrayConfig === "CONTAINS") &&
      i.fields.some((f) => f.fieldPath === "chapterId") &&
      i.fields.some((f) => f.fieldPath === "difficulty")
  );
  assert.equal(hasFullQuestionsIndex, true, "Missing composite index on questions");
});

test("11. admin.html UI structure, modals, preserved sections, and zero hardcoded secrets", () => {
  const adminHtml = readRepoFile("admin.html");
  assert.equal(adminHtml.includes("Question Bank"), true);
  assert.equal(adminHtml.includes("Review Queue"), true);
  assert.equal(adminHtml.includes("Taxonomy &amp; Sources") || adminHtml.includes("Taxonomy & Sources"), true);
  assert.equal(adminHtml.includes("piQuestionModal"), true, "Split-Screen Modal missing");
  assert.equal(adminHtml.includes("piImportModal"), true, "Import Modal missing");
  assert.equal(adminHtml.includes("piDeleteModal"), true, "Delete/Archive Modal missing");
  assert.equal(adminHtml.includes("const ADMIN_EMAILS"), false, "Hardcoded ADMIN_EMAILS forbidden");
  // Existing Overview/Charts/User Directory/Student Dossier preserved
  assert.equal(adminHtml.includes("Overview &amp; Users"), true);
  assert.equal(adminHtml.includes("User Directory"), true);
  assert.equal(adminHtml.toLowerCase().includes("dossier"), true);
  assert.equal(adminHtml.toLowerCase().includes("chart"), true);

  // Secret scan across all new/touched Pi files
  const scanRoots = [
    "lib/pi",
    "lib/shared",
    "api/v1",
    "scripts/seed-taxonomy.mjs",
    "scripts/import-qbp.mjs",
    "js/admin-bank.js",
    "js/mathjax-config.js",
    "js/pi-config.js",
    "js/pi-client.js",
    "admin.html",
    "jee-generator.html",
    "neet-generator.html",
    "mht-cet-generator.html",
    "practice.html",
    ".env.example",
  ];
  const secretPatterns = [
    /gsk_[A-Za-z0-9]{10,}/,
    /AIzaSy[A-Za-z0-9_-]{20,}/,
    /sk-[A-Za-z0-9_-]{20,}/,
    /"private_key"\s*:\s*"-----BEGIN/,
  ];
  function walk(p, out = []) {
    const abs = path.join(REPO_ROOT, p);
    if (!fs.existsSync(abs)) return out;
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      for (const ent of fs.readdirSync(abs)) walk(path.join(p, ent), out);
    } else {
      out.push(p);
    }
    return out;
  }
  for (const rel of scanRoots.flatMap((r) => walk(r))) {
    const content = readRepoFile(rel);
    for (const re of secretPatterns) {
      assert.equal(re.test(content), false, `Potential secret matched ${re} in ${rel}`);
    }
  }
});

test("12. Frontend Pi config and client SSE/JSON/fallback helpers", () => {
  assert.equal(ENGINE_MODE, "pi");
  assert.equal(BANK_RATIO, 0.7);
  assert.equal(API_BASE, "/api/v1");
  assert.equal(ALLOW_BANK_ONLY_FALLBACK, true);

  const sse = parseSseChunk('event: selecting\ndata: {"step":"selecting","count":14}\n\n');
  assert.ok(sse);
  assert.equal(sse.event, "selecting");
  assert.equal(sse.data.count, 14);

  const norm = normalizePiGenerationResponse({
    sessionId: "sess_1",
    questions: [{ id: "q1", stem: "Test?", options: ["A", "B", "C", "D"], questionType: "MCQ_SINGLE" }],
    composition: { bank: 14, ai: 6 },
    fallbackMode: "bank_only",
    warning: "Rate limit hit",
  });
  assert.equal(norm.sessionId, "sess_1");
  assert.equal(norm.composition.bankOnly, true);
  assert.equal(norm.fallbackNotice, "Rate limit hit");
  assert.equal(formatCompositionText({ bank: 14, ai: 6 }), "14 Verified Bank · 6 Verified AI");
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  DEFAULT_GEMINI_MODEL,
  HOURLY_BYOK_SESSION_CAP,
  DAILY_TEST_XP_CAP,
  BYOK_WRITES_TO_BANK,
} from "../js/config.js";
import {
  saveByokLocal,
  getByokKey,
  getByokModel,
  isByokActive,
  clearByokKey,
  shouldSendByokForPath,
  getByokRequestHeaders,
} from "../js/byok.js";
import { isValidByokModel, enforceHourlySessionCap } from "../api/_lib/byok.js";
import { callGemini, GeminiError } from "../api/_lib/gemini.js";
import { validateByokWithGoogle } from "../api/byok-validate.js";
import { runSessionStart } from "../api/_handlers/session-start.js";
import { runGenerateBatch } from "../api/generate-batch.js";
import { runVerifyBatch } from "../api/verify-batch.js";
import { getOrGenerateChapterSummaryWithDeps } from "../api/chapter-summary.js";
import { awardTestRewards } from "../api/_lib/rewards.js";

function createInMemoryDb(initial = {}) {
  const store = new Map();
  const writes = [];
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, structuredClone(v));
  }

  function makeDocRef(docPath) {
    return {
      id: docPath.split("/").pop(),
      path: docPath,
      async get() {
        const data = store.get(docPath);
        return {
          id: docPath.split("/").pop(),
          exists: data !== undefined,
          data: () => (data !== undefined ? structuredClone(data) : undefined),
        };
      },
      async set(val, opts = {}) {
        writes.push({ path: docPath, data: structuredClone(val) });
        const prev = opts.merge && store.has(docPath) ? structuredClone(store.get(docPath)) : {};
        store.set(docPath, { ...prev, ...structuredClone(val) });
      },
      collection(subName) {
        return makeColRef(`${docPath}/${subName}`);
      },
    };
  }

  function makeColRef(colPath) {
    return {
      doc(id) {
        return makeDocRef(`${colPath}/${id}`);
      },
      limit() {
        return {
          async get() {
            return { empty: true, docs: [] };
          },
        };
      },
      orderBy() {
        return {
          limit() {
            return {
              async get() {
                return { empty: true, docs: [] };
              },
            };
          },
        };
      },
    };
  }

  return {
    store,
    writes,
    collection: makeColRef,
    async runTransaction(fn) {
      return fn({
        async get(ref) {
          return ref.get();
        },
        set(ref, data, opts) {
          return ref.set(data, opts);
        },
      });
    },
  };
}

function createMemoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
}

test("BYOK model & key validation supports AIza and AQ. keys and rejects path traversal", async () => {
  const { isValidByokKey } = await import("../api/_lib/byok.js");
  assert.equal(isValidByokKey("AIzaSyValidStudentKey1234567890"), true);
  assert.equal(isValidByokKey("AQ.Ab8RN6Lxyz1234567890_abcdef-GHI"), true);
  assert.equal(isValidByokKey("AQ.short"), false);
  assert.equal(isValidByokKey("bad key with spaces 1234567890"), false);

  assert.equal(isValidByokModel("gemini-3.5-flash-lite"), true);
  assert.equal(isValidByokModel("gemini-2.5-pro"), true);
  assert.equal(isValidByokModel("gemini-2.5-flash/../../evil"), false);
  assert.equal(isValidByokModel("gemini-2.5-flash?alt=json"), false);
  assert.equal(isValidByokModel("gpt-4o"), false);
  assert.equal(isValidByokModel(""), false);
});

test("byok-validate handles valid key, invalid key, blocked key, no models, and rate limit cleanly", async () => {
  const validRes = await validateByokWithGoogle(
    { headers: { "x-user-gemini-key": "AIzaSyValidStudentKey1234567890" } },
    {
      fetchFn: async (url, init) => {
        assert.equal(url.includes("AIzaSyValidStudentKey"), false, "Key must never appear in URL");
        assert.equal(init.headers["x-goog-api-key"], "AIzaSyValidStudentKey1234567890");
        return new Response(
          JSON.stringify({
            models: [
              { name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemini-3.5-flash-lite", displayName: "Gemini 3.5 Flash-Lite", supportedGenerationMethods: ["generateContent"] },
              { name: "models/embedding-001", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
            ],
          }),
          { status: 200 }
        );
      },
    }
  );
  assert.equal(validRes.status, 200);
  assert.equal(validRes.body.ok, true);
  assert.equal(validRes.body.recommended, "gemini-3.5-flash-lite");
  assert.deepEqual(
    validRes.body.models.map((m) => m.id),
    ["gemini-3.5-flash-lite", "gemini-2.5-pro"]
  );

  const badKey = await validateByokWithGoogle(
    { headers: { "x-user-gemini-key": "AIzaSyBadStudentKey12345678901" } },
    {
      fetchFn: async () =>
        new Response(JSON.stringify({ error: { message: "API key not valid. Please pass a valid API key." } }), {
          status: 400,
        }),
    }
  );
  assert.equal(badKey.status, 400);
  assert.equal(badKey.body.code, "INVALID_KEY");

  const blocked = await validateByokWithGoogle(
    { headers: { "x-user-gemini-key": "AIzaSyBlockedKey123456789012" } },
    {
      fetchFn: async () =>
        new Response(JSON.stringify({ error: { message: "PERMISSION_DENIED" } }), { status: 403 }),
    }
  );
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, "KEY_BLOCKED");

  const noModels = await validateByokWithGoogle(
    { headers: { "x-user-gemini-key": "AIzaSyEmptyModels123456789012" } },
    {
      fetchFn: async () => new Response(JSON.stringify({ models: [] }), { status: 200 }),
    }
  );
  assert.equal(noModels.status, 400);
  assert.equal(noModels.body.code, "NO_MODELS");

  const limited = await validateByokWithGoogle(
    { headers: { "x-user-gemini-key": "AIzaSyRateLimitKey12345678901" } },
    {
      fetchFn: async () => new Response(JSON.stringify({ error: { message: "Too many requests" } }), { status: 429 }),
    }
  );
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, "RATE_LIMITED");
});

test("Strict keyMode separation & ZERO secret leak across session/generate/verify/summary", async () => {
  const SECRET_STUDENT_KEY = "AIzaSyULTRA_SECRET_BYOK_KEY_987654";
  const SECRET_SHARED_KEY = "AIzaSyOWNER_SHARED_KEY_DO_NOT_USE_123";

  const logs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...a) => logs.push(a.join(" "));
  console.warn = (...a) => logs.push(a.join(" "));
  console.error = (...a) => logs.push(a.join(" "));

  const prevSharedKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = SECRET_SHARED_KEY;

  const t0 = Date.parse("2026-12-08T10:00:00Z");
  const db = createInMemoryDb({
    // Already exhausted shared quota (5 / 5 used)
    "users/u_byok": { testCount: 5, firstTestTimestamp: t0 - 1000 },
  });

  try {
    // 1. BYOK session skips shared quota of 5 and stores ONLY keyMode + model (never key)
    const startRes = await runSessionStart(
      {
        db,
        uid: "u_byok",
        now: t0,
        req: {
          headers: {
            "x-user-gemini-key": SECRET_STUDENT_KEY,
            "x-user-gemini-model": "gemini-2.5-pro",
          },
        },
        body: {
          exam: "jee",
          classStd: "Class 12th",
          numQuestions: 10,
          subjects: { Physics: ["Electrostatics"] },
        },
      },
      {
        readSeenIdsFn: async () => [],
        appendSeenIdsFn: async () => {},
        queryBankQuestionsFn: async () => [],
        markBankQuestionsServedFn: async () => {},
      }
    );
    assert.equal(startRes.status, 200);
    assert.equal(startRes.body.keyMode, "byok");
    assert.equal(startRes.body.model, "gemini-2.5-pro");

    // 2. Missing key in a BYOK session MUST fail 401 without falling back to shared key
    const missingKeyGen = await runGenerateBatch(
      {
        db,
        uid: "u_byok",
        nowMs: t0,
        req: { headers: {} },
        body: { sessionId: startRes.body.sessionId, batchIndex: 0 },
      },
      {
        callGeminiFn: async () => {
          throw new Error("callGeminiFn must NEVER be reached without BYOK header!");
        },
      }
    );
    assert.equal(missingKeyGen.status, 401);
    assert.equal(missingKeyGen.body.invalidKey, true);

    // 3. Valid BYOK generate-batch calls Gemini with student key & NEVER touches shared key
    const genRes = await runGenerateBatch(
      {
        db,
        uid: "u_byok",
        nowMs: t0,
        req: {
          headers: {
            "x-user-gemini-key": SECRET_STUDENT_KEY,
            "x-user-gemini-model": "gemini-2.5-pro",
          },
        },
        body: { sessionId: startRes.body.sessionId, batchIndex: 0 },
      },
      {
        callGeminiFn: async (_p, _s, opts) => {
          assert.equal(opts.keyMode, "byok");
          assert.equal(opts.apiKey, SECRET_STUDENT_KEY);
          assert.equal(opts.model, "gemini-2.5-pro");
          return {
            questions: [
              {
                subject: "Physics",
                topic: "Electrostatics",
                type: "MCQ_SINGLE",
                question: "Unit of permittivity is?",
                options: ["C2/Nm2", "Nm2/C2", "F/m2", "V/m"],
                correctAnswer: "A",
                explanation: "Coulomb's law constant",
                difficulty: "Moderate",
              },
            ],
          };
        },
        consumeBudgetFn: async () => {
          throw new Error("Shared Gemini budget must NOT be consumed in BYOK mode!");
        },
      }
    );
    assert.equal(genRes.status, 200);

    // 4. BYOK verify-batch respects BYOK_WRITES_TO_BANK = false (no shared bank write)
    let bankWrites = 0;
    const verRes = await runVerifyBatch(
      {
        db,
        uid: "u_byok",
        nowMs: t0,
        req: {
          headers: {
            "x-user-gemini-key": SECRET_STUDENT_KEY,
            "x-user-gemini-model": "gemini-2.5-pro",
          },
        },
        body: { sessionId: startRes.body.sessionId, batchIndex: 0 },
      },
      {
        callGeminiFn: async (_p, _s, opts) => {
          assert.equal(opts.keyMode, "byok");
          assert.equal(opts.apiKey, SECRET_STUDENT_KEY);
          return { results: [{ index: 0, verdict: "accept", solvedAnswer: "A" }] };
        },
        saveVerifiedFn: async () => {
          bankWrites += 1;
        },
        recordStatsFn: async () => {
          bankWrites += 1;
        },
      }
    );
    assert.equal(verRes.status, 200);
    assert.equal(BYOK_WRITES_TO_BANK, false);
    assert.equal(bankWrites, 0);

    // 5. Shared session ignores any BYOK headers passed by client
    const sharedDb = createInMemoryDb({
      "users/u_shared": { testCount: 0, firstTestTimestamp: t0 },
    });
    const sharedStart = await runSessionStart(
      {
        db: sharedDb,
        uid: "u_shared",
        now: t0,
        req: { headers: {} },
        body: {
          exam: "jee",
          classStd: "Class 12th",
          numQuestions: 10,
          subjects: { Physics: ["Electrostatics"] },
        },
      },
      {
        readSeenIdsFn: async () => [],
        appendSeenIdsFn: async () => {},
        queryBankQuestionsFn: async () => [],
        markBankQuestionsServedFn: async () => {},
      }
    );
    assert.equal(sharedStart.body.keyMode, "shared");

    await runGenerateBatch(
      {
        db: sharedDb,
        uid: "u_shared",
        nowMs: t0,
        req: {
          headers: {
            "x-user-gemini-key": SECRET_STUDENT_KEY,
            "x-user-gemini-model": "gemini-2.5-pro",
          },
        },
        body: { sessionId: sharedStart.body.sessionId, batchIndex: 0 },
      },
      {
        callGeminiFn: async (_p, _s, opts) => {
          assert.equal(opts.keyMode, "shared");
          assert.equal(opts.apiKey, undefined);
          return { questions: [{ subject: "Physics", topic: "Electrostatics", type: "MCQ_SINGLE", question: "Q1?", options: ["1","2","3","4"], correctAnswer: "A", explanation: "E" }] };
        },
      }
    );

    // 6. Chapter summary in BYOK mode never caches into topicSummaries
    const sumRes = await getOrGenerateChapterSummaryWithDeps({
      db,
      uid: "u_byok",
      exam: "jee",
      subject: "Physics",
      chapter: "Electrostatics",
      sheet: true,
      req: { headers: { "x-user-gemini-key": SECRET_STUDENT_KEY } },
      callGeminiFn: async (_p, _s, opts) => {
        assert.equal(opts.keyMode, "byok");
        return { bullets: ["B1"], coreConcepts: ["C1"], keyFormulas: ["$F=kq_1q_2/r^2$"], commonPitfalls: ["P1"] };
      },
    });
    assert.equal(sumRes.status, 200);
    assert.equal(db.store.has("topicSummaries/jee_physics_electrostatics"), false);

    // 7. Key string MUST NOT appear in any log or Firestore write or response JSON
    const serializedWrites = JSON.stringify(db.writes);
    const serializedLogs = logs.join("\n");
    const serializedResponses = JSON.stringify({ startRes, missingKeyGen, genRes, verRes, sumRes });
    assert.equal(serializedWrites.includes(SECRET_STUDENT_KEY), false, "Student key leaked into Firestore write!");
    assert.equal(serializedLogs.includes(SECRET_STUDENT_KEY), false, "Student key leaked into console logs!");
    assert.equal(serializedResponses.includes(SECRET_STUDENT_KEY), false, "Student key leaked into API response!");
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    if (prevSharedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevSharedKey;
  }
});

test("callGemini BYOK mode never reads shared GEMINI_API_KEY and retries without schema on 400 schema error", async () => {
  const prevShared = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "AIzaSySHARED_KEY_MUST_NOT_BE_READ";
  const origFetch = globalThis.fetch;
  let calls = 0;

  globalThis.fetch = async (url, init) => {
    calls += 1;
    assert.equal(init.headers["x-goog-api-key"], "AIzaSyBYOK_COMPAT_KEY_12345");
    assert.equal(url.includes("AIzaSy"), false);
    const body = JSON.parse(init.body);
    if (calls === 1) {
      assert.ok(body.generationConfig.responseSchema);
      return new Response(
        JSON.stringify({ error: { message: "response_schema is not supported for this model" } }),
        { status: 400 }
      );
    }
    assert.equal(body.generationConfig.responseSchema, undefined);
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ questions: [{ ok: true }] }) }] } }],
      }),
      { status: 200 }
    );
  };

  try {
    const out = await callGemini("Generate JSON", { type: "OBJECT" }, {
      keyMode: "byok",
      apiKey: "AIzaSyBYOK_COMPAT_KEY_12345",
      model: "gemini-2.5-flash-lite",
      maxRetries: 1,
    });
    assert.equal(calls, 2);
    assert.deepEqual(out, { questions: [{ ok: true }] });

    await assert.rejects(
      () => callGemini("No key", null, { keyMode: "byok", apiKey: "", model: DEFAULT_GEMINI_MODEL }),
      (err) => err instanceof GeminiError && err.statusCode === 401 && err.invalidKey === true
    );
  } finally {
    globalThis.fetch = origFetch;
    if (prevShared === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevShared;
  }
});

test("Hourly session cap (20/hr) and DAILY_TEST_XP_CAP (200/day) enforce limits atomically", async () => {
  const t0 = Date.parse("2026-12-08T12:00:00Z");
  const db = createInMemoryDb();

  for (let i = 1; i <= HOURLY_BYOK_SESSION_CAP; i++) {
    const h = await enforceHourlySessionCap(db, "u_cap", { cap: HOURLY_BYOK_SESSION_CAP, nowMs: t0 + i * 1000 });
    assert.equal(h.allowed, true);
  }
  const blocked = await enforceHourlySessionCap(db, "u_cap", {
    cap: HOURLY_BYOK_SESSION_CAP,
    nowMs: t0 + 30_000,
  });
  assert.equal(blocked.allowed, false);

  // Resets cleanly after 1 hour
  const reset = await enforceHourlySessionCap(db, "u_cap", {
    cap: HOURLY_BYOK_SESSION_CAP,
    nowMs: t0 + 61 * 60 * 1000,
  });
  assert.equal(reset.allowed, true);
  assert.equal(reset.used, 1);

  // Daily test XP cap (200 XP/day)
  let totalPaid = 0;
  let lastWeekXp = 0;
  for (let i = 0; i < 6; i++) {
    const rw = await awardTestRewards(db, "u_xp", {
      examKey: "jee",
      totalQuestions: 30,
      attempted: 30,
      correctCount: 30,
      accuracy: 100,
      avgSecPerQ: 20,
      benchmarkSecPerQ: 60,
      mode: "daily",
      nowMs: t0 + i * 60_000,
    });
    totalPaid += rw.xpAwarded;
    lastWeekXp = rw.xpWeek;
  }
  assert.equal(totalPaid, DAILY_TEST_XP_CAP);
  assert.equal(lastWeekXp, DAILY_TEST_XP_CAP);
});

test("js/byok.js respects sessionStorage default vs localStorage opt-in and sign-out clearing", () => {
  const prevSS = globalThis.sessionStorage;
  const prevLS = globalThis.localStorage;
  globalThis.sessionStorage = createMemoryStorage();
  globalThis.localStorage = createMemoryStorage();

  try {
    saveByokLocal({ key: "AIzaSyTabOnlyKey1234567890", model: "gemini-2.5-flash", remember: false });
    assert.equal(isByokActive(), true);
    assert.equal(getByokKey(), "AIzaSyTabOnlyKey1234567890");
    assert.equal(globalThis.localStorage.getItem("paper_byok_gemini_key"), null);
    assert.equal(globalThis.sessionStorage.getItem("paper_byok_gemini_key"), "AIzaSyTabOnlyKey1234567890");

    assert.equal(shouldSendByokForPath("/api/session-start"), true);
    assert.equal(shouldSendByokForPath("/api/exam-submit"), false);
    assert.equal(getByokRequestHeaders()["X-User-Gemini-Model"], "gemini-2.5-flash");

    saveByokLocal({ key: "AIzaSyRememberedKey1234567", model: "gemini-3.5-flash-lite", remember: true });
    assert.equal(globalThis.sessionStorage.getItem("paper_byok_gemini_key"), null);
    assert.equal(globalThis.localStorage.getItem("paper_byok_gemini_key"), "AIzaSyRememberedKey1234567");
    assert.equal(getByokModel(), "gemini-3.5-flash-lite");

    clearByokKey();
    assert.equal(isByokActive(), false);
    assert.equal(getByokKey(), "");
    assert.deepEqual(getByokRequestHeaders(), {});
  } finally {
    globalThis.sessionStorage = prevSS;
    globalThis.localStorage = prevLS;
  }
});

test("profile.html, practice.html, firestore.rules, and docs/BYOK.md enforce BYOK UX & security rules", () => {
  const profileHtml = fs.readFileSync("profile.html", "utf8");
  assert.match(profileHtml, /id="ai-settings"/);
  assert.match(profileHtml, /id="byokUseOwnToggle"/);
  assert.match(profileHtml, /id="byokTestSaveBtn"/);
  assert.match(profileHtml, /id="byokModelSelect"/);
  assert.match(profileHtml, /id="byokRememberCheck"/);
  assert.match(profileHtml, /id="byokRemoveBtn"/);

  const practiceHtml = fs.readFileSync("practice.html", "utf8");
  assert.match(practiceHtml, /id="practiceKeySourceChip"/);
  assert.match(practiceHtml, /Use my own key for unlimited tests/);
  assert.match(practiceHtml, /Unlimited with your key/);

  const rules = fs.readFileSync("firestore.rules", "utf8");
  assert.match(rules, /match \/profile\/aiSettings[\s\S]*?hasOnly\(\['useOwnKey', 'model', 'updatedAt'\]\)/);

  const docSrc = fs.readFileSync("docs/BYOK.md", "utf8");
  assert.match(docSrc, /sessionStorage/);
  assert.match(docSrc, /Content-Security-Policy/i);
});

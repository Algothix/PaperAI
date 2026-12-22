import test from "node:test";
import assert from "node:assert/strict";

import { authenticateRequest } from "../api/_lib/auth.js";
import sessionStartHandler from "../api/_handlers/session-start.js";
import generateBatchHandler from "../api/generate-batch.js";
import {
  getSystemPrompt,
  getResponseSchema,
  buildGenerationPrompt,
  normalizeQuestions,
} from "../api/_lib/prompts.js";
import { hashQuestion, normalizeQuestionText } from "../api/_lib/bank.js";
import { callGemini, GeminiError } from "../api/_lib/gemini.js";

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(c) {
      this.statusCode = c;
      return this;
    },
    send(b) {
      this.body = b;
      return this;
    },
  };
}

test("authenticateRequest rejects missing Bearer token with 401 and sets strict CORS", async () => {
  process.env.ALLOWED_ORIGIN = "https://paperai.example";
  const res = createMockRes();
  const auth = await authenticateRequest(
    { method: "POST", headers: { origin: "https://paperai.example" }, body: {} },
    res
  );
  assert.equal(auth.ok, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.headers["Access-Control-Allow-Origin"], "https://paperai.example");
  assert.notEqual(res.headers["Access-Control-Allow-Origin"], "*");
  assert.equal(res.headers["Cache-Control"], "no-store");
});

test("authenticateRequest rejects disallowed Origin with 403", async () => {
  process.env.ALLOWED_ORIGIN = "https://paperai.example";
  const res = createMockRes();
  const auth = await authenticateRequest(
    { method: "POST", headers: { origin: "https://evil.example.com" }, body: {} },
    res
  );
  assert.equal(auth.ok, false);
  assert.equal(res.statusCode, 403);
});

test("authenticateRequest handles OPTIONS preflight with 204", async () => {
  process.env.ALLOWED_ORIGIN = "http://localhost:3000";
  const res = createMockRes();
  const auth = await authenticateRequest(
    { method: "OPTIONS", headers: { origin: "http://localhost:3000" } },
    res
  );
  assert.equal(auth.ok, false);
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers["Access-Control-Allow-Origin"], "http://localhost:3000");
});

test("session-start and generate-batch reject unauthenticated requests with 401", async () => {
  process.env.ALLOWED_ORIGIN = "http://localhost:3000";
  const r1 = createMockRes();
  const r2 = createMockRes();
  await sessionStartHandler({ method: "POST", headers: {}, body: {} }, r1);
  await generateBatchHandler({ method: "POST", headers: {}, body: {} }, r2);
  assert.equal(r1.statusCode, 401);
  assert.equal(r2.statusCode, 401);
});

test("prompts builders and normalizers work for jee, neet, mhtcet", () => {
  for (const exam of ["jee", "neet", "mhtcet"]) {
    assert.ok(getSystemPrompt(exam).length > 100);
    assert.ok(getResponseSchema(exam).properties.questions);
  }

  const prompt = buildGenerationPrompt(
    {
      exam: "jee",
      paper: "advanced",
      classStd: "12",
      subjects: { Physics: ["Electrostatics"], Chemistry: ["Solutions"] },
      difficulty: "Hard",
    },
    { count: 8, subjectCounts: { Physics: 4, Chemistry: 4 }, batchIndex: 0, totalBatches: 2 }
  );
  assert.match(prompt, /JEE Advanced/);
  assert.match(prompt, /EXACTLY 8/);

  const cetNorm = normalizeQuestions("mhtcet", [
    {
      subject: "Mathematics",
      topic: "Vectors",
      question: "Find dot product",
      options: ["1", "2", "3", "4"],
      correctAnswer: "2",
      explanation: "Step 1",
      difficulty: "Moderate",
    },
  ]);
  assert.equal(cetNorm[0].subject, "Maths");
  assert.equal(cetNorm[0].correctAnswer, "B");
});

test("hashQuestion produces deterministic 40-char SHA-1 hex regardless of spacing", () => {
  const h1 = hashQuestion("  What is   Newton's 2nd law? ");
  const h2 = hashQuestion("what is newtons 2nd law");
  assert.equal(h1.length, 40);
  assert.equal(normalizeQuestionText("  A  +  B "), "a + b");
  assert.equal(h1, h2);
});

test("callGemini fails when GEMINI_API_KEY missing and retries 429s", async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  await assert.rejects(
    () => callGemini("hi", null, { maxRetries: 0 }),
    (err) => err instanceof GeminiError && err.statusCode === 500
  );

  process.env.GEMINI_API_KEY = "test-key";
  let calls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.match(url, /gemini-3\.5-flash-lite:generateContent/);
    assert.equal(init.headers["x-goog-api-key"], "test-key");
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "retry-after": "1" },
      });
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ questions: [{ ok: true }] }) }] } }],
      }),
      { status: 200 }
    );
  };

  try {
    const out = await callGemini("test prompt", null, { maxRetries: 1 });
    assert.equal(calls, 2);
    assert.deepEqual(out, { questions: [{ ok: true }] });
  } finally {
    globalThis.fetch = origFetch;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test("callGemini stops before exceeding deadlineMs on timeout", async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  let calls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (_url, init) => {
    calls++;
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        reject(abortErr);
      });
    });
  };

  const startedAt = Date.now();
  try {
    await assert.rejects(
      () => callGemini("slow prompt", null, { maxRetries: 2, timeoutMs: 250, deadlineMs: 300 }),
      (err) => err instanceof GeminiError && err.statusCode === 504
    );
    assert.equal(calls, 1);
    assert.ok(Date.now() - startedAt < 1500);
  } finally {
    globalThis.fetch = origFetch;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test("callGemini extracts retryAfterSec from RetryInfo and flags limit:0 hardQuota", async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) {
      return new Response(
        JSON.stringify({
          error: {
            message: "Quota exceeded for RequestsPerMinute. Please retry in 18.4s.",
            details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "18.4s" }],
          },
        }),
        { status: 429 }
      );
    }
    return new Response(
      JSON.stringify({
        error: { message: "Quota exceeded for metric RequestsPerDay, limit: 0." },
      }),
      { status: 429 }
    );
  };

  try {
    await assert.rejects(
      () => callGemini("p1", null, { maxRetries: 2 }),
      (err) => err instanceof GeminiError && err.statusCode === 429 && err.retryAfterSec === 19 && !err.hardQuota
    );
    assert.equal(calls, 1);

    await assert.rejects(
      () => callGemini("p2", null, { maxRetries: 2 }),
      (err) => err instanceof GeminiError && err.statusCode === 429 && err.hardQuota === true
    );
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = origFetch;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test("callGemini aborts slow body reads (res.text) inside deadlineMs", async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    return {
      status: 200,
      ok: true,
      headers: new Headers(),
      text: () =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const abortErr = new Error("Body read aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        }),
    };
  };

  const startedAt = Date.now();
  try {
    await assert.rejects(
      () => callGemini("slow body", null, { maxRetries: 0, timeoutMs: 200, deadlineMs: 250 }),
      (err) => err instanceof GeminiError && err.statusCode === 504
    );
    assert.ok(Date.now() - startedAt < 1200);
  } finally {
    globalThis.fetch = origFetch;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test("Vercel http.js enforces body limit (413), JSON validity (400), and production ALLOWED_ORIGIN fail-closed", async () => {
  const { readJsonBody, checkMethodAndCors } = await import("../api/_lib/http.js");
  const over = await readJsonBody({ method: "POST", body: "x".repeat(300) }, { maxBodyBytes: 128 });
  assert.equal(over.ok, false);
  assert.equal(over.status, 413);

  const badJson = await readJsonBody({ method: "POST", body: "{not-json" });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.status, 400);

  const prevEnv = process.env.VERCEL_ENV;
  const prevOrigin = process.env.ALLOWED_ORIGIN;
  process.env.VERCEL_ENV = "production";
  delete process.env.ALLOWED_ORIGIN;
  try {
    const res = createMockRes();
    const out = checkMethodAndCors({ method: "POST", headers: {} }, res);
    assert.equal(out.ok, false);
    assert.equal(res.statusCode, 500);
  } finally {
    if (prevEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = prevEnv;
    if (prevOrigin === undefined) delete process.env.ALLOWED_ORIGIN;
    else process.env.ALLOWED_ORIGIN = prevOrigin;
  }
});

test("public-testimonials sets CDN Cache-Control and vercel.json configures bom1, cleanUrls, redirects & headers", async () => {
  const fs = await import("node:fs");
  const { default: publicTestimonialsHandler } = await import("../api/public-testimonials.js");
  const prevOrigin = process.env.ALLOWED_ORIGIN;
  delete process.env.ALLOWED_ORIGIN;
  const res = createMockRes();
  await publicTestimonialsHandler({ method: "GET", headers: {} }, res);
  if (prevOrigin !== undefined) process.env.ALLOWED_ORIGIN = prevOrigin;

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["Cache-Control"], "public, s-maxage=600, stale-while-revalidate=60");
  assert.notEqual(res.headers["Access-Control-Allow-Origin"], "*");

  const vercelCfg = JSON.parse(fs.readFileSync("vercel.json", "utf8"));
  assert.equal(vercelCfg.cleanUrls, true);
  assert.deepEqual(vercelCfg.regions, ["bom1"]);
  assert.ok(vercelCfg.redirects.some((r) => r.source === "/history.html" && r.destination === "/progress.html?tab=history"));
  assert.equal(vercelCfg.functions["api/generate-batch.js"].maxDuration, 60);
});

test("Vercel Hobby function count <= 12 and api/[route].js dispatches cleanly or returns 404", async () => {
  const fs = await import("node:fs");
  const topLevel = fs.readdirSync("api").filter((f) => !f.startsWith("_") && f.endsWith(".js"));
  assert.ok(topLevel.length <= 12, `Expected <= 12 Vercel Hobby functions, found ${topLevel.length}: ${topLevel.join(", ")}`);

  const { default: routeHandler } = await import("../api/[route].js");
  const r404 = createMockRes();
  await routeHandler({ method: "POST", url: "/api/does-not-exist", headers: {} }, r404);
  assert.equal(r404.statusCode, 404);

  const r401 = createMockRes();
  await routeHandler({ method: "POST", query: { route: "session-start" }, headers: {}, body: {} }, r401);
  assert.equal(r401.statusCode, 401);
});

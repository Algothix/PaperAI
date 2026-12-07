import test from "node:test";
import assert from "node:assert/strict";

import { authenticateRequest } from "../netlify/functions/_lib/auth.js";
import { handler as sessionStartHandler } from "../netlify/functions/session-start.js";
import generateBatchHandler from "../netlify/functions/generate-batch.js";
import { createNdjsonStreamResponse } from "../netlify/functions/_lib/stream.js";
import { handleBatchViaEdge } from "../netlify/edge-functions/_lib/edge-proxy.js";
import {
  getSystemPrompt,
  getResponseSchema,
  buildGenerationPrompt,
  normalizeQuestions,
} from "../netlify/functions/_lib/prompts.js";
import { hashQuestion, normalizeQuestionText } from "../netlify/functions/_lib/bank.js";
import { callGemini, GeminiError } from "../netlify/functions/_lib/gemini.js";

test("authenticateRequest rejects missing Bearer token with 401 and sets strict CORS", async () => {
  process.env.ALLOWED_ORIGIN = "https://paperaitestgenerator.netlify.app";
  const res = await authenticateRequest({
    httpMethod: "POST",
    headers: { origin: "https://paperaitestgenerator.netlify.app" },
  });
  assert.equal(res.ok, false);
  assert.equal(res.response.statusCode, 401);
  assert.equal(
    res.response.headers["Access-Control-Allow-Origin"],
    "https://paperaitestgenerator.netlify.app"
  );
  assert.notEqual(res.response.headers["Access-Control-Allow-Origin"], "*");
});

test("authenticateRequest rejects disallowed Origin with 403", async () => {
  process.env.ALLOWED_ORIGIN = "https://paperaitestgenerator.netlify.app";
  const res = await authenticateRequest({
    httpMethod: "POST",
    headers: { origin: "https://evil.example.com" },
  });
  assert.equal(res.ok, false);
  assert.equal(res.response.statusCode, 403);
});

test("authenticateRequest handles OPTIONS preflight with 204", async () => {
  process.env.ALLOWED_ORIGIN = "http://localhost:8888";
  const res = await authenticateRequest({
    httpMethod: "OPTIONS",
    headers: { origin: "http://localhost:8888" },
  });
  assert.equal(res.ok, false);
  assert.equal(res.response.statusCode, 204);
  assert.equal(res.response.headers["Access-Control-Allow-Origin"], "http://localhost:8888");
});

test("session-start and generate-batch reject unauthenticated requests with 401", async () => {
  process.env.ALLOWED_ORIGIN = "http://localhost:8888";
  const r1 = await sessionStartHandler({ httpMethod: "POST", headers: {}, body: "{}" });
  const r2 = await generateBatchHandler(
    new Request("http://localhost:8888/api/generate-batch", { method: "POST", body: "{}" })
  );
  assert.equal(r1.statusCode, 401);
  assert.equal(r2.status, 401);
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

test("createNdjsonStreamResponse emits started, ping keepalives, and final result or error", async () => {
  const res = createNdjsonStreamResponse({
    corsHeaders: { "Access-Control-Allow-Origin": "https://paperaitestgenerator.netlify.app" },
    heartbeatMs: 30,
    run: async () => {
      await new Promise((r) => setTimeout(r, 80));
      return { statusCode: 200, data: { batchIndex: 0, count: 1, questions: [{ q: 1 }] } };
    },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /application\/x-ndjson/);
  const lines = (await res.text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "started");
  assert.ok(lines.some((l) => l.type === "ping"));
  const last = lines[lines.length - 1];
  assert.equal(last.type, "result");
  assert.deepEqual(last.data, { batchIndex: 0, count: 1, questions: [{ q: 1 }] });

  const errRes = createNdjsonStreamResponse({
    heartbeatMs: 50,
    run: async () => {
      throw new GeminiError("Rate limited", 429, { retryAfterSec: 22 });
    },
  });
  const errLines = (await errRes.text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const errLast = errLines[errLines.length - 1];
  assert.equal(errLast.type, "error");
  assert.equal(errLast.status, 429);
  assert.equal(errLast.error, "Rate limited");
  assert.equal(errLast.retryAfterSec, 22);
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

test("handleBatchViaEdge orchestrates prepare -> Gemini -> save over NDJSON stream", async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  const origFetch = globalThis.fetch;
  const seenActions = [];

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/.netlify/functions/generate-batch")) {
      const body = JSON.parse(init.body);
      seenActions.push(body.action);
      if (body.action === "prepare") {
        return new Response(
          JSON.stringify({
            cached: false,
            prompt: "Generate 15 questions",
            schema: null,
            systemInstruction: "Be accurate",
            temperature: 0.7,
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Access-Control-Allow-Origin": "https://paperaitestgenerator.netlify.app",
            },
          }
        );
      }
      return new Response(
        JSON.stringify({ batchIndex: 0, count: 15, questions: body.parsed.questions }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ questions: [{ question: "Q1" }] }) }] } }],
      }),
      { status: 200 }
    );
  };

  try {
    const req = new Request("https://paperaitestgenerator.netlify.app/api/generate-batch", {
      method: "POST",
      headers: {
        Authorization: "Bearer tok",
        Origin: "https://paperaitestgenerator.netlify.app",
      },
      body: JSON.stringify({ sessionId: "s1", batchIndex: 0 }),
    });
    const res = await handleBatchViaEdge(req, "/.netlify/functions/generate-batch", "Failed");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "https://paperaitestgenerator.netlify.app");
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    const final = lines[lines.length - 1];
    assert.equal(final.type, "result");
    assert.equal(final.data.count, 15);
    assert.deepEqual(seenActions, ["prepare", "save"]);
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

/**
 * Offline unit & contract tests for Paper Admin Dashboard 2.0 (Phase 1).
 * Zero live Firebase/AI calls. Gracefully skips firebase-admin-dependent imports
 * when node_modules is not installed locally.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  recordActivityEvent,
  recordAdminAudit,
  recordSystemEvent,
  recordAiCallStat,
} from "../api/_lib/telemetry.js";
import {
  ADMIN_MODULES,
  DATE_RANGES,
  esc,
  heatClass,
  formatCompactDuration,
} from "../js/admin/admin-shell.js";
import { buildStudentQueryPayload } from "../js/admin/admin-phase1.js";
import { formatTokenCount, formatLatencyMs } from "../js/admin/admin-phase2.js";
import { buildGrantReportCsv, csvSafeCell } from "../js/admin/admin-phase3.js";
import {
  computeQuestionBankIntel,
  computeAiMonitoring,
  computeSystemHealth,
  computeGrantImpactReport,
} from "../api/_lib/admin-intel.js";
import { callGemini } from "../api/_lib/gemini.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

let passed = 0;
let skipped = 0;
async function test(name, fn) {
  try {
    const out = await fn();
    if (out === "SKIP") {
      skipped += 1;
      console.log(`  [skip] ${name}`);
      return;
    }
    passed += 1;
    console.log(`  [pass] ${name}`);
  } catch (err) {
    console.error(`  [fail] ${name}:`, err?.message || err);
    process.exitCode = 1;
  }
}

function createFakeDb() {
  const store = new Map();
  const getMap = (col) => {
    if (!store.has(col)) store.set(col, new Map());
    return store.get(col);
  };
  let seq = 0;
  const makeDocRef = (col, id) => ({
    id,
    async get() {
      const data = getMap(col).get(id);
      return { exists: data !== undefined, id, data: () => (data ? { ...data } : undefined) };
    },
    async set(data, opts = {}) {
      const prev = getMap(col).get(id);
      getMap(col).set(id, opts.merge && prev ? { ...prev, ...data } : { ...data });
    },
  });
  return {
    store,
    collection(col) {
      return {
        doc(id) {
          return makeDocRef(col, id || `auto_${++seq}`);
        },
        where(field, op, val) {
          const filters = [{ field, op, val }];
          const q = {
            where(f, o, v) { filters.push({ field: f, op: o, val: v }); return q; },
            limit() { return q; },
            async get() {
              const docs = [];
              for (const [id, data] of getMap(col).entries()) {
                if (filters.every((fl) => fl.op === "==" && data[fl.field] === fl.val)) {
                  docs.push({ id, data: () => ({ ...data }) });
                }
              }
              return { docs, size: docs.length, empty: docs.length === 0 };
            },
            count() {
              return {
                async get() {
                  const s = await q.get();
                  return { data: () => ({ count: s.size }) };
                },
              };
            },
          };
          return q;
        },
        orderBy() { return this; },
        limit() { return this; },
        async get() {
          const docs = [];
          for (const [id, data] of getMap(col).entries()) {
            docs.push({ id, data: () => ({ ...data }) });
          }
          return { docs, size: docs.length, empty: docs.length === 0 };
        },
        count() {
          return {
            async get() {
              return { data: () => ({ count: getMap(col).size }) };
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        async get(ref) { return ref.get(); },
        set(ref, data, opts) { return ref.set(data, opts); },
      };
      return fn(tx);
    },
  };
}

console.log("Running Paper Admin Dashboard 2.0 (Phase 1) tests...");

await test("telemetry: recordActivityEvent is idempotent and rejects invalid types", async () => {
  const db = createFakeDb();
  const ok1 = await recordActivityEvent(db, { uid: "u1", type: "test_generated", exam: "jee", sessionId: "s1", nowMs: 1700000000000 });
  const ok2 = await recordActivityEvent(db, { uid: "u1", type: "test_generated", exam: "jee", sessionId: "s1", nowMs: 1700000005000 });
  const bad = await recordActivityEvent(db, { uid: "u1", type: "page_login", exam: "jee", sessionId: "s2" });
  assert.equal(ok1, true);
  assert.equal(ok2, true);
  assert.equal(bad, false);
  assert.equal(db.store.get("activityEvents").size, 1);
});

await test("telemetry: recordAdminAudit & recordSystemEvent sanitize secrets and fail open", async () => {
  const db = createFakeDb();
  const audited = await recordAdminAudit(db, {
    adminEmail: "admin@example.com",
    action: "prune_sessions",
    category: "system",
    summary: "Pruned 2 docs",
  });
  assert.equal(audited, true);
  await recordSystemEvent(db, {
    category: "ai",
    severity: "error",
    route: "/api/generate-batch",
    message: "Failed with AIzaSyDUMMYKEY1234567890 and gsk_DUMMYSECRETKEY1234567890 and Bearer tok.abc.xyz",
  });
  const sysDoc = [...db.store.get("systemEvents").values()][0];
  assert.ok(!sysDoc.message.includes("AIzaSyDUMMYKEY"));
  assert.ok(!sysDoc.message.includes("gsk_DUMMYSECRET"));
  assert.ok(!sysDoc.message.includes("tok.abc.xyz"));
  assert.ok(sysDoc.message.includes("[REDACTED]"));

  // Fail-open when db throws
  const brokenDb = { collection() { throw new Error("boom"); } };
  assert.equal(await recordActivityEvent(brokenDb, { uid: "u1", type: "test_started" }), false);
  assert.equal(await recordAdminAudit(brokenDb, { action: "x" }), false);
});

await test("telemetry: recordAiCallStat aggregates provider/model tokens when reported", async () => {
  const db = createFakeDb();
  const ok = await recordAiCallStat(db, {
    provider: "groq",
    model: "openai/gpt-oss-120b",
    ok: true,
    statusCode: 200,
    latencyMs: 420,
    promptTokens: 500,
    completionTokens: 250,
    nowMs: 1700000000000,
  });
  assert.equal(ok, true);
  const daily = [...db.store.get("aiDailyStats").values()][0];
  assert.equal(daily.totalRequests, 1);
  assert.equal(daily.totalSuccess, 1);
  assert.equal(daily.totalRateLimited, 0);
  const m = Object.values(daily.models)[0];
  assert.equal(m.promptTokens, 500);
  assert.equal(m.completionTokens, 250);
  assert.equal(m.tokensReported, 1);
});

await test("admin-shell: defines all 9 platform modules + ops, escapes HTML, formats durations", async () => {
  const mainNine = ADMIN_MODULES.filter((m) => m.phase >= 1);
  assert.equal(mainNine.length, 9);
  assert.ok(DATE_RANGES.some((r) => r.key === "today"));
  assert.ok(DATE_RANGES.some((r) => r.key === "custom"));
  assert.equal(esc('<script>"x"</script>'), "&lt;script&gt;&quot;x&quot;&lt;/script&gt;");
  assert.equal(heatClass(null), "adm2-heat-0");
  assert.equal(heatClass(55), "adm2-heat-4");
  assert.equal(formatCompactDuration(125), "2m 5s");
  assert.equal(formatCompactDuration(0), "—");
  const payload = buildStudentQueryPayload({ search: "  abc ", page: 0, pageSize: 200 });
  assert.equal(payload.action, "students");
  assert.equal(payload.search, "abc");
  assert.equal(payload.page, 1);
  assert.equal(payload.pageSize, 50);
});

await test("contracts: admin-analytics gated server-side, route registered, CSS free of backdrop-blur", async () => {
  const analyticsSrc = fs.readFileSync(path.join(ROOT, "api/_handlers/admin-analytics.js"), "utf8");
  assert.ok(analyticsSrc.includes("checkRevoked: true"));
  assert.ok(analyticsSrc.includes("isAdminIdentity(auth)"));
  assert.ok(analyticsSrc.includes("estimatedCostUsd: null"));

  const routeSrc = fs.readFileSync(path.join(ROOT, "api/[route].js"), "utf8");
  assert.ok(routeSrc.includes('"admin-analytics"'));

  const cssSrc = fs.readFileSync(path.join(ROOT, "css/admin-v2.css"), "utf8");
  assert.ok(!/backdrop-filter\s*:/.test(cssSrc), "admin-v2.css must not use backdrop-filter");
  assert.ok(cssSrc.includes("html.dark"));

  const indexes = JSON.parse(fs.readFileSync(path.join(ROOT, "firestore.indexes.json"), "utf8"));
  assert.ok(indexes.indexes.some((ix) => ix.collectionGroup === "activityEvents"));
  assert.ok(indexes.indexes.some((ix) => ix.collectionGroup === "adminAuditLogs"));

  const swSrc = fs.readFileSync(path.join(ROOT, "sw.js"), "utf8");
  assert.ok(/CACHE_NAME\s*=\s*"paper-ai-cache-v19"/.test(swSrc));
});

await test("phase3: computeGrantImpactReport excludes PII, enforces public-only excerpts, and builds safe CSV", async () => {
  const db = createFakeDb();
  const now = Date.parse("2026-12-28T12:00:00+05:30");
  await db.collection("users").doc("secret_uid_1").set({ email: "student1@private.test", createdAt: now - 5 * 86400_000 });
  await db.collection("users").doc("secret_uid_2").set({ email: "student2@private.test", createdAt: now - 4 * 86400_000 });
  await db.collection("examSessions").doc("es1").set({ uid: "secret_uid_1", status: "submitted", startAt: now - 3 * 86400_000, submittedAt: now - 3 * 86400_000, resultPayload: { scoreResult: { accuracy: 40, subjectBreakdown: { Physics: { attempted: 10, correct: 4 } } } } });
  await db.collection("examSessions").doc("es2").set({ uid: "secret_uid_1", status: "submitted", startAt: now - 1 * 86400_000, submittedAt: now - 1 * 86400_000, resultPayload: { scoreResult: { accuracy: 60, subjectBreakdown: { Physics: { attempted: 10, correct: 6 } } } } });
  await db.collection("feedback").doc("fb_pub").set({ rating: 5, category: "design", allowPublic: true, message: "Clean exam interface for practicing physics mocks.", createdAt: now - 1000, contactEmail: "leak@private.test" });
  await db.collection("feedback").doc("fb_priv").set({ rating: 2, category: "bug", allowPublic: false, message: "PRIVATE DO NOT INCLUDE IN GRANT EXCERPTS", createdAt: now - 1000 });

  const report = await computeGrantImpactReport(db, { range: { rangeKey: "30d", fromMs: now - 30 * 86400_000, toMs: now } }, now);
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes("student1@private.test"));
  assert.ok(!serialized.includes("secret_uid_1"));
  assert.ok(!serialized.includes("leak@private.test"));
  assert.ok(!serialized.includes("PRIVATE DO NOT INCLUDE"));
  assert.equal(report.studentFeedback.publicExcerpts.length, 1);
  assert.equal(report.pilotEvaluation.repeatParticipantCount, 1);
  assert.equal(report.pilotEvaluation.status, "insufficient_sample");
  assert.equal(report.pilotEvaluation.baselineAvgAccuracy, null);

  const csv = buildGrantReportCsv(report);
  assert.ok(!csv.includes("student1@private.test"));
  assert.ok(csv.includes("Product Traction"));
  assert.equal(csvSafeCell("=SUM(A1:A2)"), "\"'=SUM(A1:A2)\"");
});

await test("phase2: computeQuestionBankIntel detects duplicates, schema issues, and respects filters (read-only)", async () => {
  const db = createFakeDb();
  const q1 = { exam: "jee", subject: "Physics", topic: "Electrostatics", difficulty: "Moderate", type: "MCQ_SINGLE", question: "Calculate the electric flux through a closed cube enclosing charge q.", options: ["A", "B", "C", "D"], correctAnswer: "A", explanation: "Gauss law.", verified: true, createdAt: 1735300000000 };
  const q2 = { ...q1 }; // exact duplicate stem
  const q3 = { exam: "neet", subject: "Biology", topic: "", difficulty: "", type: "MCQ_SINGLE", question: "Short stem", options: ["A", "B"], correctAnswer: "", explanation: "", verified: false };
  await db.collection("questionBank").doc("d1").set(q1);
  await db.collection("questionBank").doc("d2").set(q2);
  await db.collection("questionBank").doc("d3").set(q3);

  const res = await computeQuestionBankIntel(db, { exam: "all" }, 1735380000000);
  assert.equal(res.inventory.total, 3);
  assert.equal(res.inventory.verified, 2);
  assert.equal(res.inventory.pending, 1);
  assert.equal(res.duplicates.duplicateGroups, 1);
  assert.equal(res.duplicates.extraDuplicateDocs, 1);
  assert.equal(res.schemaAudit.docsWithIssues, 1);
  assert.equal(res.schemaAudit.counts.missingTopic, 1);
  assert.equal(res.schemaAudit.counts.invalidMcqOptions, 1);

  // Confirm read-only: docs untouched
  assert.equal(db.store.get("questionBank").size, 3);

  const filtered = await computeQuestionBankIntel(db, { exam: "neet", status: "issues" }, 1735380000000);
  assert.equal(filtered.previewRows.length, 1);
  assert.equal(filtered.previewRows[0].id, "d3");
});

await test("phase2: computeAiMonitoring aggregates provider/model metrics and labels cost unavailable", async () => {
  const db = createFakeDb();
  const now = Date.parse("2026-12-28T12:00:00+05:30");
  await db.collection("aiDailyStats").doc("2026-12-28").set({
    dateKey: "2026-12-28",
    totalRequests: 4,
    totalSuccess: 3,
    totalFailed: 1,
    totalRateLimited: 1,
    models: {
      "groq__openai_gpt-oss-120b": { provider: "groq", model: "openai/gpt-oss-120b", requests: 4, success: 3, failed: 1, rateLimited: 1, totalLatencyMs: 2000, promptTokens: 1200, completionTokens: 600, tokensReported: 3 },
    },
  });
  const res = await computeAiMonitoring(db, { range: { rangeKey: "30d", fromMs: now - 86400_000, toMs: now } }, now);
  assert.equal(res.totals.requests, 4);
  assert.equal(res.totals.failureRate, 25);
  assert.equal(res.totals.rateLimited, 1);
  assert.equal(res.totals.estimatedCostUsd, null);
  assert.equal(res.byProvider[0].avgLatencyMs, 500);
  assert.equal(res.byModel[0].totalTokens, 1800);
  assert.equal(formatTokenCount(1800), "1.8K");
  assert.equal(formatTokenCount(null), "Unavailable");
  assert.equal(formatLatencyMs(1250), "1.25s");
});

await test("phase2: computeSystemHealth runs live Firestore ping (success and failure)", async () => {
  const db = createFakeDb();
  await db.collection("systemEvents").doc("ev1").set({ category: "ai", severity: "warn", route: "/api/generate-batch", message: "HTTP 429", status: "open", timestamp: 1735380000000 });
  const ok = await computeSystemHealth(db, 1735380001000);
  assert.equal(ok.firebaseConnectivity.ok, true);
  assert.equal(ok.incidentsSummary.bySeverity.warn, 1);

  const brokenDb = {
    collection(name) {
      if (name === "system") {
        return { doc() { return { async get() { const e = new Error("offline"); e.code = "UNAVAILABLE"; throw e; } }; } };
      }
      return createFakeDb().collection(name);
    },
  };
  const bad = await computeSystemHealth(brokenDb, 1735380001000);
  assert.equal(bad.firebaseConnectivity.ok, false);
  assert.equal(bad.firebaseConnectivity.detail, "UNAVAILABLE");
});

await test("phase2: callGemini emits onCallTelemetry with provider usage tokens (mocked fetch)", async () => {
  const origFetch = globalThis.fetch;
  const origGroq = process.env.GROQ_API_KEY;
  const captured = [];
  process.env.GROQ_API_KEY = "gsk_mock_test_key";
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    async text() {
      return JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ ok: true }) } }],
        usage: { prompt_tokens: 111, completion_tokens: 22 },
      });
    },
  });
  try {
    const out = await callGemini("hi", null, {
      task: "light",
      onCallTelemetry: (info) => captured.push(info),
    });
    assert.deepEqual(out, { ok: true });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].provider, "groq");
    assert.equal(captured[0].ok, true);
    assert.equal(captured[0].promptTokens, 111);
    assert.equal(captured[0].completionTokens, 22);
  } finally {
    globalThis.fetch = origFetch;
    if (origGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = origGroq;
  }
});

await test("admin-analytics runtime (requires firebase-admin in node_modules)", async () => {
  let mod;
  try {
    mod = await import("../api/_handlers/admin-analytics.js");
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND") return "SKIP";
    throw err;
  }
  const db = createFakeDb();
  const now = Date.parse("2026-12-28T12:00:00+05:30");
  await db.collection("users").doc("u1").set({ email: "a@test.com", createdAt: now - 10 * 86400_000, stats: { jee: { testsCompleted: 2, totalQuestionsAttempted: 10, totalCorrect: 8 } } });
  await db.collection("users").doc("u2").set({ email: "b@test.com" });
  await db.collection("activityEvents").doc("e1").set({ uid: "u1", type: "test_completed", exam: "jee", dateKey: "2026-12-28", timestamp: now - 1000 });

  const ov = await mod.computeExecutiveOverview(db, { rangeKey: "30d" }, now);
  assert.equal(ov.userMetrics.dau, 1);
  assert.equal(ov.platformMetrics.estimatedCostUsd, null);

  const dir = await mod.listStudentsDirectory(db, { activityStatus: "unknown" }, now);
  assert.equal(dir.totalCount, 1);
  assert.equal(dir.items[0].uid, "u2");

  const eng = await mod.computeEngagementAnalytics(db, { rangeKey: "30d" }, now);
  assert.equal(eng.inactivity.missingHistory, 1);
});

console.log(`\nAdmin v2 tests complete: ${passed} passed, ${skipped} skipped.`);

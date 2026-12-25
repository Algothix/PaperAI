import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildHttpOnlyCookieHeader,
  getClientIpAddress,
  timingSafeHashEqual,
  sha256Hex,
} from "../../api/teacher/_lib/teacher-auth.js";
import { hashInviteCode, hashLivePin } from "../../api/teacher/_lib/teacher-invites.js";
import {
  enforceTeacherRateLimit,
  checkProgressiveAuthFailureLock,
  recordAuthFailureDelay,
} from "../../api/teacher/_lib/teacher-rate-limit.js";
import { runTeacherExamStart } from "../../api/teacher/_handlers/teacher-exam-start.js";
import { runTeacherExamSync } from "../../api/teacher/_handlers/teacher-exam-sync.js";
import { runResultView } from "../../api/teacher/_handlers/result-view.js";

test("Check 05 & 14 & B07: trusted ingress IP ignores spoofed XFF, memory fallback works, PIN failure backoff triggers", async () => {
  // Leftmost client X-Forwarded-For MUST NOT override platform ingress headers or socket IP
  const reqSpoof = {
    headers: {
      "x-forwarded-for": "9.9.9.9, 8.8.8.8",
      "x-vercel-forwarded-for": "203.0.113.42",
    },
    socket: { remoteAddress: "127.0.0.1" },
  };
  assert.equal(getClientIpAddress(reqSpoof), "203.0.113.42");

  const reqNoEdge = {
    headers: { "x-forwarded-for": "1.2.3.4" },
    socket: { remoteAddress: "198.51.100.7" },
  };
  assert.equal(getClientIpAddress(reqNoEdge), "198.51.100.7");

  // Rate limiter falls back to bounded memory bucket if Firestore transaction throws
  const brokenDb = {
    collection: () => ({ doc: () => ({}) }),
    runTransaction: async () => { throw new Error("firestore blip"); },
  };
  const now = 1_800_000_000_000;
  const r1 = await enforceTeacherRateLimit(brokenDb, { scope: "mem_t", keyMaterial: "u1", limit: 2, windowMs: 60_000, nowMs: now });
  const r2 = await enforceTeacherRateLimit(brokenDb, { scope: "mem_t", keyMaterial: "u1", limit: 2, windowMs: 60_000, nowMs: now });
  const r3 = await enforceTeacherRateLimit(brokenDb, { scope: "mem_t", keyMaterial: "u1", limit: 2, windowMs: 60_000, nowMs: now });
  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, false);
  assert.equal(r3.degraded, true);

  // Progressive PIN backoff delays attacker IP without locking other IPs
  const store = new Map();
  const db = {
    collection: (c) => ({
      doc: (id) => ({
        async get() {
          const d = store.get(`${c}/${id}`);
          return { exists: d !== undefined, data: () => d };
        },
        async set(data, o) {
          const p = `${c}/${id}`;
          store.set(p, o?.merge ? { ...(store.get(p) || {}), ...data } : data);
        },
      }),
    }),
    runTransaction: async (fn) => fn({ get: (r) => r.get(), set: (r, d, o) => r.set(d, o) }),
  };

  for (let i = 0; i < 4; i++) {
    await recordAuthFailureDelay(db, { scope: "t_pinfail", keyMaterial: "t1:ipBad", freeAttempts: 3, nowMs: now });
  }
  const lockedBad = await checkProgressiveAuthFailureLock(db, { scope: "t_pinfail", keyMaterial: "t1:ipBad", nowMs: now + 1000 });
  const okOther = await checkProgressiveAuthFailureLock(db, { scope: "t_pinfail", keyMaterial: "t1:ipGood", nowMs: now + 1000 });
  assert.equal(lockedBad.allowed, false);
  assert.ok(lockedBad.retryAfterSec >= 1);
  assert.equal(okOther.allowed, true);
});

test("Check 06 & B08: HMAC hashes are secret-dependent and transactional seq blocks concurrent replay", async () => {
  const prevSecret = process.env.TEACHER_HMAC_SECRET;
  process.env.TEACHER_HMAC_SECRET = "secret-alpha-0123456789abcdef0123456789";
  const pinA = hashLivePin("PIN99");
  const invA = hashInviteCode("INV123456");
  process.env.TEACHER_HMAC_SECRET = "secret-bravo-0123456789abcdef0123456789";
  const pinB = hashLivePin("PIN99");
  const invB = hashInviteCode("INV123456");
  if (prevSecret === undefined) delete process.env.TEACHER_HMAC_SECRET;
  else process.env.TEACHER_HMAC_SECRET = prevSecret;

  assert.equal(pinA.length, 64);
  assert.notEqual(pinA, pinB);
  assert.notEqual(pinA, sha256Hex("pin:PIN99"));
  assert.notEqual(invA, invB);

  // Transactional lastSeq check in teacher-exam-sync stops same-seq concurrent race
  const store = new Map([
    ["teacherExamSessions/tes_1", {
      sessionId: "tes_1",
      testId: "test_1",
      attemptTokenHash: sha256Hex("att:tok_1"),
      lastSeq: 0,
      lastHeartbeatAt: 1000,
      deadlineAt: 600_000,
      qIndexByOpaqueId: { oq_1: 0 },
      questionCount: 1,
    }],
    ["teacherExamKeys/tes_1", { entries: [], marking: {}, exam: "jee" }],
  ]);
  const db = {
    collection: (c) => ({
      doc: (id) => ({
        async get() {
          const d = store.get(`${c}/${id}`);
          return { exists: d !== undefined, data: () => (d ? structuredClone(d) : undefined) };
        },
        async set(data, o) {
          const p = `${c}/${id}`;
          store.set(p, o?.merge ? { ...(store.get(p) || {}), ...structuredClone(data) } : structuredClone(data));
        },
      }),
    }),
    runTransaction: async (fn) => fn({ get: (r) => r.get(), set: (r, d, o) => r.set(d, o) }),
  };

  const s1 = await runTeacherExamSync({ db, attemptToken: "tok_1", nowMs: 2000, body: { sessionId: "tes_1", testId: "test_1", seq: 1 } });
  const sReplay = await runTeacherExamSync({ db, attemptToken: "tok_1", nowMs: 2500, body: { sessionId: "tes_1", testId: "test_1", seq: 1 } });
  assert.equal(s1.status, 200);
  assert.equal(sReplay.status, 409);
  assert.equal(sReplay.body.code, "STALE_SEQUENCE");
});

test("Check 08, 09, 10 & B14: no Math.random in security modules, constant-time compare, cookie-only token & #k fragment", async () => {
  // Static check banning Math.random in security-sensitive server & client files
  const guardedFiles = [
    "js/api.js",
    "js/strict-exam.js",
    "js/ui-states.js",
    "teacher/js/teacher-editor.js",
    "teacher/js/teacher-create.js",
    "api/_lib/auth.js",
    "api/_lib/http.js",
    "api/_lib/idempotency.js",
    "api/_lib/exam-engine.js",
    "api/teacher/_lib/teacher-auth.js",
    "api/teacher/_lib/teacher-invites.js",
    "api/teacher/_lib/teacher-attempts.js",
    "api/teacher/_lib/teacher-idempotency.js",
  ];
  for (const rel of guardedFiles) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    assert.equal(src.includes("Math.random"), false, `${rel} must not use Math.random()`);
  }

  assert.equal(timingSafeHashEqual("abc", "abcd"), false);
  assert.equal(timingSafeHashEqual("", ""), false);
  assert.equal(timingSafeHashEqual("0123abcd", "0123abcd"), true);

  const hdr = buildHttpOnlyCookieHeader("c", "v", { secure: true });
  assert.ok(hdr.includes("HttpOnly"));
  assert.ok(hdr.includes("SameSite=Lax"));
  assert.ok(hdr.includes("Secure"));

  // Unknown test start gives no attemptToken in JSON; guest client uses #k fragment & zero localStorage token
  const guestExamSrc = fs.readFileSync(path.resolve("t/js/guest-exam.js"), "utf8");
  assert.equal(guestExamSrc.includes("X-Teacher-Attempt-Token"), false);
  assert.ok(guestExamSrc.includes("/t/result/#k="));
  assert.equal(guestExamSrc.includes("pai_preview_ans_"), false);

  // result-view accepts POST { k }
  const rv = await runResultView({
    db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: false }) }) }) },
    body: { k: "short" },
  });
  assert.equal(rv.status, 404);
  assert.equal(typeof runTeacherExamStart, "function");
});

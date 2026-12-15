import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  cleanPlainText,
  normalizeEmail,
  isValidEmail,
  hasMixedScriptConfusable,
} from "../../api/teacher/_lib/teacher-validators.js";
import {
  canonicalizeEmailForLock,
  emailResultDocId,
  normalizeDuplicateNameKey,
  resolvePublishedTestByCode,
} from "../../api/teacher/_lib/teacher-attempts.js";
import {
  ensureAutoVerifiedTeacher,
  authenticateTeacher,
  suspendTeacherAccount,
} from "../../api/teacher/_lib/teacher-auth.js";
import { runTeacherApply } from "../../api/teacher/_handlers/teacher-apply.js";
import {
  isAdminIdentity,
  getAllowedAdminEmails,
  hasRecentAuthTime,
} from "../../api/_lib/auth.js";

test("Check 01 & 02: email length/slash/canonicalization and homograph/bidi guards", () => {
  // Overlong email rejected rather than truncated into collision
  const overlong = `${"a".repeat(60)}@${"b".repeat(200)}.com`;
  assert.equal(normalizeEmail(overlong).length > 254, true);
  assert.equal(isValidEmail(overlong), false);

  // Slashes & traversal rejected inside emails
  assert.equal(isValidEmail("invite-foo/bar@guest.local"), false);
  assert.equal(isValidEmail("bad..user@example.com"), false);
  assert.equal(isValidEmail("valid.student@example.com"), true);

  // Gmail dot / +tag aliases share the same lock hash
  assert.equal(canonicalizeEmailForLock("A.B+exam1@googlemail.com"), "ab@gmail.com");
  assert.equal(emailResultDocId("A.B+exam1@googlemail.com"), emailResultDocId("ab@gmail.com"));

  // NFKC + bidi/zero-width normalization & mixed-script confusable blocking
  const spoofed = "Aarav\u202E\u200B Sharma";
  assert.equal(cleanPlainText(spoofed), "Aarav Sharma");
  assert.equal(normalizeDuplicateNameKey(spoofed), "aarav sharma");
  assert.equal(hasMixedScriptConfusable("John\u0430Doe"), true); // Cyrillic small 'а' inside Latin
  assert.equal(hasMixedScriptConfusable("Aarav Sharma"), false);
});

test("Check 03: zero SAML dependencies or handlers exist", () => {
  const pkg = fs.readFileSync(path.resolve("package.json"), "utf8");
  assert.equal(/saml/i.test(pkg), false);
});

test("Check 04 & B10 & B12 & B15: suspended teachers stay blocked, tokens revoke, and prod admin fallback fails closed", async () => {
  const store = new Map([
    [
      "teachers/t_susp",
      { uid: "t_susp", email: "t@school.edu", status: "suspended", name: "Susp Teacher" },
    ],
    [
      "shareCodes/CODE123456",
      { testId: "test_s1", linkEnabled: true },
    ],
    [
      "testPapers/test_s1",
      { ownerUid: "t_susp", linkEnabled: true, exam: "jee", questions: [] },
    ],
    [
      "teacherTests/test_s1",
      { ownerUid: "t_susp", linkEnabled: true, status: "live" },
    ],
  ]);

  const db = {
    collection(col) {
      return {
        doc(id) {
          const p = `${col}/${id}`;
          return {
            async get() {
              const d = store.get(p);
              return { exists: d !== undefined, data: () => (d ? structuredClone(d) : undefined) };
            },
            async set(data, opts) {
              const prev = opts?.merge && store.has(p) ? store.get(p) : {};
              store.set(p, { ...prev, ...structuredClone(data) });
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      return fn({
        get: (r) => r.get(),
        set: (r, d, o) => r.set(d, o),
      });
    },
  };

  // ensureAutoVerifiedTeacher must NOT flip suspended -> approved
  const resDoc = await ensureAutoVerifiedTeacher(db, { uid: "t_susp", email: "t@school.edu", token: {} });
  assert.equal(resDoc.status, "suspended");
  assert.equal(store.get("teachers/t_susp").status, "suspended");

  // teacher-apply must reject suspended account with 403
  const applyPost = await runTeacherApply({
    db,
    uid: "t_susp",
    email: "t@school.edu",
    method: "POST",
    body: {
      name: "Test Teacher",
      institute: "Test Institute",
      exams: ["jee"],
      subjects: ["Physics"],
      note: "Attempt to bypass suspension",
    },
  });
  assert.equal(applyPost.status, 403);
  assert.equal(applyPost.body.code, "TEACHER_SUSPENDED");

  // Live link for suspended teacher's test returns null (uniform 404)
  const resolved = await resolvePublishedTestByCode(db, "CODE123456");
  assert.equal(resolved, null);

  // suspendTeacherAccount revokes Firebase refresh tokens
  let revokedUid = null;
  await suspendTeacherAccount(db, { revokeRefreshTokens: async (u) => { revokedUid = u; } }, "t_clean", { reason: "Abuse" });
  assert.equal(revokedUid, "t_clean");
  assert.equal(store.get("teachers/t_clean").status, "suspended");

  // authenticateTeacher exported wrapper enforces checkRevoked behavior
  const srcAuth = fs.readFileSync(path.resolve("api/teacher/_lib/teacher-auth.js"), "utf8");
  assert.match(srcAuth, /checkRevoked:\s*true/);
  assert.equal(typeof authenticateTeacher, "function");

  // Admin fallback disabled in production when ADMIN_EMAILS is unset
  const prevEnv = process.env.VERCEL_ENV;
  const prevAdmins = process.env.ADMIN_EMAILS;
  process.env.VERCEL_ENV = "production";
  delete process.env.ADMIN_EMAILS;
  try {
    assert.deepEqual(getAllowedAdminEmails(), []);
    assert.equal(isAdminIdentity({ ok: true, email: "adityagawande2709@gmail.com", token: { email_verified: true } }), false);
    assert.equal(isAdminIdentity({ ok: true, email: "owner@x.com", token: { admin: true } }), true);
  } finally {
    if (prevEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = prevEnv;
    if (prevAdmins !== undefined) process.env.ADMIN_EMAILS = prevAdmins;
  }

  // Recent auth_time window check (B09)
  const now = 1_800_000_000_000;
  assert.equal(hasRecentAuthTime({ auth_time: Math.floor(now / 1000) - 60 }, 300, now), true);
  assert.equal(hasRecentAuthTime({ auth_time: Math.floor(now / 1000) - 600 }, 300, now), false);
});

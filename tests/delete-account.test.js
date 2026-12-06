import test from "node:test";
import assert from "node:assert/strict";

import { deleteAccountWithDeps } from "../netlify/functions/delete-account.js";

function createFullDeletionMockDb(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) store.set(k, structuredClone(v));

  function deepMerge(target, patch) {
    const out = { ...target };
    for (const [k, v] of Object.entries(patch || {})) {
      if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
        out[k] = deepMerge(out[k], v);
      } else {
        out[k] = structuredClone(v);
      }
    }
    return out;
  }

  function makeQuery(prefix, filters = [], maxLimit = 200) {
    const q = {
      where(field, op, val) {
        return makeQuery(prefix, [...filters, { field, op, val }], maxLimit);
      },
      limit(n) {
        return makeQuery(prefix, filters, n);
      },
      async get() {
        let rows = [];
        for (const [path, val] of store.entries()) {
          if (!path.startsWith(prefix + "/")) continue;
          const rest = path.slice(prefix.length + 1);
          if (rest.includes("/")) continue;
          rows.push({ id: rest, data: () => structuredClone(val) });
        }
        for (const f of filters) {
          rows = rows.filter((r) => (f.op === "==" ? r.data()?.[f.field] === f.val : true));
        }
        const docs = rows.slice(0, maxLimit);
        return { empty: docs.length === 0, size: docs.length, docs };
      },
    };
    return q;
  }

  function makeDocRef(docPath) {
    const qPrefix = `${docPath}`;
    return {
      id: docPath.split("/").pop(),
      path: docPath,
      async get() {
        const d = store.get(docPath);
        return { id: docPath.split("/").pop(), exists: d !== undefined, data: () => (d !== undefined ? structuredClone(d) : undefined) };
      },
      async set(data, opts = {}) {
        const prev = opts.merge && store.has(docPath) ? store.get(docPath) : {};
        store.set(docPath, opts.merge ? deepMerge(prev, data) : structuredClone(data));
      },
      async update(patch) {
        const cur = store.get(docPath) || {};
        store.set(docPath, { ...cur, ...structuredClone(patch) });
      },
      async delete() {
        store.delete(docPath);
      },
      collection(sub) {
        return makeColRef(`${qPrefix}/${sub}`);
      },
    };
  }

  function makeColRef(prefix) {
    return {
      ...makeQuery(prefix),
      doc: (id) => makeDocRef(`${prefix}/${id}`),
    };
  }

  return {
    store,
    collection: (name) => makeColRef(name),
    async recursiveDelete(docRef) {
      const prefix = `${docRef.path}/`;
      for (const k of [...store.keys()]) {
        if (k === docRef.path || k.startsWith(prefix)) store.delete(k);
      }
    },
    async runTransaction(fn) {
      const staged = [];
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, opts = {}) => staged.push({ op: "set", ref, data, opts }),
        delete: (ref) => staged.push({ op: "delete", ref }),
      };
      const out = await fn(tx);
      for (const s of staged) {
        if (s.op === "set") await s.ref.set(s.data, s.opts);
        else await s.ref.delete();
      }
      return out;
    },
  };
}

test("deleteAccount rejects stale auth_time, non-matching DELETE confirmation, and another user's uid", async () => {
  const nowMs = Date.parse("2026-12-06T12:00:00Z");
  const nowSec = Math.floor(nowMs / 1000);
  const db = createFullDeletionMockDb();

  // Attempting someone else's account -> 403
  const other = await deleteAccountWithDeps(
    { db, authAdmin: {}, uid: "u1", token: { auth_time: nowSec }, nowMs },
    { confirmText: "DELETE", uid: "u2" }
  );
  assert.equal(other.statusCode, 403);

  // Stale auth_time (> 5 min ago) -> 401 auth/requires-recent-login
  const stale = await deleteAccountWithDeps(
    { db, authAdmin: {}, uid: "u1", token: { auth_time: nowSec - 400 }, nowMs },
    { confirmText: "DELETE" }
  );
  assert.equal(stale.statusCode, 401);
  assert.equal(stale.body.code, "auth/requires-recent-login");

  // Wrong confirmation text -> 400
  const badConfirm = await deleteAccountWithDeps(
    { db, authAdmin: {}, uid: "u1", token: { auth_time: nowSec - 20 }, nowMs },
    { confirmText: "remove" }
  );
  assert.equal(badConfirm.statusCode, 400);
});

test("deleteAccount purges complete user tree, league entries, feedback/stats, testimonials, sessions, Auth user, and resumes cleanly after interruption", async () => {
  const nowMs = Date.parse("2026-12-06T12:00:00Z");
  const nowSec = Math.floor(nowMs / 1000);

  const db = createFullDeletionMockDb({
    "users/u_del": { email: "aarav@example.com", stats: { jee: { testsCompleted: 2 } } },
    "users/u_del/attempts/att1": { exam: "jee", score: 120 },
    "users/u_del/mistakes/m1": { question: "Q1" },
    "users/u_del/profile/gamification": { xpTotal: 250, leagueGroup: "jee" },
    "users/u_del/profile/preferences": { class: "12", goals: ["jee_main"], onboardingCompleted: true },
    "users/u_del/private/quotas": { summaryQuotaCount: 1 },
    "leagues/2026-W49": { weekId: "2026-W49" },
    "leagues/2026-W49/cohorts/jee_gold_cohort_01": {
      members: {
        u_del: { uid: "u_del", name: "Aarav M.", xpWeek: 120 },
        u_other: { uid: "u_other", name: "Meera K.", xpWeek: 90 },
      },
    },
    "feedback/fb1": { id: "fb1", uid: "u_del", rating: 5, message: "Great test platform!" },
    "testimonials/tm1": { id: "tm1", sourceFeedbackId: "fb1", name: "Aarav M." },
    "stats/feedback": { count: 2, ratingSum: 9, byRating: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 } },
    "stats/preferences": { totalOnboarded: 3, byGoal: { jee_main: 2, neet: 1 }, byClass: { 12: 3 } },
    "sessions/sess1": { uid: "u_del", createdAt: nowMs },
    "sessions/sessOther": { uid: "u_other", createdAt: nowMs },
    "questionBank/sharedHash": { verified: true, exam: "jee" },
  });

  let revoked = false;
  let authDeleted = false;
  const authAdmin = {
    async revokeRefreshTokens(target) {
      if (target === "u_del") revoked = true;
    },
    async deleteUser(target) {
      if (target === "u_del") authDeleted = true;
    },
  };

  // Call 1 with maxStepsPerCall: 3 simulates function pause/resume across chunks
  const chunk1 = await deleteAccountWithDeps(
    { db, authAdmin, uid: "u_del", token: { auth_time: nowSec - 10 }, nowMs, maxStepsPerCall: 3 },
    { confirmText: "DELETE" }
  );
  assert.equal(chunk1.statusCode, 200);
  assert.equal(chunk1.body.done, false);
  assert.equal(revoked, true);
  assert.equal(authDeleted, false); // Auth user deleted LAST!

  // Call 2 resumes from saved deletionJobs/{uid} until done: true
  const chunk2 = await deleteAccountWithDeps(
    { db, authAdmin, uid: "u_del", token: { auth_time: nowSec - 15 }, nowMs, maxStepsPerCall: 10 },
    { confirmText: "DELETE" }
  );
  assert.equal(chunk2.statusCode, 200);
  assert.equal(chunk2.body.done, true);
  assert.equal(authDeleted, true);

  // Verify ALL data containing uid is gone cleanly, while other users and shared bank remain intact
  for (const [path, val] of db.store.entries()) {
    if (path.startsWith("deletionAudit/")) {
      assert.equal(val.action, "account_deleted");
      assert.equal(val.name, undefined);
      assert.equal(val.email, undefined);
      continue;
    }
    const serialized = JSON.stringify(val);
    assert.equal(path.includes("u_del"), false, `Unexpected leftover doc at ${path}`);
    assert.equal(serialized.includes("u_del"), false, `Unexpected leftover uid in ${path}`);
    assert.equal(serialized.includes("Aarav"), false, `Unexpected leftover name in ${path}`);
  }

  // Stats aggregates decremented accurately
  assert.equal(db.store.get("stats/feedback").count, 1);
  assert.equal(db.store.get("stats/feedback").ratingSum, 4);
  assert.equal(db.store.get("stats/preferences").totalOnboarded, 2);
  assert.equal(db.store.get("stats/preferences").byGoal.jee_main, 1);
  assert.ok(db.store.get("leagues/2026-W49/cohorts/jee_gold_cohort_01").members.u_other);
  assert.ok(db.store.get("questionBank/sharedHash"));
  assert.ok(db.store.get("sessions/sessOther"));

  // Second idempotent call after completion is harmless and doesn't double-decrement stats
  const repeat = await deleteAccountWithDeps(
    { db, authAdmin, uid: "u_del", token: { auth_time: nowSec - 20 }, nowMs },
    { confirmText: "DELETE" }
  );
  assert.equal(repeat.statusCode, 200);
  assert.equal(repeat.body.done, true);
  assert.equal(db.store.get("stats/feedback").count, 1);
});

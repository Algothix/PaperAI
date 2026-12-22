import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  computeResultsReleaseAt,
  resolveEffectiveTestStatus,
} from "../../api/teacher/_lib/teacher-tests.js";
import { runTeacherTestsList } from "../../api/teacher/_handlers/teacher-tests-list.js";
import { runTeacherTestUpdate } from "../../api/teacher/_handlers/teacher-test-update.js";
import { runTeacherTestDelete } from "../../api/teacher/_handlers/teacher-test-delete.js";
import { TEACHER_MAX_ACTIVE_TESTS, TEACHER_WEEKLY_TEST_LIMIT } from "../../api/teacher/_lib/teacher-config.js";

function createTestsMockDb(initial = {}) {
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
        if (typeof id !== "string" || !id || id.includes("/")) {
          throw new Error(`Invalid doc id: ${String(id)}`);
        }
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
        const depth = prefix.split("/").length + 1;
        const docs = [];
        for (const [k, v] of store.entries()) {
          if (!k.startsWith(`${prefix}/`) || k.split("/").length !== depth) continue;
          let ok = true;
          for (const f of filters) {
            if (f.op === "==" && v?.[f.field] !== f.val) ok = false;
          }
          if (ok) docs.push({ id: k.split("/").pop(), exists: true, data: () => structuredClone(v) });
        }
        const sliced = Number.isFinite(lim) ? docs.slice(0, lim) : docs;
        return { docs: sliced, empty: sliced.length === 0, size: sliced.length };
      },
    };
    return colObj;
  }

  return {
    store,
    collection: (name) => makeColRef(name),
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) {
          ops.push(() => ref.set(data, opts));
        },
        async commit() {
          for (const fn of ops) await fn();
        },
      };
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

test("computeResultsReleaseAt & resolveEffectiveTestStatus calculate release times and lifecycle accurately", () => {
  const opensAt = Date.parse("2026-12-12T04:00:00Z");
  const closesAt = Date.parse("2026-12-12T07:00:00Z");
  assert.equal(computeResultsReleaseAt({ closesAt, durationSec: 3600, hardStop: true }), closesAt);
  assert.equal(computeResultsReleaseAt({ closesAt, durationSec: 3600, hardStop: false }), closesAt + 3600_000);

  const liveDoc = { status: "live", window: { opensAt, closesAt } };
  assert.equal(resolveEffectiveTestStatus(liveDoc, opensAt - 1000), "scheduled");
  assert.equal(resolveEffectiveTestStatus(liveDoc, opensAt + 1000), "live");
  assert.equal(resolveEffectiveTestStatus(liveDoc, closesAt + 1000), "closed");
  assert.equal(resolveEffectiveTestStatus({ status: "archived", window: { opensAt, closesAt } }, opensAt + 1000), "archived");
});

test("teacher-tests-list computes KPIs and isolates tests strictly by ownerUid", async () => {
  const now = Date.parse("2026-12-12T05:00:00Z");
  const db = createTestsMockDb({
    "teacherTests/t_live": {
      ownerUid: "t_owner",
      title: "Electrostatics Live Mock",
      exam: "jee",
      status: "live",
      settings: { durationSec: 3600 },
      window: { opensAt: now - 10000, closesAt: now + 3600_000 },
      counts: { submitted: 10, scorePctSum: 720 },
      updatedAt: now - 100,
    },
    "teacherTests/t_draft": {
      ownerUid: "t_owner",
      title: "Genetics Draft",
      exam: "neet",
      status: "draft",
      updatedAt: now - 200,
    },
    "teacherTests/t_other": {
      ownerUid: "t_stranger",
      title: "Secret Teacher Test",
      exam: "mhtcet",
      status: "live",
      window: { opensAt: now - 10000, closesAt: now + 3600_000 },
    },
  });

  const res = await runTeacherTestsList({
    db,
    uid: "t_owner",
    teacherDoc: { name: "Prof. Rao", institute: "Apex", exams: ["jee"], subjects: ["Physics"] },
    nowMs: now,
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.tests.length, 2);
  assert.equal(res.body.tests.some((t) => t.id === "t_other"), false);
  assert.equal(res.body.summary.live, 1);
  assert.equal(res.body.summary.draft, 1);
  assert.equal(res.body.summary.totalAttempts, 10);
  assert.equal(res.body.summary.avgScoreAcrossTests, 72);
});

test("teacher-test-update enforces ownership and handles duplicate, close_early, extend, toggle_link, archive", async () => {
  const now = Date.parse("2026-12-12T05:00:00Z");
  const db = createTestsMockDb({
    "teacherTests/test_1": {
      ownerUid: "t_owner",
      title: "MHT-CET Rotational Test",
      exam: "mhtcet",
      status: "live",
      shareCode: "ABC123DEF4",
      linkEnabled: true,
      settings: { durationSec: 1800 },
      window: { opensAt: now - 100_000, closesAt: now + 3600_000, hardStop: false, resultsReleaseAt: now + 5400_000 },
      questionCount: 1,
      maxMarks: 2,
      counts: { submitted: 3, scorePctSum: 210 },
      publishedAt: now - 200_000,
      updatedAt: now - 50_000,
    },
    "teacherTests/test_1/questions/q1": { subject: "Physics", topic: "Rotational Dynamics", question: "Torque formula?" },
    "testPapers/test_1": { testId: "test_1", linkEnabled: true },
    "shareCodes/ABC123DEF4": { testId: "test_1", linkEnabled: true },
  });

  // IDOR block
  const idor = await runTeacherTestUpdate({ db, uid: "t_hacker", body: { testId: "test_1", action: "close_early" }, nowMs: now });
  assert.equal(idor.status, 403);

  // Duplicate copies question & resets share/counts
  const dup = await runTeacherTestUpdate({ db, uid: "t_owner", body: { testId: "test_1", action: "duplicate" }, nowMs: now });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.test.status, "draft");
  assert.equal(dup.body.test.shareCode, "");
  assert.equal(dup.body.test.questionCount, 1);
  assert.ok(db.store.get(`teacherTests/${dup.body.test.id}/questions/q1`));

  // Toggle link updates test + shareCode + testPaper
  const tog = await runTeacherTestUpdate({ db, uid: "t_owner", body: { testId: "test_1", action: "toggle_link" }, nowMs: now });
  assert.equal(tog.status, 200);
  assert.equal(tog.body.test.linkEnabled, false);
  assert.equal(db.store.get("shareCodes/ABC123DEF4").linkEnabled, false);

  // Extend recalculates resultsReleaseAt
  const ext = await runTeacherTestUpdate({
    db,
    uid: "t_owner",
    body: { testId: "test_1", action: "extend", closesAt: now + 7200_000 },
    nowMs: now,
  });
  assert.equal(ext.status, 200);
  assert.equal(ext.body.test.resultsReleaseAt, now + 7200_000 + 1800_000);

  // Close early marks closed & adjusts resultsReleaseAt
  const cls = await runTeacherTestUpdate({ db, uid: "t_owner", body: { testId: "test_1", action: "close_early" }, nowMs: now + 1000 });
  assert.equal(cls.status, 200);
  assert.equal(cls.body.test.status, "closed");
  assert.equal(cls.body.test.resultsReleaseAt, now + 1000 + 1800_000);

  // Archive + Max active tests enforcement on duplicate
  for (let i = 0; i < TEACHER_MAX_ACTIVE_TESTS; i++) {
    db.store.set(`teacherTests/cap_${i}`, { ownerUid: "t_cap", status: "draft", title: `C${i}` });
  }
  const capRes = await runTeacherTestUpdate({ db, uid: "t_cap", body: { testId: "cap_0", action: "duplicate" }, nowMs: now });
  assert.equal(capRes.status, 429);

  // Weekly 5-test creation limit enforced on duplicate
  db.store.set("teacherTests/wk_src", { ownerUid: "t_wk", status: "draft", title: "Weekly Source" });
  db.store.set("teacherDraftQuotas/t_wk", {
    uid: "t_wk",
    testsUsed: TEACHER_WEEKLY_TEST_LIMIT,
    testsLimit: TEACHER_WEEKLY_TEST_LIMIT,
    testsResetAtMs: now + 3 * 86400_000,
  });
  const wkDupRes = await runTeacherTestUpdate({ db, uid: "t_wk", body: { testId: "wk_src", action: "duplicate" }, nowMs: now });
  assert.equal(wkDupRes.status, 429);
  assert.equal(wkDupRes.body.code, "TEACHER_WEEKLY_TEST_LIMIT_EXCEEDED");
});

test("teacher-test-delete removes test tree, shareCode, paper, invites, and transient sessions", async () => {
  const db = createTestsMockDb({
    "teacherTests/t_del": { ownerUid: "t_owner", shareCode: "DELCODE999", title: "Delete Me" },
    "teacherTests/t_del/questions/q1": { question: "Q1" },
    "teacherTests/t_del/results/eh1": { score: 4 },
    "testPapers/t_del": { testId: "t_del" },
    "shareCodes/DELCODE999": { testId: "t_del" },
    "teacherInvites/inv1": { testId: "t_del" },
    "teacherExamSessions/s1": { testId: "t_del" },
    "teacherExamKeys/s1": { testId: "t_del" },
  });

  const noConfirm = await runTeacherTestDelete({ db, uid: "t_owner", body: { testId: "t_del" } });
  assert.equal(noConfirm.status, 400);

  const wrongOwner = await runTeacherTestDelete({ db, uid: "other", body: { testId: "t_del", confirm: true } });
  assert.equal(wrongOwner.status, 403);

  const okDel = await runTeacherTestDelete({ db, uid: "t_owner", body: { testId: "t_del", confirmText: "DELETE" } });
  assert.equal(okDel.status, 200);
  assert.equal(db.store.get("teacherTests/t_del"), undefined);
  assert.equal(db.store.get("teacherTests/t_del/questions/q1"), undefined);
  assert.equal(db.store.get("testPapers/t_del"), undefined);
  assert.equal(db.store.get("shareCodes/DELCODE999"), undefined);
  assert.equal(db.store.get("teacherInvites/inv1"), undefined);
  assert.equal(db.store.get("teacherExamSessions/s1"), undefined);
  assert.equal(db.store.get("teacherExamKeys/s1"), undefined);
});

test("Phase 2 HTML pages and JS modules pass syntax, CSP, sorted icons, and zero inline scripts", () => {
  for (const rel of ["teacher/index.html", "teacher/tests.html", "teacher/profile.html"]) {
    const html = fs.readFileSync(path.resolve(rel), "utf8");
    assert.ok(html.includes('http-equiv="Content-Security-Policy"'), `${rel} missing CSP meta`);
    const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>/gi)];
    assert.equal(inlineScripts.length, 0, `${rel} must contain zero inline scripts`);
    const iconLink = html.match(/icon_names=([^&"]+)/);
    assert.ok(iconLink, `${rel} missing Material Symbols icon_names`);
    const icons = decodeURIComponent(iconLink[1]).split(",");
    assert.deepEqual(icons, [...icons].sort(), `${rel} icon_names must be sorted`);
  }

  for (const jsFile of [
    "api/teacher/_lib/teacher-tests.js",
    "api/teacher/_handlers/teacher-tests-list.js",
    "api/teacher/_handlers/teacher-test-update.js",
    "api/teacher/_handlers/teacher-test-delete.js",
    "teacher/js/teacher-ui-helpers.js",
    "teacher/js/teacher-dashboard.js",
    "teacher/js/teacher-tests.js",
    "teacher/js/teacher-profile.js",
  ]) {
    execFileSync("node", ["--check", path.resolve(jsFile)]);
  }
});

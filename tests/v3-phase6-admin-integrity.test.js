import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  listIntegrityQueue,
  resolveIntegrityDecision,
  setStudentAccommodation,
} from "../netlify/functions/admin-metrics.js";

function createMockDb(seed = {}) {
  const store = new Map(Object.entries(seed));

  const makeDocRef = (docPath) => ({
    id: docPath.split("/").pop(),
    path: docPath,
    async get() {
      const data = store.get(docPath);
      return {
        id: docPath.split("/").pop(),
        exists: data !== undefined,
        data: () => (data ? structuredClone(data) : undefined),
      };
    },
    async set(val, opts = {}) {
      const prev = opts?.merge && store.has(docPath) ? store.get(docPath) : {};
      store.set(docPath, { ...prev, ...structuredClone(val) });
    },
  });

  return {
    store,
    collection(name) {
      return {
        doc(id) {
          const base = `${name}/${id}`;
          return {
            ...makeDocRef(base),
            collection(sub) {
              return {
                doc(subId) {
                  return makeDocRef(`${base}/${sub}/${subId}`);
                },
              };
            },
          };
        },
        limit() {
          return {
            async get() {
              const prefix = `${name}/`;
              const docs = [];
              for (const [k, v] of store.entries()) {
                if (k.startsWith(prefix) && !k.slice(prefix.length).includes("/")) {
                  docs.push({
                    id: k.slice(prefix.length),
                    data: () => structuredClone(v),
                  });
                }
              }
              return { empty: docs.length === 0, docs };
            },
          };
        },
      };
    },
  };
}

test("listIntegrityQueue filters pending vs all and counts pending rows accurately", async () => {
  const db = createMockDb({
    "integrityAudit/sess_1": {
      uid: "u1",
      exam: "jee",
      violationCount: 3,
      reviewDecision: "pending",
      submittedAt: 1000,
    },
    "integrityAudit/sess_2": {
      uid: "u2",
      exam: "neet",
      violationCount: 2,
      reviewDecision: "approved",
      submittedAt: 2000,
    },
    "integrityAudit/sess_3": {
      uid: "u3",
      exam: "mhtcet",
      violationCount: 4,
      submittedAt: 3000,
    },
  });

  const pendingRes = await listIntegrityQueue(db, { filter: "pending" });
  assert.equal(pendingRes.ok, true);
  assert.equal(pendingRes.pendingCount, 2);
  assert.deepEqual(
    pendingRes.items.map((x) => x.id),
    ["sess_3", "sess_1"]
  );

  const allRes = await listIntegrityQueue(db, { filter: "all" });
  assert.equal(allRes.items.length, 3);
  assert.equal(allRes.pendingCount, 2);
});

test("resolveIntegrityDecision approves a flagged exam, unlocks rewards once, and updates audit/attempt", async () => {
  const db = createMockDb({
    "integrityAudit/sess_flag_1": {
      uid: "student_1",
      exam: "jee",
      reviewDecision: "pending",
      submittedAt: 5000,
    },
    "examSessions/sess_flag_1": {
      uid: "student_1",
      exam: "jee",
      totalDurationSec: 1800,
      generationMode: "normal",
      rewardsUnlocked: false,
      resultPayload: {
        timeSpentSeconds: 900,
        scoreResult: {
          totalQuestions: 10,
          attempted: 9,
          correct: 8,
          accuracy: 89,
        },
      },
    },
    "users/student_1/attempts/sess_flag_1": {
      integrityStatus: "verification_pending",
      percentileEst: 92,
      rankEst: 12000,
    },
  });

  let rewardCalls = 0;
  const fakeAwardRewards = async (_db, uid, opts) => {
    rewardCalls += 1;
    assert.equal(uid, "student_1");
    assert.equal(opts.correctCount, 8);
    return { xpEarned: 150 };
  };

  const first = await resolveIntegrityDecision(db, {
    sessionId: "sess_flag_1",
    decision: "approved",
    adminEmail: "reviewer@example.com",
    nowMs: 9000,
    awardRewardsFn: fakeAwardRewards,
  });
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.integrityStatus, "clean");
  assert.deepEqual(first.body.unlockedRewards, { xpEarned: 150 });
  assert.equal(rewardCalls, 1);

  assert.equal(db.store.get("integrityAudit/sess_flag_1").reviewDecision, "approved");
  assert.equal(db.store.get("examSessions/sess_flag_1").rewardsUnlocked, true);
  assert.equal(db.store.get("users/student_1/attempts/sess_flag_1").integrityStatus, "clean");

  // Re-approving must NOT double-award XP once rewardsUnlocked === true
  const second = await resolveIntegrityDecision(db, {
    sessionId: "sess_flag_1",
    decision: "approved",
    adminEmail: "reviewer@example.com",
    nowMs: 9500,
    awardRewardsFn: fakeAwardRewards,
  });
  assert.equal(second.statusCode, 200);
  assert.equal(rewardCalls, 1);
});

test("resolveIntegrityDecision invalidates a flagged attempt and strips rank/percentile", async () => {
  const db = createMockDb({
    "integrityAudit/sess_bad": {
      uid: "student_2",
      exam: "neet",
      reviewDecision: "pending",
      submittedAt: 5000,
    },
    "examSessions/sess_bad": {
      uid: "student_2",
      exam: "neet",
      rewardsUnlocked: false,
    },
    "users/student_2/attempts/sess_bad": {
      integrityStatus: "verification_pending",
      percentileEst: 99,
      rankEst: 400,
    },
  });

  const res = await resolveIntegrityDecision(db, {
    sessionId: "sess_bad",
    decision: "invalidated",
    adminEmail: "admin@example.com",
    nowMs: 12000,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.integrityStatus, "invalidated");
  const att = db.store.get("users/student_2/attempts/sess_bad");
  assert.equal(att.integrityStatus, "invalidated");
  assert.equal(att.percentileEst, null);
  assert.equal(att.rankEst, null);
});

test("setStudentAccommodation clamps extraTimePercent [0..200] and extraMinutes [0..180]", async () => {
  const db = createMockDb();

  const res = await setStudentAccommodation(db, {
    targetUid: "uid_acc_1",
    extraTimePercent: 999,
    extraMinutes: -25,
    adminEmail: "admin@example.com",
    nowMs: 7777,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.extraTimePercent, 200);
  assert.equal(res.body.extraMinutes, 0);

  const stored = db.store.get("users/uid_acc_1/meta/accommodations");
  assert.equal(stored.extraTimePercent, 200);
  assert.equal(stored.extraMinutes, 0);
  assert.equal(stored.updatedBy, "admin@example.com");

  const badUid = await setStudentAccommodation(db, { targetUid: "" });
  assert.equal(badUid.statusCode, 400);
});

test("admin.html contains Integrity Queue UI, Accommodation modal fields, and safe text/Esc escaping", () => {
  const html = fs.readFileSync(path.resolve("admin.html"), "utf8");
  assert.match(html, /data-admin-tab="integrity"/);
  assert.match(html, /id="tabIntegrityPanel"/);
  assert.match(html, /id="modalExtraPct"/);
  assert.match(html, /id="modalExtraMins"/);
  assert.match(html, /id="modalSaveAccBtn"/);
  assert.match(html, /resolve-integrity/);
  assert.match(html, /set-accommodation/);
  assert.match(html, /escapeHtml\(it\.sessionId\)/);
  assert.doesNotMatch(html, /AIza/);
});

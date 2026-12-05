import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  getIstWeekKey,
  resolveWeeklyXp,
  getLevelInfo,
  getLevelTitle,
  calculateTestXpBreakdown,
} from "../js/gamification-config.js";
import {
  advanceStreak,
  awardTestRewards,
  awardRevisionRewards,
  getIstDateKey,
  getIsoWeekKey,
} from "../netlify/functions/_lib/rewards.js";
import { runSessionStart } from "../netlify/functions/session-start.js";

function createMockDb(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, structuredClone(v));
  }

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
        const prev = opts.merge && store.has(docPath) ? store.get(docPath) : {};
        store.set(docPath, opts.merge ? deepMerge(prev, data) : structuredClone(data));
      },
      collection(sub) {
        return makeColRef(`${docPath}/${sub}`);
      },
    };
  }

  function makeColRef(prefix) {
    return {
      doc(id) {
        return makeDocRef(`${prefix}/${id}`);
      },
      limit() {
        return {
          async get() {
            const docs = [];
            for (const [k, v] of store.entries()) {
              if (k.startsWith(prefix + "/") && k.slice(prefix.length + 1).indexOf("/") === -1) {
                docs.push({
                  id: k.split("/").pop(),
                  data: () => structuredClone(v),
                });
              }
            }
            return {
              docs,
              forEach(fn) {
                docs.forEach(fn);
              },
            };
          },
        };
      },
    };
  }

  return {
    store,
    collection(name) {
      return makeColRef(name);
    },
    async runTransaction(fn) {
      const staged = [];
      const tx = {
        async get(ref) {
          return ref.get();
        },
        set(ref, data, opts = {}) {
          staged.push({ ref, data, opts });
        },
      };
      const out = await fn(tx);
      for (const { ref, data, opts } of staged) {
        await ref.set(data, opts);
      }
      return out;
    },
  };
}

test("Section 7.6 level titles, 500 XP thresholds, XP formulas & weekly header XP rollover", () => {
  assert.equal(getLevelTitle(1), "Rough Sheet");
  assert.equal(getLevelTitle(2), "Rough Sheet");
  assert.equal(getLevelTitle(3), "Notebook");
  assert.equal(getLevelTitle(4), "Notebook");
  assert.equal(getLevelTitle(5), "Practice Pro");
  assert.equal(getLevelTitle(6), "Mock Master");
  assert.equal(getLevelTitle(7), "Rank Chaser");
  assert.equal(getLevelTitle(9), "Rank Chaser");
  assert.equal(getLevelTitle(10), "Topper");
  assert.equal(getLevelTitle(14), "Topper");

  const l5 = getLevelInfo(2250);
  assert.equal(l5.level, 5);
  assert.equal(l5.levelTitle, "Practice Pro");
  assert.equal(l5.currentLevelXp, 2000);
  assert.equal(l5.nextLevelXp, 2500);
  assert.equal(l5.progressPct, 50);

  // Test XP formula: +50 completed, +2*correct, +30 if acc >= 80%, min(25, streak*5), +50 daily
  const xp = calculateTestXpBreakdown({
    totalQuestions: 10,
    attempted: 10,
    correctCount: 8,
    accuracy: 80,
    streak: 10, // capped at 25
    mode: "daily",
    dailyChallengeBonusEligible: true,
  });
  assert.equal(xp.totalXp, 50 + 16 + 30 + 25 + 50);

  // Weekly XP resolution resets on new ISO week
  const monWeek49Ms = Date.parse("2026-12-01T06:00:00Z"); // Tue in 2026-W49 IST
  const nextWeekMs = Date.parse("2026-12-08T06:00:00Z"); // Tue in 2026-W50 IST
  const w49 = getIstWeekKey(monWeek49Ms);
  assert.notEqual(w49, getIstWeekKey(nextWeekMs));
  assert.equal(resolveWeeklyXp({ weekId: w49, xpWeek: 185, xpTotal: 900 }, monWeek49Ms), 185);
  assert.equal(resolveWeeklyXp({ weekId: w49, xpWeek: 185, xpTotal: 900 }, nextWeekMs), 0);
});

test("advanceStreak handles fixed-date progression, 1-day freeze consumption, 2-day reset, and freeze cap", () => {
  const day1 = Date.parse("2026-12-01T10:00:00Z"); // Tue IST
  const day2 = Date.parse("2026-12-02T10:00:00Z"); // Wed IST
  const day3 = Date.parse("2026-12-03T10:00:00Z"); // Thu IST
  const day5 = Date.parse("2026-12-05T10:00:00Z"); // Sat IST (missed Fri -> 1 missed day)
  const day8 = Date.parse("2026-12-08T10:00:00Z"); // Next Tue (missed Sun & Mon -> 2 missed days)

  const weekId1 = getIsoWeekKey(day1);
  // Day 6 -> Day 7 earns 1 freeze
  const earnFreeze = advanceStreak(
    { current: 6, best: 6, lastActiveDate: getIstDateKey(day1), freezes: 0, weekDays: [true, true, false, false, false, false, false] },
    weekId1,
    weekId1,
    day2
  );
  assert.equal(earnFreeze.streak.current, 7);
  assert.equal(earnFreeze.streak.freezes, 1);
  assert.equal(earnFreeze.streakGrew, true);

  // Same calendar day does not increment streak again
  const sameDay = advanceStreak(earnFreeze.streak, weekId1, weekId1, day2 + 3600000);
  assert.equal(sameDay.streak.current, 7);
  assert.equal(sameDay.streakGrew, false);

  // Miss 1 day (active day3, check on day5) consumes freeze and keeps streak growing
  const atDay3 = advanceStreak(sameDay.streak, weekId1, weekId1, day3);
  const after1DayGap = advanceStreak(atDay3.streak, weekId1, weekId1, day5);
  assert.equal(after1DayGap.freezeUsed, true);
  assert.equal(after1DayGap.streak.freezes, 0);
  assert.equal(after1DayGap.streak.current, 9);

  // Miss 2+ days (day5 -> day8) with 0 freezes resets streak to 1
  const weekId2 = getIsoWeekKey(day8);
  const resetAfterGap = advanceStreak(after1DayGap.streak, weekId1, weekId2, day8);
  assert.equal(resetAfterGap.streak.current, 1);
  assert.equal(resetAfterGap.streak.best, 9);
  assert.equal(resetAfterGap.streak.weekDays.filter(Boolean).length, 1);

  // Freeze max cap stays <= 2
  const capped = advanceStreak(
    { current: 13, best: 13, lastActiveDate: getIstDateKey(day1), freezes: 2 },
    weekId1,
    weekId1,
    day2
  );
  assert.equal(capped.streak.freezes, 2);
});

test("Daily Challenge awards +50 XP once per IST day and Revision awards +20 XP", async () => {
  const fixedDay = Date.parse("2026-12-05T09:00:00Z"); // 14:30 IST on 2026-12-05
  const nextDay = Date.parse("2026-12-06T09:00:00Z");
  const todayKey = getIstDateKey(fixedDay);
  const db = createMockDb({
    "users/u1/profile/gamification": {
      xpTotal: 0,
      xpWeek: 0,
      weekId: getIsoWeekKey(fixedDay),
      streak: { current: 1, best: 1, lastActiveDate: todayKey, freezes: 0 },
      badges: [],
    },
  });

  const firstDaily = await awardTestRewards(db, "u1", {
    displayName: "Riya Verma",
    totalQuestions: 5,
    attempted: 5,
    correctCount: 4,
    accuracy: 80,
    mode: "daily",
    nowMs: fixedDay,
  });
  assert.equal(firstDaily.dailyChallengeAwarded, true);
  assert.equal(firstDaily.xpAwarded, 50 + 8 + 30 + 5 + 50); // 143 XP
  assert.equal(firstDaily.dailyChallengeDate, todayKey);

  // Second daily attempt on same IST day does NOT award second +50 XP bonus
  const secondDaily = await awardTestRewards(db, "u1", {
    displayName: "Riya Verma",
    totalQuestions: 5,
    attempted: 5,
    correctCount: 4,
    accuracy: 80,
    mode: "daily",
    nowMs: fixedDay + 3600000,
  });
  assert.equal(secondDaily.dailyChallengeAwarded, false);
  assert.equal(secondDaily.xpAwarded, 50 + 8 + 30 + 5); // 93 XP

  // Next IST day grants Daily Challenge +50 XP again
  const nextDaily = await awardTestRewards(db, "u1", {
    displayName: "Riya Verma",
    totalQuestions: 5,
    attempted: 5,
    correctCount: 5,
    accuracy: 100,
    mode: "daily",
    nowMs: nextDay,
  });
  assert.equal(nextDaily.dailyChallengeAwarded, true);

  // Revision awards flat +20 XP
  const rev = await awardRevisionRewards(db, "u1", { reviewedCount: 4, knewCount: 3, nowMs: nextDay });
  assert.equal(rev.xpAwarded, 20);
});

test("runSessionStart daily mode skips quota when served purely from mistakes + bank", async () => {
  const now = Date.parse("2026-12-05T10:00:00Z");
  const db = createMockDb({
    "users/u_daily": { testCount: 10, firstTestTimestamp: now - 1000 }, // Full quota used!
    "users/u_daily/mistakes/m1": {
      exam: "jee",
      subject: "Physics",
      topic: "Kinematics",
      question: "A car accelerates uniformly...",
      options: ["1", "2", "3", "4"],
      correctAnswer: "2",
      resolved: false,
      nextReviewAt: 100,
    },
    "users/u_daily/mistakes/m2": {
      exam: "jee",
      subject: "Chemistry",
      topic: "Mole Concept",
      question: "Molarity of pure water...",
      options: ["55.5 M", "18 M", "1 M", "10 M"],
      correctAnswer: "55.5 M",
      resolved: false,
      nextReviewAt: 200,
    },
  });

  // Bank returns 3 more -> total 5 Qs -> 0 AI batches -> succeeds EVEN at 10/10 quota without incrementing
  const okRes = await runSessionStart(
    {
      db,
      uid: "u_daily",
      now,
      body: {
        exam: "jee",
        numQuestions: 5,
        mode: "daily",
        subjects: { Physics: ["Kinematics"], Chemistry: ["Mole Concept"], Maths: ["Sets"] },
      },
    },
    {
      readSeenIdsFn: async () => new Set(),
      appendSeenIdsFn: async () => {},
      markBankQuestionsServedFn: async () => {},
      queryBankQuestionsFn: async () => [
        { bankId: "b".repeat(40), subject: "Maths", topic: "Sets", question: "Q3", options: ["a", "b", "c", "d"], correctAnswer: "a" },
        { bankId: "c".repeat(40), subject: "Physics", topic: "Kinematics", question: "Q4", options: ["a", "b", "c", "d"], correctAnswer: "b" },
        { bankId: "d".repeat(40), subject: "Chemistry", topic: "Mole Concept", question: "Q5", options: ["a", "b", "c", "d"], correctAnswer: "c" },
      ],
    }
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.bankQuestions.length, 5);
  assert.equal(okRes.body.plan.generateCount, 0);
  assert.equal(okRes.body.quota.charged, false);
  assert.equal(db.store.get("users/u_daily").testCount, 10);

  // If bank only has 1 question (shortfall needs AI), full 10/10 quota returns 429
  const blockedRes = await runSessionStart(
    {
      db,
      uid: "u_daily",
      now,
      body: {
        exam: "jee",
        numQuestions: 5,
        mode: "daily",
        subjects: { Physics: ["Kinematics"] },
      },
    },
    {
      readSeenIdsFn: async () => new Set(),
      appendSeenIdsFn: async () => {},
      markBankQuestionsServedFn: async () => {},
      queryBankQuestionsFn: async () => [],
    }
  );
  assert.equal(blockedRes.status, 429);
});

test("All Material Symbols HTML pages include alphabetically sorted icon_names subset covering live icons", () => {
  const iconPages = [
    "index.html",
    "about.html",
    "admin.html",
    "jee-generator.html",
    "neet-generator.html",
    "mht-cet-generator.html",
    "practice.html",
    "notebook.html",
    "progress.html",
    "league.html",
    "profile.html",
  ];
  for (const p of iconPages) {
    const html = fs.readFileSync(path.resolve(p), "utf8");
    const m = html.match(/Material\+Symbols\+Outlined[^"]*icon_names=([^&"]+)/);
    assert.ok(m, `${p} should define Material Symbols icon_names subset`);
    const names = m[1].split(",");
    const sorted = [...names].sort();
    assert.deepEqual(names, sorted, `${p} icon_names must be alphabetically sorted`);
    for (const required of ["home", "local_fire_department", "star", "verified", "ac_unit", "check_circle"]) {
      assert.ok(names.includes(required), `${p} icon_names missing ${required}`);
    }
  }
});

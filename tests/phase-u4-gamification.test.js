import test from "node:test";
import assert from "node:assert/strict";

import {
  FEATURES,
  BADGE_CATALOG,
  getLevelInfo,
  calculateTestXpBreakdown,
  getBadgeProgress,
  getLeagueTierInfo,
} from "../js/gamification-config.js";
import { NAV_ITEMS } from "../js/ui.js";
import {
  awardTestRewards,
  getIsoWeekKey,
  getIstDateKey,
  getPreviousIstDateKey,
} from "../netlify/functions/_lib/rewards.js";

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

  function makeDocRef(path) {
    return {
      id: path.split("/").pop(),
      path,
      async get() {
        const d = store.get(path);
        return {
          id: path.split("/").pop(),
          exists: d !== undefined,
          data: () => (d !== undefined ? structuredClone(d) : undefined),
        };
      },
      async set(data, opts = {}) {
        const prev = opts.merge && store.has(path) ? store.get(path) : {};
        store.set(path, opts.merge ? deepMerge(prev, data) : structuredClone(data));
      },
      collection(sub) {
        return makeColRef(`${path}/${sub}`);
      },
    };
  }

  function makeColRef(prefix) {
    return {
      doc(id) {
        return makeDocRef(`${prefix}/${id}`);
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

test("gamification-config computes levels, XP breakdowns, league tiers, and badge progress", () => {
  assert.equal(FEATURES.league, true);
  assert.equal(BADGE_CATALOG.length, 8);

  const l1 = getLevelInfo(0);
  assert.equal(l1.level, 1);
  assert.equal(l1.levelTitle, "Rough Sheet");
  assert.equal(l1.progressPct, 0);

  const l3 = getLevelInfo(1000);
  assert.equal(l3.level, 3);
  assert.equal(l3.levelTitle, "Notebook");

  const l10 = getLevelInfo(4600);
  assert.equal(l10.level, 10);
  assert.equal(l10.levelTitle, "Topper");
  assert.equal(l10.progressPct, 20);

  const xpNormal = calculateTestXpBreakdown({ totalQuestions: 30, attempted: 28, correctCount: 22, accuracy: 80, streak: 3, mode: "normal" });
  const xpWeak = calculateTestXpBreakdown({ totalQuestions: 30, attempted: 28, correctCount: 22, accuracy: 80, streak: 3, mode: "weak" });
  assert.equal(xpWeak.totalXp - xpNormal.totalXp, 15);
  assert.equal(getBadgeProgress("streak_7", { bestStreak: 5 }), "5 / 7 DAYS");
  assert.equal(getBadgeProgress("accuracy_90", { maxAccuracy10Q: 74 }), "74 / 90%");
  assert.equal(getLeagueTierInfo("gold").promoteTop, 10);
  assert.equal(NAV_ITEMS.find((i) => i.id === "profile")?.href, "profile.html");
});

test("awardTestRewards updates XP, level, badges, streak weekDays, and weekly league cohort", async () => {
  // 2026-12-04T22:30:00+05:30 -> Night Owl IST hour (22)
  const nightIstMs = Date.parse("2026-12-04T17:00:00Z");
  const weekId = getIsoWeekKey(nightIstMs);
  const yesterdayKey = getPreviousIstDateKey(nightIstMs);
  const todayKey = getIstDateKey(nightIstMs);

  const db = createMockDb({
    "users/u1/profile/gamification": {
      xpTotal: 420,
      xpWeek: 40,
      weekId,
      testsCompleted: 0,
      weakTestsCompleted: 2,
      streak: { current: 6, best: 6, lastActiveDate: yesterdayKey, freezes: 0, weekDays: [true, true, true, true, false, false, false] },
      dailyGoal: { target: 20, done: 5, date: todayKey },
      badges: [],
      leagueTier: "gold",
      leagueCohortId: "cohort_01",
      quietMode: false,
    },
  });

  const res = await awardTestRewards(db, "u1", {
    displayName: "Aditya Kulkarni",
    totalQuestions: 20,
    attempted: 20,
    accuracy: 92,
    avgSecPerQ: 40,
    benchmarkSecPerQ: 60,
    mode: "weak",
    nowMs: nightIstMs,
  });

  assert.ok(res.xpAwarded > 50);
  assert.equal(res.streak, 7);
  assert.ok(res.newBadges.includes("first_test"));
  assert.ok(res.newBadges.includes("speedster"));
  assert.ok(res.newBadges.includes("accuracy_90"));
  assert.ok(res.newBadges.includes("weak_conqueror"));
  assert.ok(res.newBadges.includes("streak_7"));
  assert.ok(res.newBadges.includes("night_owl"));

  const profile = db.store.get("users/u1/profile/gamification");
  assert.equal(profile.level >= 2, true);
  assert.equal(profile.dailyGoal.done, 25);
  assert.equal(profile.streak.freezes, 1);

  const cohort = db.store.get(`leagues/${weekId}/cohorts/gold_cohort_01`);
  assert.ok(cohort?.members?.u1);
  assert.equal(cohort.members.u1.initials, "AK");
  assert.equal(cohort.members.u1.xpWeek, profile.xpWeek);

  // Quiet mode skips writing to league cohort
  const dbQuiet = createMockDb({
    "users/u2/profile/gamification": { quietMode: true, xpTotal: 0, leagueTier: "gold", leagueCohortId: "cohort_01" },
  });
  await awardTestRewards(dbQuiet, "u2", {
    displayName: "Quiet Student",
    totalQuestions: 10,
    attempted: 10,
    accuracy: 70,
    nowMs: nightIstMs,
  });
  assert.equal(dbQuiet.store.get(`leagues/${weekId}/cohorts/gold_cohort_01`), undefined);
});

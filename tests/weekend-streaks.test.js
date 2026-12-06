import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_TIMEZONE,
  getLocalDateParts,
  getCurrentOrPreviousWeekendId,
  getUpcomingWeekendId,
  diffWeekends,
  evaluateWeekendStreakLazy,
  buildWeekendHistoryDisplay,
  calculateTestXpBreakdown,
} from "../js/gamification-config.js";
import {
  advanceWeekendStreak,
  migrateLegacyDailyToWeekendStreak,
  awardTestRewards,
  awardRevisionRewards,
  syncUserGamificationWithDeps,
} from "../netlify/functions/_lib/rewards.js";

function createMockDb(initial = {}) {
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

  function makeDocRef(docPath) {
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
      collection(sub) {
        return makeColRef(`${docPath}/${sub}`);
      },
    };
  }

  function makeColRef(prefix) {
    const queryObj = {
      orderBy() { return queryObj; },
      limit() { return queryObj; },
      async get() {
        const docs = [];
        for (const [k, v] of store.entries()) {
          if (k.startsWith(prefix + "/") && !k.slice(prefix.length + 1).includes("/")) {
            docs.push({ id: k.split("/").pop(), data: () => structuredClone(v) });
          }
        }
        return { empty: docs.length === 0, size: docs.length, docs, forEach: (fn) => docs.forEach(fn) };
      },
    };
    return {
      ...queryObj,
      doc(id) {
        return makeDocRef(`${prefix}/${id}`);
      },
    };
  }

  return {
    store,
    collection: (name) => makeColRef(name),
    async runTransaction(fn) {
      const staged = [];
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, opts = {}) => staged.push({ ref, data, opts }),
      };
      const out = await fn(tx);
      for (const s of staged) await s.ref.set(s.data, s.opts);
      return out;
    },
  };
}

test("Weekend ID boundary cases: Fri 23:59 vs Sat 00:00, Sun 23:59 vs Mon 00:01 in Asia/Kolkata", () => {
  // 2026-12-04 is Friday; 2026-12-05 is Saturday; 2026-12-06 is Sunday; 2026-12-07 is Monday
  const fri2359Ist = Date.parse("2026-12-04T23:59:00+05:30");
  const sat0000Ist = Date.parse("2026-12-05T00:00:00+05:30");
  const sun2359Ist = Date.parse("2026-12-06T23:59:00+05:30");
  const mon0001Ist = Date.parse("2026-12-07T00:01:00+05:30");

  assert.equal(getLocalDateParts(fri2359Ist, DEFAULT_TIMEZONE).dayCode, "FRI");
  assert.equal(getCurrentOrPreviousWeekendId(fri2359Ist, DEFAULT_TIMEZONE), "2026-11-28");
  assert.equal(getUpcomingWeekendId(fri2359Ist, DEFAULT_TIMEZONE), "2026-12-05");

  assert.equal(getLocalDateParts(sat0000Ist, DEFAULT_TIMEZONE).dayCode, "SAT");
  assert.equal(getCurrentOrPreviousWeekendId(sat0000Ist, DEFAULT_TIMEZONE), "2026-12-05");

  assert.equal(getLocalDateParts(sun2359Ist, DEFAULT_TIMEZONE).dayCode, "SUN");
  assert.equal(getCurrentOrPreviousWeekendId(sun2359Ist, DEFAULT_TIMEZONE), "2026-12-05");

  assert.equal(getLocalDateParts(mon0001Ist, DEFAULT_TIMEZONE).dayCode, "MON");
  assert.equal(getCurrentOrPreviousWeekendId(mon0001Ist, DEFAULT_TIMEZONE), "2026-12-05");
  assert.equal(getUpcomingWeekendId(mon0001Ist, DEFAULT_TIMEZONE), "2026-12-12");
});

test("Stored timezone overrides device timezone & DST transitions stay exact", () => {
  // Saturday 09:00 IST on 2026-03-07 is STILL Friday 22:30 in America/New_York (before US spring-forward DST!)
  const satMorningIst = Date.parse("2026-03-07T09:00:00+05:30");
  assert.equal(getLocalDateParts(satMorningIst, "Asia/Kolkata").dayCode, "SAT");
  assert.equal(getLocalDateParts(satMorningIst, "America/New_York").dayCode, "FRI");

  // US DST Spring Forward weekend: 2026-03-07 -> 2026-03-14 is exactly 1 weekend (despite 23h Sunday)
  assert.equal(diffWeekends("2026-03-07", "2026-03-14"), 1);

  const first = advanceWeekendStreak({
    prevStreakObj: { tz: "America/New_York" },
    nowMs: Date.parse("2026-03-07T15:00:00-05:00"),
    tz: "America/New_York",
    qualifies: true,
  });
  assert.equal(first.streak.current, 1);

  const afterDst = advanceWeekendStreak({
    prevStreakObj: first.streak,
    nowMs: Date.parse("2026-03-14T15:00:00-04:00"),
    tz: "America/New_York",
    qualifies: true,
  });
  assert.equal(afterDst.streak.current, 2);
});

test("Weekday activity neither extends nor breaks weekend streak; XP bonus paid once per weekend", () => {
  // Weekend 1 (Sat 2026-12-05) -> first ever qualifying activity
  const sat1 = Date.parse("2026-12-05T10:00:00+05:30");
  const sun1 = Date.parse("2026-12-06T16:00:00+05:30");
  const wed = Date.parse("2026-12-09T18:00:00+05:30");
  const sat2 = Date.parse("2026-12-12T10:00:00+05:30");

  const r1 = advanceWeekendStreak({ prevStreakObj: {}, nowMs: sat1, qualifies: true });
  assert.equal(r1.streak.current, 1);
  assert.equal(r1.streakGrew, true);
  assert.equal(r1.streakBonusEligible, true);

  // Sunday same weekend: marks SUN dot, does NOT grow streak twice or pay bonus twice
  const r2 = advanceWeekendStreak({ prevStreakObj: r1.streak, nowMs: sun1, qualifies: true });
  assert.equal(r2.streak.current, 1);
  assert.equal(r2.streakGrew, false);
  assert.equal(r2.streakBonusEligible, false);
  assert.equal(r2.streak.completedDaysByWeekend["2026-12-05"].SAT, true);
  assert.equal(r2.streak.completedDaysByWeekend["2026-12-05"].SUN, true);

  // Wednesday activity: keeps streak intact at 1, no increment
  const rWed = advanceWeekendStreak({ prevStreakObj: r2.streak, nowMs: wed, qualifies: true });
  assert.equal(rWed.streak.current, 1);
  assert.equal(rWed.streakGrew, false);
  assert.equal(rWed.streakBonusEligible, false);

  // Weekend 2 (Sat 2026-12-12): grows to 2 and pays +10 XP bonus once
  const r3 = advanceWeekendStreak({ prevStreakObj: rWed.streak, nowMs: sat2, qualifies: true });
  assert.equal(r3.streak.current, 2);
  assert.equal(r3.streakGrew, true);
  assert.equal(r3.streakBonusEligible, true);

  const xp = calculateTestXpBreakdown({
    totalQuestions: 10,
    attempted: 10,
    correctCount: 5,
    accuracy: 50,
    streak: 2,
    streakBonusEligible: r3.streakBonusEligible,
  });
  assert.equal(xp.totalXp, 50 + 10 + 10);
});

test("Freezes: earn 1 every 4 weekends (max 2), auto-consumed when missing a weekend, reset after months away", () => {
  let state = {};
  const w1 = Date.parse("2026-11-07T10:00:00+05:30");
  for (let i = 0; i < 4; i++) {
    state = advanceWeekendStreak({ prevStreakObj: state, nowMs: w1 + i * 7 * 86400000, qualifies: true }).streak;
  }
  assert.equal(state.current, 4);
  assert.equal(state.freezes, 1);
  assert.equal(state.freezeProgress, 0);

  // Skip weekend 5 (Nov 28 + Dec 5 -> Dec 5 is weekend 5 missed!), check on Monday Dec 7 -> consumes 1 freeze!
  const monAfterMissed = Date.parse("2026-12-07T10:00:00+05:30");
  const lazy1 = evaluateWeekendStreakLazy(state, { nowMs: monAfterMissed, tz: "Asia/Kolkata" });
  assert.equal(lazy1.meta.freezesConsumedNow, 1);
  assert.equal(lazy1.streak.freezes, 0);
  assert.equal(lazy1.streak.current, 4);
  assert.equal(lazy1.streak.frozenWeekendIds.includes("2026-12-05"), true);

  // Returning months later (March 2027) -> resets current to 0, keeps best = 4
  const monthsLater = Date.parse("2027-03-10T10:00:00+05:30");
  const lazy2 = evaluateWeekendStreakLazy(lazy1.streak, { nowMs: monthsLater, tz: "Asia/Kolkata" });
  assert.equal(lazy2.meta.resetOccurred, true);
  assert.equal(lazy2.streak.current, 0);
  assert.equal(lazy2.streak.best, 4);

  // New qualifying test after reset starts cleanly at 1
  const restarted = advanceWeekendStreak({
    prevStreakObj: lazy2.streak,
    nowMs: Date.parse("2027-03-13T10:00:00+05:30"),
    qualifies: true,
  });
  assert.equal(restarted.streak.current, 1);
  assert.equal(restarted.streak.best, 4);
});

test("Migration converts legacy daily streak into weekend streak using past attempts", async () => {
  const nowMs = Date.parse("2026-12-06T12:00:00+05:30"); // Sun 2026-12-06
  const db = createMockDb({
    "users/u1": {
      testHistory: [
        { date: "2026-11-28T10:00:00+05:30", totalQuestions: 15 }, // weekend 2026-11-28
        { date: "2026-12-05T11:00:00+05:30", totalQuestions: 15 }, // weekend 2026-12-05
      ],
    },
    "users/u1/profile/gamification": {
      xpTotal: 320,
      streak: { current: 2, best: 3, lastActiveDate: "2026-12-05", freezes: 1 },
      badges: ["streak_7"],
    },
  });

  const synced = await syncUserGamificationWithDeps(db, "u1", { displayName: "Aarav Patel", nowMs });
  assert.equal(synced.migrated, true);
  assert.equal(synced.gamification.streak.type, "weekend");
  assert.equal(synced.gamification.streak.current, 2);
  assert.equal(synced.gamification.streak.best, 2);
  assert.equal(synced.gamification.streak.legacyDaily.current, 2);
  assert.equal(synced.gamification.badges.includes("streak_7"), true);
});

test("Tests < 10 Qs do not extend weekend streak unless meeting daily goal; revision qualifies; buildWeekendHistoryDisplay returns 6 paired dots", async () => {
  const satMs = Date.parse("2026-12-05T11:00:00+05:30");
  const db = createMockDb({
    "users/u2/profile/preferences": { class: "12", goals: ["jee_main"], leagueGroup: "jee", onboardingCompleted: true },
    "users/u2/profile/gamification": { xpTotal: 0, dailyGoal: { target: 20, done: 0, date: "2026-12-05" }, streak: { type: "weekend", current: 0, best: 0, freezes: 0 } },
  });

  // 5-Q test (does NOT meet 20-Q daily goal and < 10 Qs) -> earns base XP, streak remains 0
  const smallTest = await awardTestRewards(db, "u2", {
    displayName: "Meera Nair",
    examKey: "jee",
    totalQuestions: 5,
    attempted: 5,
    correctCount: 4,
    accuracy: 80,
    nowMs: satMs,
  });
  assert.equal(smallTest.streak, 0);
  assert.equal(smallTest.streakBonusEligible, false);

  // Revision session on same Saturday DOES qualify weekend streak -> grows to 1 and pays +5 bonus!
  const rev = await awardRevisionRewards(db, "u2", { reviewedCount: 3, knewCount: 2, displayName: "Meera Nair", nowMs: satMs + 60000 });
  assert.equal(rev.streak, 1);
  assert.equal(rev.xpAwarded, 20 + 5);

  const hist = buildWeekendHistoryDisplay(db.store.get("users/u2/profile/gamification").streak, { nowMs: satMs + 60000 });
  assert.equal(hist.items.length, 6);
  assert.equal(hist.items[5].status, "done");
  assert.equal(hist.items[5].satDone, true);
});

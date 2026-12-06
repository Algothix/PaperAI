import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  validatePreferencesPayload,
  resolvePersonalisedExams,
  classifyOnboardingNeed,
} from "../js/preferences.js";
import { getIsoWeekKey, getCohortDocName, awardTestRewards } from "../netlify/functions/_lib/rewards.js";
import { savePreferencesWithDeps } from "../netlify/functions/save-preferences.js";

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
    const q = {
      orderBy() { return q; },
      limit() { return q; },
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
    return { ...q, doc: (id) => makeDocRef(`${prefix}/${id}`) };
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

test("validatePreferencesPayload rejects invalid classes, 0 goals without notSure, >4 goals, and unknown exams", () => {
  assert.equal(validatePreferencesPayload({ class: "10", goals: ["jee_main"] }).ok, false);
  assert.equal(validatePreferencesPayload({ class: "12", goals: [] }).ok, false);
  assert.equal(validatePreferencesPayload({ class: "12", goals: [], notSure: true }).ok, true);
  assert.equal(validatePreferencesPayload({ class: "12", goals: ["unknown_exam"] }).ok, false);
  assert.equal(
    validatePreferencesPayload({
      class: "12",
      goals: ["jee_main", "jee_advanced", "neet", "mht_cet", "extra"],
    }).ok,
    false
  );

  const ok = validatePreferencesPayload({
    class: "repeater",
    goals: ["jee_advanced", "neet"],
    leagueGroup: "neet",
    targetYear: new Date().getUTCFullYear() + 1,
    dailyGoal: 40,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.leagueGroup, "neet");
  assert.equal(ok.value.dailyGoal, 40);
});

test("resolvePersonalisedExams and classifyOnboardingNeed handle new users, existing users, and multi-goal ordering", () => {
  const newUserNeed = classifyOnboardingNeed({
    user: { metadata: { creationTime: "2026-12-06T10:00:00Z", lastSignInTime: "2026-12-06T10:00:10Z" } },
    userDoc: null,
    prefs: null,
  });
  assert.equal(newUserNeed.needsMandatoryOnboarding, true);

  const existingUserNeed = classifyOnboardingNeed({
    user: { metadata: { creationTime: "2025-10-01T10:00:00Z", lastSignInTime: "2026-12-06T10:00:10Z" } },
    userDoc: { stats: { neet: { testsCompleted: 3 } } },
    prefs: null,
  });
  assert.equal(existingUserNeed.needsMandatoryOnboarding, false);
  assert.equal(existingUserNeed.needsExistingUserPrompt, true);

  const resolved = resolvePersonalisedExams(
    { class: "11", goals: ["jee_advanced", "neet"], onboardingCompleted: true },
    { jee: { testsCompleted: 1 }, neet: { testsCompleted: 5 } }
  );
  assert.deepEqual(resolved.primaryExamKeys, ["neet", "jee"]);
  assert.deepEqual(resolved.otherExamKeys, ["mhtcet"]);
  assert.equal(resolved.defaultJeePaper, "advanced");
  assert.equal(resolved.primaryClassForGenerator, "11");
});

test("savePreferences defers mid-week league group change to next Monday, enforces 1/week limit, and tracks goal stats", async () => {
  const wedMs = Date.parse("2026-12-09T12:00:00+05:30"); // 2026-W50
  const monNextMs = Date.parse("2026-12-14T10:00:00+05:30"); // 2026-W51
  const db = createMockDb();

  // Initial onboarding -> sets leagueGroup = 'jee' immediately
  const first = await savePreferencesWithDeps(
    { db, uid: "stu1", nowMs: wedMs },
    { class: "12", goals: ["jee_main"], dailyGoal: 20 }
  );
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.leagueGroup, "jee");
  assert.equal(first.body.leagueDeferred, false);

  // Mid-week change to NEET -> stays in JEE this week, deferred to next Monday (2026-W51)
  const midWeekSwitch = await savePreferencesWithDeps(
    { db, uid: "stu1", nowMs: wedMs + 3600000 },
    { class: "12", goals: ["neet"], dailyGoal: 40 }
  );
  assert.equal(midWeekSwitch.statusCode, 200);
  assert.equal(midWeekSwitch.body.leagueDeferred, true);
  assert.equal(midWeekSwitch.body.leagueGroup, "jee");
  assert.equal(midWeekSwitch.body.pendingLeagueGroup, "neet");
  assert.ok(midWeekSwitch.body.notice.includes("next Monday"));

  // Trying a 2nd different league change in the same week -> rejected (429)
  const secondSwitchSameWeek = await savePreferencesWithDeps(
    { db, uid: "stu1", nowMs: wedMs + 7200000 },
    { class: "12", goals: ["mht_cet"], dailyGoal: 40 }
  );
  assert.equal(secondSwitchSameWeek.statusCode, 429);

  // Taking a JEE test this week awards league XP into JEE cohort, whereas a NEET test does NOT count for JEE cohort under LEAGUE_XP_MODE='group_only'
  await awardTestRewards(db, "stu1", {
    displayName: "Aditya G.",
    examKey: "neet",
    totalQuestions: 10,
    attempted: 10,
    correctCount: 8,
    accuracy: 80,
    nowMs: wedMs + 10000000,
  });
  const gamAfterNeet = db.store.get("users/stu1/profile/gamification");
  assert.ok(gamAfterNeet.xpTotal > 0);
  assert.equal(gamAfterNeet.xpWeek, 0); // group_only skipped non-JEE exam for JEE cohort XP!

  // Taking a JEE test next Monday (W51) rolls pendingLeagueGroup -> 'neet', and now NEET counts!
  const monReward = await awardTestRewards(db, "stu1", {
    displayName: "Aditya G.",
    examKey: "neet",
    totalQuestions: 10,
    attempted: 10,
    correctCount: 9,
    accuracy: 90,
    nowMs: monNextMs,
  });
  assert.equal(monReward.leagueGroup, "neet");
  assert.equal(monReward.countsForLeagueXp, true);
  assert.ok(monReward.xpWeek > 0);

  const w51 = getIsoWeekKey(monNextMs, "Asia/Kolkata");
  const cohortDoc = db.store.get(`leagues/${w51}/cohorts/${getCohortDocName("neet", "gold", "cohort_01")}`);
  assert.equal(cohortDoc.leagueGroup, "neet");
  assert.equal(cohortDoc.members.stu1.xpWeek, monReward.xpWeek);
});

test("firestore.rules restricts users/{uid}/profile/preferences to validated owner fields and blocks client streak/league edits", () => {
  const rules = fs.readFileSync(new URL("../firestore.rules", import.meta.url), "utf8");
  assert.match(rules, /match \/profile\/preferences[\s\S]*?goals\.size\(\) <= 4/);
  assert.match(rules, /match \/profile\/preferences[\s\S]*?goals\.toSet\(\)\.hasOnly\(\['jee_main', 'jee_advanced', 'neet', 'mht_cet'\]\)/);
  assert.match(rules, /match \/profile\/gamification[\s\S]*?hasOnly\(\['dailyGoal', 'quietMode', 'reminders', 'theme', 'hideIdentity', 'preferredWeekendDays', 'tz'\]\)/);
  assert.match(rules, /match \/leagues\/\{document=\*\*\}[\s\S]*?allow write: if false;/);
});

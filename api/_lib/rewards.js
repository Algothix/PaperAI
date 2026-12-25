/**
 * Server-side rewards, weekend streaks, migration, badges, levels & weekly league cohort logic.
 * Mirrors rules from js/gamification-config.js and stores authoritative state
 * in users/{uid}/profile/gamification and leagues/{weekId}/cohorts/{leagueGroup}_{tier}_cohort_01.
 */
import {
  FEATURES,
  GAMIFICATION_CONFIG,
  DEFAULT_TIMEZONE,
  normalizeTimeZone,
  getLocalDateParts,
  getCurrentOrPreviousWeekendId,
  getWeekendIdIfWeekend,
  diffWeekends,
  isStreakDayCode,
  getLocalWeekKey,
  getLevelInfo,
  calculateTestXpBreakdown,
  evaluateWeekendStreakLazy,
} from "../../js/gamification-config.js";
import {
  examKeyToLeagueGroup,
  resolveLeagueGroupForGoals,
  VALID_LEAGUE_GROUPS,
} from "../../js/preferences.js";
import { DAILY_TEST_XP_CAP } from "../../js/config.js";

export function getIstDateKey(nowMs = Date.now()) {
  return getLocalDateParts(nowMs, DEFAULT_TIMEZONE).dateKey;
}

export function getPreviousIstDateKey(nowMs = Date.now()) {
  return getIstDateKey(nowMs - 24 * 60 * 60 * 1000);
}

export function getIsoWeekKey(nowMs = Date.now(), tz = DEFAULT_TIMEZONE) {
  return getLocalWeekKey(nowMs, tz);
}

export function makeInitials(name = "") {
  const parts = String(name || "Student").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "ST";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function formatPublicDisplayName(rawName = "", hideIdentity = false) {
  if (hideIdentity) return "Anonymous Student";
  const parts = String(rawName || "Student").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "Student";
  if (parts.length === 1) return parts[0].slice(0, 24);
  return `${parts[0].slice(0, 20)} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

/**
 * Migrate legacy daily streak structure to weekend streak model using past attempts history.
 * Never shows fewer consecutive weekends than supported by actual historical activity.
 */
export function migrateLegacyDailyToWeekendStreak({
  prevGamDoc = {},
  attemptRecords = [],
  tz = null,
  nowMs = Date.now(),
} = {}) {
  const prevStreak = prevGamDoc?.streak || {};
  const resolvedTz = normalizeTimeZone(tz || prevGamDoc?.tz || prevStreak?.tz || DEFAULT_TIMEZONE);

  // Already migrated -> evaluate lazily and return
  if (prevStreak.type === "weekend") {
    const evaluated = evaluateWeekendStreakLazy(prevStreak, { nowMs, tz: resolvedTz });
    return { streak: evaluated.streak, migrated: false, meta: evaluated.meta };
  }

  const legacyDaily = prevStreak && typeof prevStreak === "object" && Object.keys(prevStreak).length > 0
    ? { ...prevStreak }
    : null;

  const completedDaysByWeekend = {};
  const addActivity = (tsMs) => {
    const wId = getWeekendIdIfWeekend(tsMs, resolvedTz);
    if (!wId) return;
    const p = getLocalDateParts(tsMs, resolvedTz);
    if (!completedDaysByWeekend[wId]) completedDaysByWeekend[wId] = {};
    completedDaysByWeekend[wId][p.dayCode] = true;
  };

  for (const rec of Array.isArray(attemptRecords) ? attemptRecords : []) {
    const ts = Number(rec?.timestamp) || (rec?.date ? Date.parse(rec.date) : 0);
    if (!ts || !Number.isFinite(ts) || ts > nowMs + 86400000) continue;
    const qCount = Number(rec?.totalQuestions ?? rec?.attempted ?? 10);
    if (qCount >= GAMIFICATION_CONFIG.WEEKEND_MIN_QUESTIONS || rec?.qualifiesWeekend) {
      addActivity(ts);
    }
  }

  // If legacy lastActiveDate fell on a Sat/Sun without attempt subdocs, preserve that completed weekend
  if (legacyDaily?.lastActiveDate && Number(legacyDaily.current) > 0) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(legacyDaily.lastActiveDate));
    if (m) {
      const approxMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
      const p = getLocalDateParts(approxMs, resolvedTz);
      if (p.dayCode === "SAT" || p.dayCode === "SUN") {
        const wId = getCurrentOrPreviousWeekendId(approxMs, resolvedTz);
        if (!completedDaysByWeekend[wId]) completedDaysByWeekend[wId] = {};
        completedDaysByWeekend[wId][p.dayCode] = true;
      }
    }
  }

  const weekendIdsDesc = Object.keys(completedDaysByWeekend).sort().reverse();
  let runCurrent = 0;
  let runBest = 0;

  if (weekendIdsDesc.length > 0) {
    // Longest historical run
    let curRun = 1;
    runBest = 1;
    for (let i = 1; i < weekendIdsDesc.length; i++) {
      const gap = diffWeekends(weekendIdsDesc[i], weekendIdsDesc[i - 1]);
      if (gap === 1) {
        curRun += 1;
        if (curRun > runBest) runBest = curRun;
      } else if (gap > 1) {
        curRun = 1;
      }
    }

    // Current run backwards from latest completed weekend
    runCurrent = 1;
    for (let i = 1; i < weekendIdsDesc.length; i++) {
      const gap = diffWeekends(weekendIdsDesc[i], weekendIdsDesc[i - 1]);
      if (gap === 1) runCurrent += 1;
      else if (gap > 1) break;
    }
  }

  const latestCompletedWeekendId = weekendIdsDesc[0] || "";
  const legacyFreezes = Math.max(
    0,
    Math.min(GAMIFICATION_CONFIG.MAX_FREEZES, Number(legacyDaily?.freezes) || 0)
  );
  const earnedFreezes = Math.min(
    GAMIFICATION_CONFIG.MAX_FREEZES,
    Math.max(legacyFreezes, Math.floor(runCurrent / GAMIFICATION_CONFIG.FREEZE_EVERY_WEEKENDS))
  );

  const seedObj = {
    type: "weekend",
    current: runCurrent,
    best: Math.max(runBest, runCurrent),
    lastCompletedWeekendId: latestCompletedWeekendId,
    freezes: earnedFreezes,
    freezeProgress: runCurrent % GAMIFICATION_CONFIG.FREEZE_EVERY_WEEKENDS,
    tz: resolvedTz,
    lastBonusWeekendId: latestCompletedWeekendId, // Don't double-pay bonus if migrating same weekend unless fresh
    completedDaysByWeekend,
    frozenWeekendIds: [],
    ...(legacyDaily ? { legacyDaily } : {}),
  };

  // Run lazy freeze/reset evaluation relative to `nowMs` (keeps streak alive if still in window or within freeze budget)
  const evaluated = evaluateWeekendStreakLazy(seedObj, { nowMs, tz: resolvedTz });

  // Never downgrade `best` below data-supported runBest
  evaluated.streak.best = Math.max(evaluated.streak.best, runBest);

  return {
    streak: evaluated.streak,
    migrated: true,
    meta: evaluated.meta,
  };
}

/**
 * Authoritative weekend streak evaluation & advancement for an incoming activity.
 * Qualifying weekend activity:
 *  - test with >= WEEKEND_MIN_QUESTIONS (10) questions on active weekend day
 *  - OR completed revision session on active weekend day
 *  - OR meeting the daily goal on active weekend day
 */
export function advanceWeekendStreak({
  prevStreakObj = {},
  nowMs = Date.now(),
  tz = null,
  preferredWeekendDays = "both",
  qualifies = true,
} = {}) {
  const { streak, meta } = evaluateWeekendStreakLazy(prevStreakObj, { nowMs, tz });
  const { parts, currentWeekendId } = meta;
  const isActiveWeekendDay = isStreakDayCode(parts.dayCode, preferredWeekendDays);

  if (!isActiveWeekendDay || !qualifies) {
    return {
      streak,
      streakGrew: false,
      streakBonusEligible: false,
      freezeUsed: meta.freezesConsumedNow > 0,
      freezesConsumedNow: meta.freezesConsumedNow,
      meta,
    };
  }

  const nextCompletedMap = { ...(streak.completedDaysByWeekend || {}) };
  nextCompletedMap[currentWeekendId] = {
    ...(nextCompletedMap[currentWeekendId] || {}),
    [parts.dayCode]: true,
  };

  let nextCurrent = streak.current;
  let nextBest = streak.best;
  let nextFreezes = streak.freezes;
  let nextFreezeProgress = streak.freezeProgress;
  let streakGrew = false;

  if (streak.lastCompletedWeekendId !== currentWeekendId) {
    nextCurrent = streak.current + 1;
    nextBest = Math.max(nextBest, nextCurrent);
    nextFreezeProgress += 1;
    if (nextFreezeProgress >= GAMIFICATION_CONFIG.FREEZE_EVERY_WEEKENDS) {
      nextFreezeProgress = 0;
      if (nextFreezes < GAMIFICATION_CONFIG.MAX_FREEZES) {
        nextFreezes += 1;
      }
    }
    streakGrew = true;
  }

  let streakBonusEligible = false;
  let nextLastBonusWeekendId = streak.lastBonusWeekendId || "";
  if (nextLastBonusWeekendId !== currentWeekendId && nextCurrent > 0) {
    streakBonusEligible = true;
    nextLastBonusWeekendId = currentWeekendId;
  }

  const keptKeys = Object.keys(nextCompletedMap).sort().slice(-16);
  const prunedCompletedMap = {};
  for (const k of keptKeys) prunedCompletedMap[k] = nextCompletedMap[k];

  return {
    streak: {
      ...streak,
      type: "weekend",
      current: nextCurrent,
      best: nextBest,
      lastCompletedWeekendId: currentWeekendId,
      freezes: nextFreezes,
      freezeProgress: nextFreezeProgress,
      lastBonusWeekendId: nextLastBonusWeekendId,
      completedDaysByWeekend: prunedCompletedMap,
    },
    streakGrew,
    streakBonusEligible,
    freezeUsed: meta.freezesConsumedNow > 0,
    freezesConsumedNow: meta.freezesConsumedNow,
    meta,
  };
}

/**
 * Resolve authoritative leagueGroup & roll over deferred mid-week changes when a new week starts.
 */
export function resolveAuthoritativeLeagueGroup(prevGam = {}, prefsDoc = {}, currentWeekId = "") {
  let activeGroup = VALID_LEAGUE_GROUPS.includes(prevGam?.leagueGroup)
    ? prevGam.leagueGroup
    : VALID_LEAGUE_GROUPS.includes(prefsDoc?.leagueGroup)
    ? prefsDoc.leagueGroup
    : resolveLeagueGroupForGoals(prefsDoc?.goals || []);

  let pendingLeagueGroup = prevGam?.pendingLeagueGroup || null;
  let pendingLeagueEffectiveWeekId = prevGam?.pendingLeagueEffectiveWeekId || null;
  let rolledOver = false;

  if (
    pendingLeagueGroup &&
    VALID_LEAGUE_GROUPS.includes(pendingLeagueGroup) &&
    pendingLeagueEffectiveWeekId &&
    currentWeekId >= pendingLeagueEffectiveWeekId
  ) {
    activeGroup = pendingLeagueGroup;
    pendingLeagueGroup = null;
    pendingLeagueEffectiveWeekId = null;
    rolledOver = true;
  }

  return {
    leagueGroup: activeGroup,
    pendingLeagueGroup,
    pendingLeagueEffectiveWeekId,
    rolledOver,
  };
}

export function getCohortDocName(leagueGroup = "general", leagueTier = "gold", cohortId = "cohort_01") {
  const safeGroup = VALID_LEAGUE_GROUPS.includes(leagueGroup) ? leagueGroup : "general";
  const safeTier = ["bronze", "silver", "gold", "diamond"].includes(leagueTier) ? leagueTier : "gold";
  return `${safeGroup}_${safeTier}_${cohortId}`;
}

async function syncLeagueMembership(db, uid, {
  weekId,
  leagueGroup = "general",
  leagueTier = "gold",
  cohortId = "cohort_01",
  displayName = "Student",
  hideIdentity = false,
  xpWeek = 0,
  level = 1,
  quietMode = false,
  nowMs = Date.now(),
}) {
  if (!FEATURES.league || quietMode || !db || !uid || !weekId) return;
  try {
    const cleanName = formatPublicDisplayName(displayName, hideIdentity);
    const fullCohortDoc = getCohortDocName(leagueGroup, leagueTier, cohortId);
    const cohortRef = db.collection("leagues").doc(weekId).collection("cohorts").doc(fullCohortDoc);
    await cohortRef.set(
      {
        weekId,
        leagueGroup,
        tier: leagueTier,
        cohortId: fullCohortDoc,
        updatedAt: nowMs,
        members: {
          [uid]: {
            uid,
            name: cleanName,
            initials: makeInitials(cleanName),
            xpWeek: Math.max(0, Number(xpWeek) || 0),
            level: Math.max(1, Number(level) || 1),
            updatedAt: nowMs,
          },
        },
      },
      { merge: true }
    );
  } catch (err) {
    console.warn("League sync skipped:", err?.message || err);
  }
}

async function loadMigrationAttempts(db, uid) {
  const out = [];
  try {
    const [attSnap, userSnap] = await Promise.all([
      db.collection("users").doc(uid).collection("attempts").orderBy("timestamp", "desc").limit(60).get().catch(() => null),
      db.collection("users").doc(uid).get().catch(() => null),
    ]);
    if (attSnap && !attSnap.empty) {
      attSnap.docs.forEach((d) => {
        const data = d.data() || {};
        out.push({ timestamp: data.timestamp, date: data.date, totalQuestions: data.totalQuestions, attempted: data.attempted });
      });
    }
    const uData = userSnap?.exists ? userSnap.data() || {} : {};
    if (Array.isArray(uData.testHistory)) {
      for (const h of uData.testHistory) {
        out.push({ timestamp: h?.timestamp, date: h?.date, totalQuestions: h?.totalQuestions, attempted: h?.attempted });
      }
    }
  } catch {
    // Non-fatal migration helper fallback
  }
  return out;
}

/**
 * Lazy server sync called on Home / Profile / League load:
 * - Migrates legacy daily streaks -> weekend streaks once using historical attempts
 * - Applies missed-weekend freezes or resets
 * - Promotes pending mid-week league group changes when new Monday arrives
 */
export async function syncUserGamificationWithDeps(
  db,
  uid,
  { displayName = "", tz = null, nowMs = Date.now() } = {}
) {
  if (!db || !uid) return null;

  const profileRef = db.collection("users").doc(uid).collection("profile").doc("gamification");
  const prefsRef = db.collection("users").doc(uid).collection("profile").doc("preferences");

  const [gamSnap, prefsSnap] = await Promise.all([profileRef.get(), prefsRef.get()]);
  const prev = gamSnap.exists ? gamSnap.data() || {} : {};
  const prefs = prefsSnap.exists ? prefsSnap.data() || {} : {};

  const resolvedTz = normalizeTimeZone(tz || prev.tz || prev.streak?.tz || DEFAULT_TIMEZONE);
  const weekId = getLocalWeekKey(nowMs, resolvedTz);

  let attemptRecords = [];
  if (prev.streak?.type !== "weekend") {
    attemptRecords = await loadMigrationAttempts(db, uid);
  }

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(profileRef);
    const curGam = snap.exists ? snap.data() || {} : {};
    const curTz = normalizeTimeZone(tz || curGam.tz || curGam.streak?.tz || resolvedTz);

    const mig = migrateLegacyDailyToWeekendStreak({
      prevGamDoc: curGam,
      attemptRecords,
      tz: curTz,
      nowMs,
    });

    const leagueState = resolveAuthoritativeLeagueGroup(curGam, prefs, weekId);
    const prevBadges = Array.isArray(curGam.badges) ? [...curGam.badges] : [];
    const newBadges = [];
    if (mig.streak.current >= 4 && !prevBadges.includes("streak_7")) {
      prevBadges.push("streak_7");
      newBadges.push("streak_7");
    }

    const prevXpWeek = curGam.weekId === weekId && !leagueState.rolledOver ? Number(curGam.xpWeek) || 0 : 0;
    const leagueTier = curGam.leagueTier || "gold";
    const leagueCohortId = curGam.leagueCohortId || "cohort_01";

    const needsWrite =
      !snap.exists ||
      mig.migrated ||
      leagueState.rolledOver ||
      curGam.weekId !== weekId ||
      curGam.leagueGroup !== leagueState.leagueGroup ||
      mig.meta.freezesConsumedNow > 0 ||
      mig.meta.resetOccurred ||
      curGam.streak?.current !== mig.streak.current ||
      curGam.streak?.tz !== mig.streak.tz;

    if (needsWrite) {
      tx.set(
        profileRef,
        {
          xpTotal: Number(curGam.xpTotal) || 0,
          xpWeek: prevXpWeek,
          weekId,
          level: Number(curGam.level) || 1,
          levelTitle: curGam.levelTitle || "Rough Sheet",
          currentLevelXp: Number(curGam.currentLevelXp) || 0,
          nextLevelXp: Number(curGam.nextLevelXp) || 500,
          streak: mig.streak,
          tz: curTz,
          badges: prevBadges,
          leagueGroup: leagueState.leagueGroup,
          pendingLeagueGroup: leagueState.pendingLeagueGroup,
          pendingLeagueEffectiveWeekId: leagueState.pendingLeagueEffectiveWeekId,
          leagueTier,
          leagueCohortId,
          updatedAt: nowMs,
        },
        { merge: true }
      );
    }

    return {
      ok: true,
      migrated: mig.migrated,
      freezesConsumedNow: mig.meta.freezesConsumedNow,
      resetOccurred: mig.meta.resetOccurred,
      gamification: {
        ...curGam,
        xpTotal: Number(curGam.xpTotal) || 0,
        xpWeek: prevXpWeek,
        weekId,
        streak: mig.streak,
        tz: curTz,
        badges: prevBadges,
        leagueGroup: leagueState.leagueGroup,
        pendingLeagueGroup: leagueState.pendingLeagueGroup,
        pendingLeagueEffectiveWeekId: leagueState.pendingLeagueEffectiveWeekId,
        leagueTier,
        leagueCohortId,
      },
      preferences: prefsSnap.exists ? prefs : null,
      cohortDocId: getCohortDocName(leagueState.leagueGroup, leagueTier, leagueCohortId),
      quietMode: Boolean(curGam.quietMode),
      hideIdentity: Boolean(curGam.hideIdentity),
      level: Number(curGam.level) || 1,
    };
  });

  if (result && result.gamification.xpWeek > 0) {
    await syncLeagueMembership(db, uid, {
      weekId,
      leagueGroup: result.gamification.leagueGroup,
      leagueTier: result.gamification.leagueTier,
      cohortId: result.gamification.leagueCohortId,
      displayName,
      hideIdentity: result.hideIdentity,
      xpWeek: result.gamification.xpWeek,
      level: result.level,
      quietMode: result.quietMode,
      nowMs,
    });
  }

  return result;
}

/**
 * Award revision session XP and evaluate/advance weekend streak (authoritative server transaction).
 */
export async function awardRevisionRewards(
  db,
  uid,
  { reviewedCount = 0, knewCount = 0, displayName = "", tz = null, nowMs = Date.now() } = {}
) {
  const count = Math.max(0, Number(reviewedCount) || 0);
  const baseRevisionXp = count > 0 ? 20 : 0;

  if (!db || !uid || baseRevisionXp === 0) {
    return { xpAwarded: 0, streak: 0, xpTotal: 0, weekId: getIsoWeekKey(nowMs, tz || DEFAULT_TIMEZONE) };
  }

  const profileRef = db.collection("users").doc(uid).collection("profile").doc("gamification");
  const prefsRef = db.collection("users").doc(uid).collection("profile").doc("preferences");

  try {
    const [preGamSnap, prefsSnap] = await Promise.all([profileRef.get(), prefsRef.get()]);
    const preGam = preGamSnap.exists ? preGamSnap.data() || {} : {};
    const prefs = prefsSnap.exists ? prefsSnap.data() || {} : {};
    const migrationAttempts = preGam.streak?.type !== "weekend" ? await loadMigrationAttempts(db, uid) : [];

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(profileRef);
      const prev = snap.exists ? snap.data() || {} : {};
      const resolvedTz = normalizeTimeZone(tz || prev.tz || prev.streak?.tz || DEFAULT_TIMEZONE);
      const localParts = getLocalDateParts(nowMs, resolvedTz);
      const todayKey = localParts.dateKey;
      const weekId = getLocalWeekKey(nowMs, resolvedTz);

      const mig = migrateLegacyDailyToWeekendStreak({
        prevGamDoc: prev,
        attemptRecords: migrationAttempts,
        tz: resolvedTz,
        nowMs,
      });

      const prevGoal = prev.dailyGoal || {};
      const target = Math.max(5, Number(prevGoal.target) || 20);
      const prevDone = prevGoal.date === todayKey ? Number(prevGoal.done) || 0 : 0;
      const nextDone = prevDone + count;

      const usedRevToday = prev.revisionXpDate === todayKey ? Number(prev.revisionXpCount) || 0 : 0;
      const sessionXp = usedRevToday < 5 ? baseRevisionXp : 0;

      const preferredWeekendDays = prev.preferredWeekendDays || "both";
      const { streak, streakGrew, streakBonusEligible, freezeUsed } = advanceWeekendStreak({
        prevStreakObj: mig.streak,
        nowMs,
        tz: resolvedTz,
        preferredWeekendDays,
        qualifies: count > 0 && sessionXp > 0,
      });

      const streakBonusXp =
        sessionXp > 0 && streakBonusEligible && streak.current > 0
          ? Math.min(
              GAMIFICATION_CONFIG.WEEKEND_STREAK_XP_CAP,
              streak.current * GAMIFICATION_CONFIG.WEEKEND_STREAK_XP_PER_WEEKEND
            )
          : 0;
      const xpAwarded = sessionXp > 0 ? sessionXp + streakBonusXp : 0;

      const leagueState = resolveAuthoritativeLeagueGroup(prev, prefs, weekId);
      const prevXpWeek = prev.weekId === weekId && !leagueState.rolledOver ? Number(prev.xpWeek) || 0 : 0;
      const nextXpTotal = (Number(prev.xpTotal) || 0) + xpAwarded;
      const nextXpWeek = prevXpWeek + xpAwarded;
      const levelInfo = getLevelInfo(nextXpTotal);

      const prevBadges = Array.isArray(prev.badges) ? [...prev.badges] : [];
      const newBadges = [];
      const unlock = (id) => {
        if (!prevBadges.includes(id)) {
          prevBadges.push(id);
          newBadges.push(id);
        }
      };

      if (count >= 5) unlock("first_revision");
      if (streak.current >= 4) unlock("streak_7");
      if (localParts.hour >= 21 || localParts.hour < 5) unlock("night_owl");

      const leagueTier = prev.leagueTier || "gold";
      const leagueCohortId = prev.leagueCohortId || "cohort_01";

      tx.set(
        profileRef,
        {
          xpTotal: nextXpTotal,
          xpWeek: nextXpWeek,
          weekId,
          level: levelInfo.level,
          levelTitle: levelInfo.levelTitle,
          currentLevelXp: levelInfo.currentLevelXp,
          nextLevelXp: levelInfo.nextLevelXp,
          streak,
          tz: resolvedTz,
          dailyGoal: {
            target,
            done: nextDone,
            date: todayKey,
          },
          badges: prevBadges,
          leagueGroup: leagueState.leagueGroup,
          pendingLeagueGroup: leagueState.pendingLeagueGroup,
          pendingLeagueEffectiveWeekId: leagueState.pendingLeagueEffectiveWeekId,
          leagueTier,
          leagueCohortId,
          revisionXpDate: todayKey,
          revisionXpCount: usedRevToday + (sessionXp > 0 ? 1 : 0),
          updatedAt: nowMs,
        },
        { merge: true }
      );

      return {
        xpAwarded,
        streakBonusXp,
        streak: streak.current,
        streakGrew,
        freezeUsed,
        xpTotal: nextXpTotal,
        xpWeek: nextXpWeek,
        weekId,
        levelInfo,
        newBadges,
        leagueGroup: leagueState.leagueGroup,
        leagueTier,
        leagueCohortId,
        quietMode: Boolean(prev.quietMode),
        hideIdentity: Boolean(prev.hideIdentity),
      };
    });

    await syncLeagueMembership(db, uid, {
      weekId: result.weekId,
      leagueGroup: result.leagueGroup,
      leagueTier: result.leagueTier,
      cohortId: result.leagueCohortId,
      displayName,
      hideIdentity: result.hideIdentity,
      xpWeek: result.xpWeek,
      level: result.levelInfo.level,
      quietMode: result.quietMode,
      nowMs,
    });

    return result;
  } catch (err) {
    console.warn("Could not update revision rewards:", err?.message || err);
    return {
      xpAwarded: 0,
      streak: 0,
      streakGrew: false,
      xpTotal: 0,
      weekId: getIsoWeekKey(nowMs, tz || DEFAULT_TIMEZONE),
    };
  }
}

/**
 * Award XP, weekend streak, badges, level progress & grouped weekly league XP after a scored test attempt.
 */
export async function awardTestRewards(
  db,
  uid,
  {
    displayName = "",
    examKey = "jee",
    totalQuestions = 0,
    attempted = 0,
    correctCount = null,
    accuracy = 0,
    avgSecPerQ = 0,
    benchmarkSecPerQ = 60,
    mode = "normal",
    tz = null,
    nowMs = Date.now(),
  } = {}
) {
  if (!db || !uid) return null;

  const profileRef = db.collection("users").doc(uid).collection("profile").doc("gamification");
  const prefsRef = db.collection("users").doc(uid).collection("profile").doc("preferences");

  const [preGamSnap, prefsSnap] = await Promise.all([profileRef.get(), prefsRef.get()]);
  const preGam = preGamSnap.exists ? preGamSnap.data() || {} : {};
  const prefs = prefsSnap.exists ? prefsSnap.data() || {} : {};
  const migrationAttempts = preGam.streak?.type !== "weekend" ? await loadMigrationAttempts(db, uid) : [];

  const resolvedCorrect =
    correctCount != null && Number.isFinite(Number(correctCount))
      ? Math.max(0, Math.round(Number(correctCount)))
      : Math.round((Math.max(0, Number(accuracy) || 0) / 100) * Math.max(0, Number(attempted) || 0));

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(profileRef);
    const prev = snap.exists ? snap.data() || {} : {};
    const resolvedTz = normalizeTimeZone(tz || prev.tz || prev.streak?.tz || DEFAULT_TIMEZONE);
    const localParts = getLocalDateParts(nowMs, resolvedTz);
    const todayKey = localParts.dateKey;
    const weekId = getLocalWeekKey(nowMs, resolvedTz);

    const mig = migrateLegacyDailyToWeekendStreak({
      prevGamDoc: prev,
      attemptRecords: migrationAttempts,
      tz: resolvedTz,
      nowMs,
    });

    const dailyChallengeEligible = mode === "daily" && prev.dailyChallengeDate !== todayKey && Number(attempted) > 0;
    const nextDailyChallengeDate = dailyChallengeEligible ? todayKey : prev.dailyChallengeDate || "";

    const prevGoal = prev.dailyGoal || {};
    const target = Math.max(5, Number(prevGoal.target) || 20);
    const prevDone = prevGoal.date === todayKey ? Number(prevGoal.done) || 0 : 0;
    const nextDone = prevDone + Math.max(0, Number(attempted) || 0);

    const isQualifyingWeekendTest =
      Number(totalQuestions) >= GAMIFICATION_CONFIG.WEEKEND_MIN_QUESTIONS ||
      (Number(attempted) > 0 && nextDone >= target);

    const preferredWeekendDays = prev.preferredWeekendDays || "both";
    const { streak, streakGrew, streakBonusEligible, freezeUsed } = advanceWeekendStreak({
      prevStreakObj: mig.streak,
      nowMs,
      tz: resolvedTz,
      preferredWeekendDays,
      qualifies: isQualifyingWeekendTest,
    });

    const xpBreakdown = calculateTestXpBreakdown({
      totalQuestions,
      attempted,
      correctCount: resolvedCorrect,
      accuracy,
      streak: streak.current,
      streakBonusEligible,
      mode,
      dailyChallengeBonusEligible: dailyChallengeEligible,
    });
    const rawXpAwarded = xpBreakdown.totalXp;
    const prevTestXpToday = prev.testXpDate === todayKey ? Math.max(0, Number(prev.testXpToday) || 0) : 0;
    const remainingTestXpCap = Math.max(0, DAILY_TEST_XP_CAP - prevTestXpToday);
    const xpAwarded = Math.min(rawXpAwarded, remainingTestXpCap);
    const dailyTestXpCapReached = rawXpAwarded > xpAwarded;
    const nextTestXpToday = prevTestXpToday + xpAwarded;

    const leagueState = resolveAuthoritativeLeagueGroup(prev, prefs, weekId);
    const examLeagueGroup = examKeyToLeagueGroup(examKey);
    const countsForLeagueXp =
      GAMIFICATION_CONFIG.LEAGUE_XP_MODE === "all" ||
      leagueState.leagueGroup === "general" ||
      examLeagueGroup === leagueState.leagueGroup;

    const prevXpWeek = prev.weekId === weekId && !leagueState.rolledOver ? Number(prev.xpWeek) || 0 : 0;
    const nextXpTotal = (Number(prev.xpTotal) || 0) + xpAwarded;
    const nextXpWeek = prevXpWeek + (countsForLeagueXp ? xpAwarded : 0);
    const levelInfo = getLevelInfo(nextXpTotal);

    const testsCompleted = (Number(prev.testsCompleted) || 0) + 1;
    const weakTestsCompleted = (Number(prev.weakTestsCompleted) || 0) + (mode === "weak" ? 1 : 0);
    const maxAccuracy10Q =
      Number(totalQuestions) >= 10
        ? Math.max(Number(prev.maxAccuracy10Q) || 0, Number(accuracy) || 0)
        : Number(prev.maxAccuracy10Q) || 0;

    const prevBadges = Array.isArray(prev.badges) ? [...prev.badges] : [];
    const newBadges = [];
    const unlock = (id) => {
      if (!prevBadges.includes(id)) {
        prevBadges.push(id);
        newBadges.push(id);
      }
    };

    if (testsCompleted >= 1) unlock("first_test");
    if (streak.current >= 4) unlock("streak_7");
    if (weakTestsCompleted >= 3) unlock("weak_conqueror");
    if (Number(totalQuestions) >= 10 && Number(accuracy) >= 90) unlock("accuracy_90");
    if (
      Number(attempted) >= 5 &&
      Number(accuracy) >= 60 &&
      Number(avgSecPerQ) > 0 &&
      Number(avgSecPerQ) < Number(benchmarkSecPerQ || 60)
    ) {
      unlock("speedster");
    }
    if (localParts.hour >= 21 || localParts.hour < 5) unlock("night_owl");

    const leagueTier = prev.leagueTier || "gold";
    const leagueCohortId = prev.leagueCohortId || "cohort_01";

    tx.set(
      profileRef,
      {
        xpTotal: nextXpTotal,
        xpWeek: nextXpWeek,
        weekId,
        level: levelInfo.level,
        levelTitle: levelInfo.levelTitle,
        currentLevelXp: levelInfo.currentLevelXp,
        nextLevelXp: levelInfo.nextLevelXp,
        streak,
        tz: resolvedTz,
        dailyGoal: {
          target,
          done: nextDone,
          date: todayKey,
        },
        testsCompleted,
        weakTestsCompleted,
        maxAccuracy10Q,
        dailyChallengeDate: nextDailyChallengeDate,
        testXpDate: todayKey,
        testXpToday: nextTestXpToday,
        badges: prevBadges,
        leagueGroup: leagueState.leagueGroup,
        pendingLeagueGroup: leagueState.pendingLeagueGroup,
        pendingLeagueEffectiveWeekId: leagueState.pendingLeagueEffectiveWeekId,
        leagueTier,
        leagueCohortId,
        updatedAt: nowMs,
      },
      { merge: true }
    );

    return {
      xpAwarded,
      rawXpAwarded,
      dailyTestXpCap: DAILY_TEST_XP_CAP,
      testXpToday: nextTestXpToday,
      dailyTestXpCapReached,
      xpBreakdown,
      countsForLeagueXp,
      streakBonusEligible,
      newBadges,
      levelInfo,
      streak: streak.current,
      streakGrew,
      freezeUsed,
      dailyChallengeAwarded: dailyChallengeEligible,
      dailyChallengeDate: nextDailyChallengeDate,
      xpTotal: nextXpTotal,
      xpWeek: nextXpWeek,
      weekId,
      leagueGroup: leagueState.leagueGroup,
      leagueTier,
      leagueCohortId,
      quietMode: Boolean(prev.quietMode),
      hideIdentity: Boolean(prev.hideIdentity),
    };
  });

  if (result.countsForLeagueXp || result.xpWeek > 0) {
    await syncLeagueMembership(db, uid, {
      weekId: result.weekId,
      leagueGroup: result.leagueGroup,
      leagueTier: result.leagueTier,
      cohortId: result.leagueCohortId,
      displayName,
      hideIdentity: result.hideIdentity,
      xpWeek: result.xpWeek,
      level: result.levelInfo.level,
      quietMode: result.quietMode,
      nowMs,
    });
  }

  return result;
}

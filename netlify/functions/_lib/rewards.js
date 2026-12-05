/**
 * Server-side rewards, streaks, badges, levels & weekly league cohort logic.
 * Mirrors rules from js/gamification-config.js and stores authoritative state
 * in users/{uid}/profile/gamification and leagues/{weekId}/cohorts/{cohortId}.
 */
import {
  FEATURES,
  getLevelInfo,
  calculateTestXpBreakdown,
} from "../../../js/gamification-config.js";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function getIstDateKey(nowMs = Date.now()) {
  const istDate = new Date(nowMs + IST_OFFSET_MS);
  return istDate.toISOString().slice(0, 10);
}

export function getPreviousIstDateKey(nowMs = Date.now()) {
  return getIstDateKey(nowMs - 24 * 60 * 60 * 1000);
}

export function getIsoWeekKey(nowMs = Date.now()) {
  const d = new Date(nowMs + IST_OFFSET_MS);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc - yearStart) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function getIstHour(nowMs = Date.now()) {
  return new Date(nowMs + IST_OFFSET_MS).getUTCHours();
}

export function getIstWeekdayIndex(nowMs = Date.now()) {
  const day = new Date(nowMs + IST_OFFSET_MS).getUTCDay();
  return day === 0 ? 6 : day - 1; // Mon=0 .. Sun=6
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

export function advanceStreak(prevStreakObj = {}, prevWeekId = "", weekId = "", nowMs = Date.now()) {
  const todayKey = getIstDateKey(nowMs);
  const yesterdayKey = getPreviousIstDateKey(nowMs);
  const prevLastDay = prevStreakObj.lastActiveDate || "";
  const prevCurrent = Number(prevStreakObj.current) || 0;
  const prevBest = Number(prevStreakObj.best) || 0;
  let freezes = Math.max(0, Math.min(2, Number(prevStreakObj.freezes) || 0));
  let lastFreezeWeekId = prevStreakObj.lastFreezeWeekId || "";
  let freezeUsed = false;

  let nextStreak = prevCurrent;
  if (prevLastDay === todayKey) {
    nextStreak = Math.max(1, prevCurrent);
  } else if (prevLastDay === yesterdayKey) {
    nextStreak = prevCurrent + 1;
    if (nextStreak % 7 === 0 && lastFreezeWeekId !== weekId && freezes < 2) {
      freezes += 1;
      lastFreezeWeekId = weekId;
    }
  } else if (prevLastDay && freezes > 0) {
    // Allow freeze save on a single missed day (2-day calendar gap)
    const dayBeforeYesterday = getPreviousIstDateKey(nowMs - 24 * 60 * 60 * 1000);
    if (prevLastDay === dayBeforeYesterday) {
      freezes -= 1;
      freezeUsed = true;
      nextStreak = prevCurrent + 1;
      if (nextStreak % 7 === 0 && lastFreezeWeekId !== weekId && freezes < 2) {
        freezes += 1;
        lastFreezeWeekId = weekId;
      }
    } else {
      nextStreak = 1;
    }
  } else {
    nextStreak = 1;
  }

  const nextBest = Math.max(prevBest, nextStreak);
  const baseDays =
    prevWeekId === weekId && Array.isArray(prevStreakObj.weekDays) && prevStreakObj.weekDays.length === 7
      ? [...prevStreakObj.weekDays]
      : [false, false, false, false, false, false, false];
  baseDays[getIstWeekdayIndex(nowMs)] = true;

  return {
    streak: {
      current: nextStreak,
      best: nextBest,
      lastActiveDate: todayKey,
      freezes,
      lastFreezeWeekId,
      weekDays: baseDays,
    },
    streakGrew: prevLastDay !== todayKey,
    freezeUsed,
  };
}

async function syncLeagueMembership(db, uid, {
  weekId,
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
    const fullCohortDoc = `${leagueTier}_${cohortId}`;
    const cohortRef = db.collection("leagues").doc(weekId).collection("cohorts").doc(fullCohortDoc);
    await cohortRef.set(
      {
        weekId,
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

/**
 * Award revision session XP and advance daily streak (authoritative server transaction).
 */
export async function awardRevisionRewards(
  db,
  uid,
  { reviewedCount = 0, knewCount = 0, displayName = "", nowMs = Date.now() } = {}
) {
  const todayKey = getIstDateKey(nowMs);
  const weekId = getIsoWeekKey(nowMs);

  const count = Math.max(0, Number(reviewedCount) || 0);
  const knew = Math.max(0, Number(knewCount) || 0);
  const baseRevisionXp = count > 0 ? 20 : 0;

  if (!db || !uid || baseRevisionXp === 0) {
    return { xpAwarded: 0, streak: 1, xpTotal: 0, weekId };
  }

  const profileRef = db.collection("users").doc(uid).collection("profile").doc("gamification");

  try {
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(profileRef);
      const prev = snap.exists ? snap.data() || {} : {};
      const { streak, streakGrew } = advanceStreak(prev.streak || {}, prev.weekId || "", weekId, nowMs);

      const usedRevToday = prev.revisionXpDate === todayKey ? Number(prev.revisionXpCount) || 0 : 0;
      const xpAwarded = usedRevToday < 5 ? baseRevisionXp : 0;

      const prevXpWeek = prev.weekId === weekId ? (Number(prev.xpWeek) || 0) : 0;
      const nextXpTotal = (Number(prev.xpTotal) || 0) + xpAwarded;
      const nextXpWeek = prevXpWeek + xpAwarded;
      const levelInfo = getLevelInfo(nextXpTotal);

      const prevGoal = prev.dailyGoal || {};
      const target = Math.max(5, Number(prevGoal.target) || 20);
      const prevDone = prevGoal.date === todayKey ? (Number(prevGoal.done) || 0) : 0;
      const nextDone = prevDone + count;

      const prevBadges = Array.isArray(prev.badges) ? [...prev.badges] : [];
      const newBadges = [];
      const unlock = (id) => {
        if (!prevBadges.includes(id)) {
          prevBadges.push(id);
          newBadges.push(id);
        }
      };

      if (count >= 5) unlock("first_revision");
      if (streak.current >= 7) unlock("streak_7");
      const istHour = getIstHour(nowMs);
      if (istHour >= 21 || istHour < 5) unlock("night_owl");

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
          dailyGoal: {
            target,
            done: nextDone,
            date: todayKey,
          },
          badges: prevBadges,
          leagueTier,
          leagueCohortId,
          revisionXpDate: todayKey,
          revisionXpCount: usedRevToday + (xpAwarded > 0 ? 1 : 0),
          updatedAt: nowMs,
        },
        { merge: true }
      );

      return {
        xpAwarded,
        streak: streak.current,
        streakGrew,
        xpTotal: nextXpTotal,
        xpWeek: nextXpWeek,
        weekId,
        levelInfo,
        newBadges,
        leagueTier,
        leagueCohortId,
        quietMode: Boolean(prev.quietMode),
        hideIdentity: Boolean(prev.hideIdentity),
      };
    });

    await syncLeagueMembership(db, uid, {
      weekId,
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
    return { xpAwarded, streak: 1, streakGrew: false, xpTotal: xpAwarded, weekId };
  }
}

/**
 * Award XP, streak, badges, level progress & weekly league XP after a scored test attempt.
 */
export async function awardTestRewards(
  db,
  uid,
  {
    displayName = "",
    totalQuestions = 0,
    attempted = 0,
    correctCount = null,
    accuracy = 0,
    avgSecPerQ = 0,
    benchmarkSecPerQ = 60,
    mode = "normal",
    nowMs = Date.now(),
  } = {}
) {
  if (!db || !uid) return null;

  const todayKey = getIstDateKey(nowMs);
  const weekId = getIsoWeekKey(nowMs);
  const profileRef = db.collection("users").doc(uid).collection("profile").doc("gamification");

  const resolvedCorrect =
    correctCount != null && Number.isFinite(Number(correctCount))
      ? Math.max(0, Math.round(Number(correctCount)))
      : Math.round((Math.max(0, Number(accuracy) || 0) / 100) * Math.max(0, Number(attempted) || 0));

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(profileRef);
    const prev = snap.exists ? snap.data() || {} : {};

    const dailyChallengeEligible = mode === "daily" && prev.dailyChallengeDate !== todayKey && Number(attempted) > 0;
    const nextDailyChallengeDate = dailyChallengeEligible ? todayKey : prev.dailyChallengeDate || "";

    const { streak, streakGrew, freezeUsed } = advanceStreak(prev.streak || {}, prev.weekId || "", weekId, nowMs);
    const xpBreakdown = calculateTestXpBreakdown({
      totalQuestions,
      attempted,
      correctCount: resolvedCorrect,
      accuracy,
      streak: streak.current,
      mode,
      dailyChallengeBonusEligible: dailyChallengeEligible,
    });
    const xpAwarded = xpBreakdown.totalXp;

    const prevXpWeek = prev.weekId === weekId ? (Number(prev.xpWeek) || 0) : 0;
    const nextXpTotal = (Number(prev.xpTotal) || 0) + xpAwarded;
    const nextXpWeek = prevXpWeek + xpAwarded;
    const levelInfo = getLevelInfo(nextXpTotal);

    const prevGoal = prev.dailyGoal || {};
    const target = Math.max(5, Number(prevGoal.target) || 20);
    const prevDone = prevGoal.date === todayKey ? (Number(prevGoal.done) || 0) : 0;
    const nextDone = prevDone + Math.max(0, Number(attempted) || 0);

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
    if (streak.current >= 7) unlock("streak_7");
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
    const istHour = getIstHour(nowMs);
    if (istHour >= 21 || istHour < 5) unlock("night_owl");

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
        dailyGoal: {
          target,
          done: nextDone,
          date: todayKey,
        },
        testsCompleted,
        weakTestsCompleted,
        maxAccuracy10Q,
        dailyChallengeDate: nextDailyChallengeDate,
        badges: prevBadges,
        leagueTier,
        leagueCohortId,
        updatedAt: nowMs,
      },
      { merge: true }
    );

    return {
      xpAwarded,
      xpBreakdown,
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
      leagueTier,
      leagueCohortId,
      quietMode: Boolean(prev.quietMode),
      hideIdentity: Boolean(prev.hideIdentity),
    };
  });

  await syncLeagueMembership(db, uid, {
    weekId,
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
}

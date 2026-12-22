/**
 * Gamification configuration, feature flags, weekend streak rules, league settings,
 * level tiers, badges & XP rules.
 * Pure ES module shared identically across browser UI and Vercel API Functions.
 */

export const FEATURES = {
  league: true,
  dailyChallenge: true,
  quietMode: true,
  notebookExport: true,
};

// Tunable weekend streak, XP, league & deletion configuration (single source of truth)
export const GAMIFICATION_CONFIG = {
  DEFAULT_TIMEZONE: "Asia/Kolkata",
  STREAK_DAYS: ["SAT", "SUN"],
  WEEKEND_DAY_OPTIONS: ["both", "sat", "sun"],
  WEEKEND_MIN_QUESTIONS: 10,
  FREEZE_EVERY_WEEKENDS: 4,
  MAX_FREEZES: 2,
  WEEKEND_STREAK_XP_PER_WEEKEND: 5,
  WEEKEND_STREAK_XP_CAP: 25,
  VISIBLE_WEEKENDS_HOME: 6,
  LEAGUE_XP_MODE: "group_only", // "group_only" | "all"
  LEAGUE_MIN_GROUP_SIZE: 5,
  FEEDBACK_ON_DELETE: "delete",
  AUTH_RECENT_WINDOW_SEC: 5 * 60,
  DELETION_AUDIT_TTL_DAYS: 90,
};

export const STREAK_DAYS = GAMIFICATION_CONFIG.STREAK_DAYS;
export const DEFAULT_TIMEZONE = GAMIFICATION_CONFIG.DEFAULT_TIMEZONE;
export const LEAGUE_XP_MODE = GAMIFICATION_CONFIG.LEAGUE_XP_MODE;
export const LEAGUE_MIN_GROUP_SIZE = GAMIFICATION_CONFIG.LEAGUE_MIN_GROUP_SIZE;

const WEEKDAY_MAP = {
  Mon: { code: "MON", indexMon0: 0, jsDay: 1 },
  Tue: { code: "TUE", indexMon0: 1, jsDay: 2 },
  Wed: { code: "WED", indexMon0: 2, jsDay: 3 },
  Thu: { code: "THU", indexMon0: 3, jsDay: 4 },
  Fri: { code: "FRI", indexMon0: 4, jsDay: 5 },
  Sat: { code: "SAT", indexMon0: 5, jsDay: 6 },
  Sun: { code: "SUN", indexMon0: 6, jsDay: 0 },
};

const FORMATTER_CACHE = new Map();

export function normalizeTimeZone(tz) {
  const candidate = typeof tz === "string" ? tz.trim() : "";
  if (!candidate) return DEFAULT_TIMEZONE;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(0);
    return candidate;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

export function detectBrowserTimeZone() {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return normalizeTimeZone(resolved);
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

function getFormatterForTz(tz) {
  const safeTz = normalizeTimeZone(tz);
  if (!FORMATTER_CACHE.has(safeTz)) {
    FORMATTER_CACHE.set(
      safeTz,
      new Intl.DateTimeFormat("en-US", {
        timeZone: safeTz,
        weekday: "short",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
    );
  }
  return FORMATTER_CACHE.get(safeTz);
}

/**
 * Resolve local calendar date and time fields in an IANA time zone using Intl.DateTimeFormat.
 */
export function getLocalDateParts(nowMs = Date.now(), tz = DEFAULT_TIMEZONE) {
  const safeTz = normalizeTimeZone(tz);
  const parts = getFormatterForTz(safeTz).formatToParts(new Date(Number(nowMs) || Date.now()));
  const bag = {};
  for (const p of parts) {
    if (p.type !== "literal") bag[p.type] = p.value;
  }
  const year = Number(bag.year);
  const month = Number(bag.month);
  const day = Number(bag.day);
  const hour = Number(bag.hour) % 24;
  const minute = Number(bag.minute);
  const weekday = bag.weekday || "Mon";
  const wd = WEEKDAY_MAP[weekday] || WEEKDAY_MAP.Mon;
  const dateKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  return {
    tz: safeTz,
    year,
    month,
    day,
    hour,
    minute,
    dateKey,
    weekday,
    dayCode: wd.code,
    indexMon0: wd.indexMon0,
    jsDay: wd.jsDay,
  };
}

export function addDaysToDateKey(dateKey, deltaDays) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ""));
  if (!m) return "";
  const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays || 0));
  return new Date(utc).toISOString().slice(0, 10);
}

/**
 * Weekend identifier is the local YYYY-MM-DD date of that weekend's Saturday.
 * - On Sat/Sun: returns that weekend's Saturday date.
 * - On Mon-Fri: returns the most recent completed Saturday date (use getUpcomingWeekendId for upcoming).
 */
export function getCurrentOrPreviousWeekendId(nowMs = Date.now(), tz = DEFAULT_TIMEZONE) {
  const p = getLocalDateParts(nowMs, tz);
  if (p.dayCode === "SAT") return p.dateKey;
  if (p.dayCode === "SUN") return addDaysToDateKey(p.dateKey, -1);
  // Mon(indexMon0=0) -> -2 .. Fri(indexMon0=4) -> -6
  return addDaysToDateKey(p.dateKey, -(p.indexMon0 + 2));
}

export function getUpcomingWeekendId(nowMs = Date.now(), tz = DEFAULT_TIMEZONE) {
  const p = getLocalDateParts(nowMs, tz);
  if (p.dayCode === "SAT") return p.dateKey;
  if (p.dayCode === "SUN") return addDaysToDateKey(p.dateKey, -1);
  // Mon(0) -> +5 .. Fri(4) -> +1
  return addDaysToDateKey(p.dateKey, 5 - p.indexMon0);
}

/**
 * For any timestamp in a given tz, return the weekendId if it falls on Sat/Sun (or null on Mon-Fri).
 */
export function getWeekendIdIfWeekend(nowMs = Date.now(), tz = DEFAULT_TIMEZONE) {
  const p = getLocalDateParts(nowMs, tz);
  if (p.dayCode === "SAT") return p.dateKey;
  if (p.dayCode === "SUN") return addDaysToDateKey(p.dateKey, -1);
  return null;
}

/**
 * Exact integer difference in weeks between two Saturday weekendIds (earlier -> later).
 */
export function diffWeekends(earlierWeekendId, laterWeekendId) {
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(earlierWeekendId || ""));
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(laterWeekendId || ""));
  if (!m1 || !m2) return 0;
  const t1 = Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const t2 = Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  return Math.round((t2 - t1) / (7 * 86400000));
}

export function isStreakDayCode(dayCode, preferredWeekendDays = "both") {
  if (preferredWeekendDays === "sat") return dayCode === "SAT";
  if (preferredWeekendDays === "sun") return dayCode === "SUN";
  return STREAK_DAYS.includes(dayCode);
}

export function getLocalWeekKey(nowMs = Date.now(), tz = DEFAULT_TIMEZONE) {
  const p = getLocalDateParts(nowMs, tz);
  const utc = new Date(Date.UTC(p.year, p.month - 1, p.day));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc - yearStart) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function getNextLocalWeekKey(nowMs = Date.now(), tz = DEFAULT_TIMEZONE) {
  const p = getLocalDateParts(nowMs, tz);
  // Jump to next Monday safely using local date key math (Mon=0..Sun=6 -> +(7 - indexMon0) days)
  const nextMonKey = addDaysToDateKey(p.dateKey, 7 - p.indexMon0);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(nextMonKey);
  const utc = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc - yearStart) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function getIstWeekKey(nowMs = Date.now()) {
  return getLocalWeekKey(nowMs, DEFAULT_TIMEZONE);
}

export function resolveWeeklyXp(gamDoc = null, nowMs = Date.now()) {
  if (!gamDoc || typeof gamDoc !== "object") return 0;
  const tz = normalizeTimeZone(gamDoc.streak?.tz || DEFAULT_TIMEZONE);
  return gamDoc.weekId === getLocalWeekKey(nowMs, tz) ? Math.max(0, Number(gamDoc.xpWeek) || 0) : 0;
}

/**
 * Pure lazy evaluation of weekend streaks at `nowMs`.
 * Returns normalized weekend streak state after applying freezes/resets for elapsed missed weekends
 * (excluding the current active weekend if today is Saturday or Sunday).
 */
export function evaluateWeekendStreakLazy(
  prevStreakObj = {},
  { nowMs = Date.now(), tz = null } = {}
) {
  const resolvedTz = normalizeTimeZone(tz || prevStreakObj?.tz || DEFAULT_TIMEZONE);
  const parts = getLocalDateParts(nowMs, resolvedTz);
  const isWeekendNow = parts.dayCode === "SAT" || parts.dayCode === "SUN";
  const currentWeekendId = getCurrentOrPreviousWeekendId(nowMs, resolvedTz);
  // Last weekend that is completely in the past (closed):
  // If today is Sat/Sun, previous closed weekend is currentWeekendId - 7 days; if Mon-Fri, currentOrPreviousWeekendId is already closed.
  const latestClosedWeekendId = isWeekendNow
    ? addDaysToDateKey(currentWeekendId, -7)
    : currentWeekendId;

  const isAlreadyWeekendType = prevStreakObj?.type === "weekend";
  let current = isAlreadyWeekendType ? Math.max(0, Number(prevStreakObj.current) || 0) : 0;
  const best = isAlreadyWeekendType
    ? Math.max(current, Number(prevStreakObj.best) || 0)
    : Math.max(0, Number(prevStreakObj.best) || 0);
  let freezes = Math.max(
    0,
    Math.min(GAMIFICATION_CONFIG.MAX_FREEZES, Number(prevStreakObj?.freezes) || 0)
  );
  let freezeProgress = Math.max(0, Number(prevStreakObj?.freezeProgress) || 0);
  const lastCompletedWeekendId = isAlreadyWeekendType ? (prevStreakObj.lastCompletedWeekendId || "") : "";
  const completedDaysByWeekend =
    prevStreakObj?.completedDaysByWeekend && typeof prevStreakObj.completedDaysByWeekend === "object"
      ? { ...prevStreakObj.completedDaysByWeekend }
      : {};
  const frozenWeekendIds = Array.isArray(prevStreakObj?.frozenWeekendIds)
    ? [...prevStreakObj.frozenWeekendIds]
    : [];
  const lastBonusWeekendId = prevStreakObj?.lastBonusWeekendId || "";

  let freezesConsumedNow = 0;
  let resetOccurred = false;

  if (lastCompletedWeekendId && current > 0) {
    // Determine how many closed weekends have elapsed without activity since lastCompleted (or last frozen) weekend
    const latestCoveredId = frozenWeekendIds.reduce((maxId, fId) => {
      return fId && (!maxId || fId > maxId) ? fId : maxId;
    }, lastCompletedWeekendId);

    const missedClosedWeekends = Math.max(0, diffWeekends(latestCoveredId, latestClosedWeekendId));
    if (missedClosedWeekends > 0) {
      if (freezes >= missedClosedWeekends) {
        for (let i = 1; i <= missedClosedWeekends; i++) {
          const missedWId = addDaysToDateKey(latestCoveredId, i * 7);
          if (!frozenWeekendIds.includes(missedWId)) frozenWeekendIds.push(missedWId);
        }
        freezes -= missedClosedWeekends;
        freezesConsumedNow = missedClosedWeekends;
      } else {
        current = 0;
        freezeProgress = 0;
        resetOccurred = true;
      }
    }
  }

  // Keep only last 16 entries in maps/arrays for compact storage
  const keptWeekendKeys = Object.keys(completedDaysByWeekend).sort().slice(-16);
  const prunedCompletedMap = {};
  for (const k of keptWeekendKeys) {
    prunedCompletedMap[k] = completedDaysByWeekend[k];
  }
  const prunedFrozen = [...new Set(frozenWeekendIds)].sort().slice(-16);

  return {
    streak: {
      type: "weekend",
      current,
      best: Math.max(best, current),
      lastCompletedWeekendId,
      freezes,
      freezeProgress,
      tz: resolvedTz,
      lastBonusWeekendId,
      completedDaysByWeekend: prunedCompletedMap,
      frozenWeekendIds: prunedFrozen,
      ...(prevStreakObj?.legacyDaily ? { legacyDaily: prevStreakObj.legacyDaily } : {}),
    },
    meta: {
      tz: resolvedTz,
      parts,
      isWeekendNow,
      currentWeekendId,
      latestClosedWeekendId,
      freezesConsumedNow,
      resetOccurred,
    },
  };
}

/**
 * Build display states for the last N weekends (default 6) as paired Sat/Sun indicators.
 */
export function buildWeekendHistoryDisplay(
  streakObj = {},
  { nowMs = Date.now(), count = GAMIFICATION_CONFIG.VISIBLE_WEEKENDS_HOME, preferredWeekendDays = "both" } = {}
) {
  const { streak, meta } = evaluateWeekendStreakLazy(streakObj, { nowMs, tz: streakObj?.tz });
  const { parts, currentWeekendId } = meta;
  // On weekdays, include the upcoming weekend at the rightmost slot; on Sat/Sun, currentWeekendId IS the rightmost slot
  const rightmostWeekendId = meta.isWeekendNow
    ? currentWeekendId
    : getUpcomingWeekendId(nowMs, meta.tz);

  const completedMap = streak.completedDaysByWeekend || {};
  const frozenSet = new Set(streak.frozenWeekendIds || []);
  const items = [];

  for (let i = count - 1; i >= 0; i--) {
    const satKey = addDaysToDateKey(rightmostWeekendId, -i * 7);
    const sunKey = addDaysToDateKey(satKey, 1);
    const dayObj = completedMap[satKey] || {};
    const satDone = Boolean(dayObj.SAT || dayObj.sat);
    const sunDone = Boolean(dayObj.SUN || dayObj.sun);
    const isFrozen = frozenSet.has(satKey);
    const isCurrent = satKey === rightmostWeekendId;
    const isUpcoming = isCurrent && !meta.isWeekendNow;

    let status = "missed";
    if (satDone || sunDone) status = "done";
    else if (isFrozen) status = "frozen";
    else if (isCurrent) status = isUpcoming ? "upcoming" : "current";

    const satDateObj = new Date(Date.parse(`${satKey}T00:00:00Z`));
    const label = satDateObj.toLocaleDateString("en-IN", { month: "short", day: "numeric", timeZone: "UTC" });

    items.push({
      weekendId: satKey,
      sundayId: sunKey,
      label,
      status,
      satDone,
      sunDone,
      satActiveToday: meta.parts.dateKey === satKey,
      sunActiveToday: meta.parts.dateKey === sunKey,
      satEnabled: isStreakDayCode("SAT", preferredWeekendDays),
      sunEnabled: isStreakDayCode("SUN", preferredWeekendDays),
      isCurrent,
      isUpcoming,
    });
  }

  return { items, streak, meta };
}

export const LEVEL_TIERS = [
  { level: 1, title: "Rough Sheet", minXp: 0 },
  { level: 2, title: "Rough Sheet", minXp: 500 },
  { level: 3, title: "Notebook", minXp: 1000 },
  { level: 4, title: "Notebook", minXp: 1500 },
  { level: 5, title: "Practice Pro", minXp: 2000 },
  { level: 6, title: "Mock Master", minXp: 2500 },
  { level: 7, title: "Rank Chaser", minXp: 3000 },
  { level: 8, title: "Rank Chaser", minXp: 3500 },
  { level: 9, title: "Rank Chaser", minXp: 4000 },
  { level: 10, title: "Topper", minXp: 4500 },
];

export function getLevelTitle(level = 1) {
  const lvl = Math.max(1, Number(level) || 1);
  if (lvl <= 2) return "Rough Sheet";
  if (lvl <= 4) return "Notebook";
  if (lvl === 5) return "Practice Pro";
  if (lvl === 6) return "Mock Master";
  if (lvl <= 9) return "Rank Chaser";
  return "Topper";
}

export const LEAGUE_TIERS = [
  { id: "bronze", name: "Bronze League", nextName: "Silver League", cohortSize: 30, promoteTop: 10, demoteBottom: 0 },
  { id: "silver", name: "Silver League", nextName: "Gold League", cohortSize: 30, promoteTop: 10, demoteBottom: 5 },
  { id: "gold", name: "Gold League", nextName: "Diamond League", cohortSize: 30, promoteTop: 10, demoteBottom: 5 },
  { id: "diamond", name: "Diamond League", nextName: "Emerald Elite", cohortSize: 30, promoteTop: 5, demoteBottom: 5 },
];

export const BADGE_CATALOG = [
  { id: "first_test", name: "First Test", icon: "verified", description: "Complete your first timed mock test." },
  { id: "speedster", name: "Speedster", icon: "bolt", description: "Score >= 60% accuracy faster than benchmark pace." },
  { id: "first_revision", name: "Revision Hero", icon: "style", description: "Review 5 or more cards in a revision session." },
  { id: "night_owl", name: "Night Owl", icon: "dark_mode", description: "Practise between 9:00 PM and 5:00 AM local time." },
  { id: "streak_7", name: "4-Weekend Streak", icon: "local_fire_department", description: "Complete a qualifying weekend session for 4 consecutive weekends." },
  { id: "mistake_slayer", name: "Mistake Slayer", icon: "auto_fix_high", description: "Master or resolve 10 mistake notebook cards." },
  { id: "weak_conqueror", name: "Weak Topic Conqueror", icon: "trending_up", description: "Complete 3 adaptive weak-topic tests." },
  { id: "accuracy_90", name: "90% Accuracy", icon: "workspace_premium", description: "Achieve >= 90% accuracy on a 10+ question test." },
];

export function getLevelInfo(xpTotal = 0) {
  const xp = Math.max(0, Number(xpTotal) || 0);
  const level = Math.floor(xp / 500) + 1;
  const levelTitle = getLevelTitle(level);
  const currentLevelXp = (level - 1) * 500;
  const nextLevelXp = level * 500;
  const progressPct = Math.max(0, Math.min(100, Math.round(((xp - currentLevelXp) / 500) * 100)));

  return {
    level,
    levelTitle,
    xpTotal: xp,
    currentLevelXp,
    nextLevelXp,
    progressPct,
    xpToNext: Math.max(0, nextLevelXp - xp),
  };
}

export function calculateTestXpBreakdown({
  totalQuestions = 0,
  attempted = 0,
  correctCount = 0,
  accuracy = 0,
  streak = 1,
  streakBonusEligible = true,
  mode = "normal",
  dailyChallengeBonusEligible = true,
} = {}) {
  const qCount = Math.max(1, Number(totalQuestions) || 0);
  const att = Math.max(0, Number(attempted) || 0);
  const corr = Math.max(0, Math.min(att, Number(correctCount) || 0));
  const acc = Math.max(0, Math.min(100, Number(accuracy) || 0));
  const st = Math.max(0, Number(streak) || 0);

  if (att === 0) {
    return { totalXp: 10, items: [{ label: "Attempt logged", xp: 10 }] };
  }

  const baseXp = 50;
  const correctXp = corr * 2;
  const accBonus = acc >= 80 ? 30 : 0;
  const streakBonus =
    streakBonusEligible && st > 0
      ? Math.min(
          GAMIFICATION_CONFIG.WEEKEND_STREAK_XP_CAP,
          st * GAMIFICATION_CONFIG.WEEKEND_STREAK_XP_PER_WEEKEND
        )
      : 0;
  const dailyBonus = mode === "daily" && dailyChallengeBonusEligible ? 50 : 0;
  const weakBonus = mode === "weak" ? 15 : 0;

  const items = [{ label: `Test completed (${qCount} Qs)`, xp: baseXp }];
  if (correctXp > 0) {
    items.push({ label: `${corr} correct (+2 XP each)`, xp: correctXp });
  }
  if (accBonus > 0) {
    items.push({ label: `High accuracy bonus (${Math.round(acc)}%)`, xp: accBonus });
  }
  if (streakBonus > 0) {
    items.push({
      label: `${st}-weekend streak bonus`,
      xp: streakBonus,
    });
  }
  if (dailyBonus > 0) {
    items.push({ label: "Daily challenge bonus", xp: dailyBonus });
  }
  if (weakBonus > 0) {
    items.push({ label: "Weak-topic drill bonus", xp: weakBonus });
  }

  const totalXp = items.reduce((sum, it) => sum + it.xp, 0);
  return { totalXp, items };
}

export function getBadgeProgress(badgeId, stats = {}) {
  switch (badgeId) {
    case "first_test":
      return `${Math.min(1, Number(stats.testsCompleted) || 0)} / 1`;
    case "speedster":
      return stats.hasSpeedster ? "1 / 1" : "Fast >=60%";
    case "first_revision":
      return stats.hasRevision ? "1 / 1" : "5 cards";
    case "night_owl":
      return stats.hasNightOwl ? "1 / 1" : "9PM–5AM";
    case "streak_7":
      return `${Math.min(4, Number(stats.bestStreak) || 0)} / 4 WKS`;
    case "mistake_slayer":
      return `${Math.min(10, Number(stats.resolvedMistakes) || 0)} / 10`;
    case "weak_conqueror":
      return `${Math.min(3, Number(stats.weakTestsCompleted) || 0)} / 3`;
    case "accuracy_90":
      return `${Math.min(90, Math.round(Number(stats.maxAccuracy10Q) || 0))} / 90%`;
    default:
      return "Locked";
  }
}

export function getLeagueTierInfo(tierId = "gold") {
  return LEAGUE_TIERS.find((t) => t.id === tierId) || LEAGUE_TIERS[2];
}

/**
 * Compute a student's rank in their weekly league cohort and how much XP is needed
 * to reach the Top 1% of that cohort.
 */
export function computeLeagueTopOnePercentStats({
  members = [],
  uid = "",
  myXpWeek = 0,
  minGroupSize = GAMIFICATION_CONFIG.LEAGUE_MIN_GROUP_SIZE,
} = {}) {
  const list = Array.isArray(members)
    ? members.map((m) => ({ ...m, xpWeek: Math.max(0, Number(m?.xpWeek) || 0) }))
    : Object.entries(members || {}).map(([k, m]) => ({
        ...(m || {}),
        uid: m?.uid || k,
        xpWeek: Math.max(0, Number(m?.xpWeek) || 0),
      }));

  const sorted = [...list].sort((a, b) => b.xpWeek - a.xpWeek);
  const totalMembers = sorted.length;
  const idx = uid ? sorted.findIndex((m) => m.uid === uid) : -1;

  if (totalMembers === 0 || idx < 0) {
    return {
      joinedCohort: false,
      totalMembers,
      minGroupSize,
      cohortReady: totalMembers >= minGroupSize,
      rank: null,
      myXp: Math.max(0, Number(myXpWeek) || 0),
      top1Count: 1,
      top1ThresholdXp: totalMembers > 0 ? sorted[0].xpWeek : 0,
      xpToTop1: null,
      inTop1: false,
      progressPct: 0,
    };
  }

  const rank = idx + 1;
  const myXp = Math.max(Number(myXpWeek) || 0, sorted[idx].xpWeek);
  const top1Count = Math.max(1, Math.ceil(totalMembers * 0.01));
  const cutoffIdx = top1Count - 1;
  const top1ThresholdXp = sorted[cutoffIdx].xpWeek;

  let xpToTop1 = 0;
  let inTop1 = false;
  if (rank <= top1Count && myXp > 0) {
    inTop1 = true;
    xpToTop1 = 0;
  } else if (top1ThresholdXp === 0) {
    // Everyone in cohort is at 0 XP; any positive score claims #1
    inTop1 = false;
    xpToTop1 = 1;
  } else if (myXp === top1ThresholdXp && rank > top1Count) {
    // Tied on XP with the cutoff slot — +1 XP breaks the tie cleanly
    xpToTop1 = 1;
  } else {
    xpToTop1 = Math.max(1, top1ThresholdXp - myXp);
  }

  const progressPct =
    inTop1
      ? 100
      : top1ThresholdXp > 0
      ? Math.min(99, Math.max(0, Math.round((myXp / top1ThresholdXp) * 100)))
      : 0;

  return {
    joinedCohort: true,
    totalMembers,
    minGroupSize,
    cohortReady: totalMembers >= minGroupSize,
    rank,
    myXp,
    top1Count,
    top1ThresholdXp,
    xpToTop1,
    inTop1,
    progressPct,
  };
}

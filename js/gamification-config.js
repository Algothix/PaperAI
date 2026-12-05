/**
 * Gamification configuration, feature flags, level tiers, badges & XP rules.
 * Pure ES module shared identically across browser UI and Netlify Functions.
 */

export const FEATURES = {
  league: true,
  dailyChallenge: true,
  quietMode: true,
  notebookExport: true,
};

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function getIstWeekKey(nowMs = Date.now()) {
  const d = new Date(nowMs + IST_OFFSET_MS);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc - yearStart) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function resolveWeeklyXp(gamDoc = null, nowMs = Date.now()) {
  if (!gamDoc || typeof gamDoc !== "object") return 0;
  return gamDoc.weekId === getIstWeekKey(nowMs) ? Math.max(0, Number(gamDoc.xpWeek) || 0) : 0;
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
  { id: "night_owl", name: "Night Owl", icon: "dark_mode", description: "Practise between 9:00 PM and 5:00 AM IST." },
  { id: "streak_7", name: "7-Day Streak", icon: "local_fire_department", description: "Maintain a 7-day study streak." },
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
  mode = "normal",
  dailyChallengeBonusEligible = true,
} = {}) {
  const qCount = Math.max(1, Number(totalQuestions) || 0);
  const att = Math.max(0, Number(attempted) || 0);
  const corr = Math.max(0, Math.min(att, Number(correctCount) || 0));
  const acc = Math.max(0, Math.min(100, Number(accuracy) || 0));
  const st = Math.max(1, Number(streak) || 1);

  if (att === 0) {
    return { totalXp: 10, items: [{ label: "Attempt logged", xp: 10 }] };
  }

  const baseXp = 50;
  const correctXp = corr * 2;
  const accBonus = acc >= 80 ? 30 : 0;
  const streakBonus = Math.min(25, st * 5);
  const dailyBonus = mode === "daily" && dailyChallengeBonusEligible ? 50 : 0;
  const weakBonus = mode === "weak" ? 15 : 0;

  const items = [{ label: `Test completed (${qCount} Qs)`, xp: baseXp }];
  if (correctXp > 0) {
    items.push({ label: `${corr} correct (+2 XP each)`, xp: correctXp });
  }
  if (accBonus > 0) {
    items.push({ label: `High accuracy bonus (${Math.round(acc)}%)`, xp: accBonus });
  }
  items.push({ label: `${st}-day streak bonus`, xp: streakBonus });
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
      return `${Math.min(7, Number(stats.bestStreak) || 0)} / 7 DAYS`;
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

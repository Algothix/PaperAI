/**
 * Shared student study-preferences validation, exam goal metadata, league group resolution,
 * and generator/home personalisation helpers.
 */

export const VALID_CLASSES = ["11", "12", "repeater"];
export const VALID_GOAL_IDS = ["jee_main", "jee_advanced", "neet", "mht_cet"];
export const VALID_LEAGUE_GROUPS = ["jee", "neet", "mht_cet", "general"];
export const VALID_DAILY_GOALS = [10, 20, 40];

export const EXAM_GOAL_META = {
  jee_main: {
    id: "jee_main",
    examKey: "jee",
    leagueGroup: "jee",
    label: "JEE Main",
    shortLabel: "JEE MAIN",
    subtitle: "Physics · Chemistry · Maths",
    icon: "functions",
    colorClass: "text-jeeblue",
    borderClass: "border-jeeblue",
    bgTintClass: "bg-jeeblue/5",
    href: "jee-generator.html?paper=main",
    defaultPaper: "main",
  },
  jee_advanced: {
    id: "jee_advanced",
    examKey: "jee",
    leagueGroup: "jee",
    label: "JEE Advanced",
    shortLabel: "JEE ADV",
    subtitle: "Physics · Chemistry · Maths",
    icon: "functions",
    colorClass: "text-jeeblue",
    borderClass: "border-jeeblue",
    bgTintClass: "bg-jeeblue/5",
    href: "jee-generator.html?paper=advanced",
    defaultPaper: "advanced",
  },
  neet: {
    id: "neet",
    examKey: "neet",
    leagueGroup: "neet",
    label: "NEET UG",
    shortLabel: "NEET",
    subtitle: "Physics · Chemistry · Biology",
    icon: "biotech",
    colorClass: "text-examred",
    borderClass: "border-examred",
    bgTintClass: "bg-examred/5",
    href: "neet-generator.html",
  },
  mht_cet: {
    id: "mht_cet",
    examKey: "mhtcet",
    leagueGroup: "mht_cet",
    label: "MHT-CET",
    shortLabel: "MHT-CET",
    subtitle: "PCM · PCB · Maharashtra",
    icon: "school",
    colorClass: "text-emerald",
    borderClass: "border-emerald",
    bgTintClass: "bg-emerald-tint",
    href: "mht-cet-generator.html",
  },
};

export const LEAGUE_GROUP_LABELS = {
  jee: "JEE",
  neet: "NEET",
  mht_cet: "MHT-CET",
  general: "General",
};

export function goalToLeagueGroup(goalId) {
  return EXAM_GOAL_META[goalId]?.leagueGroup || "general";
}

export function goalToExamKey(goalId) {
  return EXAM_GOAL_META[goalId]?.examKey || "jee";
}

export function examKeyToLeagueGroup(examKey) {
  const k = String(examKey || "").toLowerCase();
  if (k === "jee") return "jee";
  if (k === "neet") return "neet";
  if (k === "mhtcet" || k === "mht_cet") return "mht_cet";
  return "general";
}

export function getAvailableLeagueGroups(goals = []) {
  const groups = [];
  for (const g of Array.isArray(goals) ? goals : []) {
    const grp = goalToLeagueGroup(g);
    if (grp !== "general" && !groups.includes(grp)) groups.push(grp);
  }
  return groups;
}

export function resolveLeagueGroupForGoals(goals = [], preferredLeagueGroup = "") {
  const available = getAvailableLeagueGroups(goals);
  if (available.length === 0) return "general";
  if (preferredLeagueGroup && available.includes(preferredLeagueGroup)) {
    return preferredLeagueGroup;
  }
  return available[0];
}

export function validatePreferencesPayload(
  payload = {},
  { nowYear = new Date().getFullYear(), allowEmptyNotSure = false } = {}
) {
  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "Invalid preferences payload." };
  }

  const cls = String(payload.class || "").trim();
  if (!VALID_CLASSES.includes(cls)) {
    return { ok: false, error: "Please choose Class 11, Class 12, or Repeater." };
  }

  if (!Array.isArray(payload.goals)) {
    return { ok: false, error: "Goals must be a list of exams." };
  }

  const uniqueGoals = [];
  for (const raw of payload.goals) {
    const g = String(raw || "").trim();
    if (!VALID_GOAL_IDS.includes(g)) {
      return { ok: false, error: `Unknown exam goal: ${g || "(empty)"}.` };
    }
    if (!uniqueGoals.includes(g)) uniqueGoals.push(g);
  }

  if (uniqueGoals.length > 4) {
    return { ok: false, error: "Select at most 4 exam goals." };
  }

  const notSure = Boolean(payload.notSure);
  if (uniqueGoals.length === 0 && !notSure && !allowEmptyNotSure) {
    return { ok: false, error: "Select at least one exam goal or choose Not sure yet." };
  }

  let targetYear = null;
  if (payload.targetYear !== undefined && payload.targetYear !== null && payload.targetYear !== "") {
    const yr = Number(payload.targetYear);
    if (!Number.isInteger(yr) || yr < nowYear - 1 || yr > nowYear + 4) {
      return { ok: false, error: `Target year must be between ${nowYear} and ${nowYear + 3}.` };
    }
    targetYear = yr;
  }

  let dailyGoal = 20;
  if (payload.dailyGoal !== undefined && payload.dailyGoal !== null && payload.dailyGoal !== "") {
    const dg = Number(payload.dailyGoal);
    if (!VALID_DAILY_GOALS.includes(dg)) {
      return { ok: false, error: "Daily goal must be 10, 20, or 40 questions." };
    }
    dailyGoal = dg;
  }

  const requestedLeagueGroup = payload.leagueGroup ? String(payload.leagueGroup).trim() : "";
  if (requestedLeagueGroup && !VALID_LEAGUE_GROUPS.includes(requestedLeagueGroup)) {
    return { ok: false, error: "Invalid league group." };
  }
  const leagueGroup = resolveLeagueGroupForGoals(uniqueGoals, requestedLeagueGroup);

  return {
    ok: true,
    value: {
      class: cls,
      goals: uniqueGoals,
      leagueGroup,
      targetYear,
      dailyGoal,
      onboardingCompleted: true,
    },
  };
}

/**
 * Resolve ordered generator exam keys ('jee' | 'neet' | 'mhtcet') from student preferences & usage stats.
 * Returns { primaryExamKeys, otherExamKeys, isPersonalised, primaryClassForGenerator, defaultJeePaper }.
 */
export function resolvePersonalisedExams(prefs = null, userStats = null) {
  const allExams = ["jee", "neet", "mhtcet"];
  const goals = Array.isArray(prefs?.goals) ? prefs.goals : [];
  const onboardingDone = Boolean(prefs?.onboardingCompleted);

  const primaryClassForGenerator =
    prefs?.class === "11" ? "11" : prefs?.class === "repeater" ? "both" : "12";

  if (!onboardingDone || goals.length === 0) {
    return {
      isPersonalised: false,
      allExamsVisible: true,
      primaryExamKeys: allExams,
      otherExamKeys: [],
      primaryGoalId: null,
      primaryClassForGenerator,
      defaultJeePaper: "main",
      leagueGroup: prefs?.leagueGroup || "general",
    };
  }

  // Extract unique exam keys preserving goal order first
  const goalOrderKeys = [];
  for (const g of goals) {
    const k = goalToExamKey(g);
    if (!goalOrderKeys.includes(k)) goalOrderKeys.push(k);
  }

  // Sort by most tests completed if userStats is available (ties preserve chosen goal order)
  const orderedPrimary = [...goalOrderKeys].sort((a, b) => {
    const ca = Number(userStats?.[a]?.testsCompleted) || 0;
    const cb = Number(userStats?.[b]?.testsCompleted) || 0;
    if (cb !== ca) return cb - ca;
    return goalOrderKeys.indexOf(a) - goalOrderKeys.indexOf(b);
  });

  const otherExamKeys = allExams.filter((k) => !orderedPrimary.includes(k));
  const defaultJeePaper =
    goals.includes("jee_advanced") && !goals.includes("jee_main") ? "advanced" : "main";

  return {
    isPersonalised: true,
    allExamsVisible: false,
    primaryExamKeys: orderedPrimary,
    otherExamKeys,
    primaryGoalId: goals[0] || null,
    primaryClassForGenerator,
    defaultJeePaper,
    leagueGroup: resolveLeagueGroupForGoals(goals, prefs?.leagueGroup),
  };
}

/**
 * Determine whether a signed-in user should see mandatory onboarding vs optional banner/prompt.
 * - New user: missing `onboardingCompleted` AND no prior test history/attempts/creation mismatch.
 */
export function classifyOnboardingNeed({ user = null, userDoc = null, prefs = null } = {}) {
  if (prefs?.onboardingCompleted) {
    return { needsMandatoryOnboarding: false, needsExistingUserPrompt: false };
  }

  const hasHistory =
    (Array.isArray(userDoc?.testHistory) && userDoc.testHistory.length > 0) ||
    Number(userDoc?.stats?.jee?.testsCompleted || 0) > 0 ||
    Number(userDoc?.stats?.neet?.testsCompleted || 0) > 0 ||
    Number(userDoc?.stats?.mhtcet?.testsCompleted || 0) > 0 ||
    Number(userDoc?.testCount || 0) > 0;

  let isBrandNewAuthUser = false;
  if (user?.metadata?.creationTime && user?.metadata?.lastSignInTime) {
    const createdMs = Date.parse(user.metadata.creationTime);
    const lastMs = Date.parse(user.metadata.lastSignInTime);
    if (Number.isFinite(createdMs) && Number.isFinite(lastMs)) {
      isBrandNewAuthUser = Math.abs(lastMs - createdMs) <= 120 * 1000;
    }
  }

  if (!hasHistory && (!userDoc || isBrandNewAuthUser)) {
    return { needsMandatoryOnboarding: true, needsExistingUserPrompt: false };
  }
  return { needsMandatoryOnboarding: false, needsExistingUserPrompt: true };
}

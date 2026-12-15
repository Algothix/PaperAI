import { authenticateRequest, sendJson } from "../_lib/auth.js";
import { consumeUidRateLimit } from "../_lib/quotas.js";
import {
  DEFAULT_TIMEZONE,
  GAMIFICATION_CONFIG,
  normalizeTimeZone,
  getLocalWeekKey,
  getNextLocalWeekKey,
} from "../../js/gamification-config.js";
import {
  validatePreferencesPayload,
  LEAGUE_GROUP_LABELS,
  VALID_GOAL_IDS,
  VALID_CLASSES,
} from "../../js/preferences.js";

function computePreferencesStatsDelta(prevPrefs = null, nextPrefs = {}) {
  const wasOnboarded = Boolean(prevPrefs?.onboardingCompleted);
  const prevGoals = Array.isArray(prevPrefs?.goals) ? prevPrefs.goals : [];
  const prevNotSure = wasOnboarded && prevGoals.length === 0;
  const prevClass = prevPrefs?.class || null;

  const nextGoals = Array.isArray(nextPrefs?.goals) ? nextPrefs.goals : [];
  const nextNotSure = nextGoals.length === 0;
  const nextClass = nextPrefs?.class || null;

  return {
    totalDelta: wasOnboarded ? 0 : 1,
    goalDeltas: VALID_GOAL_IDS.reduce((acc, g) => {
      const d = (nextGoals.includes(g) ? 1 : 0) - (prevGoals.includes(g) ? 1 : 0);
      if (d !== 0) acc[g] = d;
      return acc;
    }, {}),
    notSureDelta: (nextNotSure ? 1 : 0) - (prevNotSure ? 1 : 0),
    classDeltas: VALID_CLASSES.reduce((acc, c) => {
      const d = (nextClass === c ? 1 : 0) - (prevClass === c ? 1 : 0);
      if (d !== 0) acc[c] = d;
      return acc;
    }, {}),
  };
}

export async function savePreferencesWithDeps(
  { db, uid, tz = null, nowMs = Date.now() },
  payload
) {
  if (!db || !uid) {
    return { statusCode: 500, body: { error: "Database unavailable." } };
  }

  const nowYear = new Date(nowMs).getUTCFullYear();
  const validated = validatePreferencesPayload(payload, { nowYear });
  if (!validated.ok) {
    return { statusCode: 400, body: { error: validated.error } };
  }

  const prefsRef = db.collection("users").doc(uid).collection("profile").doc("preferences");
  const gamRef = db.collection("users").doc(uid).collection("profile").doc("gamification");
  const userRef = db.collection("users").doc(uid);
  const statsPrefsRef = db.collection("stats").doc("preferences");

  const next = validated.value;

  const txOut = await db.runTransaction(async (tx) => {
    const [prefsSnap, gamSnap, statsSnap] = await Promise.all([
      tx.get(prefsRef),
      tx.get(gamRef),
      tx.get(statsPrefsRef),
    ]);

    const prevPrefs = prefsSnap.exists ? prefsSnap.data() || {} : {};
    const prevGam = gamSnap.exists ? gamSnap.data() || {} : {};
    const resolvedTz = normalizeTimeZone(tz || prevGam.tz || prevGam.streak?.tz || DEFAULT_TIMEZONE);
    const weekId = getLocalWeekKey(nowMs, resolvedTz);
    const nextWeekId = getNextLocalWeekKey(nowMs, resolvedTz);

    const hasExistingLeague = Boolean(prevPrefs.onboardingCompleted || prevGam.leagueGroup);
    const currentWeekLeagueGroup = prevGam.leagueGroup || prevPrefs.leagueGroup || next.leagueGroup;

    let nextActiveLeagueGroup = next.leagueGroup;
    let nextPendingLeagueGroup = prevGam.pendingLeagueGroup || null;
    let nextPendingWeekId = prevGam.pendingLeagueEffectiveWeekId || null;
    let nextLastChangeWeekId = prevGam.lastLeagueGroupChangeWeekId || "";
    let leagueDeferred = false;

    // Clear outdated pending change if its effective week already arrived
    if (nextPendingWeekId && weekId >= nextPendingWeekId && nextPendingLeagueGroup) {
      nextActiveLeagueGroup = nextPendingLeagueGroup;
      nextPendingLeagueGroup = null;
      nextPendingWeekId = null;
    }

    if (hasExistingLeague && next.leagueGroup !== currentWeekLeagueGroup) {
      if (nextLastChangeWeekId === weekId && nextPendingLeagueGroup !== next.leagueGroup) {
        return {
          ok: false,
          statusCode: 429,
          error: "You can switch league groups at most once per week. Your next league change is already scheduled for Monday.",
        };
      }
      // Mid-week change stays in old cohort this week and takes effect next Monday
      nextActiveLeagueGroup = currentWeekLeagueGroup;
      nextPendingLeagueGroup = next.leagueGroup;
      nextPendingWeekId = nextWeekId;
      nextLastChangeWeekId = weekId;
      leagueDeferred = true;
    } else if (hasExistingLeague && next.leagueGroup === currentWeekLeagueGroup) {
      // Reverting back to the active league cancels any unapplied pending change? Enforce 1 change/week lock cleanly
      nextActiveLeagueGroup = currentWeekLeagueGroup;
    }

    const prefsDoc = {
      class: next.class,
      goals: next.goals,
      leagueGroup: next.leagueGroup,
      targetYear: next.targetYear,
      onboardingCompleted: true,
      updatedAt: nowMs,
    };

    const firstGoalLabel =
      next.goals[0] === "jee_advanced"
        ? "JEE ADVANCED"
        : next.goals[0] === "neet"
        ? "NEET UG"
        : next.goals[0] === "mht_cet"
        ? "MHT-CET"
        : "JEE MAIN";

    tx.set(prefsRef, prefsDoc);
    tx.set(
      gamRef,
      {
        tz: resolvedTz,
        dailyGoal: {
          ...(prevGam.dailyGoal && typeof prevGam.dailyGoal === "object" ? prevGam.dailyGoal : {}),
          target: next.dailyGoal,
        },
        leagueGroup: nextActiveLeagueGroup,
        pendingLeagueGroup: nextPendingLeagueGroup,
        pendingLeagueEffectiveWeekId: nextPendingWeekId,
        lastLeagueGroupChangeWeekId: nextLastChangeWeekId || null,
        updatedAt: nowMs,
      },
      { merge: true }
    );
    tx.set(
      userRef,
      {
        preferredExam: firstGoalLabel,
        preferredClass: next.class,
      },
      { merge: true }
    );

    const prevStats = statsSnap.exists ? statsSnap.data() || {} : {};
    const delta = computePreferencesStatsDelta(prefsSnap.exists ? prevPrefs : null, prefsDoc);
    const nextByGoal = { ...(prevStats.byGoal || {}) };
    for (const [k, d] of Object.entries(delta.goalDeltas)) {
      nextByGoal[k] = Math.max(0, (Number(nextByGoal[k]) || 0) + d);
    }
    if (delta.notSureDelta !== 0) {
      nextByGoal.not_sure = Math.max(0, (Number(nextByGoal.not_sure) || 0) + delta.notSureDelta);
    }
    const nextByClass = { ...(prevStats.byClass || {}) };
    for (const [k, d] of Object.entries(delta.classDeltas)) {
      nextByClass[k] = Math.max(0, (Number(nextByClass[k]) || 0) + d);
    }
    tx.set(statsPrefsRef, {
      totalOnboarded: Math.max(0, (Number(prevStats.totalOnboarded) || 0) + delta.totalDelta),
      byGoal: nextByGoal,
      byClass: nextByClass,
      updatedAt: nowMs,
    });

    const notice = leagueDeferred
      ? `Your league changes to ${LEAGUE_GROUP_LABELS[next.leagueGroup] || next.leagueGroup} from next Monday. This week you stay in ${LEAGUE_GROUP_LABELS[nextActiveLeagueGroup] || nextActiveLeagueGroup}.`
      : null;

    return {
      ok: true,
      statusCode: 200,
      preferences: prefsDoc,
      dailyGoalTarget: next.dailyGoal,
      leagueGroup: nextActiveLeagueGroup,
      pendingLeagueGroup: nextPendingLeagueGroup,
      pendingLeagueEffectiveWeekId: nextPendingWeekId,
      leagueDeferred,
      notice,
    };
  });

  if (!txOut.ok) {
    return { statusCode: txOut.statusCode, body: { error: txOut.error } };
  }

  return {
    statusCode: 200,
    body: {
      ok: true,
      preferences: txOut.preferences,
      dailyGoalTarget: txOut.dailyGoalTarget,
      leagueGroup: txOut.leagueGroup,
      pendingLeagueGroup: txOut.pendingLeagueGroup,
      pendingLeagueEffectiveWeekId: txOut.pendingLeagueEffectiveWeekId,
      leagueDeferred: txOut.leagueDeferred,
      notice: txOut.notice,
      minGroupSize: GAMIFICATION_CONFIG.LEAGUE_MIN_GROUP_SIZE,
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST", maxBodyBytes: 8192 });
  if (!auth.ok) return;

  const { db, uid, body, corsHeaders } = auth;
  const rl = await consumeUidRateLimit(db, uid, { scope: "save_prefs", limit: 15, windowMs: 60_000 });
  if (!rl.allowed) {
    return sendJson(
      res,
      429,
      { error: "Too many preference updates. Please wait a moment.", retryAfterSec: rl.retryAfterSec },
      { ...corsHeaders, "Retry-After": String(rl.retryAfterSec || 60) }
    );
  }
  try {
    const result = await savePreferencesWithDeps({ db, uid, tz: body?.tz || null }, body || {});
    return sendJson(res, result.statusCode, result.body, corsHeaders);
  } catch (err) {
    console.error("save-preferences error:", err?.message || "unknown");
    return sendJson(res, 500, { error: err?.message || "Failed to save study goals." }, corsHeaders);
  }
}

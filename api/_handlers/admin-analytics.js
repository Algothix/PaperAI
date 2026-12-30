/**
 * Server-side Analytics & Intelligence API for Paper Admin Dashboard 2.0 (Phase 1).
 * Routed via api/[route].js under slug "admin-analytics" (0 new standalone Vercel functions).
 * Strictly gated by authenticateRequest(..., { checkRevoked: true }) + isAdminIdentity(auth).
 *
 * All metrics are computed strictly from REAL Firestore documents — zero fabricated numbers.
 * Where historical event timestamps are missing, explicit tracking-coverage notices are returned.
 */
import { authenticateRequest, isAdminIdentity, sendJson } from "../_lib/auth.js";
import { isValidFirestoreDocId } from "../_lib/http.js";
import { getIstDateKey } from "../_lib/rewards.js";
import { recordAdminAudit } from "../_lib/telemetry.js";
import {
  computeQuestionBankIntel,
  computeAiMonitoring,
  computeSystemHealth,
  computeGrantImpactReport,
} from "../_lib/admin-intel.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SCAN_USERS = 500;
const MAX_SCAN_SESSIONS = 1000;
const MAX_SCAN_EVENTS = 2500;

function toIstDayKey(ms) {
  return getIstDateKey(Number(ms) || Date.now());
}

/**
 * Parse global date range into IST-aligned [fromMs, toMs] bounds (null fromMs = all time).
 */
export function parseDateRange(body = {}, nowMs = Date.now()) {
  const key = String(body.rangeKey || "30d").toLowerCase();
  const todayStr = getIstDateKey(nowMs);
  // IST is UTC+05:30 (no DST)
  const istStartOfDayMs = (dateStr) => {
    const t = Date.parse(`${dateStr}T00:00:00+05:30`);
    return Number.isFinite(t) ? t : nowMs - DAY_MS;
  };
  const todayStart = istStartOfDayMs(todayStr);

  if (key === "today") {
    return { rangeKey: "today", fromMs: todayStart, toMs: nowMs };
  }
  if (key === "7d") {
    return { rangeKey: "7d", fromMs: todayStart - 6 * DAY_MS, toMs: nowMs };
  }
  if (key === "30d") {
    return { rangeKey: "30d", fromMs: todayStart - 29 * DAY_MS, toMs: nowMs };
  }
  if (key === "90d") {
    return { rangeKey: "90d", fromMs: todayStart - 89 * DAY_MS, toMs: nowMs };
  }
  if (key === "custom") {
    const cf = body.dateFrom ? Date.parse(`${String(body.dateFrom).slice(0, 10)}T00:00:00+05:30`) : NaN;
    const ct = body.dateTo ? Date.parse(`${String(body.dateTo).slice(0, 10)}T23:59:59.999+05:30`) : NaN;
    return {
      rangeKey: "custom",
      fromMs: Number.isFinite(cf) ? cf : todayStart - 29 * DAY_MS,
      toMs: Number.isFinite(ct) ? ct : nowMs,
    };
  }
  return { rangeKey: "all", fromMs: null, toMs: nowMs };
}

function inRange(ts, fromMs, toMs) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return false;
  if (fromMs !== null && n < fromMs) return false;
  if (toMs !== null && n > toMs) return false;
  return true;
}

async function safeCount(queryRef) {
  if (!queryRef) return 0;
  try {
    if (typeof queryRef.count === "function") {
      const snap = await queryRef.count().get();
      return Number(snap.data()?.count) || 0;
    }
    const snap = await queryRef.limit(500).get();
    return snap?.size || snap?.docs?.length || 0;
  } catch {
    return 0;
  }
}

async function loadBoundedData(db) {
  const [usersSnap, sessionsSnap, examSessSnap, eventsSnap, bankCounts] = await Promise.all([
    db.collection("users").limit(MAX_SCAN_USERS).get().catch(() => ({ docs: [] })),
    db.collection("sessions").limit(MAX_SCAN_SESSIONS).get().catch(() => ({ docs: [] })),
    db.collection("examSessions").limit(MAX_SCAN_SESSIONS).get().catch(() => ({ docs: [] })),
    db.collection("activityEvents").limit(MAX_SCAN_EVENTS).get().catch(() => ({ docs: [] })),
    Promise.all([
      safeCount(db.collection("users")),
      safeCount(db.collection("questionBank").where("verified", "==", true)),
      safeCount(db.collection("questionBank").where("verified", "==", false)),
      safeCount(db.collection("questionBank").where("exam", "==", "jee").where("verified", "==", true)),
      safeCount(db.collection("questionBank").where("exam", "==", "neet").where("verified", "==", true)),
      safeCount(db.collection("questionBank").where("exam", "==", "mhtcet").where("verified", "==", true)),
      db.collection("stats").doc("verification").get().catch(() => null),
      db.collection("system").doc("geminiUsage").get().catch(() => null),
      db.collection("stats").doc("preferences").get().catch(() => null),
    ]),
  ]);

  const [
    totalRegisteredExact,
    bankVerified,
    bankUnverified,
    jeeBank,
    neetBank,
    cetBank,
    verifyStatsSnap,
    geminiUsageSnap,
    prefsStatsSnap,
  ] = bankCounts;

  const users = (usersSnap?.docs || []).map((d) => ({ uid: d.id, ...(d.data() || {}) }));
  const sessions = (sessionsSnap?.docs || []).map((d) => ({ id: d.id, ...(d.data() || {}) }));
  const examSessions = (examSessSnap?.docs || []).map((d) => ({ id: d.id, ...(d.data() || {}) }));
  const activityEvents = (eventsSnap?.docs || []).map((d) => ({ id: d.id, ...(d.data() || {}) }));

  return {
    users,
    totalRegistered: Math.max(totalRegisteredExact || 0, users.length),
    sessions,
    examSessions,
    activityEvents,
    questionBank: {
      totalVerified: bankVerified,
      unverified: bankUnverified,
      byExam: { jee: jeeBank, neet: neetBank, mhtcet: cetBank },
      verificationStats: verifyStatsSnap?.exists ? verifyStatsSnap.data() || {} : null,
    },
    geminiUsage: geminiUsageSnap?.exists ? geminiUsageSnap.data() || {} : null,
    prefsStats: prefsStatsSnap?.exists ? prefsStatsSnap.data() || {} : {},
    truncated: {
      users: users.length >= MAX_SCAN_USERS,
      sessions: sessions.length >= MAX_SCAN_SESSIONS,
      examSessions: examSessions.length >= MAX_SCAN_SESSIONS,
      activityEvents: activityEvents.length >= MAX_SCAN_EVENTS,
    },
  };
}

/**
 * Derive each user's best verifiable meaningful-activity timestamps and registration date
 * strictly from real records (activityEvents, examSessions, testHistory). Never invents dates.
 */
function buildActivityIndex(data) {
  const userEvents = new Map(); // uid -> Set(dateKey)
  const userLastActive = new Map(); // uid -> ms
  const userFirstActive = new Map(); // uid -> ms
  const userRegDate = new Map(); // uid -> ms | null
  let usersWithEventHistory = 0;

  const touch = (uid, ts) => {
    const n = Number(ts);
    if (!uid || !Number.isFinite(n) || n <= 0) return;
    if (!userEvents.has(uid)) userEvents.set(uid, new Set());
    userEvents.get(uid).add(toIstDayKey(n));
    if (!userLastActive.has(uid) || n > userLastActive.get(uid)) userLastActive.set(uid, n);
    if (!userFirstActive.has(uid) || n < userFirstActive.get(uid)) userFirstActive.set(uid, n);
  };

  for (const u of data.users) {
    const reg = Number(u.createdAt || u.registeredAt || u.firstTestTimestamp || 0);
    if (reg > 0) userRegDate.set(u.uid, reg);
    // Use real testHistory timestamps as meaningful historical learning activity
    const hist = Array.isArray(u.testHistory) ? u.testHistory : [];
    for (const h of hist) {
      const ts = Number(h?.timestamp) || Date.parse(h?.date || "") || 0;
      if (ts > 0) touch(u.uid, ts);
    }
    if (Number(u.lastGeneratedAt) > 0) {
      touch(u.uid, Number(u.lastGeneratedAt));
    }
  }

  for (const es of data.examSessions) {
    if (es.startAt) touch(es.uid, es.startAt);
    if (es.submittedAt) touch(es.uid, es.submittedAt);
  }

  const eventUids = new Set();
  for (const ev of data.activityEvents) {
    if (ev.uid && ev.timestamp) {
      eventUids.add(ev.uid);
      touch(ev.uid, ev.timestamp);
    }
  }
  usersWithEventHistory = eventUids.size;

  return {
    userEvents,
    userLastActive,
    userFirstActive,
    userRegDate,
    usersWithEventHistory,
    hasActivityEvents: data.activityEvents.length > 0,
  };
}

function getUniqueActiveCount(idx, fromMs, toMs, rawEvents, examSessions, users) {
  const active = new Set();
  for (const ev of rawEvents) {
    if (inRange(ev.timestamp, fromMs, toMs)) active.add(ev.uid);
  }
  for (const es of examSessions) {
    if (inRange(es.startAt, fromMs, toMs) || inRange(es.submittedAt, fromMs, toMs)) {
      active.add(es.uid);
    }
  }
  for (const u of users) {
    const hist = Array.isArray(u.testHistory) ? u.testHistory : [];
    for (const h of hist) {
      const ts = Number(h?.timestamp) || Date.parse(h?.date || "") || 0;
      if (inRange(ts, fromMs, toMs)) {
        active.add(u.uid);
        break;
      }
    }
    if (inRange(u.lastGeneratedAt, fromMs, toMs)) active.add(u.uid);
  }
  return active;
}

export async function computeExecutiveOverview(db, body = {}, nowMs = Date.now()) {
  const range = parseDateRange(body, nowMs);
  const data = await loadBoundedData(db);
  const idx = buildActivityIndex(data);
  const todayStr = getIstDateKey(nowMs);
  const todayStart = Date.parse(`${todayStr}T00:00:00+05:30`);

  const dauSet = getUniqueActiveCount(idx, todayStart, nowMs, data.activityEvents, data.examSessions, data.users);
  const wauSet = getUniqueActiveCount(idx, todayStart - 6 * DAY_MS, nowMs, data.activityEvents, data.examSessions, data.users);
  const mauSet = getUniqueActiveCount(idx, todayStart - 29 * DAY_MS, nowMs, data.activityEvents, data.examSessions, data.users);
  const rangeActiveSet = getUniqueActiveCount(idx, range.fromMs, range.toMs, data.activityEvents, data.examSessions, data.users);

  let newUsersInRange = 0;
  let usersWithRegDate = 0;
  let returningUsers = 0;
  const regByDay = new Map();

  for (const u of data.users) {
    const regTs = idx.userRegDate.get(u.uid) || null;
    if (regTs) {
      usersWithRegDate += 1;
      const dKey = toIstDayKey(regTs);
      regByDay.set(dKey, (regByDay.get(dKey) || 0) + 1);
      if (range.fromMs === null || inRange(regTs, range.fromMs, range.toMs)) {
        newUsersInRange += 1;
      }
    }
    if (rangeActiveSet.has(u.uid)) {
      const daysActive = idx.userEvents.get(u.uid)?.size || 0;
      const isOld = regTs && range.fromMs !== null && regTs < range.fromMs;
      if (daysActive >= 2 || isOld) returningUsers += 1;
    }
  }

  // Assessments in selected range
  const sessionsInRange = data.sessions.filter((s) => range.fromMs === null || inRange(s.createdAt, range.fromMs, range.toMs));
  const examInRange = data.examSessions.filter((e) => range.fromMs === null || inRange(e.startAt, range.fromMs, range.toMs));
  const completedInRange = examInRange.filter((e) => e.status === "submitted" || e.status === "auto_submitted");

  const genByDay = new Map();
  const compByDay = new Map();
  const examDist = { jee: 0, neet: 0, mhtcet: 0 };

  for (const s of sessionsInRange) {
    const dk = toIstDayKey(s.createdAt);
    genByDay.set(dk, (genByDay.get(dk) || 0) + 1);
    const ex = String(s.config?.exam || "jee").toLowerCase();
    if (ex in examDist) examDist[ex] += 1;
  }
  for (const e of completedInRange) {
    const dk = toIstDayKey(e.submittedAt || e.startAt);
    compByDay.set(dk, (compByDay.get(dk) || 0) + 1);
  }

  // Active users by day series
  const activeByDay = new Map();
  for (const [uid, daySet] of idx.userEvents.entries()) {
    for (const dk of daySet) {
      const dayTs = Date.parse(`${dk}T12:00:00+05:30`);
      if (range.fromMs === null || inRange(dayTs, range.fromMs, range.toMs)) {
        if (!activeByDay.has(dk)) activeByDay.set(dk, new Set());
        activeByDay.get(dk).add(uid);
      }
    }
  }

  // Build ordered timeline keys
  const allDayKeys = new Set([
    ...regByDay.keys(),
    ...genByDay.keys(),
    ...compByDay.keys(),
    ...activeByDay.keys(),
  ]);
  const sortedDays = [...allDayKeys]
    .filter((dk) => {
      if (range.fromMs === null) return true;
      const t = Date.parse(`${dk}T12:00:00+05:30`);
      return inRange(t, range.fromMs, range.toMs);
    })
    .sort()
    .slice(-90);

  let cumUsers = 0;
  const regSeries = [];
  const activeSeries = [];
  const genSeries = [];
  const compSeries = [];
  for (const dk of sortedDays) {
    cumUsers += regByDay.get(dk) || 0;
    regSeries.push({ date: dk, newCount: regByDay.get(dk) || 0, cumulative: cumUsers });
    activeSeries.push({ date: dk, count: activeByDay.get(dk)?.size || 0 });
    genSeries.push({ date: dk, count: genByDay.get(dk) || 0 });
    compSeries.push({ date: dk, count: compByDay.get(dk) || 0 });
  }

  // Fall back to user.stats totals if examSessions is sparse for historical tests
  const legacyCompletedCount = data.users.reduce((sum, u) => {
    const s = u.stats || {};
    return sum + (Number(s.jee?.testsCompleted) || 0) + (Number(s.neet?.testsCompleted) || 0) + (Number(s.mhtcet?.testsCompleted) || 0);
  }, 0);

  const testsGenerated = sessionsInRange.length;
  const testsAttempted = examInRange.length;
  const testsCompleted = completedInRange.length;
  const completionRate = testsAttempted > 0 ? Math.round((testsCompleted / testsAttempted) * 100) : null;
  const avgTestsPerActive =
    rangeActiveSet.size > 0 ? Number((testsCompleted / rangeActiveSet.size).toFixed(2)) : 0;

  const vStats = data.questionBank.verificationStats || {};
  const vChecked = Number(vStats.totalChecked) || 0;
  const vAccepted = Number(vStats.accepted) || 0;
  const vRejected = Number(vStats.rejected) || 0;

  const gUsage = data.geminiUsage || {};
  const aiRequestsToday = gUsage.date === todayStr ? Number(gUsage.count) || 0 : 0;

  const limitations = [];
  if (usersWithRegDate < data.users.length) {
    limitations.push(`${data.users.length - usersWithRegDate} legacy user account(s) lack an explicit registration timestamp.`);
  }
  if (!idx.hasActivityEvents) {
    limitations.push("New activityEvents tracking just started; historical active users reflect examSessions, lastGeneratedAt, and testHistory timestamps only.");
  }
  if (data.truncated.users || data.truncated.sessions || data.truncated.examSessions) {
    limitations.push("Query hit bounded safety cap (500 users / 1,000 sessions). Enable scheduled server rollups for larger scale.");
  }
  limitations.push("Estimated AI expenditure is unavailable until provider billing API data is connected (Phase 2).");

  return {
    ok: true,
    range,
    lastUpdated: nowMs,
    userMetrics: {
      totalRegistered: data.totalRegistered,
      loadedUsers: data.users.length,
      dau: dauSet.size,
      wau: wauSet.size,
      mau: mauSet.size,
      activeInRange: rangeActiveSet.size,
      newUsersInRange,
      returningUsers,
      usersWithRegDate,
    },
    assessmentMetrics: {
      testsGenerated,
      testsAttempted,
      testsCompleted,
      legacyCompletedAllTime: legacyCompletedCount,
      avgTestsPerActiveStudent: avgTestsPerActive,
      completionRate,
    },
    questionBank: {
      total: data.questionBank.totalVerified + data.questionBank.unverified,
      verified: data.questionBank.totalVerified,
      pending: data.questionBank.unverified,
      rejected: vRejected,
      verifiedChecked: vChecked,
      verifiedAccepted: vAccepted,
      acceptanceRate: vChecked > 0 ? Math.round((vAccepted / vChecked) * 100) : null,
      byExam: data.questionBank.byExam,
    },
    platformMetrics: {
      aiRequestsToday,
      apiFailureRate: null,
      estimatedCostUsd: null,
      telemetryStatus: "pending_phase_2",
    },
    charts: {
      labels: sortedDays,
      regSeries,
      activeSeries,
      genSeries,
      compSeries,
      examDistribution: examDist,
      newVsReturning: {
        newUsers: Math.max(0, rangeActiveSet.size - returningUsers),
        returningUsers,
      },
    },
    goalCounts: {
      totalOnboarded: Number(data.prefsStats.totalOnboarded) || 0,
      byGoal: data.prefsStats.byGoal || {},
      byClass: data.prefsStats.byClass || {},
    },
    sessionsCount: data.sessions.length,
    trackingCoverage: {
      hasActivityEvents: idx.hasActivityEvents,
      usersWithEventHistory: idx.usersWithEventHistory,
      usersLoaded: data.users.length,
    },
    dataLimitations: limitations,
  };
}

export async function listStudentsDirectory(db, body = {}, nowMs = Date.now()) {
  const data = await loadBoundedData(db);
  const idx = buildActivityIndex(data);
  const search = String(body.search || "").trim().toLowerCase();
  const goalFilter = String(body.goal || "all").toLowerCase();
  const statusFilter = String(body.activityStatus || "all").toLowerCase();
  const sortKey = String(body.sort || "recent_activity").toLowerCase();
  const range = body.dateFrom || body.dateTo ? parseDateRange({ rangeKey: "custom", dateFrom: body.dateFrom, dateTo: body.dateTo }, nowMs) : null;
  const page = Math.max(1, Number(body.page) || 1);
  const pageSize = Math.max(5, Math.min(50, Number(body.pageSize) || 20));

  const d7 = nowMs - 7 * DAY_MS;
  const d30 = nowMs - 30 * DAY_MS;

  const rows = data.users.map((u) => {
    const s = u.stats || {};
    const jee = Number(s.jee?.testsCompleted) || 0;
    const neet = Number(s.neet?.testsCompleted) || 0;
    const cet = Number(s.mhtcet?.testsCompleted) || 0;
    const totalCompleted = jee + neet + cet;
    const totalAttemptedQs = (Number(s.jee?.totalQuestionsAttempted) || 0) + (Number(s.neet?.totalQuestionsAttempted) || 0) + (Number(s.mhtcet?.totalQuestionsAttempted) || 0);
    const totalCorrectQs = (Number(s.jee?.totalCorrect) || 0) + (Number(s.neet?.totalCorrect) || 0) + (Number(s.mhtcet?.totalCorrect) || 0);
    const avgAccuracy = totalAttemptedQs > 0 ? Math.round((totalCorrectQs / totalAttemptedQs) * 100) : null;
    const lastActiveAt = idx.userLastActive.get(u.uid) || null;
    const registeredAt = idx.userRegDate.get(u.uid) || null;

    let activityStatus = "unknown";
    if (lastActiveAt) {
      if (lastActiveAt >= d7) activityStatus = "active7d";
      else if (lastActiveAt >= d30) activityStatus = "active30d";
      else activityStatus = "inactive30d";
    }

    const dominantGoal = jee >= neet && jee >= cet && jee > 0 ? "jee" : neet >= cet && neet > 0 ? "neet" : cet > 0 ? "mhtcet" : "none";
    const label = u.email ? String(u.email) : `Student ${u.uid.slice(0, 6)}`;
    return {
      uid: u.uid,
      email: u.email || "",
      label,
      registeredAt,
      lastActiveAt,
      activityStatus,
      goal: dominantGoal,
      testCountWindow: Number(u.testCount) || 0,
      firstTestTimestamp: Number(u.firstTestTimestamp) || null,
      totalCompleted,
      avgAccuracy,
      byExam: { jee, neet, mhtcet: cet },
    };
  });

  const filtered = rows.filter((r) => {
    if (search && !`${r.email} ${r.uid} ${r.label}`.toLowerCase().includes(search)) return false;
    if (goalFilter !== "all" && r.goal !== goalFilter) return false;
    if (statusFilter === "active7d" && r.activityStatus !== "active7d") return false;
    if (statusFilter === "active30d" && !(r.activityStatus === "active7d" || r.activityStatus === "active30d")) return false;
    if (statusFilter === "inactive7d" && !(r.lastActiveAt && r.lastActiveAt < d7)) return false;
    if (statusFilter === "inactive30d" && !(r.lastActiveAt && r.lastActiveAt < d30)) return false;
    if (statusFilter === "unknown" && r.activityStatus !== "unknown") return false;
    if (range && r.registeredAt && !inRange(r.registeredAt, range.fromMs, range.toMs)) return false;
    if (range && !r.registeredAt) return false;
    return true;
  });

  filtered.sort((a, b) => {
    if (sortKey === "registration") return (b.registeredAt || 0) - (a.registeredAt || 0);
    if (sortKey === "tests_desc") return b.totalCompleted - a.totalCompleted;
    if (sortKey === "name") return a.label.localeCompare(b.label);
    return (b.lastActiveAt || 0) - (a.lastActiveAt || 0);
  });

  const start = (page - 1) * pageSize;
  return {
    ok: true,
    totalCount: filtered.length,
    totalRegistered: data.totalRegistered,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(filtered.length / pageSize)),
    items: filtered.slice(start, start + pageSize),
    lastUpdated: nowMs,
    trackingCoverage: {
      withLastActive: rows.filter((r) => Boolean(r.lastActiveAt)).length,
      withRegDate: rows.filter((r) => Boolean(r.registeredAt)).length,
      total: rows.length,
    },
  };
}

export async function computeEngagementAnalytics(db, body = {}, nowMs = Date.now()) {
  const range = parseDateRange(body, nowMs);
  const data = await loadBoundedData(db);
  const idx = buildActivityIndex(data);
  const todayStr = getIstDateKey(nowMs);
  const todayStart = Date.parse(`${todayStr}T00:00:00+05:30`);

  const dau = getUniqueActiveCount(idx, todayStart, nowMs, data.activityEvents, data.examSessions, data.users).size;
  const wau = getUniqueActiveCount(idx, todayStart - 6 * DAY_MS, nowMs, data.activityEvents, data.examSessions, data.users).size;
  const mau = getUniqueActiveCount(idx, todayStart - 29 * DAY_MS, nowMs, data.activityEvents, data.examSessions, data.users).size;
  const activeRange = getUniqueActiveCount(idx, range.fromMs, range.toMs, data.activityEvents, data.examSessions, data.users);

  // Trend series
  const activeByDay = new Map();
  let totalMeaningfulInRange = 0;
  const activityPerUser = new Map();

  const recordAct = (uid, ts) => {
    if (!uid || !Number.isFinite(Number(ts)) || Number(ts) <= 0) return;
    if (range.fromMs !== null && !inRange(ts, range.fromMs, range.toMs)) return;
    const dk = toIstDayKey(ts);
    if (!activeByDay.has(dk)) activeByDay.set(dk, new Set());
    activeByDay.get(dk).add(uid);
    totalMeaningfulInRange += 1;
    activityPerUser.set(uid, (activityPerUser.get(uid) || 0) + 1);
  };

  for (const ev of data.activityEvents) recordAct(ev.uid, ev.timestamp);
  if (!idx.hasActivityEvents) {
    for (const es of data.examSessions) recordAct(es.uid, es.submittedAt || es.startAt);
  }

  const trendLabels = [...activeByDay.keys()].sort().slice(-60);
  const trendSeries = trendLabels.map((dk) => ({ date: dk, count: activeByDay.get(dk).size }));

  // Retention Cohorts (grouped by first observed meaningful activity week)
  const cohortMap = new Map(); // weekKey -> { size, d1, d7, d30, eligibleD1, eligibleD7, eligibleD30 }
  const getDayStart = (ms) => Date.parse(`${toIstDayKey(ms)}T00:00:00+05:30`);

  for (const [uid, firstMs] of idx.userFirstActive.entries()) {
    const firstDayStart = getDayStart(firstMs);
    const weekStart = new Date(firstDayStart);
    weekStart.setUTCDate(weekStart.getUTCDate() - ((weekStart.getUTCDay() + 6) % 7));
    const ck = weekStart.toISOString().slice(0, 10);
    if (!cohortMap.has(ck)) {
      cohortMap.set(ck, { cohort: ck, size: 0, d1: 0, d7: 0, d30: 0, eligibleD1: 0, eligibleD7: 0, eligibleD30: 0 });
    }
    const c = cohortMap.get(ck);
    c.size += 1;
    const daySet = idx.userEvents.get(uid) || new Set();
    const returnedOnOrAfter = (minDays) => {
      for (const dk of daySet) {
        const diffDays = Math.round((getDayStart(Date.parse(`${dk}T12:00:00+05:30`)) - firstDayStart) / DAY_MS);
        if (diffDays >= minDays) return true;
      }
      return false;
    };

    const ageDays = Math.floor((nowMs - firstDayStart) / DAY_MS);
    if (ageDays >= 1) { c.eligibleD1 += 1; if (returnedOnOrAfter(1)) c.d1 += 1; }
    if (ageDays >= 7) { c.eligibleD7 += 1; if (returnedOnOrAfter(7)) c.d7 += 1; }
    if (ageDays >= 30) { c.eligibleD30 += 1; if (returnedOnOrAfter(30)) c.d30 += 1; }
  }

  const cohorts = [...cohortMap.values()]
    .sort((a, b) => b.cohort.localeCompare(a.cohort))
    .slice(0, 12)
    .map((c) => ({
      ...c,
      d1Pct: c.eligibleD1 > 0 ? Math.round((c.d1 / c.eligibleD1) * 100) : null,
      d7Pct: c.eligibleD7 > 0 ? Math.round((c.d7 / c.eligibleD7) * 100) : null,
      d30Pct: c.eligibleD30 > 0 ? Math.round((c.d30 / c.eligibleD30) * 100) : null,
    }));

  // Global D1/D7/D30 weighted rollups
  const sum = (f) => cohorts.reduce((a, b) => a + (Number(b[f]) || 0), 0);
  const el1 = sum("eligibleD1"), el7 = sum("eligibleD7"), el30 = sum("eligibleD30");

  // Inactivity buckets (explicitly separate "unknown / missing history" from inactive!)
  const d7 = nowMs - 7 * DAY_MS;
  const d30 = nowMs - 30 * DAY_MS;
  let inactive7d = 0;
  let inactive30d = 0;
  let missingHistory = 0;
  for (const u of data.users) {
    const last = idx.userLastActive.get(u.uid);
    if (!last) { missingHistory += 1; continue; }
    if (last < d30) inactive30d += 1;
    else if (last < d7) inactive7d += 1;
  }

  // Engagement distribution buckets
  const engBuckets = { one: 0, twoToFour: 0, fivePlus: 0 };
  for (const cnt of activityPerUser.values()) {
    if (cnt >= 5) engBuckets.fivePlus += 1;
    else if (cnt >= 2) engBuckets.twoToFour += 1;
    else engBuckets.one += 1;
  }

  const repeatParticipants = [...activityPerUser.values()].filter((c) => c >= 2).length;

  return {
    ok: true,
    range,
    lastUpdated: nowMs,
    activeUsers: { dau, wau, mau, inRange: activeRange.size },
    trendSeries,
    retention: {
      d1Pct: el1 > 0 ? Math.round((sum("d1") / el1) * 100) : null,
      d7Pct: el7 > 0 ? Math.round((sum("d7") / el7) * 100) : null,
      d30Pct: el30 > 0 ? Math.round((sum("d30") / el30) * 100) : null,
      eligibleD1: el1,
      eligibleD7: el7,
      eligibleD30: el30,
      cohorts,
    },
    engagement: {
      avgActivitiesPerActive: activeRange.size > 0 ? Number((totalMeaningfulInRange / activeRange.size).toFixed(2)) : 0,
      repeatParticipants,
      repeatRate: activeRange.size > 0 ? Math.round((repeatParticipants / activeRange.size) * 100) : null,
      distribution: engBuckets,
    },
    inactivity: {
      inactive7d,
      inactive30d,
      missingHistory,
      totalLoadedUsers: data.users.length,
    },
    trackingCoverage: {
      hasActivityEvents: idx.hasActivityEvents,
      usersWithEventHistory: idx.usersWithEventHistory,
      note: idx.hasActivityEvents
        ? "Calculated from server-recorded activityEvents plus examSessions / testHistory timestamps."
        : "activityEvents just initialized; showing verifiable historical examSessions / testHistory timestamps only.",
    },
  };
}

export async function computeAssessmentAnalytics(db, body = {}, nowMs = Date.now()) {
  const range = parseDateRange(body, nowMs);
  const data = await loadBoundedData(db);

  const sessions = data.sessions.filter((s) => range.fromMs === null || inRange(s.createdAt, range.fromMs, range.toMs));
  const examSess = data.examSessions.filter((e) => range.fromMs === null || inRange(e.startAt, range.fromMs, range.toMs));

  const submitted = examSess.filter((e) => e.status === "submitted" || e.status === "auto_submitted");
  const abandoned = examSess.filter((e) => e.status === "active" && Number(e.deadline) > 0 && nowMs > Number(e.deadline) + 20_000);

  const byExam = { jee: 0, neet: 0, mhtcet: 0 };
  const bySubject = {};
  const byChapter = {};
  const scoreBuckets = new Array(10).fill(0); // 0-10%, ..., 90-100%
  const genByDay = new Map();
  const compByDay = new Map();

  let accSum = 0, accCount = 0;
  let scorePctSum = 0, scorePctCount = 0;
  let timeSum = 0, timeCount = 0;

  for (const s of sessions) {
    const dk = toIstDayKey(s.createdAt);
    genByDay.set(dk, (genByDay.get(dk) || 0) + 1);
    const ex = String(s.config?.exam || "jee").toLowerCase();
    if (ex in byExam) byExam[ex] += 1;
  }

  for (const e of submitted) {
    const dk = toIstDayKey(e.submittedAt || e.startAt);
    compByDay.set(dk, (compByDay.get(dk) || 0) + 1);
    const sr = e.resultPayload?.scoreResult || {};
    if (sr.accuracy != null && Number.isFinite(Number(sr.accuracy))) {
      accSum += Number(sr.accuracy);
      accCount += 1;
    }
    const maxM = Number(sr.maxMarks) || 0;
    if (maxM > 0 && sr.score != null) {
      const pct = Math.max(0, Math.min(100, (Number(sr.score) / maxM) * 100));
      scorePctSum += pct;
      scorePctCount += 1;
      scoreBuckets[Math.min(9, Math.floor(pct / 10))] += 1;
    }
    const tSec = Number(e.resultPayload?.timeSpentSeconds) || 0;
    if (tSec > 0) {
      timeSum += tSec;
      timeCount += 1;
    }
    const bd = sr.subjectBreakdown || {};
    for (const [subj, v] of Object.entries(bd)) {
      if (!bySubject[subj]) bySubject[subj] = { attempts: 0, correct: 0, attempted: 0 };
      bySubject[subj].attempts += 1;
      bySubject[subj].correct += Number(v?.correct) || 0;
      bySubject[subj].attempted += Number(v?.attempted) || 0;
    }
    const sols = Array.isArray(e.resultPayload?.solutions) ? e.resultPayload.solutions : [];
    for (const q of sols) {
      if (!q?.topic) continue;
      const ck = `${q.subject || "General"} — ${q.topic}`;
      if (!byChapter[ck]) byChapter[ck] = { count: 0, correct: 0, attempted: 0 };
      byChapter[ck].count += 1;
      if (q.result !== "skipped") {
        byChapter[ck].attempted += 1;
        if (q.result === "correct") byChapter[ck].correct += 1;
      }
    }
  }

  const labels = [...new Set([...genByDay.keys(), ...compByDay.keys()])].sort().slice(-60);
  const topChapters = Object.entries(byChapter)
    .map(([name, v]) => ({
      name,
      count: v.count,
      accuracy: v.attempted > 0 ? Math.round((v.correct / v.attempted) * 100) : null,
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);

  return {
    ok: true,
    range,
    lastUpdated: nowMs,
    lifecycle: {
      generated: sessions.length,
      started: examSess.length,
      submitted: submitted.length,
      completed: submitted.length,
      abandoned: abandoned.length,
      completionRate: examSess.length > 0 ? Math.round((submitted.length / examSess.length) * 100) : null,
    },
    averages: {
      scorePct: scorePctCount > 0 ? Math.round(scorePctSum / scorePctCount) : null,
      accuracy: accCount > 0 ? Math.round(accSum / accCount) : null,
      timeSpentSec: timeCount > 0 ? Math.round(timeSum / timeCount) : null,
    },
    byExam,
    bySubject: Object.entries(bySubject).map(([subject, v]) => ({
      subject,
      attempts: v.attempts,
      accuracy: v.attempted > 0 ? Math.round((v.correct / v.attempted) * 100) : null,
    })),
    topChapters,
    scoreBuckets,
    trends: {
      labels,
      generated: labels.map((dk) => genByDay.get(dk) || 0),
      completed: labels.map((dk) => compByDay.get(dk) || 0),
    },
  };
}

export async function listAuditLogs(db, { limitCount = 50 } = {}) {
  const safeLimit = Math.max(1, Math.min(100, Number(limitCount) || 50));
  const snap = await db.collection("adminAuditLogs").orderBy("timestamp", "desc").limit(safeLimit).get().catch(() => null);
  const items = (snap?.docs || []).map((d) => ({ id: d.id, ...(d.data() || {}) }));
  return { ok: true, items, lastUpdated: Date.now() };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST", checkRevoked: true });
  if (!auth.ok) return;

  const { db, email, body, corsHeaders } = auth;
  if (!isAdminIdentity(auth)) {
    return sendJson(res, 403, { error: "Admin access required." }, corsHeaders);
  }

  const action = String(body?.action || "overview").trim().toLowerCase();
  try {
    if (action === "overview") {
      const out = await computeExecutiveOverview(db, body || {});
      return sendJson(res, 200, out, corsHeaders);
    }
    if (action === "students") {
      const out = await listStudentsDirectory(db, body || {});
      return sendJson(res, 200, out, corsHeaders);
    }
    if (action === "student-dossier") {
      const targetUid = String(body?.targetUid || "").trim();
      if (!isValidFirestoreDocId(targetUid)) {
        return sendJson(res, 400, { error: "Valid targetUid is required." }, corsHeaders);
      }
      const uSnap = await db.collection("users").doc(targetUid).get();
      if (!uSnap.exists) return sendJson(res, 404, { error: "Student not found." }, corsHeaders);
      recordAdminAudit(db, { adminEmail: email, action: "view_dossier", category: "students", targetId: targetUid, summary: "Opened student dossier" });
      return sendJson(res, 200, { ok: true, user: { uid: targetUid, ...(uSnap.data() || {}) } }, corsHeaders);
    }
    if (action === "engagement") {
      const out = await computeEngagementAnalytics(db, body || {});
      return sendJson(res, 200, out, corsHeaders);
    }
    if (action === "assessments") {
      const out = await computeAssessmentAnalytics(db, body || {});
      return sendJson(res, 200, out, corsHeaders);
    }
    if (action === "audit-logs") {
      const out = await listAuditLogs(db, { limitCount: body?.limit || 50 });
      return sendJson(res, 200, out, corsHeaders);
    }
    if (action === "question-bank-intel") {
      const out = await computeQuestionBankIntel(db, body || {});
      return sendJson(res, 200, out, corsHeaders);
    }
    if (action === "ai-monitoring") {
      const range = parseDateRange(body || {});
      const out = await computeAiMonitoring(db, { range });
      return sendJson(res, 200, out, corsHeaders);
    }
    if (action === "system-health") {
      const out = await computeSystemHealth(db);
      return sendJson(res, 200, out, corsHeaders);
    }
    if (action === "grant-report") {
      const range = parseDateRange(body || {});
      const out = await computeGrantImpactReport(db, { range });
      recordAdminAudit(db, {
        adminEmail: email || "",
        action: "view_grant_report",
        category: "reports",
        targetId: range.rangeKey,
        summary: `Generated anonymized grant report (${range.rangeKey})`,
      }).catch(() => {});
      return sendJson(res, 200, out, corsHeaders);
    }
    return sendJson(res, 400, { error: `Unknown admin-analytics action: ${action}` }, corsHeaders);
  } catch (err) {
    console.error("admin-analytics error:", err?.message || "unknown");
    return sendJson(res, 500, { error: "Failed to load analytics data." }, corsHeaders);
  }
}

/**
 * Phase 2 Server-Side Intelligence Computations for Paper Admin Dashboard 2.0.
 * Pure DB-injected module (zero firebase-admin imports, 100% Node-testable).
 * Strictly READ-ONLY on questionBank — never modifies or deletes questions.
 * Zero API keys, prompts, tokens, or raw stack traces ever returned.
 */
import crypto from "node:crypto";
import { getIstDateKey } from "./rewards.js";

const MAX_SCAN_BANK = 600;
const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

async function safeCount(queryRef) {
  if (!queryRef) return 0;
  try {
    if (typeof queryRef.count === "function") {
      const snap = await queryRef.count().get();
      return Number(snap.data()?.count) || 0;
    }
    const snap = await queryRef.limit(1000).get();
    return snap?.size || snap?.docs?.length || 0;
  } catch {
    return 0;
  }
}

function normalizeStemForDup(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 220);
}

function resolveDocBankKey(q = {}) {
  const bk = String(q.bankKey || "").trim().toLowerCase();
  if (bk === "jee_main" || bk === "jee_advanced" || bk === "neet" || bk === "mhtcet") return bk;
  const ex = String(q.exam || "unknown").trim().toLowerCase();
  if (ex === "neet") return "neet";
  if (ex === "mhtcet") return "mhtcet";
  if (ex === "jee") {
    const p = String(q.paper || "").trim().toLowerCase();
    if (p === "advanced") return "jee_advanced";
    if (p === "main") return "jee_main";
    return "jee_legacy";
  }
  return ex || "unknown";
}

/**
 * Compute Question Bank Intelligence metrics strictly from real questionBank docs.
 * Read-only: detects duplicates and schema/metadata issues without altering any doc.
 */
export async function computeQuestionBankIntel(db, body = {}, nowMs = Date.now()) {
  const examFilter = String(body.exam || "all").toLowerCase();
  const subjFilter = String(body.subject || "all").trim().toLowerCase();
  const statusFilter = String(body.status || "all").toLowerCase();
  const chapterSearch = String(body.chapter || "").trim().toLowerCase();

  const bankCol = db.collection("questionBank");

  const [
    totalVerified,
    totalUnverified,
    jeeVerified,
    jeeMainVerified,
    jeeAdvVerified,
    neetVerified,
    cetVerified,
    verifyStatsSnap,
    sampleSnap,
  ] = await Promise.all([
    safeCount(bankCol.where("verified", "==", true)),
    safeCount(bankCol.where("verified", "==", false)),
    safeCount(bankCol.where("exam", "==", "jee").where("verified", "==", true)),
    safeCount(bankCol.where("bankKey", "==", "jee_main").where("verified", "==", true)),
    safeCount(bankCol.where("bankKey", "==", "jee_advanced").where("verified", "==", true)),
    safeCount(bankCol.where("exam", "==", "neet").where("verified", "==", true)),
    safeCount(bankCol.where("exam", "==", "mhtcet").where("verified", "==", true)),
    db.collection("stats").doc("verification").get().catch(() => null),
    bankCol.limit(MAX_SCAN_BANK).get().catch(() => ({ docs: [] })),
  ]);

  const docs = (sampleSnap?.docs || []).map((d) => ({ id: d.id, ...(d.data() || {}) }));

  const bySubject = {};
  const byChapter = new Map();
  const byExamInventory = {
    jee: { verified: jeeVerified, pending: 0 },
    jee_main: { verified: jeeMainVerified, pending: 0 },
    jee_advanced: { verified: jeeAdvVerified, pending: 0 },
    jee_legacy: { verified: Math.max(0, jeeVerified - jeeMainVerified - jeeAdvVerified), pending: 0 },
    neet: { verified: neetVerified, pending: 0 },
    mhtcet: { verified: cetVerified, pending: 0 },
  };
  const stemHashes = new Map();
  const issueCounts = {
    missingTopic: 0,
    missingSubject: 0,
    missingDifficulty: 0,
    missingCorrectAnswer: 0,
    missingExplanation: 0,
    invalidMcqOptions: 0,
    emptyQuestion: 0,
  };
  const verifyTrendMap = new Map();

  const inspectedRows = [];

  for (const q of docs) {
    const exam = String(q.exam || "unknown").toLowerCase();
    const bankKey = resolveDocBankKey(q);
    const subject = String(q.subject || "").trim() || "Unspecified";
    const topic = String(q.topic || "").trim() || "Unspecified";
    const verified = q.verified === true;
    const issues = [];

    if (!q.question || String(q.question).trim().length < 5) {
      issueCounts.emptyQuestion += 1;
      issues.push("empty_question");
    }
    if (!q.topic || String(q.topic).trim().length < 2) {
      issueCounts.missingTopic += 1;
      issues.push("missing_topic");
    }
    if (!q.subject || String(q.subject).trim().length < 2) {
      issueCounts.missingSubject += 1;
      issues.push("missing_subject");
    }
    if (!q.difficulty || String(q.difficulty).trim().length < 2) {
      issueCounts.missingDifficulty += 1;
      issues.push("missing_difficulty");
    }
    if (q.correctAnswer === undefined || q.correctAnswer === null || String(q.correctAnswer).trim() === "") {
      issueCounts.missingCorrectAnswer += 1;
      issues.push("missing_answer");
    }
    if (!q.explanation || String(q.explanation).trim().length < 3) {
      issueCounts.missingExplanation += 1;
      issues.push("missing_explanation");
    }
    const qType = String(q.type || "MCQ_SINGLE").toUpperCase();
    if (qType.includes("MCQ") && (!Array.isArray(q.options) || q.options.length < 4)) {
      issueCounts.invalidMcqOptions += 1;
      issues.push("invalid_options");
    }

    if (exam in byExamInventory && !verified) {
      byExamInventory[exam].pending += 1;
    }
    if (bankKey !== exam && bankKey in byExamInventory && !verified) {
      byExamInventory[bankKey].pending += 1;
    }

    // Track subject counts within sample
    if (!bySubject[subject]) bySubject[subject] = { subject, verified: 0, pending: 0, issues: 0 };
    if (verified) bySubject[subject].verified += 1;
    else bySubject[subject].pending += 1;
    if (issues.length > 0) bySubject[subject].issues += 1;

    // Chapter coverage (scoped separately for jee_main vs jee_advanced vs jee_legacy)
    const chKey = `${bankKey}|${subject}|${topic}`;
    if (!byChapter.has(chKey)) {
      byChapter.set(chKey, { exam, bankKey, subject, topic, verified: 0, pending: 0, issues: 0 });
    }
    const ch = byChapter.get(chKey);
    if (verified) ch.verified += 1;
    else ch.pending += 1;
    if (issues.length > 0) ch.issues += 1;

    // Duplicate detection by normalized prompt stem SHA-1
    const normStem = normalizeStemForDup(q.question);
    if (normStem.length >= 16) {
      const h = crypto.createHash("sha1").update(normStem).digest("hex").slice(0, 16);
      if (!stemHashes.has(h)) stemHashes.set(h, []);
      stemHashes.get(h).push({ id: q.id, exam, bankKey, subject, topic, snippet: String(q.question || "").slice(0, 110) });
    }

    // Growth trend if timestamps exist
    const ts = Number(q.verifiedAt || q.createdAt || 0);
    if (ts > 0) {
      const dk = getIstDateKey(ts);
      verifyTrendMap.set(dk, (verifyTrendMap.get(dk) || 0) + 1);
    }

    inspectedRows.push({
      id: q.id,
      exam,
      bankKey,
      subject,
      topic,
      difficulty: String(q.difficulty || "—"),
      type: qType,
      verified,
      issues,
      snippet: String(q.question || "").replace(/\s+/g, " ").trim().slice(0, 120),
    });
  }

  // Summarize duplicate groups
  const duplicateGroups = [];
  let duplicateDocCount = 0;
  for (const [hash, list] of stemHashes.entries()) {
    if (list.length > 1) {
      duplicateDocCount += list.length - 1;
      duplicateGroups.push({
        hash,
        count: list.length,
        exam: list[0].exam,
        topic: list[0].topic,
        snippet: list[0].snippet,
        ids: list.slice(0, 5).map((x) => x.id),
      });
    }
  }
  duplicateGroups.sort((a, b) => b.count - a.count);

  // Filter chapter coverage
  const matchesExamFilter = (row) => {
    if (examFilter === "all") return true;
    if (examFilter === "jee") return row.exam === "jee";
    return row.bankKey === examFilter;
  };
  const chapters = [...byChapter.values()]
    .filter((c) => {
      if (!matchesExamFilter(c)) return false;
      if (subjFilter !== "all" && c.subject.toLowerCase() !== subjFilter) return false;
      if (chapterSearch && !c.topic.toLowerCase().includes(chapterSearch)) return false;
      return true;
    })
    .sort((a, b) => b.verified + b.pending - (a.verified + a.pending))
    .slice(0, 40);

  // Filter preview rows
  const filteredRows = inspectedRows
    .filter((r) => {
      if (!matchesExamFilter(r)) return false;
      if (subjFilter !== "all" && r.subject.toLowerCase() !== subjFilter) return false;
      if (chapterSearch && !r.topic.toLowerCase().includes(chapterSearch)) return false;
      if (statusFilter === "verified" && !r.verified) return false;
      if (statusFilter === "pending" && r.verified) return false;
      if (statusFilter === "issues" && r.issues.length === 0) return false;
      return true;
    })
    .slice(0, 40);

  const vStats = verifyStatsSnap?.exists ? verifyStatsSnap.data() || {} : {};
  const vChecked = Number(vStats.totalChecked) || 0;
  const vAccepted = Number(vStats.accepted) || 0;
  const vRejected = Number(vStats.rejected) || 0;

  const trendLabels = [...verifyTrendMap.keys()].sort().slice(-30);
  const growthTrend = trendLabels.map((dk) => ({ date: dk, count: verifyTrendMap.get(dk) }));

  const totalInventory = totalVerified + totalUnverified;
  const subjectsList = Object.values(bySubject).sort((a, b) => b.verified + b.pending - (a.verified + a.pending));
  const totalIssuesInSample = inspectedRows.filter((r) => r.issues.length > 0).length;

  return {
    ok: true,
    lastUpdated: nowMs,
    inventory: {
      total: totalInventory,
      verified: totalVerified,
      pending: totalUnverified,
      rejected: vRejected,
      verifiedChecked: vChecked,
      verifiedAccepted: vAccepted,
      acceptanceRate: vChecked > 0 ? Math.round((vAccepted / vChecked) * 100) : null,
      byExam: byExamInventory,
    },
    sampleSize: docs.length,
    isSampled: docs.length >= MAX_SCAN_BANK || docs.length < totalInventory,
    sampleNote:
      docs.length < totalInventory
        ? `Quality, duplicate, and chapter scans cover a bounded sample of ${docs.length} out of ${totalInventory} questionBank docs (read-only).`
        : `Scanned all ${docs.length} questionBank doc(s) (read-only).`,
    bySubject: subjectsList,
    chapters,
    availableSubjects: subjectsList.map((s) => s.subject),
    duplicates: {
      duplicateGroups: duplicateGroups.length,
      extraDuplicateDocs: duplicateDocCount,
      samples: duplicateGroups.slice(0, 10),
    },
    schemaAudit: {
      docsWithIssues: totalIssuesInSample,
      counts: issueCounts,
    },
    growthTrend,
    previewRows: filteredRows,
    previewTotalMatched: filteredRows.length,
  };
}

/**
 * Compute AI & Infrastructure Monitoring strictly from real aiDailyStats & system/geminiUsage.
 * Never exposes API keys or fabricates expenditure/token consumption.
 */
export async function computeAiMonitoring(db, { range = { rangeKey: "30d", fromMs: null, toMs: Date.now() } } = {}, nowMs = Date.now()) {
  const todayStr = getIstDateKey(nowMs);
  const fromKey = range.fromMs ? getIstDateKey(range.fromMs) : null;
  const toKey = getIstDateKey(range.toMs || nowMs);

  const [statsSnap, geminiUsageSnap] = await Promise.all([
    db.collection("aiDailyStats").limit(90).get().catch(() => ({ docs: [] })),
    db.collection("system").doc("geminiUsage").get().catch(() => null),
  ]);

  const dailyDocs = (statsSnap?.docs || [])
    .map((d) => ({ id: d.id, ...(d.data() || {}) }))
    .filter((d) => {
      const dk = String(d.dateKey || d.id || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dk)) return false;
      if (fromKey && dk < fromKey) return false;
      if (toKey && dk > toKey) return false;
      return true;
    })
    .sort((a, b) => String(a.dateKey || a.id).localeCompare(String(b.dateKey || b.id)));

  let totalRequests = 0;
  let totalSuccess = 0;
  let totalFailed = 0;
  let totalRateLimited = 0;
  const byProvider = {};
  const byModel = {};
  const trend = [];

  for (const day of dailyDocs) {
    const dk = String(day.dateKey || day.id);
    const reqs = Number(day.totalRequests) || 0;
    const succ = Number(day.totalSuccess) || 0;
    const fail = Number(day.totalFailed) || 0;
    const rl = Number(day.totalRateLimited) || 0;
    totalRequests += reqs;
    totalSuccess += succ;
    totalFailed += fail;
    totalRateLimited += rl;
    trend.push({ date: dk, requests: reqs, failed: fail, rateLimited: rl });

    const models = day.models && typeof day.models === "object" ? day.models : {};
    for (const [mk, m] of Object.entries(models)) {
      if (!m || typeof m !== "object") continue;
      const prov = String(m.provider || "unknown").toLowerCase();
      const modelName = String(m.model || mk);
      if (!byProvider[prov]) {
        byProvider[prov] = { provider: prov, requests: 0, success: 0, failed: 0, rateLimited: 0, totalLatencyMs: 0, promptTokens: 0, completionTokens: 0, tokensReported: 0 };
      }
      if (!byModel[mk]) {
        byModel[mk] = { key: mk, provider: prov, model: modelName, requests: 0, success: 0, failed: 0, rateLimited: 0, totalLatencyMs: 0, promptTokens: 0, completionTokens: 0, tokensReported: 0 };
      }
      for (const bucket of [byProvider[prov], byModel[mk]]) {
        bucket.requests += Number(m.requests) || 0;
        bucket.success += Number(m.success) || 0;
        bucket.failed += Number(m.failed) || 0;
        bucket.rateLimited += Number(m.rateLimited) || 0;
        bucket.totalLatencyMs += Number(m.totalLatencyMs) || 0;
        bucket.promptTokens += Number(m.promptTokens) || 0;
        bucket.completionTokens += Number(m.completionTokens) || 0;
        bucket.tokensReported += Number(m.tokensReported) || 0;
      }
    }
  }

  const finalize = (row) => ({
    ...row,
    failureRate: row.requests > 0 ? Number(((row.failed / row.requests) * 100).toFixed(1)) : null,
    avgLatencyMs: row.requests > 0 ? Math.round(row.totalLatencyMs / row.requests) : null,
    totalTokens: row.tokensReported > 0 ? row.promptTokens + row.completionTokens : null,
  });

  const gUsage = geminiUsageSnap?.exists ? geminiUsageSnap.data() || {} : {};
  const sharedBudgetToday = gUsage.date === todayStr ? Number(gUsage.count) || 0 : 0;

  return {
    ok: true,
    range,
    lastUpdated: nowMs,
    providersConfigured: {
      groq: Boolean(globalThis.process?.env?.GROQ_API_KEY),
      gemini: Boolean(globalThis.process?.env?.GEMINI_API_KEY),
    },
    sharedBudgetToday,
    totals: {
      requests: totalRequests,
      success: totalSuccess,
      failed: totalFailed,
      rateLimited: totalRateLimited,
      failureRate: totalRequests > 0 ? Number(((totalFailed / totalRequests) * 100).toFixed(1)) : null,
      estimatedCostUsd: null,
      costStatus: "Unavailable — verified provider billing API is not connected.",
    },
    byProvider: Object.values(byProvider).map(finalize).sort((a, b) => b.requests - a.requests),
    byModel: Object.values(byModel).map(finalize).sort((a, b) => b.requests - a.requests),
    trend,
    hasTelemetry: dailyDocs.length > 0,
    note:
      dailyDocs.length > 0
        ? "Metrics reflect real server-recorded shared AI calls (aiDailyStats). BYOK keys, prompts, and responses are never logged."
        : "aiDailyStats telemetry was just enabled. Real request counts, latency, and provider-returned token totals will populate automatically after live shared AI calls run.",
  };
}

/**
 * Compute System Health & sanitized incidents with an ACTUAL live Firestore connectivity ping.
 */
export async function computeSystemHealth(db, nowMs = Date.now()) {
  let dbPing = { ok: false, latencyMs: null, checkedAt: nowMs, detail: "Not checked" };
  const pingStart = Date.now();
  try {
    await db.collection("system").doc("geminiUsage").get();
    dbPing = { ok: true, latencyMs: Date.now() - pingStart, checkedAt: nowMs, detail: "Firestore read succeeded" };
  } catch (err) {
    dbPing = {
      ok: false,
      latencyMs: Date.now() - pingStart,
      checkedAt: nowMs,
      detail: String(err?.code || err?.name || "Firestore ping failed").slice(0, 64),
    };
  }

  const [eventsSnap, expiredSessionsCount, totalSessionsCount] = await Promise.all([
    db.collection("systemEvents").orderBy("timestamp", "desc").limit(100).get().catch(() => ({ docs: [] })),
    safeCount(db.collection("sessions").where("createdAt", "<", nowMs - SESSION_TTL_MS)),
    safeCount(db.collection("sessions")),
  ]);

  const incidents = (eventsSnap?.docs || []).map((d) => {
    const data = d.data() || {};
    return {
      id: d.id,
      category: String(data.category || "api"),
      severity: String(data.severity || "warn"),
      route: String(data.route || ""),
      message: String(data.message || "").slice(0, 240),
      status: String(data.status || "open"),
      timestamp: Number(data.timestamp) || 0,
    };
  });

  const bySeverity = { critical: 0, error: 0, warn: 0, info: 0 };
  const byCategory = {};
  const since24h = nowMs - DAY_MS;
  let last24hCount = 0;

  for (const ev of incidents) {
    if (ev.severity in bySeverity) bySeverity[ev.severity] += 1;
    byCategory[ev.category] = (byCategory[ev.category] || 0) + 1;
    if (ev.timestamp >= since24h) last24hCount += 1;
  }

  return {
    ok: true,
    lastUpdated: nowMs,
    firebaseConnectivity: dbPing,
    sessions: {
      total: totalSessionsCount,
      expiredOlderThan24h: expiredSessionsCount,
    },
    incidentsSummary: {
      totalLoaded: incidents.length,
      last24h: last24hCount,
      bySeverity,
      byCategory,
    },
    incidents: incidents.slice(0, 50),
    limitations: [
      "Hosting/Vercel uptime and CDN edge error rates are unavailable without an external log drain.",
      "Only sanitized operational events recorded via systemEvents are shown (zero tokens, keys, or stack traces).",
    ],
  };
}

/**
 * Compute privacy-safe, evidence-backed Grant & Impact Report (Phase 3).
 * Strictly aggregate: NEVER returns student names, emails, UIDs, or individual dossiers.
 * Separates observed metrics, public-opted-in feedback themes, pilot observations, and limitations.
 */
export async function computeGrantImpactReport(
  db,
  { range = { rangeKey: "30d", fromMs: null, toMs: Date.now() } } = {},
  nowMs = Date.now()
) {
  const fromMs = range.fromMs ?? null;
  const toMs = range.toMs ?? nowMs;
  const inWin = (ts) => {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return false;
    if (fromMs !== null && n < fromMs) return false;
    if (toMs !== null && n > toMs) return false;
    return true;
  };

  const [usersSnap, sessionsSnap, examSessSnap, eventsSnap, feedbackSnap, totalUsersExact] =
    await Promise.all([
      db.collection("users").limit(500).get().catch(() => ({ docs: [] })),
      db.collection("sessions").limit(1000).get().catch(() => ({ docs: [] })),
      db.collection("examSessions").limit(1000).get().catch(() => ({ docs: [] })),
      db.collection("activityEvents").limit(2500).get().catch(() => ({ docs: [] })),
      db.collection("feedback").limit(200).get().catch(() => ({ docs: [] })),
      safeCount(db.collection("users")),
    ]);

  const users = (usersSnap?.docs || []).map((d) => ({ uid: d.id, ...(d.data() || {}) }));
  const sessions = (sessionsSnap?.docs || []).map((d) => d.data() || {});
  const examSessions = (examSessSnap?.docs || []).map((d) => d.data() || {});
  const activityEvents = (eventsSnap?.docs || []).map((d) => d.data() || {});
  const feedbackDocs = (feedbackSnap?.docs || []).map((d) => d.data() || {});

  const totalRegistered = Math.max(totalUsersExact, users.length);
  let newRegistrations = 0;
  let usersWithRegDate = 0;
  const userRegMap = new Map();
  for (const u of users) {
    const reg = Number(u.createdAt || u.registeredAt || u.firstTestTimestamp || 0);
    if (reg > 0) {
      usersWithRegDate += 1;
      userRegMap.set(u.uid, reg);
      if (fromMs === null || inWin(reg)) newRegistrations += 1;
    }
  }

  // Active & returning students (meaningful actions only)
  const activeSet = new Set();
  const activeDaysByUser = new Map();
  const touch = (uid, ts) => {
    if (!uid || !inWin(ts)) return;
    activeSet.add(uid);
    const dk = getIstDateKey(Number(ts));
    if (!activeDaysByUser.has(uid)) activeDaysByUser.set(uid, new Set());
    activeDaysByUser.get(uid).add(dk);
  };
  for (const ev of activityEvents) touch(ev.uid, ev.timestamp);
  for (const es of examSessions) {
    touch(es.uid, es.startAt);
    touch(es.uid, es.submittedAt);
  }
  for (const u of users) {
    const hist = Array.isArray(u.testHistory) ? u.testHistory : [];
    for (const h of hist) touch(u.uid, Number(h?.timestamp) || Date.parse(h?.date || "") || 0);
  }
  let returningUsers = 0;
  for (const uid of activeSet) {
    const reg = userRegMap.get(uid);
    if ((activeDaysByUser.get(uid)?.size || 0) >= 2 || (reg && fromMs !== null && reg < fromMs)) {
      returningUsers += 1;
    }
  }

  // Educational activity in range
  const sessionsInRange = sessions.filter((s) => fromMs === null || inWin(s.createdAt));
  const examsInRange = examSessions.filter((e) => fromMs === null || inWin(e.startAt));
  const completedInRange = examsInRange.filter((e) => e.status === "submitted" || e.status === "auto_submitted");

  const bySubject = {};
  const byExam = { jee: 0, neet: 0, mhtcet: 0 };
  const attemptsByUser = new Map();

  for (const s of sessionsInRange) {
    const ex = String(s.config?.exam || "jee").toLowerCase();
    if (ex in byExam) byExam[ex] += 1;
  }

  for (const es of completedInRange) {
    const sr = es.resultPayload?.scoreResult || {};
    const bd = sr.subjectBreakdown || {};
    for (const [subj, v] of Object.entries(bd)) {
      if (!bySubject[subj]) bySubject[subj] = { attempts: 0, attemptedQs: 0, correctQs: 0 };
      bySubject[subj].attempts += 1;
      bySubject[subj].attemptedQs += Number(v?.attempted) || 0;
      bySubject[subj].correctQs += Number(v?.correct) || 0;
    }
    if (es.uid && sr.accuracy != null && Number.isFinite(Number(sr.accuracy))) {
      if (!attemptsByUser.has(es.uid)) attemptsByUser.set(es.uid, []);
      attemptsByUser.get(es.uid).push({
        ts: Number(es.submittedAt || es.startAt) || 0,
        accuracy: Number(sr.accuracy),
      });
    }
  }

  // Observational baseline vs. follow-up summary (only repeat participants with >=2 completed tests)
  let repeatPilotCount = 0;
  let baselineAccSum = 0;
  let followupAccSum = 0;
  for (const list of attemptsByUser.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.ts - b.ts);
    repeatPilotCount += 1;
    baselineAccSum += list[0].accuracy;
    followupAccSum += list[list.length - 1].accuracy;
  }

  // Student feedback (aggregate + strictly allowPublic === true anonymized excerpts)
  const fbInRange = feedbackDocs.filter((f) => fromMs === null || inWin(f.createdAt));
  let ratingSum = 0;
  let ratingCount = 0;
  const ratingDist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const categoryCounts = {};
  const publicExcerpts = [];
  for (const f of fbInRange) {
    const r = Number(f.rating);
    if (Number.isInteger(r) && r >= 1 && r <= 5) {
      ratingSum += r;
      ratingCount += 1;
      ratingDist[r] += 1;
    }
    const cat = String(f.category || "other");
    categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
    if (f.allowPublic === true && String(f.message || "").trim().length >= 10 && publicExcerpts.length < 6) {
      publicExcerpts.push({
        rating: Number.isInteger(r) ? r : null,
        category: cat,
        exam: String(f.exam || "general"),
        excerpt: String(f.message || "").replace(/\s+/g, " ").trim().slice(0, 220),
      });
    }
  }

  const limitations = [
    "No personally identifiable student data (names, emails, UIDs, or individual dossiers) is included in this report or its exports.",
    "Observed repeat-attempt accuracy differences are non-causal (no randomized control group or standardized pre/post exam design).",
  ];
  if (usersWithRegDate < users.length) {
    limitations.push(`${users.length - usersWithRegDate} legacy account(s) lack explicit registration timestamps.`);
  }
  if (activityEvents.length === 0) {
    limitations.push("Dedicated activityEvents tracking was recently enabled; earlier active counts use examSessions and testHistory timestamps.");
  }
  if (repeatPilotCount < 3) {
    limitations.push("Repeat-participant baseline vs. follow-up summary has fewer than 3 eligible students in this period and should not be used to claim learning gains.");
  }

  return {
    ok: true,
    generatedAt: nowMs,
    range,
    privacy: {
      aggregatedOnly: true,
      piiExcluded: true,
      publicExcerptsConsentOnly: true,
    },
    productTraction: {
      totalRegistered,
      newRegistrations,
      activeUsers: activeSet.size,
      returningUsers,
      testsGenerated: sessionsInRange.length,
      testsAttempted: examsInRange.length,
      testsCompleted: completedInRange.length,
      completionRate: examsInRange.length > 0 ? Math.round((completedInRange.length / examsInRange.length) * 100) : null,
    },
    educationalActivity: {
      byExam,
      bySubject: Object.entries(bySubject).map(([subject, v]) => ({
        subject,
        examEntries: v.attempts,
        attemptedQs: v.attemptedQs,
        accuracy: v.attemptedQs > 0 ? Math.round((v.correctQs / v.attemptedQs) * 100) : null,
      })),
    },
    pilotEvaluation: {
      repeatParticipantCount: repeatPilotCount,
      baselineAvgAccuracy: repeatPilotCount >= 3 ? Number((baselineAccSum / repeatPilotCount).toFixed(1)) : null,
      followupAvgAccuracy: repeatPilotCount >= 3 ? Number((followupAccSum / repeatPilotCount).toFixed(1)) : null,
      status: repeatPilotCount >= 3 ? "observational_only" : "insufficient_sample",
      note:
        repeatPilotCount >= 3
          ? "Observational comparison of first vs. latest completed test within the selected period (not a causal claim)."
          : "Requires at least 3 students with 2+ completed tests in the selected period to show aggregate comparison.",
    },
    studentFeedback: {
      responseCount: fbInRange.length,
      avgRating: ratingCount > 0 ? Number((ratingSum / ratingCount).toFixed(2)) : null,
      ratingDistribution: ratingDist,
      byCategory: Object.entries(categoryCounts).map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count),
      publicExcerpts,
    },
    metricDefinitions: [
      ["Active User", "Unique authenticated student performing >=1 meaningful learning action (test generated, started, submitted, or completed) during the period."],
      ["Returning User", "Active student active on >=2 distinct IST dates or registered prior to the selected period start."],
      ["Completion Rate", "Submitted/auto-submitted exam sessions divided by started exam sessions in the selected period."],
      ["Public Feedback Excerpts", "Anonymized quotes included strictly where the student explicitly opted into public sharing (allowPublic == true)."],
    ],
    limitations,
  };
}

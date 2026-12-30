/**
 * Paper Admin Dashboard 2.0 — Phase 1 Analytics Controller.
 * Loaded externally via <script type="module" src="./js/admin/admin-phase1.js"></script>
 * so admin.html's inline script (and its vercel.json SHA-256 CSP hash) remain untouched.
 *
 * Strictly zero fabricated data: unavailable metrics and missing historical fields
 * are surfaced explicitly. All analytics are computed server-side by /api/admin-analytics.
 */
import {
  createAdminShell,
  esc,
  formatDateTime,
  formatShortDate,
  formatCompactDuration,
  getChartThemeColors,
  renderSkeletonCards,
  renderEmptyState,
  renderErrorState,
  heatClass,
} from "./admin-shell.js";

import {
  renderQuestionBankIntel,
  renderAiMonitoring,
  renderSystemHealth,
} from "./admin-phase2.js";
import { renderGrantReport } from "./admin-phase3.js";
import { mountBankManager } from "./admin-bank-ui.js";

const LEGACY_TAB_MODULES = new Set(["feedback", "testimonials", "integrity"]);
const PHASE23_INFO = {};

function kpiCard(label, value, sub = "", tone = "") {
  return `
    <div class="adm2-kpi-card">
      <span class="adm2-kpi-label">${esc(label)}</span>
      <span class="adm2-kpi-value ${tone ? `is-${esc(tone)}` : ""}">${esc(value)}</span>
      ${sub ? `<span class="adm2-kpi-sub">${esc(sub)}</span>` : ""}
    </div>`;
}

function fmtNum(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  return Number(val).toLocaleString("en-IN");
}

function fmtPct(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  return `${Math.round(Number(val))}%`;
}

function safeInitialsUrl(name) {
  const letter = String(name || "S").trim().charAt(0).toUpperCase() || "S";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#0B1D33"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#F7F4EC" font-family="sans-serif" font-size="28" font-weight="700">${esc(letter)}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/**
 * Pure helper exported for unit-testing chart dataset mapping if needed.
 */
export function buildStudentQueryPayload(filters = {}) {
  return {
    action: "students",
    search: String(filters.search || "").trim(),
    goal: filters.goal || "all",
    activityStatus: filters.activityStatus || "all",
    sort: filters.sort || "recent_activity",
    dateFrom: filters.dateFrom || "",
    dateTo: filters.dateTo || "",
    page: Math.max(1, Number(filters.page) || 1),
    pageSize: Math.max(5, Math.min(50, Number(filters.pageSize) || 20)),
  };
}

if (typeof document !== "undefined") {
  initPhase1Dashboard();
}

async function initPhase1Dashboard() {
  // Dynamically load browser-only modules so Node tests can import pure exports safely
  const [{ onAuth }, { apiPost }, { QUOTA_LIMIT, QUOTA_WINDOW_MS }] = await Promise.all([
    import("../firebase-init.js"),
    import("../api.js"),
    import("../config.js"),
  ]);

  const tabOverviewPanel = document.getElementById("tabOverviewPanel");
  const tabFeedbackPanel = document.getElementById("tabFeedbackPanel");
  const tabTestimonialsPanel = document.getElementById("tabTestimonialsPanel");
  const tabIntegrityPanel = document.getElementById("tabIntegrityPanel");
  if (!tabOverviewPanel) return;

  // Tag legacy user table wrapper so CSS hides only the duplicate table on Overview
  const userTableBody = document.getElementById("userTableBody");
  const legacyTableSection = userTableBody?.closest("section");
  if (legacyTableSection) legacyTableSection.id = "adm2LegacyTableWrap";

  // Dedicated Phase 1 containers inside <main>
  const overviewMount = document.createElement("section");
  overviewMount.id = "adm2OverviewMount";
  overviewMount.className = "mb-8";
  tabOverviewPanel.insertBefore(overviewMount, tabOverviewPanel.firstChild);

  const mainEl = document.querySelector("main");
  const createViewPanel = (id) => {
    const sec = document.createElement("section");
    sec.id = id;
    sec.className = "hidden space-y-4";
    mainEl.appendChild(sec);
    return sec;
  };

  const viewPanels = {
    students: createViewPanel("adm2ViewStudents"),
    engagement: createViewPanel("adm2ViewEngagement"),
    assessments: createViewPanel("adm2ViewAssessments"),
    audit: createViewPanel("adm2ViewAudit"),
    "question-bank": createViewPanel("adm2ViewQuestionBank"),
    "ai-infra": createViewPanel("adm2ViewAiInfra"),
    "system-health": createViewPanel("adm2ViewSystemHealth"),
    grants: createViewPanel("adm2ViewGrants"),
  };

  const charts = new Map();
  let lastDataByModule = {};
  let isAuthedAdmin = false;
  let searchDebounceTimer = null;
  let loadSeq = 0;
  let qbFilters = { exam: "all", subject: "all", status: "all", chapter: "" };
  let bankMgr = null;
  let qbIntelHost = null;
  let qbMgrHost = null;
  let studentFilters = {
    search: "",
    goal: "all",
    activityStatus: "all",
    sort: "recent_activity",
    dateFrom: "",
    dateTo: "",
    page: 1,
    pageSize: 20,
  };

  const destroyChart = (key) => {
    const inst = charts.get(key);
    if (inst && typeof inst.destroy === "function") {
      inst.destroy();
    }
    charts.delete(key);
  };

  const destroyModuleCharts = (prefix) => {
    for (const key of [...charts.keys()]) {
      if (key.startsWith(prefix)) destroyChart(key);
    }
  };

  const makeChart = (key, canvasId, config) => {
    if (!window.Chart) return null;
    const canvas = document.getElementById(canvasId);
    if (!canvas) return null;
    destroyChart(key);
    const inst = new window.Chart(canvas, config);
    charts.set(key, inst);
    return inst;
  };

  const baseChartOptions = (c, { beginAtZero = true, showLegend = false } = {}) => ({
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    plugins: {
      legend: {
        display: showLegend,
        labels: { color: c.text, font: { family: "IBM Plex Mono", size: 10 }, boxWidth: 10 },
      },
      tooltip: {
        backgroundColor: c.isDark ? "#0B1420" : "#0B1D33",
        titleColor: "#F7F4EC",
        bodyColor: "#F7F4EC",
        titleFont: { family: "IBM Plex Mono", size: 11 },
        bodyFont: { family: "IBM Plex Mono", size: 11 },
        cornerRadius: 0,
      },
    },
    scales: {
      x: {
        ticks: { color: c.text, font: { family: "IBM Plex Mono", size: 9.5 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 8 },
        grid: { display: false },
      },
      y: {
        beginAtZero,
        ticks: { color: c.text, font: { family: "IBM Plex Mono", size: 9.5 }, precision: 0 },
        grid: { color: c.grid },
      },
    },
  });

  const shell = createAdminShell({
    onNavigate: (mod) => showModule(mod),
    onRangeChange: () => {
      if (!isAuthedAdmin) return;
      const cur = shell.getActiveModule();
      if (["overview", "engagement", "assessments", "ai-infra", "grants"].includes(cur)) {
        loadModule(cur);
      }
    },
    onRefresh: () => {
      if (!isAuthedAdmin) return;
      const cur = shell.getActiveModule();
      if (cur === "feedback") document.getElementById("refreshFeedbackBtn")?.click();
      else if (cur === "testimonials") document.getElementById("refreshTestimonialsBtn")?.click();
      else if (cur === "integrity") document.getElementById("refreshIntegrityBtn")?.click();
      else loadModule(cur);
    },
  });

  // Sync sidebar alert badges from existing admin.html badges when they update
  const syncBadges = () => {
    if (!shell) return;
    const fbBadge = document.getElementById("adminFeedbackUnreadBadge");
    const intBadge = document.getElementById("adminIntegrityBadge");
    const fbCount = fbBadge && !fbBadge.classList.contains("hidden") ? Number(fbBadge.textContent) || 0 : 0;
    const intCount = intBadge && !intBadge.classList.contains("hidden") ? Number(intBadge.textContent) || 0 : 0;
    shell.setBadge("feedback", fbCount);
    shell.setBadge("integrity", intCount);
  };

  const badgeObserver = new MutationObserver(syncBadges);
  ["adminFeedbackUnreadBadge", "adminIntegrityBadge"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) badgeObserver.observe(el, { attributes: true, childList: true, characterData: true, subtree: true });
  });

  // Re-render charts cleanly when light/dark mode toggles
  document.getElementById("themeToggleBtn")?.addEventListener("click", () => {
    setTimeout(() => {
      if (!isAuthedAdmin) return;
      const cur = shell?.getActiveModule();
      if (cur === "overview" && lastDataByModule.overview) renderOverview(lastDataByModule.overview);
      if (cur === "engagement" && lastDataByModule.engagement) renderEngagement(lastDataByModule.engagement);
      if (cur === "assessments" && lastDataByModule.assessments) renderAssessments(lastDataByModule.assessments);
      if (cur === "question-bank" && lastDataByModule["question-bank"] && qbIntelHost) {
        renderQuestionBankIntel(qbIntelHost, lastDataByModule["question-bank"], {
          filters: qbFilters,
          onFilterChange: (next) => { qbFilters = next; loadModule("question-bank"); },
          onOpenAdd: () => bankMgr?.openAdd(),
          onOpenImport: () => bankMgr?.openImport(),
          makeChart,
          destroyPrefix: destroyModuleCharts,
        });
      }
      if (cur === "ai-infra" && lastDataByModule["ai-infra"]) {
        renderAiMonitoring(viewPanels["ai-infra"], lastDataByModule["ai-infra"], {
          makeChart,
          destroyPrefix: destroyModuleCharts,
        });
      }
    }, 30);
  });

  // Also refresh Phase 1 overview when existing Refresh Data button is clicked
  document.getElementById("refreshAdminBtn")?.addEventListener("click", () => {
    if (isAuthedAdmin && shell?.getActiveModule() === "overview") loadModule("overview");
  });

  function showModule(mod) {
    // Toggle legacy panels
    const isLegacy = LEGACY_TAB_MODULES.has(mod);
    if (tabOverviewPanel) tabOverviewPanel.classList.toggle("hidden", mod !== "overview");
    if (tabFeedbackPanel) tabFeedbackPanel.classList.toggle("hidden", mod !== "feedback");
    if (tabTestimonialsPanel) tabTestimonialsPanel.classList.toggle("hidden", mod !== "testimonials");
    if (tabIntegrityPanel) tabIntegrityPanel.classList.toggle("hidden", mod !== "integrity");

    // Delegate click to legacy tab button so existing lazy-load logic runs cleanly
    if (isLegacy) {
      const legacyBtn = document.querySelector(`.admin-tab-btn[data-admin-tab="${mod}"]`);
      if (legacyBtn) legacyBtn.click();
    }

    Object.entries(viewPanels).forEach(([key, panel]) => {
      panel.classList.toggle("hidden", key !== mod);
    });

    if (mod in PHASE23_INFO) {
      renderPendingModule(mod);
      return;
    }

    if (isAuthedAdmin && !isLegacy) {
      loadModule(mod);
    }
  }

  function renderPendingModule(mod) {
    const info = PHASE23_INFO[mod];
    const panel = viewPanels[mod];
    if (!info || !panel) return;
    const ov = lastDataByModule.overview;
    let extraNote = "";
    if (mod === "ai-infra" && ov?.platformMetrics) {
      extraNote = `<div class="adm2-callout"><strong>Available Today:</strong> Daily shared AI counter (system/geminiUsage): <strong>${fmtNum(
        ov.platformMetrics.aiRequestsToday
      )}</strong> request(s) today. Per-model failure rate, token counts, and verified spend remain unavailable until Phase 2 telemetry populates.</div>`;
    } else if (mod === "question-bank" && ov?.questionBank) {
      const qb = ov.questionBank;
      extraNote = `<div class="adm2-kpi-grid">${kpiCard("Total Questions", fmtNum(qb.total))}${kpiCard(
        "Verified",
        fmtNum(qb.verified),
        `JEE ${qb.byExam?.jee || 0} · NEET ${qb.byExam?.neet || 0} · CET ${qb.byExam?.mhtcet || 0}`,
        "emerald"
      )}${kpiCard("Pending / Unverified", fmtNum(qb.pending), "", "amber")}${kpiCard(
        "Rejected (Stats)",
        fmtNum(qb.rejected),
        qb.acceptanceRate != null ? `Accept rate: ${qb.acceptanceRate}%` : "No verification stats yet",
        "red"
      )}</div>`;
    }
    panel.innerHTML = `
      <div class="adm2-view-head">
        <div>
          <p class="adm2-kicker">${esc(info.kicker)}</p>
          <h1 class="adm2-title">${esc(info.title)}</h1>
          <p class="adm2-subtitle">${esc(info.subtitle)}</p>
        </div>
        <button type="button" class="adm2-btn adm2-btn-secondary" data-adm2-goto="overview">Back to Overview</button>
      </div>
      ${extraNote}
      <div class="adm2-callout is-warn">
        This module is intentionally kept as a structured placeholder in Phase 1 so zero fabricated charts or placeholder numbers are ever displayed. It unlocks with real server-side data in the next phase.
      </div>
      <div class="adm2-roadmap-list">
        ${info.items
          .map(
            ([h, p]) => `<div class="adm2-roadmap-item"><h4>${esc(h)}</h4><p>${esc(p)}</p></div>`
          )
          .join("")}
      </div>
    `;
    panel.querySelector("[data-adm2-goto]")?.addEventListener("click", (e) => {
      const target = e.currentTarget.dataset.adm2Goto;
      shell?.setActiveModule(target);
      showModule(target);
    });
  }

  async function loadModule(mod) {
    const seq = ++loadSeq;
    const isStale = () => seq !== loadSeq || shell?.getActiveModule() !== mod;
    const range = shell?.getRangeState() || { rangeKey: "30d", dateFrom: "", dateTo: "" };
    if (mod === "overview") {
      overviewMount.innerHTML = renderSkeletonCards(8);
      try {
        const res = await apiPost("/api/admin-analytics", { action: "overview", ...range });
        if (isStale()) return;
        lastDataByModule.overview = res;
        shell?.setLastUpdated(res.lastUpdated);
        renderOverview(res);
      } catch (err) {
        if (isStale()) return;
        overviewMount.innerHTML = renderErrorState(err?.message || "Failed to load executive overview.");
        overviewMount.querySelector("[data-adm2-retry]")?.addEventListener("click", () => loadModule("overview"));
      }
      return;
    }

    if (mod === "students") {
      await loadStudents();
      return;
    }

    if (mod === "engagement") {
      const panel = viewPanels.engagement;
      panel.innerHTML = renderSkeletonCards(6);
      try {
        const res = await apiPost("/api/admin-analytics", { action: "engagement", ...range });
        if (isStale()) return;
        lastDataByModule.engagement = res;
        shell?.setLastUpdated(res.lastUpdated);
        renderEngagement(res);
      } catch (err) {
        if (isStale()) return;
        panel.innerHTML = renderErrorState(err?.message || "Failed to load engagement analytics.");
        panel.querySelector("[data-adm2-retry]")?.addEventListener("click", () => loadModule("engagement"));
      }
      return;
    }

    if (mod === "assessments") {
      const panel = viewPanels.assessments;
      panel.innerHTML = renderSkeletonCards(6);
      try {
        const res = await apiPost("/api/admin-analytics", { action: "assessments", ...range });
        if (isStale()) return;
        lastDataByModule.assessments = res;
        shell?.setLastUpdated(res.lastUpdated);
        renderAssessments(res);
      } catch (err) {
        if (isStale()) return;
        panel.innerHTML = renderErrorState(err?.message || "Failed to load assessment analytics.");
        panel.querySelector("[data-adm2-retry]")?.addEventListener("click", () => loadModule("assessments"));
      }
      return;
    }

    if (mod === "audit") {
      const panel = viewPanels.audit;
      panel.innerHTML = renderSkeletonCards(3);
      try {
        const res = await apiPost("/api/admin-analytics", { action: "audit-logs", limit: 50 });
        if (isStale()) return;
        lastDataByModule.audit = res;
        shell?.setLastUpdated(res.lastUpdated);
        renderAuditLogs(res);
      } catch (err) {
        if (isStale()) return;
        panel.innerHTML = renderErrorState(err?.message || "Failed to load audit logs.");
        panel.querySelector("[data-adm2-retry]")?.addEventListener("click", () => loadModule("audit"));
      }
      return;
    }

    if (mod === "question-bank") {
      const panel = viewPanels["question-bank"];
      if (!qbIntelHost) {
        panel.innerHTML = "";
        qbIntelHost = document.createElement("div");
        qbMgrHost = document.createElement("div");
        panel.appendChild(qbIntelHost);
        panel.appendChild(qbMgrHost);
        bankMgr = mountBankManager(qbMgrHost, {
          apiPost,
          onChanged: () => {
            apiPost("/api/admin-analytics", { action: "question-bank-intel", ...qbFilters })
              .then((fresh) => {
                if (shell?.getActiveModule() !== "question-bank") return;
                lastDataByModule["question-bank"] = fresh;
                shell?.setLastUpdated(fresh.lastUpdated);
                renderQuestionBankIntel(qbIntelHost, fresh, {
                  filters: qbFilters,
                  onFilterChange: (next) => { qbFilters = next; loadModule("question-bank"); },
                  onOpenAdd: () => bankMgr?.openAdd(),
                  onOpenImport: () => bankMgr?.openImport(),
                  makeChart,
                  destroyPrefix: destroyModuleCharts,
                });
              })
              .catch(() => {});
          },
        });
      }
      qbIntelHost.innerHTML = renderSkeletonCards(6);
      try {
        const res = await apiPost("/api/admin-analytics", { action: "question-bank-intel", ...qbFilters });
        if (isStale()) return;
        lastDataByModule["question-bank"] = res;
        shell?.setLastUpdated(res.lastUpdated);
        renderQuestionBankIntel(qbIntelHost, res, {
          filters: qbFilters,
          onFilterChange: (next) => { qbFilters = next; loadModule("question-bank"); },
          onOpenAdd: () => bankMgr?.openAdd(),
          onOpenImport: () => bankMgr?.openImport(),
          makeChart,
          destroyPrefix: destroyModuleCharts,
        });
      } catch (err) {
        if (isStale()) return;
        qbIntelHost.innerHTML = renderErrorState(err?.message || "Failed to load question bank intelligence.");
        qbIntelHost.querySelector("[data-adm2-retry]")?.addEventListener("click", () => loadModule("question-bank"));
      }
      return;
    }

    if (mod === "ai-infra") {
      const panel = viewPanels["ai-infra"];
      panel.innerHTML = renderSkeletonCards(6);
      try {
        const res = await apiPost("/api/admin-analytics", { action: "ai-monitoring", ...range });
        if (isStale()) return;
        lastDataByModule["ai-infra"] = res;
        shell?.setLastUpdated(res.lastUpdated);
        renderAiMonitoring(panel, res, { makeChart, destroyPrefix: destroyModuleCharts });
      } catch (err) {
        if (isStale()) return;
        panel.innerHTML = renderErrorState(err?.message || "Failed to load AI monitoring telemetry.");
        panel.querySelector("[data-adm2-retry]")?.addEventListener("click", () => loadModule("ai-infra"));
      }
      return;
    }

    if (mod === "system-health") {
      const panel = viewPanels["system-health"];
      panel.innerHTML = renderSkeletonCards(5);
      try {
        const res = await apiPost("/api/admin-analytics", { action: "system-health" });
        if (isStale()) return;
        lastDataByModule["system-health"] = res;
        shell?.setLastUpdated(res.lastUpdated);
        renderSystemHealth(panel, res);
      } catch (err) {
        if (isStale()) return;
        panel.innerHTML = renderErrorState(err?.message || "Failed to load system health.");
        panel.querySelector("[data-adm2-retry]")?.addEventListener("click", () => loadModule("system-health"));
      }
      return;
    }

    if (mod === "grants") {
      const panel = viewPanels.grants;
      panel.innerHTML = renderSkeletonCards(6);
      try {
        const res = await apiPost("/api/admin-analytics", { action: "grant-report", ...range });
        if (isStale()) return;
        lastDataByModule.grants = res;
        shell?.setLastUpdated(res.generatedAt);
        renderGrantReport(panel, res);
      } catch (err) {
        if (isStale()) return;
        panel.innerHTML = renderErrorState(err?.message || "Failed to load grant report.");
        panel.querySelector("[data-adm2-retry]")?.addEventListener("click", () => loadModule("grants"));
      }
    }
  }

  function renderOverview(data) {
    const u = data.userMetrics || {};
    const a = data.assessmentMetrics || {};
    const q = data.questionBank || {};
    const p = data.platformMetrics || {};
    const lims = Array.isArray(data.dataLimitations) ? data.dataLimitations : [];

    overviewMount.innerHTML = `
      <div class="adm2-view-head">
        <div>
          <p class="adm2-kicker">PAPER ADMIN 2.0 · SERVER-SIDE ANALYTICS (${esc(String(data.range?.rangeKey || "30d").toUpperCase())})</p>
          <h1 class="adm2-title">Executive Overview</h1>
          <p class="adm2-subtitle">Live KPIs computed on the server from real Firestore documents — zero mock data.</p>
        </div>
        <div class="flex flex-wrap gap-2">
          <button type="button" class="adm2-btn adm2-btn-secondary" data-adm2-quick="students">Open Student Directory</button>
          <button type="button" class="adm2-btn" data-adm2-quick="engagement">Retention &amp; Cohorts</button>
        </div>
      </div>

      <div class="adm2-section-label">A. User Metrics</div>
      <div class="adm2-kpi-grid">
        ${kpiCard("Registered Users", fmtNum(u.totalRegistered), `${fmtNum(u.loadedUsers)} scanned`)}
        ${kpiCard("DAU (Today IST)", fmtNum(u.dau), "Meaningful activity", "blue")}
        ${kpiCard("WAU (7 Days)", fmtNum(u.wau), "Unique students", "blue")}
        ${kpiCard("MAU (30 Days)", fmtNum(u.mau), "Unique students", "blue")}
        ${kpiCard("New in Period", fmtNum(u.newUsersInRange), `${fmtNum(u.usersWithRegDate)} w/ reg date`, "emerald")}
        ${kpiCard("Returning Users", fmtNum(u.returningUsers), "Active across >=2 days or prior reg")}
      </div>

      <div class="adm2-section-label">B. Assessment Metrics (Selected Period)</div>
      <div class="adm2-kpi-grid">
        ${kpiCard("Tests Generated", fmtNum(a.testsGenerated), "session docs in range")}
        ${kpiCard("Tests Attempted", fmtNum(a.testsAttempted), "examSessions started")}
        ${kpiCard("Tests Completed", fmtNum(a.testsCompleted), `All-time legacy: ${fmtNum(a.legacyCompletedAllTime)}`, "emerald")}
        ${kpiCard("Avg Tests / Active", fmtNum(a.avgTestsPerActiveStudent), "Completed per active user")}
        ${kpiCard("Completion Rate", fmtPct(a.completionRate), "Completed / attempted", a.completionRate >= 60 ? "emerald" : "amber")}
      </div>

      <div class="adm2-section-label">C. Question Bank Metrics</div>
      <div class="adm2-kpi-grid">
        ${kpiCard("Total Questions", fmtNum(q.total), "Verified + pending")}
        ${kpiCard("Verified Bank", fmtNum(q.verified), `JEE ${q.byExam?.jee || 0} · NEET ${q.byExam?.neet || 0} · CET ${q.byExam?.mhtcet || 0}`, "emerald")}
        ${kpiCard("Pending Review", fmtNum(q.pending), "verified == false", "amber")}
        ${kpiCard("Rejected (Stats)", fmtNum(q.rejected), q.acceptanceRate != null ? `Accept rate: ${q.acceptanceRate}%` : "No verification stats yet", "red")}
      </div>

      <div class="adm2-section-label">D. Platform Metrics</div>
      <div class="adm2-kpi-grid">
        ${kpiCard("AI Calls Today", fmtNum(p.aiRequestsToday), "system/geminiUsage (shared)")}
        ${kpiCard("API Failure Rate", "Unavailable", "Phase 2 telemetry pending")}
        ${kpiCard("Est. AI Expenditure", "Unavailable", "No billing API connected")}
      </div>

      <div class="adm2-chart-grid">
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">User Registration Growth</h3><span class="adm2-chart-meta">Cumulative</span></div>
          <div class="adm2-chart-box"><canvas id="adm2ChartReg"></canvas></div>
        </div>
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">Active-User Trend</h3><span class="adm2-chart-meta">Unique / Day</span></div>
          <div class="adm2-chart-box"><canvas id="adm2ChartActive"></canvas></div>
        </div>
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">Tests Generated Over Time</h3><span class="adm2-chart-meta">Daily Sessions</span></div>
          <div class="adm2-chart-box"><canvas id="adm2ChartGen"></canvas></div>
        </div>
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">Tests Completed Over Time</h3><span class="adm2-chart-meta">Submitted Exams</span></div>
          <div class="adm2-chart-box"><canvas id="adm2ChartComp"></canvas></div>
        </div>
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">Exam-Wise Activity Distribution</h3><span class="adm2-chart-meta">Generated Papers</span></div>
          <div class="adm2-chart-box"><canvas id="adm2ChartExam"></canvas></div>
        </div>
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">New vs. Returning Students</h3><span class="adm2-chart-meta">Active in Period</span></div>
          <div class="adm2-chart-box"><canvas id="adm2ChartNvr"></canvas></div>
        </div>
      </div>

      ${
        lims.length > 0
          ? `<div class="adm2-callout is-warn"><strong>Data Coverage &amp; Limitations</strong><ul>${lims
              .map((l) => `<li>${esc(l)}</li>`)
              .join("")}</ul></div>`
          : ""
      }
    `;

    overviewMount.querySelectorAll("[data-adm2-quick]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const t = btn.dataset.adm2Quick;
        shell?.setActiveModule(t);
        showModule(t);
      });
    });

    destroyModuleCharts("ov_");
    const c = getChartThemeColors();
    const ch = data.charts || {};
    const labels = (ch.labels || []).map(formatShortDate);

    makeChart("ov_reg", "adm2ChartReg", {
      type: "line",
      data: {
        labels,
        datasets: [{ label: "Cumulative Users", data: (ch.regSeries || []).map((r) => r.cumulative), borderColor: c.blue, backgroundColor: c.isDark ? "rgba(96,165,250,0.12)" : "rgba(29,78,216,0.08)", fill: true, tension: 0.2, pointRadius: 2 }],
      },
      options: baseChartOptions(c),
    });

    makeChart("ov_act", "adm2ChartActive", {
      type: "line",
      data: {
        labels,
        datasets: [{ label: "Active Students", data: (ch.activeSeries || []).map((r) => r.count), borderColor: c.emerald, backgroundColor: c.isDark ? "rgba(52,211,153,0.12)" : "rgba(4,120,87,0.08)", fill: true, tension: 0.2, pointRadius: 2 }],
      },
      options: baseChartOptions(c),
    });

    makeChart("ov_gen", "adm2ChartGen", {
      type: "bar",
      data: {
        labels,
        datasets: [{ label: "Generated", data: (ch.genSeries || []).map((r) => r.count), backgroundColor: c.blue, borderRadius: 0 }],
      },
      options: baseChartOptions(c),
    });

    makeChart("ov_comp", "adm2ChartComp", {
      type: "bar",
      data: {
        labels,
        datasets: [{ label: "Completed", data: (ch.compSeries || []).map((r) => r.count), backgroundColor: c.emerald, borderRadius: 0 }],
      },
      options: baseChartOptions(c),
    });

    const ex = ch.examDistribution || {};
    makeChart("ov_exam", "adm2ChartExam", {
      type: "doughnut",
      data: {
        labels: ["JEE", "NEET", "MHT-CET"],
        datasets: [{ data: [ex.jee || 0, ex.neet || 0, ex.mhtcet || 0], backgroundColor: [c.blue, c.red, c.emerald], borderColor: c.isDark ? "#121E2D" : "#FFFFFF", borderWidth: 2 }],
      },
      options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { position: "bottom", labels: { color: c.text, font: { family: "IBM Plex Mono", size: 10 } } } } },
    });

    const nvr = ch.newVsReturning || {};
    makeChart("ov_nvr", "adm2ChartNvr", {
      type: "doughnut",
      data: {
        labels: ["New Active", "Returning"],
        datasets: [{ data: [nvr.newUsers || 0, nvr.returningUsers || 0], backgroundColor: [c.amber, c.blue], borderColor: c.isDark ? "#121E2D" : "#FFFFFF", borderWidth: 2 }],
      },
      options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { position: "bottom", labels: { color: c.text, font: { family: "IBM Plex Mono", size: 10 } } } } },
    });
  }

  async function loadStudents() {
    const panel = viewPanels.students;
    if (!panel.querySelector("#adm2StuTableHost")) {
      panel.innerHTML = `
        <div class="adm2-view-head">
          <div>
            <p class="adm2-kicker">MODULE 02 · PAGINATED DIRECTORY</p>
            <h1 class="adm2-title">Student Directory</h1>
            <p class="adm2-subtitle">Search, filter, sort, and inspect student dossiers with server-side audit logging.</p>
          </div>
        </div>
        <div class="adm2-card">
          <div class="adm2-filters">
            <input id="adm2StuSearch" type="search" class="adm2-input" placeholder="Search email or UID..." aria-label="Search students" value="${esc(studentFilters.search)}" />
            <select id="adm2StuGoal" class="adm2-select" aria-label="Filter by exam goal">
              <option value="all">Goal: All</option>
              <option value="jee">JEE</option>
              <option value="neet">NEET</option>
              <option value="mhtcet">MHT-CET</option>
              <option value="none">No Completed Tests</option>
            </select>
            <select id="adm2StuStatus" class="adm2-select" aria-label="Filter by activity status">
              <option value="all">Activity: All</option>
              <option value="active7d">Active (7d)</option>
              <option value="active30d">Active (30d)</option>
              <option value="inactive7d">Inactive 7d+</option>
              <option value="inactive30d">Inactive 30d+</option>
              <option value="unknown">No History Recorded</option>
            </select>
            <select id="adm2StuSort" class="adm2-select" aria-label="Sort students">
              <option value="recent_activity">Sort: Last Active</option>
              <option value="registration">Sort: Registration</option>
              <option value="tests_desc">Sort: Most Completed</option>
              <option value="name">Sort: Name / Email</option>
            </select>
            <input id="adm2StuFrom" type="date" class="adm2-input" aria-label="Registered from date" title="Registered from" />
            <input id="adm2StuTo" type="date" class="adm2-input" aria-label="Registered to date" title="Registered to" />
            <button type="button" id="adm2StuReset" class="adm2-btn adm2-btn-secondary">Reset</button>
          </div>
          <div id="adm2StuTableHost">${renderSkeletonCards(3)}</div>
          <div id="adm2StuPager" class="adm2-pager"></div>
        </div>
        <div id="adm2StuCoverage" class="adm2-callout"></div>
      `;

      const bindFilter = (id, key) => {
        panel.querySelector(`#${id}`)?.addEventListener("change", (e) => {
          studentFilters[key] = e.target.value;
          studentFilters.page = 1;
          loadStudents();
        });
      };
      bindFilter("adm2StuGoal", "goal");
      bindFilter("adm2StuStatus", "activityStatus");
      bindFilter("adm2StuSort", "sort");
      bindFilter("adm2StuFrom", "dateFrom");
      bindFilter("adm2StuTo", "dateTo");

      panel.querySelector("#adm2StuSearch")?.addEventListener("input", (e) => {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => {
          studentFilters.search = e.target.value;
          studentFilters.page = 1;
          loadStudents();
        }, 260);
      });

      panel.querySelector("#adm2StuReset")?.addEventListener("click", () => {
        studentFilters = { search: "", goal: "all", activityStatus: "all", sort: "recent_activity", dateFrom: "", dateTo: "", page: 1, pageSize: 20 };
        panel.querySelector("#adm2StuSearch").value = "";
        panel.querySelector("#adm2StuGoal").value = "all";
        panel.querySelector("#adm2StuStatus").value = "all";
        panel.querySelector("#adm2StuSort").value = "recent_activity";
        panel.querySelector("#adm2StuFrom").value = "";
        panel.querySelector("#adm2StuTo").value = "";
        loadStudents();
      });
    }

    const host = panel.querySelector("#adm2StuTableHost");
    const pager = panel.querySelector("#adm2StuPager");
    const cov = panel.querySelector("#adm2StuCoverage");
    host.innerHTML = renderSkeletonCards(3);

    try {
      const res = await apiPost("/api/admin-analytics", buildStudentQueryPayload(studentFilters));
      lastDataByModule.students = res;
      shell?.setLastUpdated(res.lastUpdated);
      const items = res.items || [];

      if (items.length === 0) {
        host.innerHTML = renderEmptyState("No matching students found.", "Adjust search or filter criteria.");
        pager.innerHTML = "";
      } else {
        const badgeFor = (st) => {
          if (st === "active7d") return '<span class="adm2-badge is-green">Active 7d</span>';
          if (st === "active30d") return '<span class="adm2-badge is-blue">Active 30d</span>';
          if (st === "inactive30d") return '<span class="adm2-badge is-red">Inactive 30d+</span>';
          return '<span class="adm2-badge">No History</span>';
        };
        host.innerHTML = `
          <div class="adm2-table-wrap">
            <table class="adm2-table">
              <thead>
                <tr>
                  <th>Student</th>
                  <th>Goal</th>
                  <th>Status</th>
                  <th>Registered</th>
                  <th>Last Active</th>
                  <th>Completed</th>
                  <th>Avg Acc</th>
                  <th style="text-align:right;">Dossier</th>
                </tr>
              </thead>
              <tbody>
                ${items
                  .map(
                    (r) => `
                  <tr class="is-clickable" data-adm2-uid="${esc(r.uid)}">
                    <td><strong>${esc(r.label)}</strong><div style="font-size:9.5px;color:#5b6472;">${esc(r.uid.slice(0, 12))}…</div></td>
                    <td>${r.goal !== "none" ? esc(r.goal.toUpperCase()) : "—"}</td>
                    <td>${badgeFor(r.activityStatus)}</td>
                    <td>${esc(r.registeredAt ? formatDateTime(r.registeredAt) : "—")}</td>
                    <td>${esc(r.lastActiveAt ? formatDateTime(r.lastActiveAt) : "—")}</td>
                    <td>${fmtNum(r.totalCompleted)} <span style="font-size:9.5px;color:#5b6472;">(J${r.byExam?.jee || 0}/N${r.byExam?.neet || 0}/C${r.byExam?.mhtcet || 0})</span></td>
                    <td>${fmtPct(r.avgAccuracy)}</td>
                    <td style="text-align:right;"><button type="button" class="adm2-btn adm2-btn-secondary" data-adm2-uid="${esc(r.uid)}">View</button></td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        `;
        host.querySelectorAll("[data-adm2-uid]").forEach((el) => {
          el.addEventListener("click", (e) => {
            e.stopPropagation();
            openDossierFromServer(el.dataset.adm2Uid);
          });
        });
        pager.innerHTML = `
          <span>Showing ${items.length} of ${fmtNum(res.totalCount)} matching (${fmtNum(res.totalRegistered)} registered) · Page ${res.page} / ${res.totalPages}</span>
          <div style="display:flex;gap:6px;">
            <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2StuPrev" ${res.page <= 1 ? "disabled" : ""}>Prev</button>
            <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2StuNext" ${res.page >= res.totalPages ? "disabled" : ""}>Next</button>
          </div>
        `;
        pager.querySelector("#adm2StuPrev")?.addEventListener("click", () => {
          if (studentFilters.page > 1) { studentFilters.page -= 1; loadStudents(); }
        });
        pager.querySelector("#adm2StuNext")?.addEventListener("click", () => {
          if (studentFilters.page < res.totalPages) { studentFilters.page += 1; loadStudents(); }
        });
      }
      const tc = res.trackingCoverage || {};
      cov.innerHTML = `<strong>Coverage:</strong> ${fmtNum(tc.withLastActive)}/${fmtNum(tc.total)} students have verifiable last-active timestamps; ${fmtNum(tc.withRegDate)}/${fmtNum(tc.total)} have registration dates. Accounts lacking history are marked <em>No History</em> rather than assumed inactive.`;
    } catch (err) {
      host.innerHTML = renderErrorState(err?.message || "Failed to load student directory.");
      host.querySelector("[data-adm2-retry]")?.addEventListener("click", loadStudents);
    }
  }

  async function openDossierFromServer(targetUid) {
    if (!targetUid) return;
    try {
      const res = await apiPost("/api/admin-analytics", { action: "student-dossier", targetUid });
      const u = res.user;
      if (!u) return;
      const modal = document.getElementById("userModal");
      if (!modal) return;

      const email = u.email || "Anonymous Student";
      const displayName = email.split("@")[0];
      const avatar = document.getElementById("modalUserAvatar");
      if (avatar) {
        const fb = safeInitialsUrl(displayName);
        avatar.onerror = () => { avatar.onerror = null; avatar.src = fb; };
        avatar.src = u.photoURL || fb;
      }
      const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setText("modalUserName", displayName);
      setText("modalUserEmail", email);
      setText("modalUid", u.uid || targetUid);

      const now = Date.now();
      const firstTs = Number(u.firstTestTimestamp) || 0;
      const activeQuota = firstTs && now - firstTs <= QUOTA_WINDOW_MS ? Math.min(QUOTA_LIMIT, Number(u.testCount) || 0) : 0;
      setText("modalQuota", `${activeQuota} / ${QUOTA_LIMIT}`);
      setText("modalQuotaTime", firstTs ? formatDateTime(firstTs) : "N/A");

      const stats = u.stats || {};
      ["jee", "neet", "mhtcet"].forEach((ex) => {
        const s = stats[ex] || {};
        const tc = Number(s.testsCompleted) || 0;
        const att = Number(s.totalQuestionsAttempted) || 0;
        const cor = Number(s.totalCorrect) || 0;
        const sec = Number(s.totalTimeSpentSeconds) || 0;
        const acc = att > 0 ? Math.round((cor / att) * 100) : 0;
        setText(`m-${ex}-tests-completed`, `${tc} Tests`);
        setText(`m-${ex}-avg-attempted`, tc > 0 ? `${Math.round(att / tc)} Qs / test` : "0 Qs / test");
        setText(`m-${ex}-avg-time-q`, att > 0 ? formatCompactDuration(sec / att) : "--");
        setText(`m-${ex}-avg-duration`, tc > 0 ? formatCompactDuration(sec / tc) : "--");
        setText(`m-${ex}-total-correct`, `${cor} Qs`);
        setText(`m-${ex}-accuracy`, `${acc}%`);
        setText(`m-${ex}GaugeScoreText`, `${acc}%`);
        const needle = document.getElementById(`m-${ex}GaugeNeedle`);
        if (needle) needle.setAttribute("transform", `rotate(${-90 + (acc / 100) * 180}, 100, 90)`);
        setText(`m-${ex}PrepStatus`, tc === 0 ? "No Test Data" : acc >= 75 ? "Strong" : acc >= 50 ? "Developing" : "Needs Focus");
      });

      // Subject & weak topic analytics
      const subjTotals = {};
      const weak = [];
      Object.values(u.topicAnalytics || {}).forEach((it) => {
        const att = Number(it.attempted) || 0;
        const cor = Number(it.correct) || 0;
        const subj = it.subject || "General";
        if (!subjTotals[subj]) subjTotals[subj] = { att: 0, cor: 0 };
        subjTotals[subj].att += att;
        subjTotals[subj].cor += cor;
        if (att >= 3 && (cor / att) * 100 < 50) {
          weak.push({ subject: subj, topic: it.topic || "Unknown", acc: Math.round((cor / att) * 100), att });
        }
      });
      const spEl = document.getElementById("modalSubjectProgressList");
      if (spEl) {
        const entries = Object.entries(subjTotals);
        spEl.innerHTML = entries.length === 0
          ? `<p class="font-mono text-xs text-pencil">No subject analytics recorded for this user yet.</p>`
          : entries.map(([subj, v]) => {
              const acc = v.att > 0 ? Math.round((v.cor / v.att) * 100) : 0;
              return `<div class="space-y-1 font-mono text-xs"><div class="flex justify-between"><span class="font-semibold text-ink">${esc(subj)}</span><span class="text-pencil">${acc}% (${v.cor}/${v.att} Qs)</span></div><div class="w-full bg-gridline h-2 border border-ink overflow-hidden"><div class="bg-jeeblue h-full" style="width:${acc}%"></div></div></div>`;
            }).join("");
      }
      const wtEl = document.getElementById("modalWeakTopicsList");
      if (wtEl) {
        weak.sort((a, b) => a.acc - b.acc);
        wtEl.innerHTML = weak.length === 0
          ? `<p class="font-mono text-xs text-pencil">No weak topics (&lt; 50% accuracy) recorded for this student.</p>`
          : weak.map((w) => `<div class="p-2 border border-examred/30 bg-examred/5 flex items-center justify-between font-mono text-xs"><div><span class="font-bold text-ink block">${esc(w.topic)}</span><span class="text-[10px] text-pencil">${esc(w.subject)} · ${w.att} Qs Attempted</span></div><span class="font-bold text-examred">${w.acc}% Acc</span></div>`).join("");
      }

      const hist = Array.isArray(u.testHistory) ? u.testHistory.slice().sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0)) : [];
      setText("modalHistoryCount", `${hist.length} tests`);
      const hlEl = document.getElementById("modalHistoryList");
      document.getElementById("historyDetailPanel")?.classList.add("hidden");
      hlEl?.classList.remove("hidden");
      if (hlEl) {
        hlEl.innerHTML = hist.length === 0
          ? `<p class="font-mono text-xs text-pencil">No test history recorded for this student yet.</p>`
          : hist.slice(0, 15).map((h) => `<div class="border border-ink bg-white p-3 font-mono text-xs flex flex-wrap justify-between gap-2"><div><strong class="text-ink uppercase">${esc(h.exam || "exam")}</strong> · ${esc(h.date ? formatDateTime(Date.parse(h.date) || h.timestamp) : formatDateTime(h.timestamp))}</div><div class="text-ink">Score: ${Number(h.score) || 0}/${Number(h.maxMarks) || 0} · Acc: ${Number(h.accuracy) || 0}%</div></div>`).join("");
      }

      // Wire extra-time accommodations cleanly
      const pctEl = document.getElementById("modalExtraPct");
      const minEl = document.getElementById("modalExtraMins");
      const stEl = document.getElementById("modalAccStatus");
      const saveBtn = document.getElementById("modalSaveAccBtn");
      if (pctEl) pctEl.value = "0";
      if (minEl) minEl.value = "0";
      if (stEl) stEl.textContent = "Loading…";
      apiPost("/api/admin-metrics", { action: "get-accommodation", targetUid })
        .then((acc) => {
          if (pctEl) pctEl.value = String(Number(acc?.extraTimePercent) || 0);
          if (minEl) minEl.value = String(Number(acc?.extraMinutes) || 0);
          if (stEl) stEl.textContent = "";
        })
        .catch(() => { if (stEl) stEl.textContent = ""; });
      if (saveBtn) {
        saveBtn.onclick = async () => {
          saveBtn.disabled = true;
          if (stEl) stEl.textContent = "Saving…";
          try {
            const out = await apiPost("/api/admin-metrics", {
              action: "set-accommodation",
              targetUid,
              extraTimePercent: Number(pctEl?.value) || 0,
              extraMinutes: Number(minEl?.value) || 0,
            });
            if (stEl) stEl.textContent = `Saved (+${out.extraTimePercent}% / +${out.extraMinutes}m)`;
          } catch (err) {
            if (stEl) stEl.textContent = err?.message || "Save failed.";
          } finally {
            saveBtn.disabled = false;
          }
        };
      }

      modal.classList.remove("hidden");
    } catch (err) {
      alert(err?.message || "Failed to open student dossier.");
    }
  }

  function renderEngagement(data) {
    const panel = viewPanels.engagement;
    const au = data.activeUsers || {};
    const ret = data.retention || {};
    const eng = data.engagement || {};
    const ina = data.inactivity || {};
    const cohorts = Array.isArray(ret.cohorts) ? ret.cohorts : [];
    const cov = data.trackingCoverage || {};

    panel.innerHTML = `
      <div class="adm2-view-head">
        <div>
          <p class="adm2-kicker">MODULE 03 · MEANINGFUL ACTIVITY &amp; COHORTS</p>
          <h1 class="adm2-title">Engagement &amp; Retention Analytics</h1>
          <p class="adm2-subtitle">Counts only meaningful learning actions (generate, start, submit, complete) — logins alone are excluded.</p>
        </div>
      </div>

      <div class="adm2-callout"><strong>Tracking Coverage:</strong> ${esc(cov.note || "")} Users with server <code>activityEvents</code>: <strong>${fmtNum(cov.usersWithEventHistory)}</strong>.</div>

      <div class="adm2-section-label">Active Users &amp; Stickiness</div>
      <div class="adm2-kpi-grid">
        ${kpiCard("DAU (Today IST)", fmtNum(au.dau), "Unique active students", "blue")}
        ${kpiCard("WAU (7 Days)", fmtNum(au.wau), "Rolling 7-day window", "blue")}
        ${kpiCard("MAU (30 Days)", fmtNum(au.mau), "Rolling 30-day window", "blue")}
        ${kpiCard("DAU / MAU", au.mau > 0 ? `${Math.round((au.dau / au.mau) * 100)}%` : "—", "Stickiness ratio")}
        ${kpiCard("Avg Actions / Active", fmtNum(eng.avgActivitiesPerActive), "Meaningful events in range")}
        ${kpiCard("Repeat Rate", fmtPct(eng.repeatRate), `${fmtNum(eng.repeatParticipants)} students w/ >=2 actions`, "emerald")}
      </div>

      <div class="adm2-section-label">Retention Rollups (Eligible Cohorts Only)</div>
      <div class="adm2-kpi-grid">
        ${kpiCard("Day 1 Retention", fmtPct(ret.d1Pct), `${fmtNum(ret.eligibleD1)} eligible students`)}
        ${kpiCard("Day 7 Retention", fmtPct(ret.d7Pct), `${fmtNum(ret.eligibleD7)} eligible students`)}
        ${kpiCard("Day 30 Retention", fmtPct(ret.d30Pct), `${fmtNum(ret.eligibleD30)} eligible students`)}
      </div>

      <div class="adm2-chart-grid">
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">Active-User Trend</h3><span class="adm2-chart-meta">Daily Unique</span></div>
          <div class="adm2-chart-box"><canvas id="adm2EngTrend"></canvas></div>
        </div>
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">Engagement Distribution</h3><span class="adm2-chart-meta">Actions / Student</span></div>
          <div class="adm2-chart-box"><canvas id="adm2EngDist"></canvas></div>
        </div>
      </div>

      <div class="adm2-section-label">Weekly Cohort Retention Heatmap (Grouped by First Observed Meaningful Activity)</div>
      ${
        cohorts.length === 0
          ? renderEmptyState("No retention cohorts available yet.", "Cohorts populate automatically as students generate and complete tests.")
          : `<div class="adm2-table-wrap"><table class="adm2-table"><thead><tr><th>Cohort Week</th><th>Size</th><th style="text-align:center;">Day 1+</th><th style="text-align:center;">Day 7+</th><th style="text-align:center;">Day 30+</th></tr></thead><tbody>${cohorts
              .map(
                (c) => `<tr><td><strong>${esc(c.cohort)}</strong></td><td>${fmtNum(c.size)}</td><td class="adm2-heat-cell ${heatClass(c.d1Pct)}">${c.eligibleD1 > 0 ? `${fmtPct(c.d1Pct)} (${c.d1}/${c.eligibleD1})` : "—"}</td><td class="adm2-heat-cell ${heatClass(c.d7Pct)}">${c.eligibleD7 > 0 ? `${fmtPct(c.d7Pct)} (${c.d7}/${c.eligibleD7})` : "—"}</td><td class="adm2-heat-cell ${heatClass(c.d30Pct)}">${c.eligibleD30 > 0 ? `${fmtPct(c.d30Pct)} (${c.d30}/${c.eligibleD30})` : "—"}</td></tr>`
              )
              .join("")}</tbody></table></div>`
      }

      <div class="adm2-section-label">Inactivity Breakdown (Missing History Separated Explicitly)</div>
      <div class="adm2-kpi-grid">
        ${kpiCard("Inactive 7d–29d", fmtNum(ina.inactive7d), "Had activity previously", "amber")}
        ${kpiCard("Inactive 30d+", fmtNum(ina.inactive30d), "Had activity previously", "red")}
        ${kpiCard("No History Recorded", fmtNum(ina.missingHistory), "Not labeled inactive automatically")}
      </div>
    `;

    destroyModuleCharts("eng_");
    const c = getChartThemeColors();
    makeChart("eng_trend", "adm2EngTrend", {
      type: "line",
      data: {
        labels: (data.trendSeries || []).map((r) => formatShortDate(r.date)),
        datasets: [{ label: "Active Students", data: (data.trendSeries || []).map((r) => r.count), borderColor: c.blue, backgroundColor: c.isDark ? "rgba(96,165,250,0.12)" : "rgba(29,78,216,0.08)", fill: true, tension: 0.2, pointRadius: 2 }],
      },
      options: baseChartOptions(c),
    });

    const dist = eng.distribution || {};
    makeChart("eng_dist", "adm2EngDist", {
      type: "bar",
      data: {
        labels: ["1 Action", "2–4 Actions", "5+ Actions"],
        datasets: [{ label: "Students", data: [dist.one || 0, dist.twoToFour || 0, dist.fivePlus || 0], backgroundColor: [c.slate, c.blue, c.emerald], borderRadius: 0 }],
      },
      options: baseChartOptions(c),
    });
  }

  function renderAssessments(data) {
    const panel = viewPanels.assessments;
    const lc = data.lifecycle || {};
    const avg = data.averages || {};
    const maxStage = Math.max(1, Number(lc.generated) || 0, Number(lc.started) || 0);
    const barRow = (label, val, color) => {
      const pct = Math.min(100, Math.round(((Number(val) || 0) / maxStage) * 100));
      return `<div class="adm2-funnel-row"><span>${esc(label)}</span><div class="adm2-funnel-track"><div class="adm2-funnel-fill" style="width:${pct}%;background:${color};"></div></div><span style="text-align:right;font-weight:600;">${fmtNum(val)}</span></div>`;
    };
    const subjects = Array.isArray(data.bySubject) ? data.bySubject : [];
    const chapters = Array.isArray(data.topChapters) ? data.topChapters : [];

    panel.innerHTML = `
      <div class="adm2-view-head">
        <div>
          <p class="adm2-kicker">MODULE 04 · LIFECYCLE &amp; PERFORMANCE</p>
          <h1 class="adm2-title">Test &amp; Assessment Analytics</h1>
          <p class="adm2-subtitle">Generated → started → submitted → completed lifecycle using real session and exam records.</p>
        </div>
      </div>

      <div class="adm2-kpi-grid">
        ${kpiCard("Completion Rate", fmtPct(lc.completionRate), "Completed / started", "emerald")}
        ${kpiCard("Avg Score %", fmtPct(avg.scorePct), "Submitted papers")}
        ${kpiCard("Avg Accuracy", fmtPct(avg.accuracy), "Attempted questions", "blue")}
        ${kpiCard("Avg Time Spent", formatCompactDuration(avg.timeSpentSec), "Per completed test")}
        ${kpiCard("Abandoned (Past Grace)", fmtNum(lc.abandoned), "Active past deadline+20s", "amber")}
      </div>

      <div class="adm2-card" style="margin-top:14px;">
        <div class="adm2-chart-head"><h3 class="adm2-chart-title">Assessment Lifecycle Funnel</h3><span class="adm2-chart-meta">Selected Period</span></div>
        <div class="adm2-funnel">
          ${barRow("Generated", lc.generated, "#1D4ED8")}
          ${barRow("Started", lc.started, "#0B1D33")}
          ${barRow("Submitted", lc.submitted, "#047857")}
          ${barRow("Completed", lc.completed, "#047857")}
          ${barRow("Abandoned*", lc.abandoned, "#D97706")}
        </div>
      </div>

      <div class="adm2-chart-grid">
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">Generated vs. Completed Trend</h3><span class="adm2-chart-meta">Daily</span></div>
          <div class="adm2-chart-box"><canvas id="adm2AsTrend"></canvas></div>
        </div>
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">Score Distribution (%)</h3><span class="adm2-chart-meta">10% Buckets</span></div>
          <div class="adm2-chart-box"><canvas id="adm2AsScore"></canvas></div>
        </div>
      </div>

      <div class="adm2-chart-grid">
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">Subject-Wise Performance</h3><span class="adm2-chart-meta">Submitted Exams</span></div>
          ${
            subjects.length === 0
              ? renderEmptyState("No submitted exam subject data in this range.")
              : `<div class="adm2-table-wrap"><table class="adm2-table"><thead><tr><th>Subject</th><th>Exam Entries</th><th>Accuracy</th></tr></thead><tbody>${subjects
                  .map((s) => `<tr><td><strong>${esc(s.subject)}</strong></td><td>${fmtNum(s.attempts)}</td><td>${fmtPct(s.accuracy)}</td></tr>`)
                  .join("")}</tbody></table></div>`
          }
        </div>
        <div class="adm2-card">
          <div class="adm2-chart-head"><h3 class="adm2-chart-title">Top Active Chapters</h3><span class="adm2-chart-meta">Up to 12</span></div>
          ${
            chapters.length === 0
              ? renderEmptyState("No chapter breakdown recorded in this range.")
              : `<div class="adm2-table-wrap"><table class="adm2-table"><thead><tr><th>Chapter</th><th>Qs</th><th>Accuracy</th></tr></thead><tbody>${chapters
                  .map((ch) => `<tr><td>${esc(ch.name)}</td><td>${fmtNum(ch.count)}</td><td>${fmtPct(ch.accuracy)}</td></tr>`)
                  .join("")}</tbody></table></div>`
          }
        </div>
      </div>
    `;

    destroyModuleCharts("as_");
    const c = getChartThemeColors();
    const tr = data.trends || {};
    makeChart("as_trend", "adm2AsTrend", {
      type: "line",
      data: {
        labels: (tr.labels || []).map(formatShortDate),
        datasets: [
          { label: "Generated", data: tr.generated || [], borderColor: c.blue, tension: 0.2, pointRadius: 2 },
          { label: "Completed", data: tr.completed || [], borderColor: c.emerald, tension: 0.2, pointRadius: 2 },
        ],
      },
      options: baseChartOptions(c, { showLegend: true }),
    });

    makeChart("as_score", "adm2AsScore", {
      type: "bar",
      data: {
        labels: ["0–10", "10–20", "20–30", "30–40", "40–50", "50–60", "60–70", "70–80", "80–90", "90–100"],
        datasets: [{ label: "Attempts", data: data.scoreBuckets || new Array(10).fill(0), backgroundColor: c.blue, borderRadius: 0 }],
      },
      options: baseChartOptions(c),
    });
  }

  function renderAuditLogs(data) {
    const panel = viewPanels.audit;
    const items = Array.isArray(data.items) ? data.items : [];
    panel.innerHTML = `
      <div class="adm2-view-head">
        <div>
          <p class="adm2-kicker">MODULE 09 · GOVERNANCE &amp; SECURITY</p>
          <h1 class="adm2-title">Admin Security &amp; Audit Logs</h1>
          <p class="adm2-subtitle">Server-side privileged action trail. Zero tokens, API keys, or request bodies are ever logged.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2AuditPruneBtn">Prune Expired Sessions</button>
          <button type="button" class="adm2-btn" id="adm2AuditLockBtn">Lock Portal</button>
        </div>
      </div>

      <div class="adm2-callout">
        <strong>Security Posture:</strong> Access is enforced server-side via <code>authenticateRequest(..., { checkRevoked: true })</code> + <code>isAdminIdentity</code>. Sensitive actions require recent sign-in (<code>auth_time &lt;= 30m</code>). Firestore catch-all rules keep <code>adminAuditLogs</code> server-only.
      </div>

      ${
        items.length === 0
          ? renderEmptyState("No admin audit events recorded yet.", "Actions like viewing dossiers, resolving integrity flags, editing accommodations, and pruning sessions appear here automatically.")
          : `<div class="adm2-table-wrap"><table class="adm2-table"><thead><tr><th>Timestamp</th><th>Admin</th><th>Category</th><th>Action</th><th>Target</th><th>Summary</th></tr></thead><tbody>${items
              .map(
                (it) => `<tr><td style="white-space:nowrap;">${esc(formatDateTime(it.timestamp))}</td><td>${esc(it.adminEmail || "admin")}</td><td><span class="adm2-badge">${esc(it.category || "admin")}</span></td><td><strong>${esc(it.action || "")}</strong></td><td>${esc(it.targetId || "—")}</td><td>${esc(it.summary || "")}</td></tr>`
              )
              .join("")}</tbody></table></div>`
      }
    `;

    panel.querySelector("#adm2AuditPruneBtn")?.addEventListener("click", () => {
      document.getElementById("pruneSessionsBtn")?.click();
    });
    panel.querySelector("#adm2AuditLockBtn")?.addEventListener("click", () => {
      document.getElementById("logoutBtn")?.click();
    });
  }

  // Gate strictly on server authorization (never assume signed-in Google user is admin)
  onAuth(async (user) => {
    if (!user) {
      isAuthedAdmin = false;
      overviewMount.innerHTML = "";
      return;
    }
    try {
      const res = await apiPost("/api/admin-analytics", {
        action: "overview",
        ...(shell?.getRangeState() || { rangeKey: "30d" }),
      });
      isAuthedAdmin = true;
      lastDataByModule.overview = res;
      shell?.setLastUpdated(res.lastUpdated);
      renderOverview(res);
      syncBadges();
    } catch {
      isAuthedAdmin = false;
      overviewMount.innerHTML = "";
    }
  });
}

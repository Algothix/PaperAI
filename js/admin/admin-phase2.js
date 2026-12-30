/**
 * Paper Admin Dashboard 2.0 — Phase 2 Intelligence Module Renderers.
 * Node-safe: pure formatting helpers exported for unit testing, zero static CDN/Firebase imports.
 * Covers:
 * - Question Bank Intelligence (read-only inventory, chapters, duplicate & schema audit)
 * - AI & Infrastructure Monitoring (provider/model stats, latency, reported tokens, honest cost status)
 * - System Health & Operational Incidents (live Firestore ping, sanitized incident feed, expired sessions)
 */
import {
  esc,
  formatDateTime,
  formatShortDate,
  getChartThemeColors,
  renderEmptyState,
} from "./admin-shell.js";

function fmtNum(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  return Number(val).toLocaleString("en-IN");
}

function fmtPct(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  return `${Number(val)}%`;
}

export function formatTokenCount(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return "Unavailable";
  const v = Number(n);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

export function formatLatencyMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return "—";
  const v = Number(ms);
  return v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${Math.round(v)}ms`;
}

function kpiCard(label, value, sub = "", tone = "") {
  return `
    <div class="adm2-kpi-card">
      <span class="adm2-kpi-label">${esc(label)}</span>
      <span class="adm2-kpi-value ${tone ? `is-${esc(tone)}` : ""}">${esc(value)}</span>
      ${sub ? `<span class="adm2-kpi-sub">${esc(sub)}</span>` : ""}
    </div>`;
}

function baseChartOpts(c, { showLegend = false } = {}) {
  return {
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
        ticks: { color: c.text, font: { family: "IBM Plex Mono", size: 9.5 }, autoSkip: true, maxTicksLimit: 8 },
        grid: { display: false },
      },
      y: {
        beginAtZero: true,
        ticks: { color: c.text, font: { family: "IBM Plex Mono", size: 9.5 }, precision: 0 },
        grid: { color: c.grid },
      },
    },
  };
}

export function renderQuestionBankIntel(panel, data, { filters = {}, onFilterChange, onOpenAdd, onOpenImport, makeChart, destroyPrefix } = {}) {
  const inv = data.inventory || {};
  const dups = data.duplicates || {};
  const sa = data.schemaAudit || {};
  const cnt = sa.counts || {};
  const subjects = Array.isArray(data.bySubject) ? data.bySubject : [];
  const chapters = Array.isArray(data.chapters) ? data.chapters : [];
  const rows = Array.isArray(data.previewRows) ? data.previewRows : [];
  const availSubj = Array.isArray(data.availableSubjects) ? data.availableSubjects : [];

  const issueItems = [
    ["Missing Topic", cnt.missingTopic],
    ["Missing Subject", cnt.missingSubject],
    ["Missing Difficulty", cnt.missingDifficulty],
    ["Missing Answer", cnt.missingCorrectAnswer],
    ["Missing Explanation", cnt.missingExplanation],
    ["Invalid MCQ Options (<4)", cnt.invalidMcqOptions],
    ["Empty Question", cnt.emptyQuestion],
  ];

  const bkLabel = (bk, ex) => {
    const k = String(bk || ex || "").toLowerCase();
    if (k === "jee_main") return "JEE MAIN";
    if (k === "jee_advanced") return "JEE ADV";
    if (k === "jee_legacy") return "JEE LEGACY";
    return k.toUpperCase();
  };
  const jeeMainV = inv.byExam?.jee_main?.verified ?? 0;
  const jeeAdvV = inv.byExam?.jee_advanced?.verified ?? 0;
  const jeeLegV = inv.byExam?.jee_legacy?.verified ?? 0;
  const verifiedSub = `Main ${jeeMainV} · Adv ${jeeAdvV}${jeeLegV > 0 ? ` · Legacy ${jeeLegV}` : ""} · NEET ${inv.byExam?.neet?.verified || 0} · CET ${inv.byExam?.mhtcet?.verified || 0}`;

  panel.innerHTML = `
    <div class="adm2-view-head">
      <div>
        <p class="adm2-kicker">MODULE 05 · FULL CRUD &amp; INVENTORY AUDIT</p>
        <h1 class="adm2-title">Question Bank Intelligence &amp; Manager</h1>
        <p class="adm2-subtitle">Add, edit, verify, delete, or import JSON into questionBank — plus read-only duplicate &amp; schema audits.</p>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" class="adm2-btn" id="adm2QbTopAddBtn">+ Add Question</button>
        <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2QbTopImportBtn">Import JSON</button>
      </div>
    </div>

    <div class="adm2-callout">${esc(data.sampleNote || "Read-only scan complete.")}</div>

    <div class="adm2-section-label">Inventory &amp; Quality Summary</div>
    <div class="adm2-kpi-grid">
      ${kpiCard("Total Inventory", fmtNum(inv.total), "Verified + pending")}
      ${kpiCard("Verified", fmtNum(inv.verified), verifiedSub, "emerald")}
      ${kpiCard("Pending Review", fmtNum(inv.pending), "verified == false", "amber")}
      ${kpiCard("Rejected (Stats)", fmtNum(inv.rejected), inv.acceptanceRate != null ? `Accept rate: ${inv.acceptanceRate}%` : "No verification stats yet", "red")}
      ${kpiCard("Duplicate Groups", fmtNum(dups.duplicateGroups), `${fmtNum(dups.extraDuplicateDocs)} extra duplicate doc(s)`, dups.duplicateGroups > 0 ? "amber" : "emerald")}
      ${kpiCard("Schema Issues (Sample)", fmtNum(sa.docsWithIssues), `of ${fmtNum(data.sampleSize)} scanned`, sa.docsWithIssues > 0 ? "amber" : "emerald")}
    </div>

    <div class="adm2-chart-grid">
      <div class="adm2-card">
        <div class="adm2-chart-head"><h3 class="adm2-chart-title">Subject-Wise Inventory (Sample)</h3><span class="adm2-chart-meta">Verified vs Pending</span></div>
        <div class="adm2-chart-box"><canvas id="adm2QbSubject"></canvas></div>
      </div>
      <div class="adm2-card">
        <div class="adm2-chart-head"><h3 class="adm2-chart-title">Inventory Growth Trend</h3><span class="adm2-chart-meta">By Timestamp</span></div>
        <div class="adm2-chart-box"><canvas id="adm2QbGrowth"></canvas></div>
      </div>
    </div>

    <div class="adm2-section-label">Schema &amp; Metadata Health (Read-Only Scan)</div>
    <div class="adm2-kpi-grid">
      ${issueItems.map(([label, v]) => kpiCard(label, fmtNum(v), "", (Number(v) || 0) > 0 ? "amber" : "")).join("")}
    </div>

    ${
      (dups.samples || []).length > 0
        ? `<div class="adm2-section-label">Detected Duplicate Stem Groups (Top ${dups.samples.length})</div>
           <div class="adm2-table-wrap"><table class="adm2-table"><thead><tr><th>Exam</th><th>Topic</th><th>Copies</th><th>Prompt Snippet</th></tr></thead><tbody>${dups.samples
             .map(
               (g) => `<tr><td>${esc(String(g.exam || "").toUpperCase())}</td><td>${esc(g.topic)}</td><td><span class="adm2-badge is-amber">${fmtNum(g.count)}x</span></td><td>${esc(g.snippet)}</td></tr>`
             )
             .join("")}</tbody></table></div>`
        : ""
    }

    <div class="adm2-section-label">Filters (Chapter Coverage &amp; Question Audit Preview)</div>
    <div class="adm2-card">
      <div class="adm2-filters">
        <select id="adm2QbExam" class="adm2-select" aria-label="Filter by exam">
          <option value="all">Exam: All</option>
          <option value="jee_main" ${filters.exam === "jee_main" ? "selected" : ""}>JEE Main</option>
          <option value="jee_advanced" ${filters.exam === "jee_advanced" ? "selected" : ""}>JEE Advanced</option>
          <option value="jee_legacy" ${filters.exam === "jee_legacy" ? "selected" : ""}>JEE Legacy (untagged)</option>
          <option value="neet" ${filters.exam === "neet" ? "selected" : ""}>NEET</option>
          <option value="mhtcet" ${filters.exam === "mhtcet" ? "selected" : ""}>MHT-CET</option>
        </select>
        <select id="adm2QbSubj" class="adm2-select" aria-label="Filter by subject">
          <option value="all">Subject: All</option>
          ${availSubj.map((s) => `<option value="${esc(s)}" ${String(filters.subject || "").toLowerCase() === s.toLowerCase() ? "selected" : ""}>${esc(s)}</option>`).join("")}
        </select>
        <select id="adm2QbStatus" class="adm2-select" aria-label="Filter by verification status">
          <option value="all" ${filters.status === "all" ? "selected" : ""}>Status: All</option>
          <option value="verified" ${filters.status === "verified" ? "selected" : ""}>Verified</option>
          <option value="pending" ${filters.status === "pending" ? "selected" : ""}>Pending</option>
          <option value="issues" ${filters.status === "issues" ? "selected" : ""}>Has Issues</option>
        </select>
        <input id="adm2QbChapter" type="search" class="adm2-input" placeholder="Filter chapter name..." value="${esc(filters.chapter || "")}" aria-label="Filter by chapter" />
        <button type="button" id="adm2QbApplyBtn" class="adm2-btn">Apply</button>
      </div>

      <h3 class="adm2-chart-title" style="margin:8px 0 8px;">Chapter-Wise Coverage (Top 40)</h3>
      ${
        chapters.length === 0
          ? renderEmptyState("No chapters match the current filters.")
          : `<div class="adm2-table-wrap"><table class="adm2-table"><thead><tr><th>Exam</th><th>Subject</th><th>Chapter</th><th>Verified</th><th>Pending</th><th>Issues</th></tr></thead><tbody>${chapters
              .map(
                (ch) => `<tr><td>${esc(bkLabel(ch.bankKey, ch.exam))}</td><td>${esc(ch.subject)}</td><td><strong>${esc(ch.topic)}</strong></td><td>${fmtNum(ch.verified)}</td><td>${fmtNum(ch.pending)}</td><td>${ch.issues > 0 ? `<span class="adm2-badge is-amber">${fmtNum(ch.issues)}</span>` : "0"}</td></tr>`
              )
              .join("")}</tbody></table></div>`
      }

      <h3 class="adm2-chart-title" style="margin:18px 0 8px;">Audit Preview (Up to 40 Docs)</h3>
      ${
        rows.length === 0
          ? renderEmptyState("No question rows match the current filters.")
          : `<div class="adm2-table-wrap"><table class="adm2-table"><thead><tr><th>Exam / Subj</th><th>Chapter</th><th>Status</th><th>Difficulty</th><th>Flags</th><th>Stem Preview</th></tr></thead><tbody>${rows
              .map(
                (r) => `<tr><td>${esc(bkLabel(r.bankKey, r.exam))} · ${esc(r.subject)}</td><td>${esc(r.topic)}</td><td>${r.verified ? '<span class="adm2-badge is-green">Verified</span>' : '<span class="adm2-badge is-amber">Pending</span>'}</td><td>${esc(r.difficulty)}</td><td>${r.issues.length ? r.issues.map((i) => `<span class="adm2-badge is-red">${esc(i)}</span>`).join(" ") : "OK"}</td><td>${esc(r.snippet)}</td></tr>`
              )
              .join("")}</tbody></table></div>`
      }
    </div>
  `;

  panel.querySelector("#adm2QbTopAddBtn")?.addEventListener("click", () => {
    if (typeof onOpenAdd === "function") onOpenAdd();
  });
  panel.querySelector("#adm2QbTopImportBtn")?.addEventListener("click", () => {
    if (typeof onOpenImport === "function") onOpenImport();
  });

  panel.querySelector("#adm2QbApplyBtn")?.addEventListener("click", () => {
    if (typeof onFilterChange === "function") {
      onFilterChange({
        exam: panel.querySelector("#adm2QbExam")?.value || "all",
        subject: panel.querySelector("#adm2QbSubj")?.value || "all",
        status: panel.querySelector("#adm2QbStatus")?.value || "all",
        chapter: panel.querySelector("#adm2QbChapter")?.value || "",
      });
    }
  });

  if (typeof destroyPrefix === "function") destroyPrefix("qb_");
  if (typeof makeChart === "function") {
    const c = getChartThemeColors();
    makeChart("qb_subj", "adm2QbSubject", {
      type: "bar",
      data: {
        labels: subjects.slice(0, 8).map((s) => s.subject),
        datasets: [
          { label: "Verified", data: subjects.slice(0, 8).map((s) => s.verified), backgroundColor: c.emerald },
          { label: "Pending", data: subjects.slice(0, 8).map((s) => s.pending), backgroundColor: c.amber },
        ],
      },
      options: baseChartOpts(c, { showLegend: true }),
    });
    const growth = Array.isArray(data.growthTrend) ? data.growthTrend : [];
    makeChart("qb_growth", "adm2QbGrowth", {
      type: "line",
      data: {
        labels: growth.map((g) => formatShortDate(g.date)),
        datasets: [{ label: "Docs Added / Verified", data: growth.map((g) => g.count), borderColor: c.blue, tension: 0.2, pointRadius: 2 }],
      },
      options: baseChartOpts(c),
    });
  }
}

export function renderAiMonitoring(panel, data, { makeChart, destroyPrefix } = {}) {
  const t = data.totals || {};
  const pc = data.providersConfigured || {};
  const providers = Array.isArray(data.byProvider) ? data.byProvider : [];
  const models = Array.isArray(data.byModel) ? data.byModel : [];
  const trend = Array.isArray(data.trend) ? data.trend : [];

  const bkLabel = (bk, ex) => {
    const k = String(bk || ex || "").toLowerCase();
    if (k === "jee_main") return "JEE MAIN";
    if (k === "jee_advanced") return "JEE ADV";
    if (k === "jee_legacy") return "JEE LEGACY";
    return k.toUpperCase();
  };
  const jeeMainV = inv.byExam?.jee_main?.verified ?? 0;
  const jeeAdvV = inv.byExam?.jee_advanced?.verified ?? 0;
  const jeeLegV = inv.byExam?.jee_legacy?.verified ?? 0;
  const verifiedSub = `Main ${jeeMainV} · Adv ${jeeAdvV}${jeeLegV > 0 ? ` · Legacy ${jeeLegV}` : ""} · NEET ${inv.byExam?.neet?.verified || 0} · CET ${inv.byExam?.mhtcet?.verified || 0}`;

  panel.innerHTML = `
    <div class="adm2-view-head">
      <div>
        <p class="adm2-kicker">MODULE 06 · PROVIDER &amp; MODEL TELEMETRY</p>
        <h1 class="adm2-title">AI &amp; Infrastructure Monitoring</h1>
        <p class="adm2-subtitle">Shared-mode provider reliability, latency, and reported token consumption. Zero API keys or prompts exposed.</p>
      </div>
    </div>

    <div class="adm2-callout ${data.hasTelemetry ? "" : "is-warn"}">${esc(data.note || "")}</div>

    <div class="adm2-section-label">Provider Configuration &amp; Daily Summary</div>
    <div class="adm2-kpi-grid">
      ${kpiCard("Groq Provider", pc.groq ? "Configured" : "Not Set", "Server env check only", pc.groq ? "emerald" : "amber")}
      ${kpiCard("Gemini Provider", pc.gemini ? "Configured" : "Not Set", "Server env check only", pc.gemini ? "emerald" : "amber")}
      ${kpiCard("Shared Budget Today", fmtNum(data.sharedBudgetToday), "system/geminiUsage")}
      ${kpiCard("Total AI Requests", fmtNum(t.requests), "In selected range", "blue")}
      ${kpiCard("Failure Rate", fmtPct(t.failureRate), `${fmtNum(t.failed)} failed / ${fmtNum(t.rateLimited)} 429s`, (Number(t.failureRate) || 0) >= 15 ? "red" : "")}
      ${kpiCard("Est. Expenditure", "Unavailable", "No billing API connected")}
    </div>

    <div class="adm2-chart-grid">
      <div class="adm2-card">
        <div class="adm2-chart-head"><h3 class="adm2-chart-title">Requests vs Failures Trend</h3><span class="adm2-chart-meta">Daily</span></div>
        <div class="adm2-chart-box"><canvas id="adm2AiTrend"></canvas></div>
      </div>
      <div class="adm2-card">
        <div class="adm2-chart-head"><h3 class="adm2-chart-title">Provider Request Share</h3><span class="adm2-chart-meta">Groq vs Gemini</span></div>
        <div class="adm2-chart-box"><canvas id="adm2AiProv"></canvas></div>
      </div>
    </div>

    <div class="adm2-section-label">Provider Breakdown</div>
    ${
      providers.length === 0
        ? renderEmptyState("No provider telemetry recorded in this date range yet.", "Make a shared-mode test generation/verification call to populate aiDailyStats.")
        : `<div class="adm2-table-wrap"><table class="adm2-table"><thead><tr><th>Provider</th><th>Requests</th><th>Success</th><th>Failed</th><th>Failure %</th><th>429s</th><th>Avg Latency</th><th>Reported Tokens</th></tr></thead><tbody>${providers
            .map(
              (p) => `<tr><td><strong style="text-transform:uppercase;">${esc(p.provider)}</strong></td><td>${fmtNum(p.requests)}</td><td>${fmtNum(p.success)}</td><td>${fmtNum(p.failed)}</td><td>${fmtPct(p.failureRate)}</td><td>${fmtNum(p.rateLimited)}</td><td>${esc(formatLatencyMs(p.avgLatencyMs))}</td><td>${esc(formatTokenCount(p.totalTokens))}</td></tr>`
            )
            .join("")}</tbody></table></div>`
    }

    <div class="adm2-section-label">Model-Wise Distribution</div>
    ${
      models.length === 0
        ? renderEmptyState("No model-level telemetry recorded yet.")
        : `<div class="adm2-table-wrap"><table class="adm2-table"><thead><tr><th>Provider</th><th>Model</th><th>Requests</th><th>Failure %</th><th>429s</th><th>Avg Latency</th><th>Prompt Tok</th><th>Output Tok</th></tr></thead><tbody>${models
            .map(
              (m) => `<tr><td>${esc(m.provider.toUpperCase())}</td><td><strong>${esc(m.model)}</strong></td><td>${fmtNum(m.requests)}</td><td>${fmtPct(m.failureRate)}</td><td>${fmtNum(m.rateLimited)}</td><td>${esc(formatLatencyMs(m.avgLatencyMs))}</td><td>${m.tokensReported > 0 ? esc(formatTokenCount(m.promptTokens)) : "—"}</td><td>${m.tokensReported > 0 ? esc(formatTokenCount(m.completionTokens)) : "—"}</td></tr>`
            )
            .join("")}</tbody></table></div>`
    }
  `;

  if (typeof destroyPrefix === "function") destroyPrefix("ai_");
  if (typeof makeChart === "function") {
    const c = getChartThemeColors();
    makeChart("ai_trend", "adm2AiTrend", {
      type: "line",
      data: {
        labels: trend.map((r) => formatShortDate(r.date)),
        datasets: [
          { label: "Requests", data: trend.map((r) => r.requests), borderColor: c.blue, tension: 0.2, pointRadius: 2 },
          { label: "Failed", data: trend.map((r) => r.failed), borderColor: c.red, tension: 0.2, pointRadius: 2 },
          { label: "429 Rate Limit", data: trend.map((r) => r.rateLimited), borderColor: c.amber, tension: 0.2, pointRadius: 2 },
        ],
      },
      options: baseChartOpts(c, { showLegend: true }),
    });

    makeChart("ai_prov", "adm2AiProv", {
      type: "doughnut",
      data: {
        labels: providers.length ? providers.map((p) => p.provider.toUpperCase()) : ["No Data"],
        datasets: [{ data: providers.length ? providers.map((p) => p.requests) : [1], backgroundColor: providers.length ? [c.blue, c.emerald, c.amber, c.slate] : [c.grid], borderColor: c.isDark ? "#121E2D" : "#FFFFFF", borderWidth: 2 }],
      },
      options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { position: "bottom", labels: { color: c.text, font: { family: "IBM Plex Mono", size: 10 } } } } },
    });
  }
}

export function renderSystemHealth(panel, data) {
  const db = data.firebaseConnectivity || {};
  const sess = data.sessions || {};
  const sum = data.incidentsSummary || {};
  const sev = sum.bySeverity || {};
  const incidents = Array.isArray(data.incidents) ? data.incidents : [];
  const lims = Array.isArray(data.limitations) ? data.limitations : [];

  const sevBadge = (s) => {
    if (s === "critical" || s === "error") return `<span class="adm2-badge is-red">${esc(s)}</span>`;
    if (s === "warn") return `<span class="adm2-badge is-amber">${esc(s)}</span>`;
    return `<span class="adm2-badge is-blue">${esc(s)}</span>`;
  };

  const bkLabel = (bk, ex) => {
    const k = String(bk || ex || "").toLowerCase();
    if (k === "jee_main") return "JEE MAIN";
    if (k === "jee_advanced") return "JEE ADV";
    if (k === "jee_legacy") return "JEE LEGACY";
    return k.toUpperCase();
  };
  const jeeMainV = inv.byExam?.jee_main?.verified ?? 0;
  const jeeAdvV = inv.byExam?.jee_advanced?.verified ?? 0;
  const jeeLegV = inv.byExam?.jee_legacy?.verified ?? 0;
  const verifiedSub = `Main ${jeeMainV} · Adv ${jeeAdvV}${jeeLegV > 0 ? ` · Legacy ${jeeLegV}` : ""} · NEET ${inv.byExam?.neet?.verified || 0} · CET ${inv.byExam?.mhtcet?.verified || 0}`;

  panel.innerHTML = `
    <div class="adm2-view-head">
      <div>
        <p class="adm2-kicker">MODULE 07 · CONNECTIVITY &amp; INCIDENTS</p>
        <h1 class="adm2-title">System Health &amp; Operational Events</h1>
        <p class="adm2-subtitle">Live server-side Firestore connectivity check, sanitized operational incidents, and session expiry status.</p>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2SysPruneBtn">Prune Expired Sessions</button>
      </div>
    </div>

    <div class="adm2-section-label">Live Infrastructure Check</div>
    <div class="adm2-kpi-grid">
      ${kpiCard("Firestore Ping", db.ok ? "Reachable" : "Error", db.detail || "", db.ok ? "emerald" : "red")}
      ${kpiCard("Ping Latency", formatLatencyMs(db.latencyMs), `Checked ${formatDateTime(db.checkedAt)}`)}
      ${kpiCard("Total Sessions", fmtNum(sess.total), "sessions collection")}
      ${kpiCard("Expired (>24h)", fmtNum(sess.expiredOlderThan24h), "Eligible for prune", sess.expiredOlderThan24h > 0 ? "amber" : "emerald")}
      ${kpiCard("Incidents (24h)", fmtNum(sum.last24h), `Errors: ${fmtNum(sev.error)} · Warns: ${fmtNum(sev.warn)}`, sev.error > 0 || sev.critical > 0 ? "red" : "")}
    </div>

    <div class="adm2-section-label">Recent Sanitized Operational Incidents (Latest 50)</div>
    ${
      incidents.length === 0
        ? renderEmptyState("No sanitized operational incidents recorded yet.", "HTTP 429 and 5xx AI/API incidents are logged automatically here without secrets or stack traces.")
        : `<div class="adm2-table-wrap"><table class="adm2-table"><thead><tr><th>Time</th><th>Severity</th><th>Category</th><th>Route</th><th>Status</th><th>Sanitized Message</th></tr></thead><tbody>${incidents
            .map(
              (ev) => `<tr><td style="white-space:nowrap;">${esc(formatDateTime(ev.timestamp))}</td><td>${sevBadge(ev.severity)}</td><td>${esc(ev.category)}</td><td>${esc(ev.route || "—")}</td><td>${esc(ev.status)}</td><td>${esc(ev.message)}</td></tr>`
            )
            .join("")}</tbody></table></div>`
    }

    ${
      lims.length > 0
        ? `<div class="adm2-callout is-warn"><strong>Monitoring Limitations</strong><ul>${lims.map((l) => `<li>${esc(l)}</li>`).join("")}</ul></div>`
        : ""
    }
  `;

  panel.querySelector("#adm2SysPruneBtn")?.addEventListener("click", () => {
    document.getElementById("pruneSessionsBtn")?.click();
  });
}

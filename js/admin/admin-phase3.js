/**
 * Paper Admin Dashboard 2.0 — Phase 3 Grant & Impact Reports.
 * Privacy-safe, evidence-backed reporting with anonymized CSV & printable PDF (@media print).
 * Node-safe: pure CSV builders exported for offline testing; zero static CDN/Firebase imports.
 */
import { esc, formatDateTime, renderEmptyState } from "./admin-shell.js";

function fmtNum(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  return Number(val).toLocaleString("en-IN");
}

function fmtPct(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  return `${Number(val)}%`;
}

function kpiCard(label, value, sub = "", tone = "") {
  return `
    <div class="adm2-kpi-card">
      <span class="adm2-kpi-label">${esc(label)}</span>
      <span class="adm2-kpi-value ${tone ? `is-${esc(tone)}` : ""}">${esc(value)}</span>
      ${sub ? `<span class="adm2-kpi-sub">${esc(sub)}</span>` : ""}
    </div>`;
}

/**
 * Neutralize spreadsheet formula injection and properly quote CSV cells.
 */
export function csvSafeCell(val) {
  const s = String(val ?? "");
  const neutralized = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

/**
 * Build strictly aggregated, PII-free CSV text for grant & impact reporting.
 */
export function buildGrantReportCsv(data = {}) {
  const rows = [["Section", "Metric", "Value", "Notes"]];
  const pt = data.productTraction || {};
  const ea = data.educationalActivity || {};
  const pe = data.pilotEvaluation || {};
  const sf = data.studentFeedback || {};

  rows.push(["Report Metadata", "Generated At", new Date(data.generatedAt || Date.now()).toISOString(), "UTC timestamp"]);
  rows.push(["Report Metadata", "Period Key", data.range?.rangeKey || "30d", "IST aligned"]);
  rows.push(["Report Metadata", "PII Included", "NO", "Aggregated metrics only"]);

  rows.push(["Product Traction", "Total Registered Users", pt.totalRegistered ?? "", ""]);
  rows.push(["Product Traction", "New Registrations (Period)", pt.newRegistrations ?? "", "Users with explicit registration date"]);
  rows.push(["Product Traction", "Active Users (Period)", pt.activeUsers ?? "", "Meaningful learning actions only"]);
  rows.push(["Product Traction", "Returning Users (Period)", pt.returningUsers ?? "", "Active >=2 days or registered prior to period"]);
  rows.push(["Product Traction", "Tests Generated", pt.testsGenerated ?? "", ""]);
  rows.push(["Product Traction", "Tests Attempted", pt.testsAttempted ?? "", ""]);
  rows.push(["Product Traction", "Tests Completed", pt.testsCompleted ?? "", ""]);
  rows.push(["Product Traction", "Completion Rate (%)", pt.completionRate ?? "Unavailable", "Completed / attempted"]);

  for (const [exam, cnt] of Object.entries(ea.byExam || {})) {
    rows.push(["Educational Activity", `Generated Tests - ${exam.toUpperCase()}`, cnt, ""]);
  }
  for (const s of ea.bySubject || []) {
    rows.push(["Subject Activity", s.subject, s.attemptedQs ?? 0, `Entries: ${s.examEntries ?? 0}; Accuracy: ${s.accuracy ?? "N/A"}%`]);
  }

  rows.push(["Pilot Evaluation", "Repeat Participants (>=2 Tests)", pe.repeatParticipantCount ?? 0, pe.status || ""]);
  rows.push(["Pilot Evaluation", "Baseline Avg Accuracy (%)", pe.baselineAvgAccuracy ?? "Insufficient sample", "First completed test in period"]);
  rows.push(["Pilot Evaluation", "Follow-Up Avg Accuracy (%)", pe.followupAvgAccuracy ?? "Insufficient sample", "Latest completed test in period"]);

  rows.push(["Student Feedback", "Feedback Response Count", sf.responseCount ?? 0, ""]);
  rows.push(["Student Feedback", "Average Rating", sf.avgRating ?? "N/A", "Out of 5"]);
  for (const cat of sf.byCategory || []) {
    rows.push(["Feedback Categories", cat.category, cat.count, ""]);
  }

  for (const [defTerm, defText] of data.metricDefinitions || []) {
    rows.push(["Definition", defTerm, defText, ""]);
  }
  for (const lim of data.limitations || []) {
    rows.push(["Data Limitation", lim, "", ""]);
  }

  return rows.map((r) => r.map(csvSafeCell).join(",")).join("\n");
}

function triggerCsvDownload(csvText, rangeKey) {
  const blob = new Blob([csvText], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `paper-ai-grant-report-${String(rangeKey || "30d").replace(/[^a-z0-9_-]/gi, "")}-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function renderGrantReport(panel, data) {
  const pt = data.productTraction || {};
  const ea = data.educationalActivity || {};
  const pe = data.pilotEvaluation || {};
  const sf = data.studentFeedback || {};
  const defs = Array.isArray(data.metricDefinitions) ? data.metricDefinitions : [];
  const lims = Array.isArray(data.limitations) ? data.limitations : [];
  const excerpts = Array.isArray(sf.publicExcerpts) ? sf.publicExcerpts : [];
  const subjects = Array.isArray(ea.bySubject) ? ea.bySubject : [];
  const categories = Array.isArray(sf.byCategory) ? sf.byCategory : [];

  panel.innerHTML = `
    <div class="adm2-view-head">
      <div>
        <p class="adm2-kicker">MODULE 08 · EVIDENCE &amp; IMPACT SUMMARY (${esc(String(data.range?.rangeKey || "30d").toUpperCase())})</p>
        <h1 class="adm2-title">Grant &amp; Impact Reports</h1>
        <p class="adm2-subtitle">Generated ${esc(formatDateTime(data.generatedAt))} · Aggregated, PII-free evidence ready for startup grants and pilot reviews.</p>
      </div>
      <div class="adm2-no-print" style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2GrantCsvBtn">Export Anonymized CSV</button>
        <button type="button" class="adm2-btn" id="adm2GrantPdfBtn">Print / Save PDF</button>
      </div>
    </div>

    <div class="adm2-callout">
      <strong>Privacy Notice:</strong> This report contains aggregate counts only — no student names, email addresses, UIDs, or individual dossiers are exported.
    </div>

    <div class="adm2-section-label">A. Observed Product Traction</div>
    <div class="adm2-kpi-grid">
      ${kpiCard("Total Registered", fmtNum(pt.totalRegistered), "All-time accounts")}
      ${kpiCard("New Registrations", fmtNum(pt.newRegistrations), "In selected period", "emerald")}
      ${kpiCard("Active Users", fmtNum(pt.activeUsers), "Meaningful actions only", "blue")}
      ${kpiCard("Returning Users", fmtNum(pt.returningUsers), "Repeat or prior-cohort")}
      ${kpiCard("Tests Generated", fmtNum(pt.testsGenerated), "In selected period")}
      ${kpiCard("Tests Completed", fmtNum(pt.testsCompleted), `Completion rate: ${fmtPct(pt.completionRate)}`, "emerald")}
    </div>

    <div class="adm2-section-label">B. Educational Activity Breakdown</div>
    <div class="adm2-kpi-grid">
      ${kpiCard("JEE Generated", fmtNum(ea.byExam?.jee), "Selected period")}
      ${kpiCard("NEET Generated", fmtNum(ea.byExam?.neet), "Selected period")}
      ${kpiCard("MHT-CET Generated", fmtNum(ea.byExam?.mhtcet), "Selected period")}
    </div>
    ${
      subjects.length > 0
        ? `<div class="adm2-table-wrap" style="margin-top:10px;"><table class="adm2-table"><thead><tr><th>Subject</th><th>Exam Entries</th><th>Questions Attempted</th><th>Aggregate Accuracy</th></tr></thead><tbody>${subjects
            .map((s) => `<tr><td><strong>${esc(s.subject)}</strong></td><td>${fmtNum(s.examEntries)}</td><td>${fmtNum(s.attemptedQs)}</td><td>${fmtPct(s.accuracy)}</td></tr>`)
            .join("")}</tbody></table></div>`
        : `<div style="margin-top:10px;">${renderEmptyState("No completed subject activity in this period.")}</div>`
    }

    <div class="adm2-section-label">C. Pilot Evaluation (Observational Only — Non-Causal)</div>
    <div class="adm2-kpi-grid">
      ${kpiCard("Repeat Participants", fmtNum(pe.repeatParticipantCount), "Students w/ >=2 completed tests")}
      ${kpiCard("Baseline Avg Accuracy", pe.baselineAvgAccuracy != null ? `${pe.baselineAvgAccuracy}%` : "Insufficient", "First test in period")}
      ${kpiCard("Follow-Up Avg Accuracy", pe.followupAvgAccuracy != null ? `${pe.followupAvgAccuracy}%` : "Insufficient", "Latest test in period")}
    </div>
    <div class="adm2-callout is-warn">${esc(pe.note || "")}</div>

    <div class="adm2-section-label">D. Student Feedback Summary</div>
    <div class="adm2-kpi-grid">
      ${kpiCard("Feedback Responses", fmtNum(sf.responseCount), "In selected period")}
      ${kpiCard("Average Rating", sf.avgRating != null ? `${sf.avgRating} / 5` : "—", "Verified submissions", "amber")}
    </div>
    ${
      categories.length > 0
        ? `<div class="adm2-table-wrap" style="margin-top:10px;"><table class="adm2-table"><thead><tr><th>Feedback Category</th><th>Responses</th></tr></thead><tbody>${categories
            .map((c) => `<tr><td>${esc(c.category)}</td><td>${fmtNum(c.count)}</td></tr>`)
            .join("")}</tbody></table></div>`
        : ""
    }
    ${
      excerpts.length > 0
        ? `<div class="adm2-card" style="margin-top:10px;"><div class="adm2-chart-head"><h3 class="adm2-chart-title">Anonymized Feedback Excerpts (Public Opt-In Only)</h3><span class="adm2-chart-meta">allowPublic == true</span></div><ul style="margin:0;padding-left:18px;font-family:'Source Serif 4',serif;font-size:12.5px;line-height:1.6;">${excerpts
            .map((ex) => `<li>"${esc(ex.excerpt)}" <span style="font-family:'IBM Plex Mono',monospace;font-size:10px;color:#5b6472;">(${ex.rating ? `${ex.rating}/5 · ` : ""}${esc(ex.category)})</span></li>`)
            .join("")}</ul></div>`
        : `<div style="margin-top:10px;">${renderEmptyState("No public-opted-in feedback excerpts in this period.")}</div>`
    }

    <div class="adm2-section-label">E. Metric Definitions</div>
    <div class="adm2-table-wrap">
      <table class="adm2-table">
        <thead><tr><th>Term</th><th>Definition</th></tr></thead>
        <tbody>${defs.map(([k, v]) => `<tr><td><strong>${esc(k)}</strong></td><td>${esc(v)}</td></tr>`).join("")}</tbody>
      </table>
    </div>

    <div class="adm2-callout is-warn">
      <strong>Data Limitations &amp; Honest Framing</strong>
      <ul>${lims.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
    </div>
  `;

  panel.querySelector("#adm2GrantCsvBtn")?.addEventListener("click", () => {
    const csv = buildGrantReportCsv(data);
    triggerCsvDownload(csv, data.range?.rangeKey);
  });
  panel.querySelector("#adm2GrantPdfBtn")?.addEventListener("click", () => {
    window.print();
  });
}

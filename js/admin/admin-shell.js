/**
 * Paper Admin Dashboard 2.0 — Collapsible 9-Module Shell & UI Primitives.
 * Node-safe: no static Firebase/CDN imports; DOM helpers guard against SSR/Node.
 */

export const ADMIN_MODULES = [
  { id: "overview", group: "core", label: "Executive Overview", badge: "", phase: 1, icon: "grid" },
  { id: "students", group: "core", label: "Student Directory", badge: "", phase: 1, icon: "users" },
  { id: "engagement", group: "core", label: "Engagement & Retention", badge: "", phase: 1, icon: "pulse" },
  { id: "assessments", group: "core", label: "Test & Assessments", badge: "", phase: 1, icon: "chart" },
  { id: "question-bank", group: "intel", label: "Question Bank Intel", badge: "", phase: 2, icon: "layers" },
  { id: "ai-infra", group: "intel", label: "AI & Infrastructure", badge: "", phase: 2, icon: "cpu" },
  { id: "system-health", group: "intel", label: "System Health", badge: "", phase: 2, icon: "shield" },
  { id: "grants", group: "reports", label: "Grant & Impact Reports", badge: "", phase: 3, icon: "file" },
  { id: "audit", group: "reports", label: "Security & Audit Logs", badge: "", phase: 1, icon: "lock" },
  { id: "feedback", group: "ops", label: "Feedback Queue", badge: "", phase: 0, icon: "chat" },
  { id: "testimonials", group: "ops", label: "Testimonials", badge: "", phase: 0, icon: "star" },
  { id: "integrity", group: "ops", label: "Integrity Queue", badge: "", phase: 0, icon: "flag" },
];

export const DATE_RANGES = [
  { key: "today", label: "Today" },
  { key: "7d", label: "7D" },
  { key: "30d", label: "30D" },
  { key: "90d", label: "90D" },
  { key: "all", label: "All" },
  { key: "custom", label: "Custom" },
];

const SVG_ICONS = {
  grid: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  pulse: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
  chart: '<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>',
  layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  cpu: '<rect x="4" y="4" width="16" height="16" rx="0"/><rect x="9" y="9" width="6" height="6"/><line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/><line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
  lock: '<rect x="3" y="11" width="18" height="11"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/>',
  menu: '<line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="18" x2="21" y2="18"/>',
  collapse: '<polyline points="15 18 9 12 15 6"/>',
  expand: '<polyline points="9 18 15 12 9 6"/>',
};

function iconSvg(name, cls = "adm2-nav-icon") {
  const path = SVG_ICONS[name] || SVG_ICONS.grid;
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true">${path}</svg>`;
}

export function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatDateTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "—";
  try {
    return new Date(n).toLocaleString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return new Date(n).toLocaleString();
  }
}

export function formatShortDate(dateKey) {
  const s = String(dateKey || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const [, m, d] = s.split("-");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d} ${months[Math.max(0, Number(m) - 1)] || m}`;
}

export function formatCompactDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n < 60) return `${Math.round(n)}s`;
  const m = Math.floor(n / 60);
  const s = Math.round(n % 60);
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function getChartThemeColors() {
  const isDark =
    typeof document !== "undefined" &&
    (document.documentElement.classList.contains("dark") ||
      document.body.classList.contains("dark"));
  return {
    isDark,
    text: isDark ? "#CBD5E1" : "#334155",
    grid: isDark ? "rgba(148, 163, 184, 0.16)" : "rgba(11, 29, 51, 0.08)",
    blue: isDark ? "#60A5FA" : "#1D4ED8",
    navy: isDark ? "#E2E8F0" : "#0B1D33",
    emerald: isDark ? "#34D399" : "#047857",
    red: isDark ? "#F87171" : "#C83E37",
    amber: isDark ? "#FBBF24" : "#D97706",
    slate: isDark ? "#64748B" : "#94A3B8",
  };
}

export function renderSkeletonCards(count = 6) {
  return `<div class="adm2-kpi-grid" aria-busy="true" aria-label="Loading analytics">${Array.from(
    { length: count },
    () => `<div class="adm2-skeleton"></div>`
  ).join("")}</div>`;
}

export function renderEmptyState(message, hint = "") {
  return `<div class="adm2-empty"><strong>${esc(message)}</strong>${
    hint ? `<div style="margin-top:6px;">${esc(hint)}</div>` : ""
  }</div>`;
}

export function renderErrorState(message, retryAttr = "data-adm2-retry") {
  return `<div class="adm2-callout is-error" role="alert"><strong>Could not load module:</strong> ${esc(
    message
  )} <button type="button" class="adm2-btn adm2-btn-secondary" style="margin-left:8px;" ${esc(
    retryAttr
  )}>Retry</button></div>`;
}

export function heatClass(pct) {
  if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) return "adm2-heat-0";
  const v = Number(pct);
  if (v >= 50) return "adm2-heat-4";
  if (v >= 30) return "adm2-heat-3";
  if (v >= 15) return "adm2-heat-2";
  if (v > 0) return "adm2-heat-1";
  return "adm2-heat-0";
}

function renderGroupButtons(groupKey, activeModule) {
  return ADMIN_MODULES.filter((m) => m.group === groupKey)
    .map(
      (m) => `
      <button type="button" class="adm2-nav-btn" data-adm2-nav="${esc(m.id)}" ${
        m.id === activeModule ? 'aria-current="page"' : ""
      } title="${esc(m.label)}">
        ${iconSvg(m.icon)}
        <span class="adm2-nav-label">${esc(m.label)}</span>
        ${m.badge ? `<span class="adm2-nav-pill">${esc(m.badge)}</span>` : ""}
      </button>`
    )
    .join("");
}

/**
 * Mount collapsible 9-module sidebar + global date-range bar around the existing <main>.
 * Returns control API without removing or breaking any existing DOM node IDs.
 */
export function createAdminShell({ onNavigate, onRangeChange, onRefresh } = {}) {
  if (typeof document === "undefined") return null;
  const mainEl = document.querySelector("main");
  const headerEl = document.querySelector("header");
  if (!mainEl || document.getElementById("adm2Shell")) return null;

  const STORAGE_KEY = "paper_admin_sidebar_collapsed";
  let collapsed = false;
  try {
    collapsed = localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    collapsed = false;
  }

  let activeModule = "overview";
  let rangeKey = "30d";
  let dateFrom = "";
  let dateTo = "";

  // Build wrapper around existing <main>
  const shell = document.createElement("div");
  shell.id = "adm2Shell";
  shell.className = "adm2-shell";

  const scrim = document.createElement("div");
  scrim.className = "adm2-scrim";
  scrim.id = "adm2Scrim";

  const sidebar = document.createElement("aside");
  sidebar.id = "adm2Sidebar";
  sidebar.className = `adm2-sidebar${collapsed ? " adm2-collapsed" : ""}`;
  sidebar.setAttribute("aria-label", "Admin Dashboard Navigation");
  sidebar.innerHTML = `
    <div class="adm2-sidebar-head">
      <span class="adm2-sidebar-title">Paper Admin 2.0</span>
      <button type="button" id="adm2CollapseBtn" class="adm2-icon-btn" aria-label="Toggle sidebar width" aria-expanded="${String(!collapsed)}">
        ${iconSvg(collapsed ? "expand" : "collapse", "adm2-nav-icon")}
      </button>
    </div>
    <nav class="adm2-nav-group" aria-label="Core Analytics">
      <div class="adm2-nav-group-label">Core Platform</div>
      ${renderGroupButtons("core", activeModule)}
    </nav>
    <nav class="adm2-nav-group" aria-label="Intelligence Modules">
      <div class="adm2-nav-group-label">Intelligence</div>
      ${renderGroupButtons("intel", activeModule)}
    </nav>
    <nav class="adm2-nav-group" aria-label="Governance & Reports">
      <div class="adm2-nav-group-label">Reports &amp; Governance</div>
      ${renderGroupButtons("reports", activeModule)}
    </nav>
    <nav class="adm2-nav-group" aria-label="Existing Operations">
      <div class="adm2-nav-group-label">Operations</div>
      ${renderGroupButtons("ops", activeModule)}
    </nav>
    <div class="adm2-sidebar-foot">
      All 9 Modules Live · Real Data Only<br/>
      Server-verified admin access
    </div>
  `;

  const workspace = document.createElement("div");
  workspace.className = "adm2-workspace";

  const topbar = document.createElement("div");
  topbar.className = "adm2-topbar";
  topbar.id = "adm2Topbar";
  topbar.innerHTML = `
    <div class="adm2-range-group" role="group" aria-label="Reporting Date Range">
      <button type="button" id="adm2MobileMenuBtn" class="adm2-mobile-menu-btn" aria-label="Open admin menu" aria-expanded="false">
        ${iconSvg("menu", "adm2-nav-icon")}
        <span>Menu</span>
      </button>
      ${DATE_RANGES.map(
        (r) =>
          `<button type="button" class="adm2-range-btn" data-adm2-range="${esc(r.key)}" aria-pressed="${String(
            r.key === rangeKey
          )}">${esc(r.label)}</button>`
      ).join("")}
      <span id="adm2CustomDates" class="adm2-custom-dates hidden">
        <input id="adm2DateFrom" type="date" class="adm2-input" aria-label="Start date" />
        <span style="font-family:'IBM Plex Mono',monospace;font-size:10px;color:#5b6472;">to</span>
        <input id="adm2DateTo" type="date" class="adm2-input" aria-label="End date" />
        <button type="button" id="adm2ApplyCustomDate" class="adm2-btn">Apply</button>
      </span>
    </div>
    <div class="adm2-meta-right">
      <span id="adm2LastUpdated">Updated: —</span>
      <button type="button" id="adm2RefreshBtn" class="adm2-btn adm2-btn-secondary">Refresh View</button>
    </div>
  `;

  mainEl.parentNode.insertBefore(shell, mainEl);
  shell.appendChild(scrim);
  shell.appendChild(sidebar);
  shell.appendChild(workspace);
  workspace.appendChild(topbar);
  workspace.appendChild(mainEl);

  if (headerEl) {
    headerEl.style.zIndex = "35";
  }
  document.body.classList.add("adm2-mounted");

  const closeMobile = () => {
    sidebar.classList.remove("is-mobile-open");
    scrim.classList.remove("is-open");
    const mb = document.getElementById("adm2MobileMenuBtn");
    if (mb) mb.setAttribute("aria-expanded", "false");
  };

  const openMobile = () => {
    sidebar.classList.add("is-mobile-open");
    scrim.classList.add("is-open");
    const mb = document.getElementById("adm2MobileMenuBtn");
    if (mb) mb.setAttribute("aria-expanded", "true");
  };

  document.getElementById("adm2MobileMenuBtn")?.addEventListener("click", () => {
    if (sidebar.classList.contains("is-mobile-open")) closeMobile();
    else openMobile();
  });

  scrim.addEventListener("click", closeMobile);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && sidebar.classList.contains("is-mobile-open")) closeMobile();
  });

  document.getElementById("adm2CollapseBtn")?.addEventListener("click", (e) => {
    collapsed = !collapsed;
    sidebar.classList.toggle("adm2-collapsed", collapsed);
    const btn = e.currentTarget;
    btn.setAttribute("aria-expanded", String(!collapsed));
    btn.innerHTML = iconSvg(collapsed ? "expand" : "collapse", "adm2-nav-icon");
    try {
      localStorage.setItem(STORAGE_KEY, collapsed ? "1" : "0");
    } catch {
      // ignore storage quota errors
    }
  });

  sidebar.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-adm2-nav]");
    if (!btn) return;
    const mod = btn.dataset.adm2Nav;
    setActiveModule(mod);
    closeMobile();
    if (typeof onNavigate === "function") onNavigate(mod);
  });

  const customWrap = document.getElementById("adm2CustomDates");
  topbar.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-adm2-range]");
    if (!btn) return;
    const key = btn.dataset.adm2Range;
    rangeKey = key;
    topbar.querySelectorAll("[data-adm2-range]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.adm2Range === key));
    });
    if (customWrap) customWrap.classList.toggle("hidden", key !== "custom");
    if (key !== "custom" && typeof onRangeChange === "function") {
      onRangeChange({ rangeKey, dateFrom: "", dateTo: "" });
    }
  });

  document.getElementById("adm2ApplyCustomDate")?.addEventListener("click", () => {
    dateFrom = document.getElementById("adm2DateFrom")?.value || "";
    dateTo = document.getElementById("adm2DateTo")?.value || "";
    if (typeof onRangeChange === "function") {
      onRangeChange({ rangeKey: "custom", dateFrom, dateTo });
    }
  });

  document.getElementById("adm2RefreshBtn")?.addEventListener("click", () => {
    if (typeof onRefresh === "function") onRefresh();
  });

  function setActiveModule(mod) {
    activeModule = mod;
    sidebar.querySelectorAll("[data-adm2-nav]").forEach((b) => {
      if (b.dataset.adm2Nav === mod) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
  }

  function setLastUpdated(ts) {
    const el = document.getElementById("adm2LastUpdated");
    if (el) el.textContent = `Updated: ${formatDateTime(ts)}`;
  }

  function getRangeState() {
    return { rangeKey, dateFrom, dateTo };
  }

  function setBadge(modId, count) {
    const btn = sidebar.querySelector(`[data-adm2-nav="${modId}"]`);
    if (!btn) return;
    let pill = btn.querySelector(".adm2-nav-pill");
    const n = Number(count) || 0;
    if (n <= 0) {
      if (pill && pill.classList.contains("is-alert")) pill.remove();
      return;
    }
    if (!pill) {
      pill = document.createElement("span");
      pill.className = "adm2-nav-pill is-alert";
      btn.appendChild(pill);
    }
    pill.textContent = String(n > 99 ? "99+" : n);
  }

  return {
    mainEl,
    topbar,
    setActiveModule,
    setLastUpdated,
    getRangeState,
    setBadge,
    getActiveModule: () => activeModule,
  };
}

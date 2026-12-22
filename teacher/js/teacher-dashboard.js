import { onAuth, signInWithGoogle, signOutUser } from "/js/firebase-init.js";
import { escapeHtml } from "/js/ui.js";
import { UX_STRINGS } from "/js/ux-strings.js";
import {
  renderLoadingSkeleton,
  renderStaleDataBar,
} from "/js/ui-states.js";
import { renderMascot } from "/js/mascot.js";
import { renderTeacherShell, bindTeacherAuthHeader } from "./teacher-shell.js";
import { teacherApiGet } from "./teacher-api.js";
import { TEACHER_WEEKLY_TEST_LIMIT, TEACHER_WEEKLY_AI_GEN_LIMIT } from "./teacher-config.js";
import {
  examBadgeMeta,
  testStatusBadgeHtml,
  formatShortDateTime,
  copyShareUrl,
  renderTeacherAccessDenied,
  openTestHref,
} from "./teacher-ui-helpers.js";

renderTeacherShell({ activeTab: "dashboard", maxWidthClass: "max-w-6xl", showSidebar: true });

const signedOutEl = document.getElementById("dashSignedOut");
const loadingEl = document.getElementById("dashLoading");
const errorEl = document.getElementById("dashError");
const errorMsgEl = document.getElementById("dashErrorMsg");
const gateEl = document.getElementById("dashApprovalGate");
const workspaceEl = document.getElementById("dashWorkspace");

const signedOutMascot = document.getElementById("dashSignedOutMascot");
if (signedOutMascot) renderMascot(signedOutMascot, "waving", { width: 76, height: 88 });
const emptyMascot = document.getElementById("dashEmptyMascot");
if (emptyMascot) renderMascot(emptyMascot, "writing", { width: 120, height: 92 });

let currentUser = null;

async function handleSignIn() {
  try {
    await signInWithGoogle();
  } catch (err) {
    console.error("Sign in error:", err?.message || "auth_error");
  }
}

document.getElementById("dashSignInBtn")?.addEventListener("click", handleSignIn);
document.getElementById("dashRetryBtn")?.addEventListener("click", () => {
  if (currentUser) loadDashboard();
});

function renderDashboard(data) {
  const s = data?.summary || {};
  const t = data?.teacher || {};
  const q = data?.quota || {};
  const testsQ = q.testsCreated || { used: 0, limit: TEACHER_WEEKLY_TEST_LIMIT, remaining: TEACHER_WEEKLY_TEST_LIMIT };
  const aiQ = q.aiGenerations || { used: 0, limit: TEACHER_WEEKLY_AI_GEN_LIMIT, remaining: TEACHER_WEEKLY_AI_GEN_LIMIT };
  const recent = Array.isArray(data?.recentActivity) ? data.recentActivity : [];
  const tests = Array.isArray(data?.tests) ? data.tests : [];

  document.getElementById("dashWelcomeSub").textContent =
    t.institute ? `${t.name || "Educator"} · ${t.institute}` : `${t.name || "Approved Educator"} · Teacher Workspace`;

  const quotaLineEl = document.getElementById("dashWeeklyQuotaLine");
  if (quotaLineEl) {
    quotaLineEl.textContent =
      `Weekly limit: ${testsQ.used}/${testsQ.limit} tests created (${testsQ.remaining} left) · ${aiQ.used}/${aiQ.limit} AI generations (${aiQ.remaining} left)`;
    quotaLineEl.classList.toggle("text-examred", testsQ.remaining === 0);
  }

  document.getElementById("kpiLive").textContent = String(s.live || 0);
  document.getElementById("kpiScheduled").textContent = String(s.scheduled || 0);
  document.getElementById("kpiDrafts").textContent = String(s.draft || 0);
  document.getElementById("kpiClosed").textContent = String(s.closed || 0);
  document.getElementById("kpiAttempts").textContent = String(s.totalAttempts || 0);
  document.getElementById("kpiAvgScore").textContent =
    s.avgScoreAcrossTests !== null && s.avgScoreAcrossTests !== undefined ? `${s.avgScoreAcrossTests}%` : "—";

  const emptyEl = document.getElementById("dashEmptyState");
  const listEl = document.getElementById("dashRecentList");
  emptyEl?.classList.toggle("hidden", tests.length > 0);
  if (tests.length === 0) {
    listEl?.replaceChildren();
    return;
  }

  const testById = new Map(tests.map((x) => [x.id, x]));
  listEl.innerHTML = recent
    .map((item) => {
      const full = testById.get(item.testId) || item;
      const badge = examBadgeMeta(full.exam);
      const canCopy = Boolean(full.shareCode && full.linkEnabled !== false && full.status !== "draft" && full.status !== "archived");

      return `
        <article class="bg-white border-2 border-ink p-md paper-card-shadow flex flex-col sm:flex-row sm:items-center justify-between gap-md">
          <div class="min-w-0 space-y-xs">
            <div class="flex flex-wrap items-center gap-xs">
              <span class="font-label text-[10px] border px-2 py-0.5 uppercase font-bold ${badge.cls}">${badge.label}</span>
              ${testStatusBadgeHtml(full.status)}
              <span class="font-mono text-[11px] text-pencil">${full.questionCount || 0} Qs &middot; ${full.counts?.submitted || 0} submitted</span>
            </div>
            <h3 class="font-display text-title-md text-ink truncate">${escapeHtml(full.title)}</h3>
            <p class="font-mono text-[11px] text-pencil">Updated ${escapeHtml(formatShortDateTime(full.updatedAt || full.createdAt))}</p>
          </div>
          <div class="flex flex-wrap items-center gap-xs shrink-0">
            ${canCopy ? `<button type="button" data-copy-code="${escapeHtml(full.shareCode)}" class="paper-btn-secondary py-1.5 px-3 text-xs">Copy Link</button>` : ""}
            <a href="${openTestHref(full)}" class="paper-btn-primary py-1.5 px-3 text-xs">${full.status === "draft" ? "Edit Draft" : "Manage & Results"}</a>
          </div>
        </article>`;
    })
    .join("");
}

document.getElementById("dashRecentList")?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-copy-code]");
  if (btn) copyShareUrl(btn.dataset.copyCode);
});

function ensureDashStaleBarEl() {
  let el = document.getElementById("dashStaleBar");
  if (!el && workspaceEl) {
    el = document.createElement("div");
    el.id = "dashStaleBar";
    el.className = "hidden";
    workspaceEl.prepend(el);
  }
  return el;
}

async function loadDashboard() {
  loadingEl?.classList.remove("hidden");
  renderLoadingSkeleton(loadingEl, { label: "Loading teacher dashboard metrics...", rows: 3, variant: "cards" });
  errorEl?.classList.add("hidden");
  gateEl?.classList.add("hidden");
  workspaceEl?.classList.add("hidden");

  try {
    const res = await teacherApiGet("/api/teacher/teacher-tests-list");
    renderDashboard(res);
    loadingEl?.classList.add("hidden");
    loadingEl?.removeAttribute("aria-busy");
    workspaceEl?.classList.remove("hidden");
    renderStaleDataBar(ensureDashStaleBarEl(), {
      fetchedAt: Date.now(),
      onRefresh: () => loadDashboard(),
    });
  } catch (err) {
    loadingEl?.classList.add("hidden");
    loadingEl?.removeAttribute("aria-busy");
    if (Number(err?.status) === 403 || Number(err?.status) === 401) {
      renderTeacherAccessDenied(gateEl, err, { onRetrySignIn: handleSignIn });
    } else {
      errorMsgEl.textContent = err?.message || "Could not load your Teacher Dashboard.";
      errorEl?.classList.remove("hidden");
    }
  }
}

onAuth((user) => {
  currentUser = user || null;
  bindTeacherAuthHeader(user, { signInFn: handleSignIn, signOutFn: () => signOutUser() });
  if (user) {
    signedOutEl?.classList.add("hidden");
    loadDashboard();
  } else {
    loadingEl?.classList.add("hidden");
    errorEl?.classList.add("hidden");
    gateEl?.classList.add("hidden");
    workspaceEl?.classList.add("hidden");
    signedOutEl?.classList.remove("hidden");
  }
});

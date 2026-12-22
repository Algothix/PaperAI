import { escapeHtml, showToast } from "/js/ui.js";
import { renderPermissionDeniedState } from "/js/ui-states.js";

export function examBadgeMeta(examKey) {
  const k = String(examKey || "").toLowerCase();
  if (k === "neet") return { label: "NEET UG", cls: "border-examred bg-examred/5 text-examred" };
  if (k === "mhtcet") return { label: "MHT-CET", cls: "border-emerald bg-emerald-tint text-ink" };
  return { label: "JEE", cls: "border-jeeblue bg-jeeblue/5 text-jeeblue" };
}

export function testStatusBadgeHtml(status) {
  const st = String(status || "draft").toLowerCase();
  const map = {
    live: { label: "Live", cls: "teacher-status-approved", icon: "play_arrow" },
    scheduled: { label: "Scheduled", cls: "teacher-status-pending", icon: "schedule" },
    draft: { label: "Draft", cls: "border-gridline bg-paper text-pencil", icon: "edit_document" },
    closed: { label: "Closed", cls: "border-ink bg-white text-ink", icon: "lock" },
    archived: { label: "Archived", cls: "border-gridline bg-paper text-pencil opacity-75", icon: "inventory_2" },
  };
  const info = map[st] || map.draft;
  return `<span class="teacher-status-badge ${info.cls}"><span class="material-symbols-outlined text-[12px]" aria-hidden="true">${info.icon}</span><span>${escapeHtml(info.label)}</span></span>`;
}

export function formatShortDateTime(ms) {
  if (!ms) return "—";
  try {
    return new Date(Number(ms)).toLocaleString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "—";
  }
}

export function buildGuestShareUrl(shareCode) {
  if (!shareCode) return "";
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  return `${origin}/t/?c=${encodeURIComponent(shareCode)}`;
}

export async function copyShareUrl(shareCode) {
  const url = buildGuestShareUrl(shareCode);
  if (!url) return false;
  try {
    await navigator.clipboard.writeText(url);
    showToast("Student test link copied to clipboard.", "success", 2500);
    return true;
  } catch {
    showToast(`Share URL: ${url}`, "info", 4500);
    return false;
  }
}

export function renderTeacherAccessDenied(container, err, { onRetrySignIn = null } = {}) {
  if (!container) return;
  const status = Number(err?.status || 0);
  const code = String(err?.data?.code || "").toUpperCase();
  const isOwnerOnly = code.includes("OWNER") || code.includes("NOT_OWNER") || String(err?.message || "").toLowerCase().includes("own");
  const isSuspended = code.includes("SUSPENDED") || String(err?.message || "").toLowerCase().includes("suspend");
  renderPermissionDeniedState(container, {
    err,
    primaryLabel: status === 401 ? "Sign in again" : isSuspended ? "Open Profile" : "Open My Dashboard",
    primaryHref: status === 401 ? "" : isSuspended ? "/teacher/apply.html" : "/teacher/index.html",
    onPrimary: status === 401 && typeof onRetrySignIn === "function" ? onRetrySignIn : null,
    secondaryLabel: isOwnerOnly ? "Create New Test" : "Back to Home",
    secondaryHref: isOwnerOnly ? "/teacher/create.html" : "/",
  });
  container.classList.remove("hidden");
}

export function openTestHref(test) {
  if (!test) return "/teacher/tests.html";
  if (test.status === "draft") {
    return `/teacher/create.html?id=${encodeURIComponent(test.id)}`;
  }
  return `/teacher/test.html?id=${encodeURIComponent(test.id)}`;
}

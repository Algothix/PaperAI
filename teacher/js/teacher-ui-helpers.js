import { escapeHtml, showToast } from "/js/ui.js";
import { renderMascot } from "/js/mascot.js";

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

export function renderTeacherApprovalGate(container, err) {
  if (!container) return;
  const code = err?.data?.code || "TEACHER_NOT_APPROVED";
  const status = err?.data?.status || "";
  const isSuspended = code === "TEACHER_SUSPENDED";
  const isPending = status === "pending";

  const title = isSuspended
    ? "Teacher access suspended"
    : isPending
    ? "Application pending owner review"
    : "Teacher approval required";

  const desc = isSuspended
    ? "Your educator privileges are currently suspended and test links are paused."
    : isPending
    ? "Your teacher application has been received and is awaiting review by the Paper AI owner."
    : "Apply for an approved Paper AI educator account to create strict tests and share class links.";

  container.innerHTML = `
    <div class="bg-white border-2 border-ink p-2xl text-center paper-card-shadow max-w-xl mx-auto space-y-md">
      <div id="gateMascotSlot" class="flex justify-center"></div>
      <span class="font-label text-label-md text-examred uppercase tracking-widest">${escapeHtml(isSuspended ? "SUSPENDED" : isPending ? "PENDING REVIEW" : "EDUCATOR ACCESS")}</span>
      <h1 class="font-display text-headline-lg text-ink">${escapeHtml(title)}</h1>
      <p class="font-body text-body-md text-graphite">${escapeHtml(desc)}</p>
      <div class="flex flex-wrap justify-center gap-sm pt-xs">
        <a href="/teacher/apply.html" class="paper-btn-primary text-xs">${isPending ? "View Application Status" : "Open Teacher Application"}</a>
        <a href="/index.html" class="paper-btn-secondary text-xs">Back to Student App</a>
      </div>
    </div>`;
  const slot = container.querySelector("#gateMascotSlot");
  if (slot) renderMascot(slot, isPending ? "thinking" : "idle", { width: 88, height: 70 });
  container.classList.remove("hidden");
}

export function openTestHref(test) {
  if (!test) return "/teacher/tests.html";
  if (test.status === "draft") {
    return `/teacher/create.html?id=${encodeURIComponent(test.id)}`;
  }
  return `/teacher/test.html?id=${encodeURIComponent(test.id)}`;
}

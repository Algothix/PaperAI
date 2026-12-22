import { onAuth, signInWithGoogle, signOutUser } from "/js/firebase-init.js";
import { renderMascot } from "/js/mascot.js";
import {
  TEACHER_MAX_ACTIVE_TESTS,
  TEACHER_WEEKLY_TEST_LIMIT,
  TEACHER_WEEKLY_AI_GEN_LIMIT,
  TEACHER_RESULT_RETENTION_DAYS,
} from "./teacher-config.js";
import { renderTeacherShell, bindTeacherAuthHeader } from "./teacher-shell.js";
import { showToast, escapeHtml } from "/js/ui.js";
import { UX_STRINGS } from "/js/ux-strings.js";
import { openAccessibleModal, createIdempotencyKey, setButtonBusy } from "/js/ui-states.js";
import { teacherApiGet, teacherApiPost } from "./teacher-api.js";
import { formatShortDateTime, renderTeacherAccessDenied } from "./teacher-ui-helpers.js";

renderTeacherShell({ activeTab: "profile", maxWidthClass: "max-w-4xl", showSidebar: true });

const signedOutEl = document.getElementById("tProfSignedOut");
const loadingEl = document.getElementById("tProfLoading");
const gateEl = document.getElementById("tProfGate");
const errorEl = document.getElementById("tProfError");
const errorMsgEl = document.getElementById("tProfErrorMsg");
const workspaceEl = document.getElementById("tProfWorkspace");

const signedOutMascot = document.getElementById("tProfSignedOutMascot");
if (signedOutMascot) renderMascot(signedOutMascot, "waving", { width: 76, height: 88 });

let currentUser = null;

async function handleSignIn() {
  try {
    await signInWithGoogle();
  } catch (err) {
    console.error("Sign in error:", err?.message || "auth_error");
  }
}

document.getElementById("tProfSignInBtn")?.addEventListener("click", handleSignIn);
document.getElementById("tProfRetryBtn")?.addEventListener("click", () => {
  if (currentUser) loadTeacherProfile();
});

document.getElementById("tProfExportBtn")?.addEventListener("click", async () => {
  try {
    const data = await teacherApiGet("teacher-export-data");
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `paper-ai-teacher-export-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast("Teacher data JSON exported.", "success", 2500);
  } catch (err) {
    showToast(err?.message || "Export failed.", "error");
  }
});

document.getElementById("tProfPurgeBtn")?.addEventListener("click", async () => {
  try {
    const res = await teacherApiPost("teacher-purge-expired", {});
    showToast(
      `Cleanup complete: ${res?.sessionsDeleted || 0} expired session(s), ${res?.resultsPurged || 0} retention-expired result(s) purged.`,
      "success",
      3200
    );
  } catch (err) {
    showToast(err?.message || "Retention cleanup failed.", "error");
  }
});

document.getElementById("tProfDeleteDataBtn")?.addEventListener("click", (ev) => {
  const triggerBtn = ev.currentTarget;
  let modal = document.getElementById("tProfDeleteConfirmModal");
  if (modal) modal.remove();
  modal = document.createElement("div");
  modal.id = "tProfDeleteConfirmModal";
  modal.className = "fixed inset-0 z-50 bg-ink/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto";
  modal.innerHTML = `
    <div class="bg-paper border-2 border-examred max-w-md w-full p-6 paper-card-shadow space-y-4">
      <h3 id="tProfDelHeading" class="font-display text-headline-md text-ink">Delete all Teacher Platform data?</h3>
      <p class="font-body text-sm text-graphite leading-relaxed">
        This permanently deletes your Teacher Profile, created tests, drafts, invites, and student result summaries. Type <strong class="font-mono text-ink">DELETE</strong> to confirm.
      </p>
      <label class="block space-y-1">
        <span class="font-label text-[10px] text-pencil uppercase font-semibold">Type DELETE to confirm</span>
        <input id="tProfDelInput" type="text" autocomplete="off" class="w-full border-2 border-ink bg-white px-3 py-2 font-mono text-xs text-ink" />
      </label>
      <div class="flex flex-wrap justify-end gap-2 pt-2">
        <button type="button" id="tProfDelCancelBtn" class="paper-btn-secondary py-2 px-4 text-xs">${escapeHtml(UX_STRINGS.common.cancel)}</button>
        <button type="button" id="tProfDelExecBtn" disabled class="border-2 border-examred bg-examred text-white font-display font-bold text-xs uppercase px-4 py-2 opacity-50 cursor-not-allowed">Delete Teacher Data</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  const closeDelModal = openAccessibleModal(modal, {
    role: "alertdialog",
    ariaLabelledBy: "tProfDelHeading",
    initialFocusSelector: "#tProfDelCancelBtn",
    returnFocusTo: triggerBtn,
    onClose: () => modal.remove(),
  });
  const delInput = modal.querySelector("#tProfDelInput");
  const delExecBtn = modal.querySelector("#tProfDelExecBtn");
  modal.querySelector("#tProfDelCancelBtn")?.addEventListener("click", closeDelModal);
  delInput?.addEventListener("input", () => {
    const match = delInput.value.trim().toUpperCase() === "DELETE";
    delExecBtn.disabled = !match;
    delExecBtn.classList.toggle("opacity-50", !match);
    delExecBtn.classList.toggle("cursor-not-allowed", !match);
    delExecBtn.classList.toggle("cursor-pointer", match);
  });
  delExecBtn?.addEventListener("click", async () => {
    if (delInput.value.trim().toUpperCase() !== "DELETE") return;
    const restoreDel = setButtonBusy(delExecBtn, true, "Deleting...");
    try {
      await teacherApiPost("teacher-delete-account-data", { confirmText: "DELETE" }, { idempotencyKey: createIdempotencyKey("tpdel") });
      closeDelModal();
      showToast("Teacher Platform data deleted.", "info", 3000);
      window.location.href = "/teacher/apply.html";
    } catch (err) {
      restoreDel();
      showToast(err?.message || "Could not delete teacher data.", "error");
    }
  });
});

function renderProfile(data) {
  const t = data?.teacher || {};
  const s = data?.summary || {};
  const q = data?.quota || {};
  const testsQ = q.testsCreated || { used: 0, limit: TEACHER_WEEKLY_TEST_LIMIT, remaining: TEACHER_WEEKLY_TEST_LIMIT };
  const aiQ = q.aiGenerations || { used: 0, limit: TEACHER_WEEKLY_AI_GEN_LIMIT, remaining: TEACHER_WEEKLY_AI_GEN_LIMIT };
  const activeCount = Math.max(0, (s.total || 0) - (s.archived || 0));

  document.getElementById("tProfName").textContent = t.name || currentUser?.displayName || "Educator";
  document.getElementById("tProfInstitute").textContent = t.institute || "Paper AI Verified Teacher";
  document.getElementById("tProfEmail").textContent = currentUser?.email || "—";
  document.getElementById("tProfExams").textContent = Array.isArray(t.exams) && t.exams.length ? t.exams.map((e) => e.toUpperCase()).join(", ") : "—";
  document.getElementById("tProfSubjects").textContent = Array.isArray(t.subjects) && t.subjects.length ? t.subjects.join(", ") : "—";
  document.getElementById("tProfApprovedAt").textContent = formatShortDateTime(t.approvedAt);
  document.getElementById("tProfActiveTests").textContent = `${activeCount} / ${TEACHER_MAX_ACTIVE_TESTS} active tests`;
  document.getElementById("tProfAiQuota").textContent =
    `${testsQ.used}/${testsQ.limit} tests created this week (${testsQ.remaining} left) · ${aiQ.used}/${aiQ.limit} AI generations used (${aiQ.remaining} left)`;
  document.getElementById("tProfRetention").textContent = `${TEACHER_RESULT_RETENTION_DAYS} days auto-retention`;
}

async function loadTeacherProfile() {
  loadingEl?.classList.remove("hidden");
  errorEl?.classList.add("hidden");
  gateEl?.classList.add("hidden");
  workspaceEl?.classList.add("hidden");

  try {
    const res = await teacherApiGet("/api/teacher/teacher-tests-list");
    renderProfile(res);
    loadingEl?.classList.add("hidden");
    workspaceEl?.classList.remove("hidden");
  } catch (err) {
    loadingEl?.classList.add("hidden");
    if (Number(err?.status) === 403) {
      renderTeacherAccessDenied(gateEl, err);
    } else {
      errorMsgEl.textContent = err?.message || "Could not load educator profile.";
      errorEl?.classList.remove("hidden");
    }
  }
}

onAuth((user) => {
  currentUser = user || null;
  bindTeacherAuthHeader(user, { signInFn: handleSignIn, signOutFn: () => signOutUser() });
  if (user) {
    signedOutEl?.classList.add("hidden");
    loadTeacherProfile();
  } else {
    loadingEl?.classList.add("hidden");
    errorEl?.classList.add("hidden");
    gateEl?.classList.add("hidden");
    workspaceEl?.classList.add("hidden");
    signedOutEl?.classList.remove("hidden");
  }
});

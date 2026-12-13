import { onAuth, signInWithGoogle, signOutUser } from "/js/firebase-init.js";
import { escapeHtml, showToast } from "/js/ui.js";
import { renderMascot } from "/js/mascot.js";
import { renderTeacherShell, bindTeacherAuthHeader } from "./teacher-shell.js";
import { teacherApiGet, teacherApiPost } from "./teacher-api.js";
import {
  examBadgeMeta,
  testStatusBadgeHtml,
  formatShortDateTime,
  copyShareUrl,
  renderTeacherApprovalGate,
  openTestHref,
} from "./teacher-ui-helpers.js";

const sp = new URLSearchParams(window.location.search);
const isResultsNav = sp.get("tab") === "results";
renderTeacherShell({ activeTab: isResultsNav ? "results" : "tests", maxWidthClass: "max-w-6xl", showSidebar: true });

const signedOutEl = document.getElementById("testsSignedOut");
const loadingEl = document.getElementById("testsLoading");
const errorEl = document.getElementById("testsError");
const errorMsgEl = document.getElementById("testsErrorMsg");
const gateEl = document.getElementById("testsApprovalGate");
const workspaceEl = document.getElementById("testsWorkspace");
const listEl = document.getElementById("testsListContainer");
const emptyEl = document.getElementById("testsEmptyState");

const statusFilterEl = document.getElementById("testsStatusFilter");
const examFilterEl = document.getElementById("testsExamFilter");
const searchInputEl = document.getElementById("testsSearchInput");

const extendModalEl = document.getElementById("extendModal");
const extendTestTitleEl = document.getElementById("extendTestTitle");
const extendInputEl = document.getElementById("extendClosesAtInput");
const extendErrEl = document.getElementById("extendModalError");
const extendSaveBtn = document.getElementById("extendSaveBtn");

const deleteModalEl = document.getElementById("deleteModal");
const deleteTestTitleEl = document.getElementById("deleteTestTitle");
const deleteConfirmInputEl = document.getElementById("deleteConfirmInput");
const deleteConfirmBtn = document.getElementById("deleteConfirmBtn");

const signedOutMascot = document.getElementById("testsSignedOutMascot");
if (signedOutMascot) renderMascot(signedOutMascot, "waving", { width: 76, height: 88 });
const emptyMascot = document.getElementById("testsEmptyMascot");
if (emptyMascot) renderMascot(emptyMascot, "idle", { width: 64, height: 76 });

let currentUser = null;
let allTests = [];
let activeExtendId = null;
let activeDeleteId = null;

if (isResultsNav && statusFilterEl) {
  statusFilterEl.value = "all";
}

async function handleSignIn() {
  try {
    await signInWithGoogle();
  } catch (err) {
    console.error("Sign in error:", err?.message || "auth_error");
  }
}

document.getElementById("testsSignInBtn")?.addEventListener("click", handleSignIn);
document.getElementById("testsRetryBtn")?.addEventListener("click", () => {
  if (currentUser) loadTests();
});

function toLocalDateTimeValue(ms) {
  const d = new Date(Number(ms) || Date.now() + 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderTests() {
  const statusVal = statusFilterEl?.value || "all";
  const examVal = examFilterEl?.value || "all";
  const qVal = String(searchInputEl?.value || "").trim().toLowerCase();

  const filtered = allTests.filter((t) => {
    if (statusVal !== "all" && t.status !== statusVal) return false;
    if (examVal !== "all" && t.exam !== examVal) return false;
    if (qVal && !String(t.title || "").toLowerCase().includes(qVal)) return false;
    return true;
  });

  emptyEl?.classList.toggle("hidden", filtered.length > 0);
  if (filtered.length === 0) {
    listEl?.replaceChildren();
    return;
  }

  listEl.innerHTML = filtered
    .map((t) => {
      const badge = examBadgeMeta(t.exam);
      const isPublished = t.status !== "draft" && t.status !== "archived";
      const canCopy = Boolean(t.shareCode && t.linkEnabled !== false && isPublished);
      const avgLabel = t.counts?.avgScorePct !== null && t.counts?.avgScorePct !== undefined ? `${t.counts.avgScorePct}% avg` : "No scores yet";

      return `
        <article class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-md" data-test-card="${escapeHtml(t.id)}">
          <div class="flex flex-col lg:flex-row lg:items-start justify-between gap-md border-b border-gridline pb-sm">
            <div class="space-y-xs min-w-0">
              <div class="flex flex-wrap items-center gap-xs">
                <span class="font-label text-[10px] border px-2 py-0.5 uppercase font-bold ${badge.cls}">${badge.label}</span>
                ${testStatusBadgeHtml(t.status)}
                <span class="font-mono text-[11px] text-pencil">${escapeHtml(t.classLevel || "12")} &middot; ${t.questionCount || 0} Qs &middot; ${t.maxMarks || 0} Marks</span>
              </div>
              <h2 class="font-display text-headline-md text-ink break-words">${escapeHtml(t.title)}</h2>
              <div class="flex flex-wrap gap-md font-mono text-[11px] text-graphite">
                <span><strong>Submitted:</strong> ${t.counts?.submitted || 0}</span>
                <span><strong>Average:</strong> ${escapeHtml(avgLabel)}</span>
                ${t.window?.opensAt ? `<span><strong>Window:</strong> ${escapeHtml(formatShortDateTime(t.window.opensAt))} &rarr; ${escapeHtml(formatShortDateTime(t.window.closesAt))}</span>` : `<span><strong>Draft updated:</strong> ${escapeHtml(formatShortDateTime(t.updatedAt || t.createdAt))}</span>`}
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-xs shrink-0">
              <a href="${openTestHref(t)}" class="paper-btn-primary py-1.5 px-3 text-xs">${t.status === "draft" ? "Open Editor" : "Open & Results"}</a>
              ${canCopy ? `<button type="button" data-action="copy" data-code="${escapeHtml(t.shareCode)}" class="paper-btn-secondary py-1.5 px-3 text-xs">Copy Link</button>` : ""}
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-sm">
            <div class="flex flex-wrap items-center gap-xs">
              <button type="button" data-action="duplicate" data-id="${escapeHtml(t.id)}" class="px-2.5 py-1 border border-ink bg-paper font-label text-[11px] uppercase hover:bg-ink hover:text-paper cursor-pointer">Duplicate</button>
              ${t.status === "live" || t.status === "scheduled" ? `<button type="button" data-action="close_early" data-id="${escapeHtml(t.id)}" class="px-2.5 py-1 border border-examred bg-white text-examred font-label text-[11px] uppercase hover:bg-examred hover:text-white cursor-pointer">Close Early</button>` : ""}
              ${t.status === "live" || t.status === "scheduled" || t.status === "closed" ? `<button type="button" data-action="extend" data-id="${escapeHtml(t.id)}" class="px-2.5 py-1 border border-ink bg-paper font-label text-[11px] uppercase hover:bg-ink hover:text-paper cursor-pointer">Extend Window</button>` : ""}
              ${t.shareCode && t.status !== "archived" ? `<button type="button" data-action="toggle_link" data-id="${escapeHtml(t.id)}" class="px-2.5 py-1 border border-ink bg-paper font-label text-[11px] uppercase hover:bg-ink hover:text-paper cursor-pointer">${t.linkEnabled !== false ? "Disable Link" : "Enable Link"}</button>` : ""}
              ${t.status === "archived"
                ? `<button type="button" data-action="unarchive" data-id="${escapeHtml(t.id)}" class="px-2.5 py-1 border border-ink bg-paper font-label text-[11px] uppercase hover:bg-ink hover:text-paper cursor-pointer">Unarchive</button>`
                : `<button type="button" data-action="archive" data-id="${escapeHtml(t.id)}" class="px-2.5 py-1 border border-gridline bg-paper text-pencil font-label text-[11px] uppercase hover:border-ink hover:text-ink cursor-pointer">Archive</button>`}
            </div>
            <button type="button" data-action="delete" data-id="${escapeHtml(t.id)}" class="font-label text-xs text-examred hover:underline uppercase cursor-pointer">Delete</button>
          </div>
        </article>`;
    })
    .join("");
}

[statusFilterEl, examFilterEl].forEach((el) => el?.addEventListener("change", renderTests));
searchInputEl?.addEventListener("input", renderTests);

listEl?.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  const action = btn.dataset.action;

  if (action === "copy") {
    copyShareUrl(btn.dataset.code);
    return;
  }

  const testId = btn.dataset.id;
  const targetTest = allTests.find((x) => x.id === testId);
  if (!targetTest) return;

  if (action === "extend") {
    activeExtendId = testId;
    extendTestTitleEl.textContent = targetTest.title;
    extendInputEl.value = toLocalDateTimeValue(Math.max(Date.now() + 3600 * 1000, Number(targetTest.window?.closesAt) || Date.now() + 3600 * 1000));
    extendErrEl.classList.add("hidden");
    extendModalEl.classList.remove("hidden");
    return;
  }

  if (action === "delete") {
    activeDeleteId = testId;
    deleteTestTitleEl.textContent = targetTest.title;
    deleteConfirmInputEl.value = "";
    deleteConfirmBtn.disabled = true;
    deleteModalEl.classList.remove("hidden");
    return;
  }

  if (action === "close_early" && !confirm(`Close "${targetTest.title}" immediately? New students will not be able to start.`)) {
    return;
  }

  btn.disabled = true;
  try {
    await teacherApiPost("/api/teacher/teacher-test-update", { testId, action });
    showToast(`Test updated (${action.replace("_", " ")}).`, "success");
    await loadTests();
  } catch (err) {
    btn.disabled = false;
    showToast(err?.message || "Update failed.", "error");
  }
});

document.getElementById("extendCancelBtn")?.addEventListener("click", () => extendModalEl.classList.add("hidden"));
extendSaveBtn?.addEventListener("click", async () => {
  if (!activeExtendId) return;
  const ms = Date.parse(extendInputEl.value);
  if (!Number.isFinite(ms)) {
    extendErrEl.textContent = "Choose a valid date and time.";
    extendErrEl.classList.remove("hidden");
    return;
  }
  extendSaveBtn.disabled = true;
  try {
    await teacherApiPost("/api/teacher/teacher-test-update", {
      testId: activeExtendId,
      action: "extend",
      closesAt: ms,
    });
    extendModalEl.classList.add("hidden");
    showToast("Test closing time extended.", "success");
    await loadTests();
  } catch (err) {
    extendErrEl.textContent = err?.message || "Could not extend window.";
    extendErrEl.classList.remove("hidden");
  } finally {
    extendSaveBtn.disabled = false;
  }
});

deleteConfirmInputEl?.addEventListener("input", () => {
  deleteConfirmBtn.disabled = deleteConfirmInputEl.value.trim().toUpperCase() !== "DELETE";
});
document.getElementById("deleteCancelBtn")?.addEventListener("click", () => deleteModalEl.classList.add("hidden"));
deleteConfirmBtn?.addEventListener("click", async () => {
  if (!activeDeleteId || deleteConfirmInputEl.value.trim().toUpperCase() !== "DELETE") return;
  deleteConfirmBtn.disabled = true;
  try {
    await teacherApiPost("/api/teacher/teacher-test-delete", { testId: activeDeleteId, confirmText: "DELETE" });
    deleteModalEl.classList.add("hidden");
    showToast("Test and associated results deleted.", "info");
    await loadTests();
  } catch (err) {
    showToast(err?.message || "Delete failed.", "error");
    deleteConfirmBtn.disabled = false;
  }
});

async function loadTests() {
  loadingEl?.classList.remove("hidden");
  errorEl?.classList.add("hidden");
  gateEl?.classList.add("hidden");
  workspaceEl?.classList.add("hidden");

  try {
    const res = await teacherApiGet("/api/teacher/teacher-tests-list");
    allTests = Array.isArray(res?.tests) ? res.tests : [];
    loadingEl?.classList.add("hidden");
    workspaceEl?.classList.remove("hidden");
    renderTests();
  } catch (err) {
    loadingEl?.classList.add("hidden");
    if (Number(err?.status) === 403) {
      renderTeacherApprovalGate(gateEl, err);
    } else {
      errorMsgEl.textContent = err?.message || "Could not load tests.";
      errorEl?.classList.remove("hidden");
    }
  }
}

onAuth((user) => {
  currentUser = user || null;
  bindTeacherAuthHeader(user, { signInFn: handleSignIn, signOutFn: () => signOutUser() });
  if (user) {
    signedOutEl?.classList.add("hidden");
    loadTests();
  } else {
    loadingEl?.classList.add("hidden");
    errorEl?.classList.add("hidden");
    gateEl?.classList.add("hidden");
    workspaceEl?.classList.add("hidden");
    signedOutEl?.classList.remove("hidden");
  }
});

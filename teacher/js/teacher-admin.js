import { onAuth, signInWithGoogle, signOutUser } from "/js/firebase-init.js";
import { escapeHtml, showToast } from "/js/ui.js";
import { renderMascot } from "/js/mascot.js";
import { renderTeacherShell, bindTeacherAuthHeader } from "./teacher-shell.js";
import { teacherApiGet, teacherApiPost } from "./teacher-api.js";

renderTeacherShell({ activeTab: "admin", maxWidthClass: "max-w-6xl", showSidebar: true, isAdmin: true });

const gateEl = document.getElementById("adminAuthGate");
const forbiddenEl = document.getElementById("adminForbiddenBox");
const loadingEl = document.getElementById("adminLoadingBox");
const errorEl = document.getElementById("adminErrorBox");
const errorMsgEl = document.getElementById("adminErrorMsg");
const workspaceEl = document.getElementById("adminWorkspace");

const appsListEl = document.getElementById("adminAppsList");
const appsEmptyEl = document.getElementById("adminAppsEmpty");
const auditsListEl = document.getElementById("adminAuditsList");
const bankListEl = document.getElementById("adminBankList");
const statusFilterEl = document.getElementById("adminAppStatusFilter");
const bankStatusFilterEl = document.getElementById("adminBankStatusFilter");
const bankCountsBarEl = document.getElementById("adminBankCountsBar");

const gateMascot = document.getElementById("adminGateMascot");
if (gateMascot) renderMascot(gateMascot, "thinking", { width: 88, height: 70 });
const emptyMascot = document.getElementById("adminEmptyMascot");
if (emptyMascot) renderMascot(emptyMascot, "idle", { width: 64, height: 76 });

let activeTab = "applications";
let currentApplications = [];
let currentBankSubmissions = [];
const expandedEditIds = new Set();

async function handleSignIn() {
  try {
    await signInWithGoogle();
  } catch (err) {
    console.error("Admin sign-in error:", err?.message || "auth_error");
  }
}

document.getElementById("adminSignInBtn")?.addEventListener("click", handleSignIn);
document.getElementById("adminRetryBtn")?.addEventListener("click", () => loadActiveQueue());
document.getElementById("adminRefreshBtn")?.addEventListener("click", () => loadActiveQueue());

function setAdminTab(tab) {
  activeTab = tab;
  document.querySelectorAll(".admin-queue-tab").forEach((btn) => {
    const sel = btn.dataset.tab === tab;
    btn.setAttribute("aria-selected", String(sel));
    btn.className = `admin-queue-tab px-md py-sm font-label text-label-md uppercase font-bold border-r-2 last:border-r-0 border-ink cursor-pointer ${
      sel ? "bg-ink text-paper" : "bg-white text-ink hover:bg-paper"
    }`;
  });
  document.getElementById("panelApplications")?.classList.toggle("hidden", tab !== "applications");
  document.getElementById("panelBankReview")?.classList.toggle("hidden", tab !== "bank");
  document.getElementById("panelResetAudit")?.classList.toggle("hidden", tab !== "audits");
  loadActiveQueue();
}

document.querySelectorAll(".admin-queue-tab").forEach((btn) => {
  btn.addEventListener("click", () => setAdminTab(btn.dataset.tab));
});

statusFilterEl?.addEventListener("change", () => loadActiveQueue());
bankStatusFilterEl?.addEventListener("change", () => loadActiveQueue());

function renderApplications() {
  appsEmptyEl?.classList.toggle("hidden", currentApplications.length > 0);
  if (currentApplications.length === 0) {
    appsListEl.replaceChildren();
    return;
  }

  appsListEl.innerHTML = currentApplications
    .map((app) => {
      const status = String(app.status || "pending");
      const appliedStr = app.appliedAt ? new Date(app.appliedAt).toLocaleString("en-IN") : "—";
      const exams = Array.isArray(app.exams) ? app.exams.map((e) => e.toUpperCase()).join(", ") : "—";
      const subjects = Array.isArray(app.subjects) ? app.subjects.join(", ") : "—";

      const actionBtns =
        status === "pending"
          ? `<button type="button" data-admin-action="approve" data-uid="${escapeHtml(app.uid)}" class="paper-btn-primary py-1.5 px-3 text-xs">Approve</button>
             <button type="button" data-admin-action="reject" data-uid="${escapeHtml(app.uid)}" class="paper-btn-secondary py-1.5 px-3 text-xs border-examred text-examred hover:bg-examred hover:text-white">Reject</button>`
          : status === "approved"
          ? `<button type="button" data-admin-action="suspend" data-uid="${escapeHtml(app.uid)}" class="paper-btn-secondary py-1.5 px-3 text-xs border-examred text-examred hover:bg-examred hover:text-white">Suspend</button>`
          : `<button type="button" data-admin-action="reinstate" data-uid="${escapeHtml(app.uid)}" class="paper-btn-primary py-1.5 px-3 text-xs">Approve / Reinstate</button>`;

      return `
        <article class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-sm" data-teacher-uid="${escapeHtml(app.uid)}">
          <div class="flex flex-wrap items-start justify-between gap-sm border-b border-gridline pb-sm">
            <div>
              <h3 class="font-display text-headline-md text-ink">${escapeHtml(app.name || "Educator")}</h3>
              <p class="font-mono text-xs text-pencil">${escapeHtml(app.institute || "—")} &middot; ${escapeHtml(app.email || app.uid)}</p>
            </div>
            <span class="teacher-status-badge teacher-status-${escapeHtml(status)}">${escapeHtml(status)}</span>
          </div>
          <div class="flex flex-wrap gap-md font-mono text-xs text-graphite">
            <span><strong>Exams:</strong> ${escapeHtml(exams)}</span>
            <span><strong>Subjects:</strong> ${escapeHtml(subjects)}</span>
            <span><strong>Applied:</strong> ${escapeHtml(appliedStr)}</span>
          </div>
          <p class="font-body text-sm text-ink bg-paper border border-gridline p-sm">${escapeHtml(app.note || "")}</p>
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-sm pt-xs">
            <input type="text" data-admin-note="${escapeHtml(app.uid)}" value="${escapeHtml(app.reviewNote || "")}" maxlength="300" placeholder="Optional review note (shown to applicant if rejected/suspended)" class="flex-1 border border-ink bg-paper px-2.5 py-1.5 font-mono text-xs text-ink" />
            <div class="flex flex-wrap items-center gap-xs shrink-0">${actionBtns}</div>
          </div>
        </article>`;
    })
    .join("");
}

function bankStatusChip(status, verificationStatus, removalRequested) {
  if (removalRequested && status === "approved") {
    return `<span class="teacher-status-badge teacher-status-pending">Removal Requested</span>`;
  }
  const map = {
    pending_review: { cls: "teacher-status-pending", label: "Pending Review" },
    pending_verification: { cls: "teacher-status-pending", label: "Needs Verification" },
    rejected_verification: { cls: "teacher-status-rejected", label: "Failed Verification" },
    approved: { cls: "teacher-status-approved", label: "Approved in Bank" },
    rejected: { cls: "teacher-status-rejected", label: "Rejected" },
    withdrawn: { cls: "teacher-status-pending", label: "Withdrawn" },
    removed: { cls: "teacher-status-rejected", label: "Removed" },
  };
  const m = map[status] || { cls: "teacher-status-pending", label: status || "pending" };
  return `<span class="teacher-status-badge ${m.cls}">${escapeHtml(m.label)}</span>
    <span class="font-mono text-[10px] border border-gridline px-1.5 py-0.5 text-pencil">Blind Solve: ${escapeHtml(verificationStatus || "pending")}</span>`;
}

function renderBankSubmissions() {
  if (!bankListEl) return;
  if (currentBankSubmissions.length === 0) {
    bankListEl.innerHTML = `<div class="bg-white border-2 border-ink p-xl text-center font-mono text-xs text-pencil">No bank submissions match this queue filter.</div>`;
    return;
  }

  bankListEl.innerHTML = currentBankSubmissions
    .map((sub) => {
      const snap = sub.snapshot || {};
      const opts = Array.isArray(snap.options) ? snap.options : [];
      const isEditing = expandedEditIds.has(sub.subId);
      const canModerate = sub.status !== "withdrawn" && sub.status !== "removed";
      const isApproved = sub.status === "approved";

      return `
        <article class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-sm" data-sub-id="${escapeHtml(sub.subId)}">
          <div class="flex flex-wrap items-start justify-between gap-sm border-b border-gridline pb-sm">
            <div>
              <div class="flex flex-wrap items-center gap-1.5 mb-1">
                <span class="font-label text-[10px] border border-ink px-1.5 py-0.5 uppercase font-bold">${escapeHtml(String(snap.exam || "jee").toUpperCase())}</span>
                <span class="font-mono text-[11px] font-bold text-ink">${escapeHtml(snap.subject || "")} &middot; ${escapeHtml(snap.topic || "")}</span>
                <span class="font-mono text-[10px] text-pencil">${escapeHtml(snap.type || "MCQ_SINGLE")} &middot; ${escapeHtml(snap.difficulty || "Moderate")}</span>
              </div>
              <p class="font-mono text-[11px] text-pencil">Test: ${escapeHtml(sub.testTitle || sub.testId)} &middot; Hash: ${escapeHtml(String(sub.questionHash || "").slice(0, 12))}</p>
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              ${bankStatusChip(sub.status, sub.verificationStatus, sub.removalRequested)}
            </div>
          </div>

          <div class="bg-paper border border-gridline p-sm space-y-2 text-xs">
            <p class="font-body text-ink whitespace-pre-wrap">${escapeHtml(snap.question || "")}</p>
            ${
              opts.length > 0
                ? `<ul class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1 font-body">
                     ${opts
                       .map(
                         (opt, i) => `<li class="border border-gridline bg-white px-2 py-1"><strong>${String.fromCharCode(65 + i)}.</strong> ${escapeHtml(opt)}</li>`
                       )
                       .join("")}
                   </ul>`
                : ""
            }
            <div class="font-mono text-[11px] pt-1 border-t border-gridline flex flex-wrap gap-md">
              <span><strong>Key:</strong> ${escapeHtml(snap.correctAnswer || "—")}</span>
              ${snap.explanation ? `<span><strong>Solution:</strong> ${escapeHtml(String(snap.explanation).slice(0, 240))}</span>` : ""}
            </div>
          </div>

          ${
            sub.verificationReason && sub.verificationStatus !== "verified"
              ? `<p class="font-mono text-[11px] text-examred">Verifier note: ${escapeHtml(sub.verificationReason)}</p>`
              : ""
          }
          ${
            sub.removalRequested && sub.removalReason
              ? `<p class="font-mono text-[11px] text-amber-700 bg-paper border border-amber-600 p-2">Author removal request reason: ${escapeHtml(sub.removalReason)}</p>`
              : ""
          }

          ${
            isEditing
              ? `<div class="border border-ink bg-paper p-sm space-y-2 text-xs">
                   <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                     <label class="flex flex-col gap-0.5"><span class="font-label text-[10px] text-pencil uppercase">Subject</span>
                       <input type="text" data-edit-field="subject" data-sub="${escapeHtml(sub.subId)}" value="${escapeHtml(snap.subject || "")}" class="border border-ink bg-white px-2 py-1" /></label>
                     <label class="flex flex-col gap-0.5"><span class="font-label text-[10px] text-pencil uppercase">Topic</span>
                       <input type="text" data-edit-field="topic" data-sub="${escapeHtml(sub.subId)}" value="${escapeHtml(snap.topic || "")}" class="border border-ink bg-white px-2 py-1" /></label>
                     <label class="flex flex-col gap-0.5"><span class="font-label text-[10px] text-pencil uppercase">Correct Answer</span>
                       <input type="text" data-edit-field="correctAnswer" data-sub="${escapeHtml(sub.subId)}" value="${escapeHtml(snap.correctAnswer || "")}" class="border border-ink bg-white px-2 py-1 font-mono" /></label>
                   </div>
                   <label class="flex flex-col gap-0.5"><span class="font-label text-[10px] text-pencil uppercase">Question Text</span>
                     <textarea rows="2" data-edit-field="question" data-sub="${escapeHtml(sub.subId)}" class="border border-ink bg-white p-2">${escapeHtml(snap.question || "")}</textarea></label>
                   ${
                     opts.length > 0
                       ? `<label class="flex flex-col gap-0.5"><span class="font-label text-[10px] text-pencil uppercase">Options (one per line)</span>
                            <textarea rows="3" data-edit-field="options" data-sub="${escapeHtml(sub.subId)}" class="border border-ink bg-white p-2">${escapeHtml(opts.join("\n"))}</textarea></label>`
                       : ""
                   }
                   <label class="flex flex-col gap-0.5"><span class="font-label text-[10px] text-pencil uppercase">Solution Explanation</span>
                     <textarea rows="2" data-edit-field="explanation" data-sub="${escapeHtml(sub.subId)}" class="border border-ink bg-white p-2">${escapeHtml(snap.explanation || "")}</textarea></label>
                 </div>`
              : ""
          }

          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-sm pt-xs">
            <input type="text" data-bank-note="${escapeHtml(sub.subId)}" value="${escapeHtml(sub.reviewNote || "")}" maxlength="300" placeholder="Optional moderation note" class="flex-1 border border-ink bg-paper px-2.5 py-1.5 font-mono text-xs text-ink" />
            <div class="flex flex-wrap items-center gap-xs shrink-0">
              ${
                canModerate && !isApproved
                  ? `<button type="button" data-bank-toggle-edit="${escapeHtml(sub.subId)}" class="paper-btn-secondary py-1.5 px-3 text-xs">${isEditing ? "Hide Editor" : "Edit"}</button>
                     <button type="button" data-bank-action="bank_verify" data-sub-id="${escapeHtml(sub.subId)}" class="paper-btn-secondary py-1.5 px-3 text-xs">Verify Pass</button>
                     <button type="button" data-bank-action="bank_approve" data-sub-id="${escapeHtml(sub.subId)}" ${sub.verificationStatus === "verified" ? "" : "disabled"} class="paper-btn-primary py-1.5 px-3 text-xs">
                       <span class="material-symbols-outlined text-xs align-middle" aria-hidden="true">check_circle</span> Approve to Bank
                     </button>
                     <button type="button" data-bank-action="bank_reject" data-sub-id="${escapeHtml(sub.subId)}" class="paper-btn-secondary py-1.5 px-3 text-xs border-examred text-examred hover:bg-examred hover:text-white">Reject</button>`
                  : ""
              }
              ${
                isApproved
                  ? `<button type="button" data-bank-action="bank_remove" data-sub-id="${escapeHtml(sub.subId)}" class="paper-btn-secondary py-1.5 px-3 text-xs border-examred text-examred hover:bg-examred hover:text-white">
                       <span class="material-symbols-outlined text-xs align-middle" aria-hidden="true">delete</span> Remove from Bank
                     </button>`
                  : ""
              }
            </div>
          </div>
        </article>`;
    })
    .join("");
}

appsListEl?.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-admin-action]");
  if (!btn) return;
  const action = btn.dataset.adminAction;
  const targetUid = btn.dataset.uid;
  const noteInput = appsListEl.querySelector(`input[data-admin-note="${CSS.escape(targetUid)}"]`);
  const note = noteInput ? noteInput.value.trim() : "";

  btn.disabled = true;
  try {
    await teacherApiPost("teacher-admin", { action, targetUid, note });
    showToast(`Teacher status updated (${action}).`, "success");
    await loadActiveQueue();
  } catch (err) {
    btn.disabled = false;
    showToast(err?.message || "Action failed.", "error");
  }
});

function readCardEdits(subId) {
  if (!expandedEditIds.has(subId)) return null;
  const qEl = bankListEl.querySelector(`[data-sub="${CSS.escape(subId)}"][data-edit-field="question"]`);
  if (!qEl) return null;
  const subjEl = bankListEl.querySelector(`[data-sub="${CSS.escape(subId)}"][data-edit-field="subject"]`);
  const topicEl = bankListEl.querySelector(`[data-sub="${CSS.escape(subId)}"][data-edit-field="topic"]`);
  const ansEl = bankListEl.querySelector(`[data-sub="${CSS.escape(subId)}"][data-edit-field="correctAnswer"]`);
  const optEl = bankListEl.querySelector(`[data-sub="${CSS.escape(subId)}"][data-edit-field="options"]`);
  const expEl = bankListEl.querySelector(`[data-sub="${CSS.escape(subId)}"][data-edit-field="explanation"]`);
  return {
    subject: subjEl?.value,
    topic: topicEl?.value,
    question: qEl?.value,
    correctAnswer: ansEl?.value,
    options: optEl ? optEl.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : undefined,
    explanation: expEl?.value,
  };
}

bankListEl?.addEventListener("click", async (e) => {
  const editToggle = e.target.closest("button[data-bank-toggle-edit]");
  if (editToggle) {
    const sid = editToggle.dataset.bankToggleEdit;
    if (expandedEditIds.has(sid)) expandedEditIds.delete(sid);
    else expandedEditIds.add(sid);
    renderBankSubmissions();
    return;
  }

  const btn = e.target.closest("button[data-bank-action]");
  if (!btn) return;
  const action = btn.dataset.bankAction;
  const subId = btn.dataset.subId;
  const noteEl = bankListEl.querySelector(`input[data-bank-note="${CSS.escape(subId)}"]`);
  const note = noteEl ? noteEl.value.trim() : "";
  const edits = readCardEdits(subId);

  btn.disabled = true;
  try {
    await teacherApiPost("teacher-admin", {
      action,
      subId,
      note,
      ...(edits ? { edits } : {}),
    });
    expandedEditIds.delete(subId);
    showToast(`Bank moderation applied (${action.replace("bank_", "")}).`, "success");
    await loadActiveQueue();
  } catch (err) {
    btn.disabled = false;
    showToast(err?.message || "Bank moderation failed.", "error");
  }
});

async function loadActiveQueue() {
  loadingEl?.classList.remove("hidden");
  errorEl?.classList.add("hidden");
  forbiddenEl?.classList.add("hidden");

  try {
    const statusParam =
      activeTab === "applications"
        ? statusFilterEl?.value || "all"
        : activeTab === "bank"
        ? bankStatusFilterEl?.value || "pending_review"
        : "all";
    const qs = `?view=${encodeURIComponent(activeTab)}&status=${encodeURIComponent(statusParam)}`;
    const res = await teacherApiGet(`teacher-admin${qs}`);

    loadingEl?.classList.add("hidden");
    workspaceEl?.classList.remove("hidden");

    if (activeTab === "applications") {
      const c = res?.counts || {};
      document.getElementById("cntPending").textContent = String(c.pending || 0);
      document.getElementById("cntApproved").textContent = String(c.approved || 0);
      document.getElementById("cntSuspended").textContent = String(c.suspended || 0);
      document.getElementById("cntTotal").textContent = String(c.total || 0);
      currentApplications = Array.isArray(res?.applications) ? res.applications : [];
      renderApplications();
    } else if (activeTab === "audits") {
      const audits = Array.isArray(res?.audits) ? res.audits : [];
      auditsListEl.innerHTML =
        audits.length === 0
          ? `<div class="bg-white border-2 border-ink p-lg text-center font-mono text-xs text-pencil">No moderation or attempt-reset audit events recorded yet.</div>`
          : audits
              .map(
                (a) => `<div class="bg-white border-2 border-ink p-md font-mono text-xs flex flex-wrap justify-between gap-sm">
                  <span><strong>${escapeHtml(a.kind || "audit")}</strong> &middot; ${escapeHtml(a.action || "reset")} &middot; target ${escapeHtml(a.targetUid || a.subId || a.studentName || a.testId || "—")}</span>
                  <span class="text-pencil">${escapeHtml(a.actorEmail || "")} &middot; ${(a.at || a.createdAt) ? escapeHtml(new Date(a.at || a.createdAt).toLocaleString("en-IN")) : "—"}</span>
                </div>`
              )
              .join("");
    } else if (activeTab === "bank") {
      const c = res?.counts || {};
      if (bankCountsBarEl) {
        bankCountsBarEl.textContent = `${c.pendingReview || 0} pending review · ${c.removalRequested || 0} removal requests · ${c.approved || 0} approved · ${c.pendingVerification || 0} unverified`;
      }
      currentBankSubmissions = Array.isArray(res?.submissions) ? res.submissions : [];
      renderBankSubmissions();
    }
  } catch (err) {
    loadingEl?.classList.add("hidden");
    if (Number(err?.status) === 403) {
      workspaceEl?.classList.add("hidden");
      forbiddenEl?.classList.remove("hidden");
    } else {
      errorMsgEl.textContent = err?.message || "Could not load owner moderation queue.";
      errorEl?.classList.remove("hidden");
    }
  }
}

onAuth((user) => {
  bindTeacherAuthHeader(user, { signInFn: handleSignIn, signOutFn: () => signOutUser() });
  if (user) {
    gateEl?.classList.add("hidden");
    loadActiveQueue();
  } else {
    loadingEl?.classList.add("hidden");
    workspaceEl?.classList.add("hidden");
    forbiddenEl?.classList.add("hidden");
    gateEl?.classList.remove("hidden");
  }
});

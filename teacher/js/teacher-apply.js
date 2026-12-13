import { onAuth, signInWithGoogle, signOutUser } from "/js/firebase-init.js";
import { escapeHtml, showToast } from "/js/ui.js";
import { renderMascot } from "/js/mascot.js";
import { renderTeacherShell, bindTeacherAuthHeader } from "./teacher-shell.js";
import { teacherApiGet, teacherApiPost } from "./teacher-api.js";

renderTeacherShell({ activeTab: "profile", maxWidthClass: "max-w-4xl", showSidebar: true });

const signedOutEl = document.getElementById("applySignedOut");
const loadingEl = document.getElementById("applyLoading");
const errorBannerEl = document.getElementById("applyLoadError");
const errorMsgEl = document.getElementById("applyLoadErrorMsg");
const retryLoadBtn = document.getElementById("applyRetryBtn");
const workspaceEl = document.getElementById("applyWorkspace");

const statusBannerEl = document.getElementById("applyStatusBanner");
const statusChipEl = document.getElementById("applyStatusChip");
const statusHeadingEl = document.getElementById("applyStatusHeading");
const statusBodyEl = document.getElementById("applyStatusBody");
const statusReviewNoteEl = document.getElementById("applyReviewNote");
const dashboardCtaEl = document.getElementById("applyDashboardCta");
const statusMascotEl = document.getElementById("applyStatusMascot");

const formEl = document.getElementById("teacherApplyForm");
const nameInput = document.getElementById("teacherNameInput");
const instituteInput = document.getElementById("teacherInstituteInput");
const noteInput = document.getElementById("teacherNoteInput");
const formErrorEl = document.getElementById("applyFormError");
const submitBtn = document.getElementById("applySubmitBtn");
const submitLabelEl = document.getElementById("applySubmitLabel");

const signedOutMascot = document.getElementById("signedOutMascot");
if (signedOutMascot) renderMascot(signedOutMascot, "waving", { width: 76, height: 88 });

let currentUser = null;

async function handleSignIn() {
  try {
    await signInWithGoogle();
  } catch (err) {
    console.error("Sign in error:", err?.message || "auth_error");
  }
}

document.getElementById("signInMainBtn")?.addEventListener("click", handleSignIn);
retryLoadBtn?.addEventListener("click", () => {
  if (currentUser) loadApplicationState();
});

function setCheckedValues(selector, values = []) {
  const wanted = new Set(Array.isArray(values) ? values : []);
  document.querySelectorAll(selector).forEach((cb) => {
    cb.checked = wanted.has(cb.value);
  });
}

function getCheckedValues(selector) {
  return [...document.querySelectorAll(selector)]
    .filter((cb) => cb.checked)
    .map((cb) => cb.value);
}

function renderStatusSummary(app) {
  const status = app?.status || "none";
  if (status === "none") {
    statusBannerEl?.classList.add("hidden");
    formEl?.classList.remove("hidden");
    submitBtn.disabled = false;
    submitLabelEl.textContent = "Submit Application";
    return;
  }

  statusBannerEl?.classList.remove("hidden");
  statusChipEl.className = `teacher-status-badge teacher-status-${escapeHtml(status)}`;
  statusChipEl.textContent = status.toUpperCase();
  statusReviewNoteEl.classList.add("hidden");
  dashboardCtaEl.classList.add("hidden");

  if (status === "approved") {
    renderMascot(statusMascotEl, "celebrating", { width: 72, height: 72 });
    statusHeadingEl.textContent = "You are an approved Paper AI teacher";
    statusBodyEl.textContent = "Your educator workspace is unlocked. Create strict mock tests, share class links, and monitor analytics.";
    dashboardCtaEl.classList.remove("hidden");
    formEl?.classList.add("hidden");
  } else if (status === "pending") {
    renderMascot(statusMascotEl, "thinking", { width: 88, height: 68 });
    statusHeadingEl.textContent = "Application under owner review";
    statusBodyEl.textContent = "We received your details. While pending, you can update your profile below if anything changed.";
    formEl?.classList.remove("hidden");
    submitBtn.disabled = false;
    submitLabelEl.textContent = "Update Pending Application";
  } else if (status === "rejected") {
    renderMascot(statusMascotEl, "idle", { width: 64, height: 76 });
    statusHeadingEl.textContent = "Application needs revision";
    statusBodyEl.textContent = "Your earlier application was not approved. Update your details and note below to reapply.";
    if (app.reviewNote) {
      statusReviewNoteEl.textContent = `Reviewer note: ${app.reviewNote}`;
      statusReviewNoteEl.classList.remove("hidden");
    }
    formEl?.classList.remove("hidden");
    submitBtn.disabled = false;
    submitLabelEl.textContent = "Reapply for Approval";
  } else if (status === "suspended") {
    renderMascot(statusMascotEl, "idle", { width: 64, height: 76 });
    statusHeadingEl.textContent = "Teacher access suspended";
    statusBodyEl.textContent = "Your teacher privileges are currently suspended and test links are disabled. Contact Paper AI support if you believe this is an error.";
    if (app.reviewNote) {
      statusReviewNoteEl.textContent = `Reason: ${app.reviewNote}`;
      statusReviewNoteEl.classList.remove("hidden");
    }
    formEl?.classList.add("hidden");
  }

  if (nameInput && app.name) nameInput.value = app.name;
  if (instituteInput && app.institute) instituteInput.value = app.institute;
  if (noteInput && app.note) noteInput.value = app.note;
  if (Array.isArray(app.exams) && app.exams.length) setCheckedValues(".apply-exam-check", app.exams);
  if (Array.isArray(app.subjects) && app.subjects.length) setCheckedValues(".apply-subject-check", app.subjects);
}

async function loadApplicationState() {
  loadingEl?.classList.remove("hidden");
  errorBannerEl?.classList.add("hidden");
  workspaceEl?.classList.add("hidden");

  try {
    const res = await teacherApiGet("/api/teacher/teacher-apply");
    const app = res?.application || { status: "none" };
    if (app.status === "none" && currentUser?.displayName && nameInput && !nameInput.value) {
      nameInput.value = currentUser.displayName;
    }
    renderStatusSummary(app);
    loadingEl?.classList.add("hidden");
    workspaceEl?.classList.remove("hidden");
  } catch (err) {
    loadingEl?.classList.add("hidden");
    errorMsgEl.textContent = err?.message || "Could not load application status.";
    errorBannerEl?.classList.remove("hidden");
  }
}

formEl?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!currentUser) return;
  formErrorEl?.classList.add("hidden");

  const payload = {
    name: nameInput.value.trim(),
    institute: instituteInput.value.trim(),
    exams: getCheckedValues(".apply-exam-check"),
    subjects: getCheckedValues(".apply-subject-check"),
    note: noteInput.value.trim(),
  };

  submitBtn.disabled = true;
  const prevLabel = submitLabelEl.textContent;
  submitLabelEl.textContent = "Submitting…";

  try {
    const res = await teacherApiPost("/api/teacher/teacher-apply", payload);
    renderStatusSummary(res?.application || { status: "pending" });
    showToast("Teacher application saved cleanly.", "success");
  } catch (err) {
    formErrorEl.textContent = err?.message || "Could not submit application.";
    formErrorEl.classList.remove("hidden");
    submitLabelEl.textContent = prevLabel;
    submitBtn.disabled = false;
  }
});

onAuth((user) => {
  currentUser = user || null;
  bindTeacherAuthHeader(user, { signInFn: handleSignIn, signOutFn: () => signOutUser() });

  if (user) {
    signedOutEl?.classList.add("hidden");
    loadApplicationState();
  } else {
    loadingEl?.classList.add("hidden");
    errorBannerEl?.classList.add("hidden");
    workspaceEl?.classList.add("hidden");
    signedOutEl?.classList.remove("hidden");
  }
});

import { onAuth, signInWithGoogle, signOutUser } from "/js/firebase-init.js";
import { escapeHtml, showToast } from "/js/ui.js";
import { UX_STRINGS } from "/js/ux-strings.js";
import { bindFieldValidation, createIdempotencyKey } from "/js/ui-states.js";
import { renderMascot } from "/js/mascot.js";
import { renderTeacherShell, bindTeacherAuthHeader } from "./teacher-shell.js";
import { teacherApiGet, teacherApiPost } from "./teacher-api.js";

renderTeacherShell({ activeTab: "apply", maxWidthClass: "max-w-4xl", showSidebar: true });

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

bindFieldValidation(
  nameInput,
  (v) => (!v.trim() ? UX_STRINGS.validation.required : v.trim().length < 2 ? UX_STRINGS.validation.minLen("Full Name", 2) : ""),
  "teacherNameError"
);
bindFieldValidation(
  instituteInput,
  (v) => (!v.trim() ? UX_STRINGS.validation.required : v.trim().length < 2 ? UX_STRINGS.validation.minLen("School / Coaching", 2) : ""),
  "teacherInstituteError"
);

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
  statusBannerEl?.classList.remove("hidden");
  statusChipEl.className = "teacher-status-badge teacher-status-approved";
  statusChipEl.textContent = "VERIFIED EDUCATOR";
  statusReviewNoteEl.classList.add("hidden");
  dashboardCtaEl.classList.remove("hidden");

  renderMascot(statusMascotEl, "celebrating", { width: 72, height: 72 });
  statusHeadingEl.textContent = "Your educator workspace is ready";
  statusBodyEl.textContent = "All signed-in users are automatically verified as teachers. Start creating tests anytime, or customize your educator details below.";
  formEl?.classList.remove("hidden");
  submitBtn.disabled = false;
  submitLabelEl.textContent = "Save Educator Profile";

  if (nameInput && app?.name) nameInput.value = app.name;
  if (instituteInput && app?.institute) instituteInput.value = app.institute;
  if (noteInput && app?.note) noteInput.value = app.note;
  if (Array.isArray(app?.exams) && app.exams.length) setCheckedValues(".apply-exam-check", app.exams);
  if (Array.isArray(app?.subjects) && app.subjects.length) setCheckedValues(".apply-subject-check", app.subjects);
}

async function loadApplicationState() {
  loadingEl?.classList.remove("hidden");
  errorBannerEl?.classList.add("hidden");
  workspaceEl?.classList.add("hidden");

  try {
    const res = await teacherApiGet("/api/teacher/teacher-apply");
    const app = res?.application || { status: "approved" };
    if (currentUser?.displayName && nameInput && !app.name && !nameInput.value) {
      nameInput.value = currentUser.displayName;
    }
    renderStatusSummary(app);
    loadingEl?.classList.add("hidden");
    workspaceEl?.classList.remove("hidden");
  } catch (err) {
    loadingEl?.classList.add("hidden");
    errorMsgEl.textContent = err?.message || "Could not load educator profile.";
    errorBannerEl?.classList.remove("hidden");
  }
}

formEl?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!currentUser) return;
  formErrorEl?.classList.add("hidden");

  if (!nameInput.value.trim()) {
    nameInput.dispatchEvent(new Event("blur"));
    nameInput.focus();
    return;
  }
  if (!instituteInput.value.trim()) {
    instituteInput.dispatchEvent(new Event("blur"));
    instituteInput.focus();
    return;
  }

  const payload = {
    name: nameInput.value.trim(),
    institute: instituteInput.value.trim(),
    exams: getCheckedValues(".apply-exam-check"),
    subjects: getCheckedValues(".apply-subject-check"),
    note: noteInput.value.trim(),
  };

  submitBtn.disabled = true;
  const prevLabel = submitLabelEl.textContent;
  submitLabelEl.textContent = UX_STRINGS.common.saving;

  try {
    const res = await teacherApiPost("/api/teacher/teacher-apply", payload, { idempotencyKey: createIdempotencyKey("tapply") });
    renderStatusSummary(res?.application || { status: "approved" });
    showToast("Educator profile saved cleanly.", "success");
    submitLabelEl.textContent = "Save Educator Profile";
    submitBtn.disabled = false;
  } catch (err) {
    formErrorEl.textContent = err?.message || "Could not save educator profile.";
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

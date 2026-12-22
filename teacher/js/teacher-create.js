/**
 * Paper AI Teacher Platform — 7-Step Create Test Wizard, Schedule, Access Mode & Publish Studio (/teacher/create.html).
 */
import { onAuth, signInWithGoogle, signOutUser } from "/js/firebase-init.js";
import { EXAM_CONFIG } from "/js/exam-config.js";
import { SYLLABUS } from "/js/syllabus.js";
import { escapeHtml, renderStepper, showToast } from "/js/ui.js";
import { UX_STRINGS } from "/js/ux-strings.js";
import {
  confirmConflictDialog,
  createIdempotencyKey,
  createDraftBackupStore,
  bindBeforeUnloadGuard,
  startCountdownLock,
  setButtonBusy,
  renderNoResultsState,
} from "/js/ui-states.js";
import { renderMascot } from "/js/mascot.js";
import { teacherApiGet, teacherApiPost } from "/teacher/js/teacher-api.js";
import { renderTeacherShell, bindTeacherAuthHeader } from "/teacher/js/teacher-shell.js";
import {
  renderTeacherAccessDenied,
  buildGuestShareUrl,
  copyShareUrl,
  formatShortDateTime,
} from "/teacher/js/teacher-ui-helpers.js";
import { mountQuestionEditor, validateDraftQuestionsClient, createBlankQuestion } from "/teacher/js/teacher-editor.js";
import { safeBuildQrSvgString, downloadQrPng } from "/teacher/js/teacher-qr.js";
import {
  TEACHER_WEEKLY_TEST_LIMIT,
  TEACHER_WEEKLY_AI_GEN_LIMIT,
  TEACHER_DEFAULT_TIMEZONE,
} from "/teacher/js/teacher-config.js";

const WIZARD_STEPS = [
  { label: "EXAM" },
  { label: "CLASS" },
  { label: "TOPICS" },
  { label: "METHOD" },
  { label: "QUESTIONS" },
  { label: "SETTINGS" },
  { label: "PUBLISH" },
];

function pad2(n) {
  return String(n).padStart(2, "0");
}

function msToLocalInputVal(ms) {
  if (!ms) return "";
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function localInputValToMs(str) {
  if (!str) return null;
  const ms = new Date(str).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function computeClientReleaseAt(closesAt, durationMin, hardStop) {
  const c = Number(closesAt) || 0;
  if (!c) return 0;
  if (hardStop) return c;
  return c + Math.max(5, Number(durationMin) || 60) * 60 * 1000;
}

function getExamPresetMarking(examKey, paper = "main") {
  const cfg = EXAM_CONFIG[examKey] || EXAM_CONFIG.jee;
  const patKey = examKey === "jee" ? (paper === "advanced" ? "advanced" : "main") : "default";
  const pat = cfg.patterns?.[patKey] || cfg.patterns?.default || Object.values(cfg.patterns || {})[0];
  const single = pat?.marking?.MCQ_SINGLE || { correct: 4, wrong: -1, skipped: 0 };
  const multi = pat?.marking?.MCQ_MULTIPLE || { full: 4, partial: examKey === "jee" && paper === "advanced", wrong: -2, skipped: 0 };
  const num = pat?.marking?.NUMERICAL || { correct: 4, wrong: examKey === "jee" && paper === "main" ? -1 : 0, skipped: 0 };

  return {
    correct: Number(single.correct ?? 4),
    wrong: Number(single.wrong ?? -1),
    unattempted: Number(single.skipped ?? 0),
    multiFull: Number(multi.full ?? single.correct ?? 4),
    multiPartial: Boolean(multi.partial),
    multiWrong: Number(multi.wrong ?? single.wrong ?? -2),
    numericalCorrect: Number(num.correct ?? single.correct ?? 4),
    numericalWrong: Number(num.wrong ?? single.wrong ?? 0),
    useSubjectWeights: examKey === "mhtcet",
    mathsWeight: examKey === "mhtcet" ? 2 : 1,
  };
}

function getSyllabusForExamAndClass(examKey, classLevel) {
  const root = SYLLABUS[examKey] || {};
  const classKeys =
    examKey === "jee"
      ? classLevel === "11"
        ? ["11"]
        : classLevel === "12"
        ? ["12"]
        : ["11", "12"]
      : classLevel === "11"
      ? ["Class 11th"]
      : classLevel === "12"
      ? ["Class 12th"]
      : ["Class 11th", "Class 12th"];

  const merged = {};
  for (const ck of classKeys) {
    const subjMap = root[ck] || {};
    for (const [subj, topics] of Object.entries(subjMap)) {
      if (!merged[subj]) merged[subj] = [];
      for (const t of Array.isArray(topics) ? topics : []) {
        if (!merged[subj].includes(t)) merged[subj].push(t);
      }
    }
  }
  return merged;
}

const defaultOpenMs = Date.now() + 5 * 60 * 1000;
const defaultCloseMs = defaultOpenMs + 24 * 60 * 60 * 1000;

const state = {
  currentStep: 0,
  testId: "",
  lockedForEdit: false,
  publishedShareCode: "",
  title: "",
  exam: "jee",
  paper: "main",
  classLevel: "both",
  topicsBySubject: {},
  topicFilter: "",
  method: "ai",
  aiCount: 10,
  aiDifficulty: "Mixed",
  aiGenerating: false,
  publishing: false,
  questions: [],
  durationMinutes: 60,
  instructions: "Read every question carefully. No calculators or external tabs permitted during strict mode.",
  examMode: "strict",
  releaseAnswerKey: true,
  opensAt: defaultOpenMs,
  closesAt: defaultCloseMs,
  hardStop: false,
  accessMode: "open",
  livePin: "",
  hasSavedPin: false,
  pinDeadlineAt: defaultCloseMs,
  saveToBank: false,
  bankConsent: false,
  marking: getExamPresetMarking("jee", "main"),
  markingCustomized: false,
  dirty: false,
  editRev: 0,
  draftVersion: null,
  saving: false,
  lastSavedAt: null,
  saveError: "",
  weeklyQuota: null,
};

const TEACHER_DRAFT_BACKUP = createDraftBackupStore("pai_teacher_draft_backup_v1");
let draftChannel = null;
const tabClientId =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? `tab_${crypto.randomUUID().slice(0, 12)}`
    : (() => {
        const buf = new Uint8Array(6);
        crypto.getRandomValues(buf);
        return `tab_${Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("")}`;
      })();
if (typeof BroadcastChannel === "function") {
  try {
    draftChannel = new BroadcastChannel("pai_teacher_draft_sync");
    draftChannel.onmessage = (ev) => {
      const msg = ev?.data;
      if (!msg || msg.tabId === tabClientId) return;
      if (state.testId && msg.testId === state.testId && Number(msg.version) > (state.draftVersion || 0)) {
        state.saveError = "A newer version was saved in another tab.";
        updateSaveIndicator();
      }
    };
  } catch {}
}

let currentUser = null;
let autosaveTimer = null;
let activeSavePromise = null;
let editorApi = null;

function setStateSection(mode) {
  const sections = {
    signedOut: document.getElementById("createSignedOut"),
    loading: document.getElementById("createLoading"),
    error: document.getElementById("createError"),
    gate: document.getElementById("createApprovalGate"),
    workspace: document.getElementById("createWorkspace"),
  };
  Object.entries(sections).forEach(([k, el]) => {
    if (el) el.classList.toggle("hidden", k !== mode);
  });
}

function updateSaveIndicator() {
  const chip = document.getElementById("createSaveStatusChip");
  const saveBtn = document.getElementById("createSaveNowBtn");
  if (saveBtn) saveBtn.disabled = state.lockedForEdit || state.saving;
  if (!chip) return;
  if (state.lockedForEdit) {
    chip.textContent = "Locked (attempts started)";
    return;
  }
  if (state.saving) {
    chip.textContent = "Saving draft...";
    return;
  }
  if (state.saveError) {
    chip.textContent = "Save error";
    return;
  }
  if (state.dirty) {
    chip.textContent = "Unsaved changes";
    return;
  }
  if (state.lastSavedAt) {
    chip.textContent = `Saved ${new Date(state.lastSavedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    return;
  }
  chip.textContent = "New draft";
}

function markDirty({ autosave = true } = {}) {
  state.editRev += 1;
  state.dirty = true;
  state.saveError = "";
  updateSaveIndicator();
  if (autosave && !state.lockedForEdit && currentUser) {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      if (state.dirty && !state.lockedForEdit) {
        saveDraft({ silent: true, flushLatest: false });
      }
    }, 1500);
  }
}

async function saveDraft({ silent = false, flushLatest = true } = {}) {
  if (state.lockedForEdit) return false;
  clearTimeout(autosaveTimer);

  if (activeSavePromise) {
    await activeSavePromise;
    if (!state.dirty || !flushLatest) return !state.saveError;
  }

  const runSave = async () => {
    const revAtStart = state.editRev;
    state.saving = true;
    state.saveError = "";
    updateSaveIndicator();

    try {
      const payload = {
        testId: state.testId || undefined,
        expectedVersion: state.testId && state.draftVersion ? state.draftVersion : undefined,
        title: state.title || `${state.exam.toUpperCase()} Test Draft`,
        exam: state.exam,
        paper: state.paper,
        classLevel: state.classLevel,
        method: state.method,
        topicsBySubject: state.topicsBySubject,
        questions: state.questions,
        marking: state.marking,
        durationMin: Number(state.durationMinutes) || 60,
        instructions: state.instructions || "",
        examMode: state.examMode,
        releaseAnswerKey: state.releaseAnswerKey,
        accessMode: state.accessMode,
        window: {
          opensAt: state.opensAt,
          closesAt: state.closesAt,
          hardStop: state.hardStop,
          tz: TEACHER_DEFAULT_TIMEZONE,
        },
      };
      TEACHER_DRAFT_BACKUP.save({
        testId: state.testId || "",
        title: payload.title,
        exam: payload.exam,
        questions: payload.questions,
        updatedAt: Date.now(),
      });
      const saveKey = createIdempotencyKey("tdraft");
      const res = await teacherApiPost("teacher-draft-save", payload, { idempotencyKey: saveKey });
      if (res?.quota) state.weeklyQuota = res.quota;
      if (res?.test?.id) {
        state.testId = res.test.id;
        const url = new URL(window.location.href);
        if (url.searchParams.get("id") !== state.testId) {
          url.searchParams.set("id", state.testId);
          window.history.replaceState({}, "", url.toString());
        }
      }
      if (Number.isFinite(Number(res?.test?.version))) {
        state.draftVersion = Number(res.test.version);
      }
      try {
        draftChannel?.postMessage({ tabId: tabClientId, testId: state.testId, version: state.draftVersion });
      } catch {}
      TEACHER_DRAFT_BACKUP.clear();
      if (state.editRev === revAtStart) {
        if (Array.isArray(res?.questions) && state.currentStep !== 4) {
          state.questions = res.questions;
        } else if (Array.isArray(res?.questions)) {
          // Keep live DOM inputs intact in Step 5; only sync server-assigned IDs cleanly
          res.questions.forEach((sq, i) => {
            if (state.questions[i] && sq?.id) state.questions[i].id = sq.id;
          });
        }
        state.dirty = false;
        state.lastSavedAt = Date.now();
        if (!silent) showToast("Draft saved.", "success", 2200);
      } else {
        state.dirty = true;
      }
      updateSaveIndicator();
      renderWizardHeader();
      if (!silent && state.currentStep === 6) renderStepBody();
      return true;
    } catch (err) {
      if (err?.status === 409 && err?.data?.code === "VERSION_CONFLICT") {
        const decision = await confirmConflictDialog({
          title: UX_STRINGS.conflict.title,
          body: UX_STRINGS.conflict.body(state.title || "this draft", err?.data?.serverVersion || ""),
        });
        if (decision === "review") {
          await bootCreateWizard();
          return false;
        }
        if (decision === "keep_mine") {
          state.draftVersion = Number(err?.data?.serverVersion) || null;
          state.saving = false;
          return saveDraft({ silent, flushLatest: false });
        }
        if (decision === "save_copy" && state.testId) {
          const prevTitle = state.title || `${state.exam.toUpperCase()} Test Draft`;
          state.testId = "";
          state.draftVersion = null;
          state.title = `${prevTitle} (Copy)`;
          state.saving = false;
          return saveDraft({ silent, flushLatest: false });
        }
      }
      if (err?.status === 401) {
        showToast(UX_STRINGS.sessionExpired.body, "error", 5000);
      }
      if (err?.data?.quota && typeof err.data.quota === "object") {
        state.weeklyQuota = {
          ...(state.weeklyQuota || {}),
          testsCreated: err.data.quota,
        };
      }
      state.saveError = err?.message || "Could not save draft.";
      if (!silent || Number(err?.status) === 429) showToast(state.saveError, "error", 4200);
      updateSaveIndicator();
      renderWizardHeader();
      return false;
    } finally {
      state.saving = false;
      updateSaveIndicator();
    }
  };

  activeSavePromise = runSave();
  let ok;
  try {
    ok = await activeSavePromise;
  } finally {
    activeSavePromise = null;
  }

  // If user typed while this save was in flight and caller requested flush (e.g., Publish/Save), save latest edits immediately
  if (ok && state.dirty && flushLatest) {
    return saveDraft({ silent, flushLatest: false });
  }
  return ok;
}

function getAllSelectedTopics() {
  const out = [];
  for (const list of Object.values(state.topicsBySubject || {})) {
    for (const t of Array.isArray(list) ? list : []) {
      out.push(`${t}`);
    }
  }
  return out;
}

function getAvailableSubjects() {
  const syllabusMap = getSyllabusForExamAndClass(state.exam, state.classLevel);
  const chosen = Object.keys(state.topicsBySubject || {}).filter((s) => (state.topicsBySubject[s] || []).length > 0);
  return chosen.length > 0 ? chosen : Object.keys(syllabusMap);
}

let activeAiAbort = null;
let aiCancelBannerMsg = "";

function renderWizardHeader() {
  const stepperEl = document.getElementById("createStepperContainer");
  if (stepperEl) {
    renderStepper(stepperEl, state.currentStep, { steps: WIZARD_STEPS.map((s) => s.label) });
  }

  const tabsEl = document.getElementById("createStepQuickNav");
  if (tabsEl) {
    tabsEl.innerHTML = WIZARD_STEPS.map((st, i) => {
      const active = i === state.currentStep;
      return `<button type="button" data-jump-step="${i}"
        class="px-2.5 py-1.5 border font-label text-[10px] uppercase tracking-wider cursor-pointer ${
          active ? "border-ink bg-ink text-paper font-bold" : "border-control-aa bg-paper text-ink hover:border-ink"
        }">${i + 1}. ${escapeHtml(st.label)}</button>`;
    }).join("");

    tabsEl.querySelectorAll("[data-jump-step]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.currentStep = Number(btn.dataset.jumpStep);
        renderAllWizard();
      });
    });
  }

  const lockBanner = document.getElementById("createLockedBanner");
  if (lockBanner) {
    lockBanner.classList.toggle("hidden", !state.lockedForEdit);
  }

  const quotaBanner = document.getElementById("createWeeklyQuotaBanner");
  const quotaTextEl = document.getElementById("createWeeklyQuotaText");
  if (quotaBanner && quotaTextEl && state.weeklyQuota) {
    const testsQ = state.weeklyQuota.testsCreated || { used: 0, limit: TEACHER_WEEKLY_TEST_LIMIT, remaining: TEACHER_WEEKLY_TEST_LIMIT };
    const aiQ = state.weeklyQuota.aiGenerations || { used: 0, limit: TEACHER_WEEKLY_AI_GEN_LIMIT, remaining: TEACHER_WEEKLY_AI_GEN_LIMIT };
    const blockedNew = !state.testId && Number(testsQ.remaining) === 0;
    quotaBanner.classList.remove("hidden");
    quotaBanner.classList.toggle("border-examred", blockedNew);
    quotaBanner.classList.toggle("border-ink", !blockedNew);
    quotaTextEl.classList.toggle("text-examred", blockedNew);
    quotaTextEl.textContent = blockedNew
      ? `Weekly test limit reached (${testsQ.used}/${testsQ.limit} tests created this week). Existing drafts can still be edited & published.`
      : `This week: ${testsQ.used}/${testsQ.limit} new tests created (${testsQ.remaining} left) · ${aiQ.used}/${aiQ.limit} AI generations (${aiQ.remaining} left)`;
  }
}

function validateScheduleInputs() {
  const errors = [];
  const durMs = Math.max(5, Number(state.durationMinutes) || 60) * 60 * 1000;
  if (!state.title || state.title.trim().length < 3) {
    errors.push("Enter a test title (at least 3 characters) in Step 6.");
  }
  if (!state.opensAt || !state.closesAt) {
    errors.push("Set both Opens At and Closes At timestamps in Step 6.");
  } else {
    if (state.closesAt <= Date.now()) errors.push("Closing time must be in the future.");
    if (state.closesAt <= state.opensAt) errors.push("Closing time must be after opening time.");
    else if (state.closesAt - state.opensAt < durMs) {
      errors.push(`Active window must be at least ${state.durationMinutes} minutes long.`);
    }
  }
  const needsPin = state.accessMode === "pin" || state.accessMode === "invite_pin";
  if (needsPin && !state.hasSavedPin && !/^[A-Za-z0-9]{4,8}$/.test(String(state.livePin || "").trim())) {
    errors.push("Enter a 4–8 alphanumeric Live PIN in Step 6.");
  }
  if (state.saveToBank && !state.bankConsent) {
    errors.push("Tick the originality & sharing consent statement to submit questions to the bank.");
  }
  return errors;
}

function renderStepBody() {
  const host = document.getElementById("createStepContent");
  if (!host) return;
  const locked = state.lockedForEdit;

  if (state.currentStep === 0) {
    const cards = [
      { exam: "jee", paper: "main", title: "JEE Main", desc: "Physics, Chemistry, Maths — +4 / -1 single & numerical preset." },
      { exam: "jee", paper: "advanced", title: "JEE Advanced", desc: "Multi-concept single, multiple-correct with partial marking, numerical." },
      { exam: "neet", paper: "default", title: "NEET (UG)", desc: "Physics, Chemistry, Botany, Zoology — NCERT aligned, +4 / -1." },
      { exam: "mhtcet", paper: "default", title: "MHT-CET", desc: "PCM / PCB Maharashtra syllabus — weighted Maths (+2), zero negative." },
    ];
    host.innerHTML = `
      <div class="space-y-md">
        <div>
          <span class="font-label text-[10px] text-pencil uppercase">Step 1 of 7</span>
          <h2 class="font-headline text-headline-md text-ink">Choose Target Examination</h2>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-md">
          ${cards
            .map((c) => {
              const selected = state.exam === c.exam && (c.exam !== "jee" || state.paper === c.paper);
              return `
              <button type="button" data-pick-exam="${c.exam}" data-pick-paper="${c.paper}" ${locked ? "disabled" : ""}
                class="text-left p-lg cursor-pointer teacher-card-option ${selected ? "is-selected" : ""}">
                <div class="font-display text-title-md font-bold">${escapeHtml(c.title)}</div>
                <p class="font-body text-xs mt-1 teacher-card-desc">${escapeHtml(c.desc)}</p>
              </button>`;
            })
            .join("")}
        </div>
      </div>`;

    host.querySelectorAll("[data-pick-exam]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextExam = btn.dataset.pickExam;
        const nextPaper = btn.dataset.pickPaper;
        const changed = state.exam !== nextExam || state.paper !== nextPaper;
        state.exam = nextExam;
        state.paper = nextPaper;
        if (changed) {
          state.topicsBySubject = {};
          if (!state.markingCustomized) {
            state.marking = getExamPresetMarking(state.exam, state.paper);
          }
          markDirty();
        }
        renderStepBody();
      });
    });
  } else if (state.currentStep === 1) {
    const opts = [
      { id: "11", title: "Class 11th", desc: "First-year fundamentals and mechanics/foundation units only." },
      { id: "12", title: "Class 12th", desc: "Board-year chapters only." },
      { id: "both", title: "Both Class 11th & 12th", desc: "Full syllabus across both classes for grand/mock papers." },
    ];
    host.innerHTML = `
      <div class="space-y-md">
        <div>
          <span class="font-label text-[10px] text-pencil uppercase">Step 2 of 7</span>
          <h2 class="font-headline text-headline-md text-ink">Select Class Level</h2>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-md">
          ${opts
            .map((o) => {
              const selected = state.classLevel === o.id;
              return `
              <button type="button" data-pick-class="${o.id}" ${locked ? "disabled" : ""}
                class="text-left p-lg cursor-pointer teacher-card-option ${selected ? "is-selected" : ""}">
                <div class="font-display text-title-md font-bold">${escapeHtml(o.title)}</div>
                <p class="font-body text-xs mt-1 teacher-card-desc">${escapeHtml(o.desc)}</p>
              </button>`;
            })
            .join("")}
        </div>
      </div>`;

    host.querySelectorAll("[data-pick-class]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.classLevel !== btn.dataset.pickClass) {
          state.classLevel = btn.dataset.pickClass;
          state.topicsBySubject = {};
          markDirty();
        }
        renderStepBody();
      });
    });
  } else if (state.currentStep === 2) {
    const syllabusMap = getSyllabusForExamAndClass(state.exam, state.classLevel);
    const filterQ = state.topicFilter.trim().toLowerCase();
    const totalPicked = getAllSelectedTopics().length;
    const subjectEntries = Object.entries(syllabusMap);
    const anyTopicsMatch = subjectEntries.some(([, list]) =>
      list.some((t) => !filterQ || t.toLowerCase().includes(filterQ))
    );

    host.innerHTML = `
      <div class="space-y-md">
        <div class="flex flex-wrap items-end justify-between gap-sm">
          <div>
            <span class="font-label text-[10px] text-pencil uppercase">Step 3 of 7</span>
            <h2 class="font-headline text-headline-md text-ink">Select Syllabus Topics (${totalPicked} selected)</h2>
          </div>
          <input id="wizardTopicSearch" type="search" value="${escapeHtml(state.topicFilter)}" placeholder="Filter chapters..."
            class="border border-ink bg-paper px-3 py-1.5 font-body text-xs text-ink w-full sm:w-64" />
        </div>
        ${
          !anyTopicsMatch && filterQ
            ? `<div id="wizardTopicsNoResults"></div>`
            : `<div class="space-y-md">
          ${subjectEntries
            .map(([subj, list]) => {
              const pickedSet = new Set(state.topicsBySubject[subj] || []);
              const filtered = list.filter((t) => !filterQ || t.toLowerCase().includes(filterQ));
              if (filterQ && filtered.length === 0) return "";
              return `
              <div class="bg-white border-2 border-ink p-md space-y-sm">
                <div class="flex flex-wrap items-center justify-between gap-2 border-b border-gridline pb-2">
                  <span class="font-display text-sm font-bold text-ink">${escapeHtml(subj)} (${pickedSet.size}/${list.length})</span>
                  ${
                    !locked
                      ? `<div class="flex gap-2">
                           <button type="button" data-subj-all="${escapeHtml(subj)}" class="font-label text-[10px] text-jeeblue hover:underline uppercase cursor-pointer">Select All</button>
                           <button type="button" data-subj-clear="${escapeHtml(subj)}" class="font-label text-[10px] text-pencil hover:text-ink uppercase cursor-pointer">Clear</button>
                         </div>`
                      : ""
                  }
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  ${filtered
                    .map((topic) => {
                      const on = pickedSet.has(topic);
                      return `
                      <label class="flex items-start gap-2 border px-2.5 py-2 text-xs cursor-pointer ${
                        on ? "border-ink bg-paper font-semibold" : "border-control-aa bg-white"
                      }">
                        <input type="checkbox" data-topic-subj="${escapeHtml(subj)}" value="${escapeHtml(topic)}" ${on ? "checked" : ""} ${locked ? "disabled" : ""}
                          class="mt-0.5 w-4 h-4 accent-ink shrink-0" />
                        <span class="font-body text-ink">${escapeHtml(topic)}</span>
                      </label>`;
                    })
                    .join("")}
                </div>
              </div>`;
            })
            .join("")}
        </div>`
        }
      </div>`;

    if (!anyTopicsMatch && filterQ) {
      renderNoResultsState("wizardTopicsNoResults", {
        query: state.topicFilter,
        title: "No chapters match your search",
        clearLabel: "Clear search",
        onClear: () => {
          state.topicFilter = "";
          renderStepBody();
        },
      });
    }

    document.getElementById("wizardTopicSearch")?.addEventListener("input", (e) => {
      state.topicFilter = e.target.value;
      renderStepBody();
    });

    host.querySelectorAll("[data-topic-subj]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const subj = cb.dataset.topicSubj;
        const topic = cb.value;
        const set = new Set(state.topicsBySubject[subj] || []);
        if (cb.checked) set.add(topic);
        else set.delete(topic);
        if (set.size > 0) state.topicsBySubject[subj] = [...set];
        else delete state.topicsBySubject[subj];
        markDirty();
        renderStepBody();
      });
    });

    host.querySelectorAll("[data-subj-all]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const subj = btn.dataset.subjAll;
        state.topicsBySubject[subj] = [...(syllabusMap[subj] || [])];
        markDirty();
        renderStepBody();
      });
    });

    host.querySelectorAll("[data-subj-clear]").forEach((btn) => {
      btn.addEventListener("click", () => {
        delete state.topicsBySubject[btn.dataset.subjClear];
        markDirty();
        renderStepBody();
      });
    });
  } else if (state.currentStep === 3) {
    const aiQ = state.weeklyQuota?.aiGenerations || { used: 0, limit: TEACHER_WEEKLY_AI_GEN_LIMIT, remaining: TEACHER_WEEKLY_AI_GEN_LIMIT };
    const keyNote = `Strict ${aiQ.limit} AI generations per week & ${TEACHER_WEEKLY_TEST_LIMIT} tests/week (${aiQ.remaining}/${aiQ.limit} AI left).`;

    host.innerHTML = `
      <div class="space-y-md">
        <div>
          <span class="font-label text-[10px] text-pencil uppercase">Step 4 of 7</span>
          <h2 class="font-headline text-headline-md text-ink">Choose Question Creation Method</h2>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-lg">
          <button type="button" data-pick-method="ai" ${locked ? "disabled" : ""}
            class="text-left p-xl cursor-pointer space-y-sm teacher-card-option ${state.method === "ai" ? "is-selected" : ""}">
            <div class="flex items-center gap-2">
              <span class="material-symbols-outlined text-2xl" aria-hidden="true">auto_awesome</span>
              <span class="font-display text-title-md font-bold">Generate with AI (Editable)</span>
            </div>
            <p class="font-body text-xs teacher-card-desc">
              Paper AI generates verified exam-grade questions from your selected topics. Every question, option, key, and solution remains 100% editable.
            </p>
            <div class="font-mono text-[10px] border px-2 py-1 inline-block teacher-card-badge border-gridline">
              ${escapeHtml(keyNote)}
            </div>
          </button>

          <button type="button" data-pick-method="manual" ${locked ? "disabled" : ""}
            class="text-left p-xl cursor-pointer space-y-sm teacher-card-option ${state.method === "manual" ? "is-selected" : ""}">
            <div class="flex items-center gap-2">
              <span class="material-symbols-outlined text-2xl" aria-hidden="true">edit_note</span>
              <span class="font-display text-title-md font-bold">Write Manually / Import CSV</span>
            </div>
            <p class="font-body text-xs teacher-card-desc">
              Author custom questions from scratch with live LaTeX and SMILES chemical rendering, or import a prepared CSV spreadsheet.
            </p>
            <div class="font-mono text-[10px] border px-2 py-1 inline-block teacher-card-badge border-gridline">
              No AI quota used &middot; Counts toward ${TEACHER_WEEKLY_TEST_LIMIT}/week tests limit
            </div>
          </button>
        </div>
      </div>`;

    host.querySelectorAll("[data-pick-method]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.method = btn.dataset.pickMethod;
        if (state.method === "manual" && state.questions.length === 0) {
          const subjs = getAvailableSubjects();
          const topics = getAllSelectedTopics();
          state.questions.push(createBlankQuestion({ subject: subjs[0], topic: topics[0] || "General" }));
        }
        markDirty();
        renderStepBody();
      });
    });
  } else if (state.currentStep === 4) {
    const topics = getAllSelectedTopics();
    const aiQ = state.weeklyQuota?.aiGenerations || { used: 0, limit: TEACHER_WEEKLY_AI_GEN_LIMIT, remaining: TEACHER_WEEKLY_AI_GEN_LIMIT };
    const aiLimitReached = Number(aiQ.remaining) === 0;
    host.innerHTML = `
      <div class="space-y-lg">
        <div>
          <span class="font-label text-[10px] text-pencil uppercase">Step 5 of 7</span>
          <h2 class="font-headline text-headline-md text-ink">Questions Editor</h2>
        </div>

        <section class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-md">
          <div class="flex flex-wrap items-center justify-between gap-sm">
            <div>
              <h3 class="font-display text-title-md text-ink flex items-center gap-2">
                <span class="material-symbols-outlined text-lg" aria-hidden="true">auto_awesome</span>
                <span>AI Draft Generator</span>
              </h3>
              <p class="font-body text-xs text-pencil">${
                topics.length > 0
                  ? `${topics.length} syllabus topic(s) selected &middot; Strict ${aiQ.limit}/week limit (${aiQ.remaining} AI batch${aiQ.remaining === 1 ? "" : "es"} remaining)`
                  : "Go back to Step 3 to pick at least one syllabus topic before generating."
              }</p>
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-sm items-end">
            <label class="flex flex-col gap-1">
              <span class="font-label text-[10px] text-pencil uppercase font-semibold">Number of Questions (Batch)</span>
              <input id="aiGenCountInput" type="number" min="1" max="20" value="${state.aiCount}" ${locked ? "disabled" : ""}
                class="border border-ink bg-paper px-3 py-1.5 font-mono text-xs text-ink" />
            </label>
            <label class="flex flex-col gap-1">
              <span class="font-label text-[10px] text-pencil uppercase font-semibold">Difficulty Mix</span>
              <select id="aiGenDiffSelect" ${locked ? "disabled" : ""} class="border border-ink bg-paper px-3 py-1.5 font-body text-xs text-ink">
                <option value="Mixed" ${state.aiDifficulty === "Mixed" ? "selected" : ""}>Mixed (Balanced)</option>
                <option value="Easy" ${state.aiDifficulty === "Easy" ? "selected" : ""}>Easy</option>
                <option value="Moderate" ${state.aiDifficulty === "Moderate" ? "selected" : ""}>Moderate</option>
                <option value="Hard" ${state.aiDifficulty === "Hard" ? "selected" : ""}>Hard</option>
              </select>
            </label>
            <button id="aiGenRunBtn" type="button" ${locked || topics.length === 0 || state.aiGenerating || aiLimitReached ? "disabled" : ""}
              class="paper-btn-primary py-2 px-md text-xs justify-center">
              <span class="material-symbols-outlined text-sm" aria-hidden="true">auto_awesome</span>
              <span>${state.aiGenerating ? "Generating & Verifying..." : aiLimitReached ? "Weekly AI Limit Reached (5/5)" : "Generate AI Questions"}</span>
            </button>
          </div>
          <div id="teacherAiProgressHost" class="hidden"></div>
          ${
            aiCancelBannerMsg
              ? `<div role="status" class="border border-ink bg-paper p-sm flex items-center justify-between gap-sm text-xs">
                   <span class="font-body text-ink">${escapeHtml(aiCancelBannerMsg)}</span>
                   <button type="button" id="dismissAiCancelBtn" class="font-label text-[10px] underline uppercase cursor-pointer">Dismiss</button>
                 </div>`
              : ""
          }
        </section>

        <div id="questionsEditorMount"></div>
      </div>`;

    if (state.aiGenerating) {
      const progHost = document.getElementById("teacherAiProgressHost");
      if (progHost) {
        progHost.classList.remove("hidden");
        renderStepper(progHost, 0, {
          steps: ["Generating Draft", "Blind Verification"],
          statusText: `Drafting & verifying ${state.aiCount} ${state.aiDifficulty.toLowerCase()} question(s)...`,
          noteText: UX_STRINGS.p1.background.keepOpen,
          onCancel: () => activeAiAbort?.abort(),
          cancelLabel: "Stop generation",
        });
      }
    }
    document.getElementById("dismissAiCancelBtn")?.addEventListener("click", () => {
      aiCancelBannerMsg = "";
      renderStepBody();
    });

    document.getElementById("aiGenCountInput")?.addEventListener("change", (e) => {
      state.aiCount = Math.max(1, Math.min(20, Math.floor(Number(e.target.value) || 10)));
    });
    document.getElementById("aiGenDiffSelect")?.addEventListener("change", (e) => {
      state.aiDifficulty = e.target.value;
    });
    document.getElementById("aiGenRunBtn")?.addEventListener("click", async () => {
      if (state.aiGenerating || locked) return;
      aiCancelBannerMsg = "";
      activeAiAbort?.abort();
      activeAiAbort = new AbortController();
      state.aiGenerating = true;
      renderStepBody();
      const genBtn = document.getElementById("aiGenRunBtn");
      const genKey = createIdempotencyKey("tgen");
      try {
        const res = await teacherApiPost(
          "teacher-generate",
          {
            exam: state.exam,
            paper: state.paper,
            classLevel: state.classLevel,
            topicsBySubject: state.topicsBySubject,
            count: state.aiCount,
            difficulty: state.aiDifficulty,
            startOrder: state.questions.length,
          },
          { idempotencyKey: genKey, timeoutMs: 60000, signal: activeAiAbort.signal }
        );
        if (res?.quota) {
          state.weeklyQuota = {
            ...(state.weeklyQuota || {}),
            aiGenerations: res.quota,
          };
          renderWizardHeader();
        }
        const generated = Array.isArray(res?.questions) ? res.questions : [];
        if (generated.length > 0) {
          state.questions = [...state.questions, ...generated];
          markDirty();
          showToast(`Added ${generated.length} AI question(s) (${res.verifiedCount || 0} verified).`, "success", 3200);
        }
      } catch (err) {
        if (err?.name === "AbortError" || activeAiAbort?.signal?.aborted) {
          aiCancelBannerMsg = UX_STRINGS.p1.cancelled.bodyQuotaUsed;
        } else {
          if (err?.status === 429 && genBtn) {
            const sec = Number(err?.data?.retryAfterSec);
            if (Number.isFinite(sec) && sec > 0) {
              startCountdownLock(genBtn, { retryAfterSec: sec, readyText: "Generate AI Questions" });
            }
          }
          if (err?.data?.quota && typeof err.data.quota === "object") {
            state.weeklyQuota = {
              ...(state.weeklyQuota || {}),
              aiGenerations: err.data.quota,
            };
            renderWizardHeader();
          }
          showToast(err?.message || "Failed to generate questions.", "error", 4500);
        }
      } finally {
        activeAiAbort = null;
        state.aiGenerating = false;
        renderStepBody();
      }
    });

    editorApi = mountQuestionEditor({
      container: document.getElementById("questionsEditorMount"),
      getQuestions: () => state.questions,
      setQuestions: (next) => {
        state.questions = next;
      },
      getSubjectChoices: () => getAvailableSubjects(),
      getTopicSuggestions: () => getAllSelectedTopics(),
      getDefaultMarking: () => state.marking,
      isLocked: () => state.lockedForEdit,
      onMutate: () => markDirty(),
    });
    editorApi.refresh();
  } else if (state.currentStep === 5) {
    const m = state.marking;
    const computedRel = computeClientReleaseAt(state.closesAt, state.durationMinutes, state.hardStop);
    const needsPin = state.accessMode === "pin" || state.accessMode === "invite_pin";

    host.innerHTML = `
      <div class="space-y-lg">
        <div>
          <span class="font-label text-[10px] text-pencil uppercase">Step 6 of 7</span>
          <h2 class="font-headline text-headline-md text-ink">Settings, Marking, Active Period &amp; Access Mode</h2>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-lg">
          <div class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-sm">
            <h3 class="font-display text-title-md text-ink">1. Title, Duration &amp; Instructions</h3>
            <label class="flex flex-col gap-1">
              <span class="font-label text-[10px] text-pencil uppercase font-semibold">Test Title</span>
              <input id="setTitleInput" type="text" maxlength="120" value="${escapeHtml(state.title)}" ${locked ? "disabled" : ""}
                placeholder="e.g. Mechanics & Electrostatics Unit Test 1" class="border border-ink bg-paper px-3 py-2 font-body text-xs text-ink" />
            </label>
            <div class="grid grid-cols-2 gap-sm">
              <label class="flex flex-col gap-1">
                <span class="font-label text-[10px] text-pencil uppercase font-semibold">Duration (5–240 Min)</span>
                <input id="setDurationInput" type="number" min="5" max="240" value="${state.durationMinutes}" ${locked ? "disabled" : ""}
                  class="border border-ink bg-paper px-3 py-2 font-mono text-xs text-ink" />
              </label>
              <label class="flex flex-col gap-1">
                <span class="font-label text-[10px] text-pencil uppercase font-semibold">Exam Enforcement</span>
                <select id="setExamModeSelect" ${locked ? "disabled" : ""} class="border border-ink bg-paper px-3 py-2 font-body text-xs text-ink">
                  <option value="strict" ${state.examMode === "strict" ? "selected" : ""}>Strict Mode (Default)</option>
                  <option value="simulator" ${state.examMode === "simulator" ? "selected" : ""}>Simulator</option>
                </select>
              </label>
            </div>
            <label class="flex flex-col gap-1">
              <span class="font-label text-[10px] text-pencil uppercase font-semibold">Student Instructions</span>
              <textarea id="setInstrInput" rows="3" maxlength="2000" ${locked ? "disabled" : ""}
                class="border border-ink bg-paper px-3 py-2 font-body text-xs text-ink">${escapeHtml(state.instructions)}</textarea>
            </label>
          </div>

          <div class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-sm">
            <div class="flex items-center justify-between gap-2">
              <h3 class="font-display text-title-md text-ink">2. Custom Marking Rules</h3>
              ${!locked ? `<button type="button" id="setResetMarkingBtn" class="font-label text-[10px] text-jeeblue hover:underline uppercase cursor-pointer">Reset Preset</button>` : ""}
            </div>
            <div class="grid grid-cols-3 gap-sm">
              <label class="flex flex-col gap-1">
                <span class="font-label text-[10px] text-pencil uppercase">Correct (+)</span>
                <input id="markCorrectInput" type="number" min="0.5" max="20" step="0.5" value="${m.correct}" ${locked ? "disabled" : ""}
                  class="border border-ink bg-paper px-2.5 py-1.5 font-mono text-xs text-ink" />
              </label>
              <label class="flex flex-col gap-1">
                <span class="font-label text-[10px] text-pencil uppercase">Wrong (&minus;)</span>
                <input id="markWrongInput" type="number" min="-10" max="0" step="0.5" value="${m.wrong}" ${locked ? "disabled" : ""}
                  class="border border-ink bg-paper px-2.5 py-1.5 font-mono text-xs text-ink" />
              </label>
              <label class="flex flex-col gap-1">
                <span class="font-label text-[10px] text-pencil uppercase">Skipped</span>
                <input id="markSkipInput" type="number" min="-5" max="5" step="0.5" value="${m.unattempted}" ${locked ? "disabled" : ""}
                  class="border border-ink bg-paper px-2.5 py-1.5 font-mono text-xs text-ink" />
              </label>
            </div>
            <label class="flex items-center gap-2 pt-2 cursor-pointer">
              <input id="markMultiPartialCb" type="checkbox" ${m.multiPartial ? "checked" : ""} ${locked ? "disabled" : ""} class="w-4 h-4 accent-ink" />
              <span class="font-body text-xs text-ink">Enable partial marking for Multiple-Correct (JEE Advanced)</span>
            </label>
            <label class="flex items-start gap-2 pt-1 cursor-pointer">
              <input id="setReleaseKeyCb" type="checkbox" ${state.releaseAnswerKey ? "checked" : ""} ${locked ? "disabled" : ""} class="mt-0.5 w-4 h-4 accent-ink" />
              <span class="font-body text-xs text-ink">Show questions with correct answers &amp; solutions after results release</span>
            </label>
          </div>

          <div class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-sm">
            <h3 class="font-display text-title-md text-ink">3. Active Test Window (India Time / Local)</h3>
            <div class="flex flex-wrap gap-2">
              <button type="button" id="winPresetNow24Btn" ${locked ? "disabled" : ""} class="px-2 py-1 border border-ink bg-paper font-label text-[10px] uppercase cursor-pointer">Open Now &middot; 24h</button>
              <button type="button" id="winPresetNextHourBtn" ${locked ? "disabled" : ""} class="px-2 py-1 border border-ink bg-paper font-label text-[10px] uppercase cursor-pointer">In 1h &middot; 3h Slot</button>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-sm">
              <label class="flex flex-col gap-1">
                <span class="font-label text-[10px] text-pencil uppercase font-semibold">Opens At</span>
                <input id="winOpensInput" type="datetime-local" value="${msToLocalInputVal(state.opensAt)}" ${locked ? "disabled" : ""}
                  class="border border-ink bg-paper px-2.5 py-1.5 font-mono text-xs text-ink" />
              </label>
              <label class="flex flex-col gap-1">
                <span class="font-label text-[10px] text-pencil uppercase font-semibold">Closes At</span>
                <input id="winClosesInput" type="datetime-local" value="${msToLocalInputVal(state.closesAt)}" ${locked ? "disabled" : ""}
                  class="border border-ink bg-paper px-2.5 py-1.5 font-mono text-xs text-ink" />
              </label>
            </div>
            <label class="flex items-start gap-2 pt-1 cursor-pointer">
              <input id="winHardStopCb" type="checkbox" ${state.hardStop ? "checked" : ""} ${locked ? "disabled" : ""} class="mt-0.5 w-4 h-4 accent-ink" />
              <span class="font-body text-xs text-ink"><strong>Hard stop at closing time:</strong> auto-submit any active attempt at Closes At instead of letting late starters finish their full duration.</span>
            </label>
            <div class="border border-gridline bg-paper p-sm text-xs">
              <span class="font-label text-[10px] text-jeeblue uppercase font-bold block">Computed Results Release Time</span>
              <span id="computedReleaseDisplay" class="font-mono font-bold text-ink">${computedRel ? escapeHtml(formatShortDateTime(computedRel)) : "—"}</span>
              <span class="block font-body text-[11px] text-pencil mt-0.5">Students never see scores or keys before this time (${state.hardStop ? "equals Closes At" : "Closes At + full duration"}).</span>
            </div>
          </div>

          <div class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-sm">
            <h3 class="font-display text-title-md text-ink">4. Student Access Mode</h3>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              ${[
                { id: "open", label: "Open Link", desc: "Name & email with server + device lock." },
                { id: "invite", label: "Single-use Invites", desc: "Unique personal link per student (create after publish)." },
                { id: "pin", label: "Live Class PIN", desc: "Shared PIN that expires at a cutoff." },
                { id: "invite_pin", label: "Invite + Live PIN", desc: "Strictest: personal link plus live classroom PIN." },
              ]
                .map(
                  (am) => `
                  <button type="button" data-pick-access="${am.id}" ${locked ? "disabled" : ""}
                    class="text-left p-2.5 cursor-pointer teacher-card-option ${state.accessMode === am.id ? "is-selected" : ""}">
                    <div class="font-display text-xs font-bold">${escapeHtml(am.label)}</div>
                    <div class="font-body text-[10px] teacher-card-desc">${escapeHtml(am.desc)}</div>
                  </button>`
                )
                .join("")}
            </div>
            ${
              needsPin
                ? `<div class="border border-ink bg-paper p-sm grid grid-cols-1 sm:grid-cols-2 gap-sm">
                     <label class="flex flex-col gap-1">
                       <span class="font-label text-[10px] text-pencil uppercase font-semibold">Live PIN (4–8 Letters/Digits)</span>
                       <input id="setLivePinInput" type="text" maxlength="8" value="${escapeHtml(state.livePin)}" ${locked ? "disabled" : ""}
                         placeholder="${state.hasSavedPin ? "Already set (leave blank to keep)" : "e.g. PHY2026"}"
                         class="border border-ink bg-white px-2.5 py-1.5 font-mono text-xs text-ink uppercase" />
                     </label>
                     <label class="flex flex-col gap-1">
                       <span class="font-label text-[10px] text-pencil uppercase font-semibold">PIN Valid Until</span>
                       <input id="setPinDeadlineInput" type="datetime-local" value="${msToLocalInputVal(state.pinDeadlineAt || state.closesAt)}" ${locked ? "disabled" : ""}
                         class="border border-ink bg-white px-2.5 py-1.5 font-mono text-xs text-ink" />
                     </label>
                   </div>`
                : ""
            }
            <div class="border border-gridline bg-paper p-sm space-y-1">
              <p class="font-label text-[10px] text-ink uppercase font-bold">Zero-Trust Strict Exam Rules (Fixed)</p>
              <p class="font-body text-[11px] text-pencil">Server timer, single active session, 1 attempt per email &amp; device cookie, tab/focus monitoring, auto-submit on 3 strikes, zero pause.</p>
            </div>
          </div>
        </div>
      </div>`;

    document.getElementById("setTitleInput")?.addEventListener("input", (e) => {
      state.title = e.target.value;
      markDirty();
    });
    document.getElementById("setDurationInput")?.addEventListener("change", (e) => {
      state.durationMinutes = Math.max(5, Math.min(240, Math.floor(Number(e.target.value) || 60)));
      markDirty();
      renderStepBody();
    });
    document.getElementById("setExamModeSelect")?.addEventListener("change", (e) => {
      state.examMode = e.target.value === "simulator" ? "simulator" : "strict";
      markDirty();
    });
    document.getElementById("setInstrInput")?.addEventListener("input", (e) => {
      state.instructions = e.target.value;
      markDirty();
    });
    document.getElementById("markCorrectInput")?.addEventListener("change", (e) => {
      const val = Number(e.target.value);
      if (Number.isFinite(val) && val >= 0.5 && val <= 20) {
        state.marking.correct = val;
        state.marking.multiFull = val;
        state.marking.numericalCorrect = val;
        state.markingCustomized = true;
        markDirty();
      }
    });
    document.getElementById("markWrongInput")?.addEventListener("change", (e) => {
      const val = Number(e.target.value);
      if (Number.isFinite(val) && val >= -10 && val <= 0) {
        state.marking.wrong = val;
        state.markingCustomized = true;
        markDirty();
      }
    });
    document.getElementById("markSkipInput")?.addEventListener("change", (e) => {
      const val = Number(e.target.value);
      if (Number.isFinite(val) && val >= -5 && val <= 5) {
        state.marking.unattempted = val;
        state.markingCustomized = true;
        markDirty();
      }
    });
    document.getElementById("markMultiPartialCb")?.addEventListener("change", (e) => {
      state.marking.multiPartial = e.target.checked;
      state.markingCustomized = true;
      markDirty();
    });
    document.getElementById("setReleaseKeyCb")?.addEventListener("change", (e) => {
      state.releaseAnswerKey = e.target.checked;
      markDirty();
    });
    document.getElementById("setResetMarkingBtn")?.addEventListener("click", () => {
      state.marking = getExamPresetMarking(state.exam, state.paper);
      state.markingCustomized = false;
      markDirty();
      renderStepBody();
    });
    document.getElementById("winPresetNow24Btn")?.addEventListener("click", () => {
      state.opensAt = Date.now() + 60 * 1000;
      state.closesAt = state.opensAt + 24 * 60 * 60 * 1000;
      state.pinDeadlineAt = state.closesAt;
      markDirty();
      renderStepBody();
    });
    document.getElementById("winPresetNextHourBtn")?.addEventListener("click", () => {
      state.opensAt = Date.now() + 60 * 60 * 1000;
      state.closesAt = state.opensAt + 3 * 60 * 60 * 1000;
      state.pinDeadlineAt = state.closesAt;
      markDirty();
      renderStepBody();
    });
    document.getElementById("winOpensInput")?.addEventListener("change", (e) => {
      const ms = localInputValToMs(e.target.value);
      if (ms) {
        state.opensAt = ms;
        markDirty();
        renderStepBody();
      }
    });
    document.getElementById("winClosesInput")?.addEventListener("change", (e) => {
      const ms = localInputValToMs(e.target.value);
      if (ms) {
        state.closesAt = ms;
        if (!state.pinDeadlineAt || state.pinDeadlineAt > ms) state.pinDeadlineAt = ms;
        markDirty();
        renderStepBody();
      }
    });
    document.getElementById("winHardStopCb")?.addEventListener("change", (e) => {
      state.hardStop = e.target.checked;
      markDirty();
      renderStepBody();
    });
    host.querySelectorAll("[data-pick-access]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.accessMode = btn.dataset.pickAccess;
        markDirty();
        renderStepBody();
      });
    });
    document.getElementById("setLivePinInput")?.addEventListener("input", (e) => {
      state.livePin = e.target.value.toUpperCase();
    });
    document.getElementById("setPinDeadlineInput")?.addEventListener("change", (e) => {
      const ms = localInputValToMs(e.target.value);
      if (ms) state.pinDeadlineAt = ms;
    });
  } else {
    const qVal = validateDraftQuestionsClient(state.questions);
    const schedErrors = validateScheduleInputs();
    const allErrors = [...(qVal.ok ? [] : qVal.errors), ...schedErrors];
    const topics = getAllSelectedTopics();
    const relAt = computeClientReleaseAt(state.closesAt, state.durationMinutes, state.hardStop);
    const shareUrl = state.publishedShareCode ? buildGuestShareUrl(state.publishedShareCode) : "";

    host.innerHTML = `
      <div class="space-y-lg">
        <div>
          <span class="font-label text-[10px] text-pencil uppercase">Step 7 of 7</span>
          <h2 class="font-headline text-headline-md text-ink">Review &amp; Publish Test Link</h2>
        </div>

        ${
          shareUrl
            ? `<section class="bg-white border-2 border-emerald p-lg paper-card-shadow grid grid-cols-1 md:grid-cols-3 gap-lg items-center">
                 <div class="md:col-span-2 space-y-sm">
                   <span class="teacher-status-badge teacher-status-approved">${escapeHtml(UX_STRINGS.p2.completion.wizardTitle)}</span>
                   <h3 class="font-display text-headline-md text-ink">Share with Your Students</h3>
                   <p class="font-body text-xs text-graphite">${escapeHtml(UX_STRINGS.p2.completion.wizardBody)}</p>
                   <div class="flex flex-wrap gap-2">
                     <input type="text" readonly value="${escapeHtml(shareUrl)}" class="flex-1 min-w-[200px] border border-ink bg-paper px-3 py-2 font-mono text-xs text-ink" />
                     <button type="button" id="pubCopyLinkBtn" class="paper-btn-primary py-2 px-md text-xs">Copy Link</button>
                     <button type="button" id="pubShareBtn" class="paper-btn-secondary py-2 px-md text-xs">
                       <span class="material-symbols-outlined text-sm" aria-hidden="true">share</span>
                       <span>Share / WhatsApp</span>
                     </button>
                   </div>
                   <div class="pt-1 flex flex-wrap gap-2">
                     <a href="/teacher/test.html?id=${encodeURIComponent(state.testId)}" class="paper-btn-primary py-2 px-md text-xs">Open Test Hub, Invites &amp; Results</a>
                   </div>
                 </div>
                 <div class="flex flex-col items-center gap-2 border border-ink bg-white p-sm">
                   <div id="pubQrPreview">${
                     (() => {
                       const qRes = safeBuildQrSvgString(shareUrl, { sizePx: 168 });
                       return qRes.ok
                         ? qRes.svg
                         : `<p class="font-body text-[11px] text-pencil p-sm max-w-[168px]">${escapeHtml(UX_STRINGS.p1.download.qrTooLarge)}</p>`;
                     })()
                   }</div>
                   <button type="button" id="pubDownloadQrBtn" class="font-label text-[10px] text-ink hover:underline uppercase cursor-pointer">
                     <span class="material-symbols-outlined text-xs align-middle" aria-hidden="true">download</span> Download QR PNG
                   </button>
                 </div>
               </section>`
            : ""
        }

        <div class="grid grid-cols-1 md:grid-cols-2 gap-lg">
          <div class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-sm">
            <h3 class="font-display text-title-md text-ink">Blueprint &amp; Schedule Summary</h3>
            <dl class="space-y-2 text-xs">
              <div class="flex justify-between border-b border-gridline pb-1"><dt class="text-pencil">Title</dt><dd class="font-bold text-ink">${escapeHtml(state.title || `${state.exam.toUpperCase()} Test Draft`)}</dd></div>
              <div class="flex justify-between border-b border-gridline pb-1"><dt class="text-pencil">Exam / Class</dt><dd class="font-bold text-ink uppercase">${escapeHtml(state.exam)} &middot; Class ${escapeHtml(state.classLevel)}</dd></div>
              <div class="flex justify-between border-b border-gridline pb-1"><dt class="text-pencil">Questions / Topics</dt><dd class="font-mono font-bold text-ink">${state.questions.length} Qs &middot; ${topics.length} topics</dd></div>
              <div class="flex justify-between border-b border-gridline pb-1"><dt class="text-pencil">Duration / Marking</dt><dd class="font-mono text-ink">${state.durationMinutes} min (+${state.marking.correct} / ${state.marking.wrong})</dd></div>
              <div class="flex justify-between border-b border-gridline pb-1"><dt class="text-pencil">Window Opens</dt><dd class="font-mono text-ink">${escapeHtml(formatShortDateTime(state.opensAt))}</dd></div>
              <div class="flex justify-between border-b border-gridline pb-1"><dt class="text-pencil">Window Closes</dt><dd class="font-mono text-ink">${escapeHtml(formatShortDateTime(state.closesAt))}</dd></div>
              <div class="flex justify-between border-b border-gridline pb-1"><dt class="text-pencil">Results Release</dt><dd class="font-mono font-bold text-jeeblue">${escapeHtml(formatShortDateTime(relAt))}</dd></div>
              <div class="flex justify-between pb-1"><dt class="text-pencil">Access Mode</dt><dd class="font-mono uppercase font-bold text-ink">${escapeHtml(state.accessMode.replace("_", " + "))}</dd></div>
            </dl>
          </div>

          <div class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-md">
            <h3 class="font-display text-title-md text-ink">Publish &amp; Optional Bank Contribution</h3>
            ${
              allErrors.length === 0
                ? `<div class="border border-emerald bg-paper p-sm flex items-start gap-2 text-xs text-emerald font-semibold">
                     <span class="material-symbols-outlined text-base shrink-0" aria-hidden="true">check_circle</span>
                     <span>All ${state.questions.length} question(s), schedule, and access checks pass. Ready to publish.</span>
                   </div>`
                : `<div class="border border-examred bg-paper p-sm space-y-1 text-xs text-examred">
                     <div class="font-bold">${allErrors.length} item(s) needed before publish:</div>
                     <ul class="list-disc pl-4 space-y-0.5">${allErrors.slice(0, 6).map((e) => `<li>${escapeHtml(e)}</li>`).join("")}</ul>
                   </div>`
            }

            <div class="border border-gridline bg-paper p-sm space-y-2">
              <label class="flex items-start gap-2 cursor-pointer">
                <input id="pubSaveToBankCb" type="checkbox" ${state.saveToBank ? "checked" : ""} ${locked ? "disabled" : ""} class="mt-0.5 w-4 h-4 accent-ink" />
                <span class="font-body text-xs text-ink font-semibold">Share my questions with the Paper AI question bank (queued for verification &amp; review)</span>
              </label>
              ${
                state.saveToBank
                  ? `<label class="flex items-start gap-2 pl-6 cursor-pointer">
                       <input id="pubBankConsentCb" type="checkbox" ${state.bankConsent ? "checked" : ""} ${locked ? "disabled" : ""} class="mt-0.5 w-4 h-4 accent-ink" />
                       <span class="font-body text-[11px] text-graphite">I wrote these questions or have the right to share them, and I allow Paper AI to use them in tests for other students.</span>
                     </label>`
                  : ""
              }
            </div>

            <div class="flex flex-wrap gap-sm">
              <button type="button" id="reviewSaveDraftBtn" ${locked ? "disabled" : ""} class="paper-btn-secondary text-xs">
                <span class="material-symbols-outlined text-sm" aria-hidden="true">save</span>
                <span>Save Draft</span>
              </button>
              <button type="button" id="reviewPublishBtn" ${locked || state.publishing || allErrors.length > 0 ? "disabled" : ""} class="paper-btn-primary text-xs">
                <span class="material-symbols-outlined text-sm" aria-hidden="true">rocket_launch</span>
                <span>${state.publishing ? "Publishing..." : shareUrl ? "Update Published Paper" : "Publish Test & Create Link"}</span>
              </button>
            </div>
          </div>
        </div>
      </div>`;

    document.getElementById("pubSaveToBankCb")?.addEventListener("change", (e) => {
      state.saveToBank = e.target.checked;
      if (!state.saveToBank) state.bankConsent = false;
      renderStepBody();
    });
    document.getElementById("pubBankConsentCb")?.addEventListener("change", (e) => {
      state.bankConsent = e.target.checked;
      renderStepBody();
    });
    document.getElementById("reviewSaveDraftBtn")?.addEventListener("click", () => saveDraft({ silent: false }));
    document.getElementById("reviewPublishBtn")?.addEventListener("click", publishTestFlow);
    document.getElementById("pubCopyLinkBtn")?.addEventListener("click", () => copyShareUrl(state.publishedShareCode));
    document.getElementById("pubDownloadQrBtn")?.addEventListener("click", async () => {
      if (!shareUrl) return;
      const qrOutcome = await downloadQrPng(shareUrl, `paper-ai-${state.publishedShareCode}.png`);
      if (qrOutcome && qrOutcome.ok === false) {
        showToast(UX_STRINGS.p1.download.qrTooLarge, "info", 3800);
      }
    });
    document.getElementById("pubShareBtn")?.addEventListener("click", async () => {
      if (!shareUrl) return;
      const msg = `${state.title || "Paper AI Test"}\nAttempt link: ${shareUrl}`;
      if (navigator.share) {
        try {
          await navigator.share({ title: state.title || "Paper AI Test", text: msg, url: shareUrl });
          return;
        } catch {
          // fall back to WhatsApp share URL
        }
      }
      window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, "_blank", "noopener,noreferrer");
    });
  }
}

async function publishTestFlow() {
  if (state.publishing || state.lockedForEdit) return;
  state.publishing = true;
  renderStepBody();

  try {
    // Ensure latest questions/settings are saved into draft first
    const savedOk = await saveDraft({ silent: true });
    if (!savedOk || !state.testId) {
      throw new Error(state.saveError || "Could not save draft before publishing.");
    }

    const pubBtn = document.getElementById("reviewPublishBtn");
    const restorePub = pubBtn ? setButtonBusy(pubBtn, true, UX_STRINGS.common.saving) : () => {};
    try {
      const res = await teacherApiPost(
        "teacher-test-publish",
        {
          testId: state.testId,
          title: state.title || `${state.exam.toUpperCase()} Test`,
          instructions: state.instructions || "",
          durationMin: Number(state.durationMinutes) || 60,
          examMode: state.examMode,
          releaseAnswerKey: state.releaseAnswerKey,
          accessMode: state.accessMode,
          livePin: state.livePin || undefined,
          pinDeadlineAt: state.pinDeadlineAt || state.closesAt,
          saveToBank: state.saveToBank,
          bankConsent: state.bankConsent,
          marking: state.marking,
          window: {
            opensAt: state.opensAt,
            closesAt: state.closesAt,
            hardStop: state.hardStop,
            tz: TEACHER_DEFAULT_TIMEZONE,
          },
        },
        { idempotencyKey: createIdempotencyKey("tpub") }
      );

      if (res?.test?.shareCode) {
        state.publishedShareCode = res.test.shareCode;
        state.hasSavedPin = Boolean(res.test.hasPin);
        state.livePin = "";
        if (Number.isFinite(Number(res?.test?.version))) {
          state.draftVersion = Number(res.test.version);
        }
        showToast("Test published! Student link & QR code ready.", "success", 3200);
      }
    } finally {
      restorePub();
    }
  } catch (err) {
    showToast(err?.message || "Failed to publish test.", "error", 4500);
  } finally {
    state.publishing = false;
    renderStepBody();
  }
}

function renderNavButtons() {
  const prevBtn = document.getElementById("createPrevStepBtn");
  const nextBtn = document.getElementById("createNextStepBtn");
  if (prevBtn) prevBtn.disabled = state.currentStep === 0;
  if (nextBtn) {
    nextBtn.classList.toggle("hidden", state.currentStep === WIZARD_STEPS.length - 1);
  }
}

function renderAllWizard() {
  renderWizardHeader();
  renderStepBody();
  renderNavButtons();
  updateSaveIndicator();
}

async function loadExistingDraftIfPresent() {
  const params = new URLSearchParams(window.location.search);
  const testId = String(params.get("id") || "").trim();
  const mode = String(params.get("mode") || "").trim().toLowerCase();
  if (mode === "manual") state.method = "manual";

  if (!testId) {
    const listRes = await teacherApiGet("teacher-tests-list");
    state.weeklyQuota = listRes?.quota || null;
    return;
  }

  const [res, listRes] = await Promise.all([
    teacherApiGet(`teacher-draft-load?testId=${encodeURIComponent(testId)}`),
    teacherApiGet("teacher-tests-list").catch(() => null),
  ]);
  if (listRes?.quota) state.weeklyQuota = listRes.quota;
  const test = res?.test || {};
  state.testId = test.id || testId;
  state.draftVersion = Number(test.version) || 1;
  state.lockedForEdit = Boolean(test.lockedForEdit);
  state.publishedShareCode = test.shareCode || "";
  state.title = test.title || "";
  state.exam = test.exam || "jee";
  state.paper = test.paper || "main";
  state.classLevel = test.classLevel || "both";
  state.topicsBySubject = test.topicsBySubject || {};
  state.method = test.method || "manual";
  state.questions = Array.isArray(res?.questions) ? res.questions : [];
  state.durationMinutes = test.settings?.durationSec
    ? Math.max(5, Math.min(240, Math.round(Number(test.settings.durationSec) / 60)))
    : 60;
  state.instructions = test.settings?.instructions || state.instructions;
  state.examMode = test.settings?.examMode === "simulator" ? "simulator" : "strict";
  state.releaseAnswerKey = test.settings?.releaseAnswerKey !== false;
  state.accessMode = test.accessMode || "open";
  state.hasSavedPin = Boolean(test.hasPin);
  state.pinDeadlineAt = test.pinDeadlineAt || test.window?.closesAt || state.closesAt;
  if (test.window?.opensAt) state.opensAt = Number(test.window.opensAt);
  if (test.window?.closesAt) state.closesAt = Number(test.window.closesAt);
  state.hardStop = Boolean(test.window?.hardStop);
  if (test.marking) {
    state.marking = { ...getExamPresetMarking(state.exam, state.paper), ...test.marking };
    state.markingCustomized = true;
  }
  state.lastSavedAt = Date.now();
  if (state.questions.length > 0) {
    state.currentStep = 4;
  }
}

async function bootCreateWizard() {
  try {
    setStateSection("loading");
    await loadExistingDraftIfPresent();
    setStateSection("workspace");
    renderAllWizard();
  } catch (err) {
    if (err?.status === 403) {
      setStateSection("gate");
      renderTeacherAccessDenied(document.getElementById("createApprovalGate"), err);
      return;
    }
    setStateSection("error");
    const msg = document.getElementById("createErrorMsg");
    if (msg) msg.textContent = err?.message || "Failed to load the test wizard.";
  }
}

function initCreatePage() {
  renderTeacherShell({ activeTab: "create", showSidebar: true });
  bindBeforeUnloadGuard(() => Boolean(state.dirty && !state.lockedForEdit));

  const mascotSlot = document.getElementById("createSignedOutMascot");
  if (mascotSlot) renderMascot(mascotSlot, "idle", { size: 72 });

  const signIn = async () => {
    try {
      await signInWithGoogle();
    } catch {
      showToast("Sign-in cancelled or blocked.", "error");
    }
  };

  document.getElementById("createSignInBtn")?.addEventListener("click", signIn);
  document.getElementById("createRetryBtn")?.addEventListener("click", bootCreateWizard);
  document.getElementById("createSaveNowBtn")?.addEventListener("click", () => saveDraft({ silent: false }));
  document.getElementById("createPrevStepBtn")?.addEventListener("click", () => {
    if (state.currentStep > 0) {
      state.currentStep -= 1;
      renderAllWizard();
    }
  });
  document.getElementById("createNextStepBtn")?.addEventListener("click", () => {
    if (state.currentStep < WIZARD_STEPS.length - 1) {
      state.currentStep += 1;
      renderAllWizard();
    }
  });
  document.getElementById("createDuplicateLockedBtn")?.addEventListener("click", async () => {
    if (!state.testId) return;
    try {
      const res = await teacherApiPost("teacher-test-update", { testId: state.testId, action: "duplicate" });
      const nextId = res?.test?.id;
      if (nextId) {
        showToast("Duplicated! Opening editable copy...", "success", 2200);
        window.location.href = `/teacher/create.html?id=${encodeURIComponent(nextId)}`;
      }
    } catch (err) {
      showToast(err?.message || "Could not duplicate test.", "error");
    }
  });

  onAuth((user) => {
    currentUser = user;
    bindTeacherAuthHeader(user, {
      signInFn: signIn,
      signOutFn: signOutUser,
    });
    if (!user) {
      setStateSection("signedOut");
      return;
    }
    bootCreateWizard();
  });
}

document.addEventListener("DOMContentLoaded", initCreatePage);

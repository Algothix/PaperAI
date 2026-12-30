/**
 * Shared Browser Runtime for Strict & Simulator Exam Modes (JEE, NEET, MHT-CET).
 * Handles:
 * - Per-tab deviceId in sessionStorage
 * - Rules consent modal with Paper AI pencil mascot & required checkbox
 * - iPhone Safari / mobile Fullscreen fallback
 * - Diagonal faint watermark ("First L. · CODE") adapting to light/dark mode
 * - Non-pausing server-synced countdown timer + offline queued 90s exam-sync
 * - 3-strike debounced violation tracking + copy/cut/paste/print/shortcut deterrence
 * - Clean session-moved / post-submit state restoration & Verification pending banner
 */
import { renderMascot } from "./mascot.js";
import {
  escapeHtml,
  showResultProcessingModal,
  hideResultProcessingModal,
} from "./ui.js";
import { UX_STRINGS } from "./ux-strings.js";
import {
  openAccessibleModal,
  showAccessibleActionModal,
  renderStatusBanner,
  createSyncStatusController,
  createIdempotencyKey,
  createDraftBackupStore,
  bindBeforeUnloadGuard,
} from "./ui-states.js";
import { createQuestionTimeTracker } from "./timetrack.js";
import { initChapterPicker } from "./chapter-picker.js";
import { attachSharePaperButton, checkAndOpenSharedPaper } from "./shared-paper-ui.js";
import {
  EXAM_MODES,
  EXAM_MODE_META,
  EXAM_SYNC_INTERVAL_MS,
  VIOLATION_MAX_STRIKES,
  VIOLATION_DEBOUNCE_MS,
} from "./config.js";

async function defaultApiPost(url, payload, opts = {}) {
  const { apiPost } = await import("./api.js");
  return apiPost(url, payload, opts);
}

const DEVICE_STORAGE_KEY = "paperai_device_id";
const ACTIVE_SESSION_STORAGE_KEY = "paperai_active_exam_session";

export function getOrCreateTabDeviceId() {
  try {
    let id = window.sessionStorage?.getItem(DEVICE_STORAGE_KEY);
    if (!id) {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        id = crypto.randomUUID();
      } else {
        const buf = new Uint8Array(16);
        crypto.getRandomValues(buf);
        id = `tab_${Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("")}`;
      }
      window.sessionStorage?.setItem(DEVICE_STORAGE_KEY, id);
    }
    return id;
  } catch {
    return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `tab_${Date.now().toString(36)}`;
  }
}

export function saveActiveSessionHint(info) {
  try {
    if (!info || !info.sessionId) return;
    window.localStorage?.setItem(ACTIVE_SESSION_STORAGE_KEY, JSON.stringify(info));
  } catch {}
}

export function clearActiveSessionHint(sessionId = "") {
  try {
    if (!sessionId) {
      window.localStorage?.removeItem(ACTIVE_SESSION_STORAGE_KEY);
      return;
    }
    const raw = window.localStorage?.getItem(ACTIVE_SESSION_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed?.sessionId === sessionId) {
      window.localStorage?.removeItem(ACTIVE_SESSION_STORAGE_KEY);
    }
  } catch {}
}

export function readActiveSessionHint() {
  try {
    const raw = window.localStorage?.getItem(ACTIVE_SESSION_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function buildWatermarkSvgUrl(label = "Student", code = "EXAM", isDark = false) {
  const safeText = `${String(label || "Student").replace(/[<>&"']/g, "")} · ${String(code || "EXAM").replace(/[^A-Z0-9]/gi, "")}`;
  const color = isDark ? "%23E2E8F0" : "%230B1D33";
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='260' height='150' viewBox='0 0 260 150'>` +
    `<g transform='rotate(-24 130 75)'>` +
    `<text x='18' y='82' fill='${color}' font-family='IBM Plex Mono, monospace' font-size='13' font-weight='600' letter-spacing='1.5'>${encodeURIComponent(safeText)}</text>` +
    `</g></svg>`;
  return `url("data:image/svg+xml,${svg}")`;
}

export function mountExamWatermark(surfaceEl, watermark = {}) {
  if (!surfaceEl) return null;
  const cs = window.getComputedStyle ? window.getComputedStyle(surfaceEl) : null;
  if (cs && cs.position === "static") {
    surfaceEl.style.position = "relative";
  }

  let layer = surfaceEl.querySelector(".exam-watermark-layer");
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "exam-watermark-layer";
    layer.setAttribute("aria-hidden", "true");
    surfaceEl.prepend(layer);
  }

  const updateThemeBg = () => {
    const isDark = document.body?.classList?.contains("dark");
    layer.style.backgroundImage = buildWatermarkSvgUrl(watermark.label, watermark.code, isDark);
  };
  updateThemeBg();

  if (!layer._themeObserver && typeof MutationObserver !== "undefined" && document.body) {
    const obs = new MutationObserver(updateThemeBg);
    obs.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    layer._themeObserver = obs;
  }
  return layer;
}

export function unmountExamWatermark(surfaceEl) {
  if (!surfaceEl) return;
  const layer = surfaceEl.querySelector(".exam-watermark-layer");
  if (layer) {
    if (layer._themeObserver) layer._themeObserver.disconnect();
    layer.remove();
  }
}

export function supportsFullscreenApi() {
  const el = document.documentElement;
  if (!el) return false;
  if (typeof navigator !== "undefined" && /iP(hone|ad|od)/i.test(navigator.userAgent || "")) {
    return false;
  }
  return Boolean(el.requestFullscreen || el.webkitRequestFullscreen || el.msRequestFullscreen);
}

export async function requestExamFullscreen() {
  if (!supportsFullscreenApi()) {
    return { supported: false, entered: false };
  }
  try {
    const el = document.documentElement;
    if (el.requestFullscreen) await el.requestFullscreen();
    else if (el.webkitRequestFullscreen) await el.webkitRequestFullscreen();
    else if (el.msRequestFullscreen) await el.msRequestFullscreen();
    const entered = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    return { supported: true, entered };
  } catch {
    return { supported: true, entered: false };
  }
}

/**
 * Upgrade the generator's #startModal into the Strict / Simulator Rules Consent Modal.
 * Ensures mascot, clear rules, required agreement checkbox, and disabled Start button until checked.
 */
export function upgradeRulesConsentModal(
  startModalEl,
  { mode = EXAM_MODES.STRICT, durationSec = 3600, extraSec = 0, questionCount = 30, resumed = false } = {}
) {
  if (!startModalEl) return null;
  const card = startModalEl.querySelector(":scope > div") || startModalEl;
  const meta = EXAM_MODE_META[mode] || EXAM_MODE_META.strict;
  const mins = Math.max(1, Math.round((Number(durationSec) || 3600) / 60));
  const extraMins = extraSec > 0 ? Math.round(extraSec / 60) : 0;
  const fsSupported = supportsFullscreenApi();

  card.innerHTML = `
    <div class="flex flex-col sm:flex-row items-center gap-4 text-left mb-4 pb-4 border-b border-gridline">
      <div id="strictRulesMascot" class="shrink-0"></div>
      <div>
        <span class="font-mono text-[10px] font-bold uppercase tracking-widest px-2 py-0.5 border border-ink bg-white text-ink inline-block mb-1">
          ${escapeHtml(meta.label)}
        </span>
        <h3 class="font-display font-bold text-xl sm:text-2xl text-ink">
          ${resumed ? "Resume Exam Session" : "Exam Rules & Consent"}
        </h3>
        <p class="font-mono text-xs text-pencil mt-1 tabular-nums">
          ${questionCount} Questions &middot; ${mins} mins${extraMins > 0 ? ` (+${extraMins}m accommodation)` : ""}
        </p>
      </div>
    </div>
    <ul class="text-left font-body text-xs sm:text-sm text-ink space-y-2 mb-4 bg-white border border-ink p-3.5">
      <li>&bull; <strong>No Pause &amp; Server Clock:</strong> Your countdown is synced to the server. Network drops keep the clock running while answers queue locally.</li>
      <li>&bull; <strong>3-Strike Auto-Submit:</strong> Leaving this tab, exiting fullscreen, or restricted copy/print shortcuts count as strikes. After <strong>${VIOLATION_MAX_STRIKES} strikes</strong> your test submits automatically.</li>
      <li>&bull; <strong>Server Grading &amp; Shuffled Paper:</strong> Answers, marks, and explanations stay on the server until you submit. Only one active session is allowed at a time.</li>
      ${
        !fsSupported
          ? `<li class="text-jeeblue">&bull; Fullscreen is unavailable on this mobile browser — tab focus &amp; app-switching monitoring remain active.</li>`
          : ""
      }
    </ul>
    <label class="flex items-start gap-2.5 text-left font-body text-xs sm:text-sm text-ink mb-5 cursor-pointer select-none border border-gridline bg-white p-3">
      <input id="strictRulesConsentCheckbox" type="checkbox" class="mt-0.5 w-4 h-4 accent-ink shrink-0" />
      <span>I understand the strict exam rules, violation policy (auto-submit after ${VIOLATION_MAX_STRIKES}), and single-attempt lock.</span>
    </label>
    <button id="startTestBtn" type="button" disabled class="w-full bg-examred text-white font-display font-bold text-sm tracking-wider py-3.5 border-2 border-ink transition-colors opacity-50 cursor-not-allowed">
      ${resumed ? "RESUME STRICT EXAM" : fsSupported ? "ENTER FULLSCREEN & START EXAM" : "START STRICT EXAM"}
    </button>
  `;

  const mascotHost = card.querySelector("#strictRulesMascot");
  if (mascotHost) {
    renderMascot(mascotHost, "thinking", { width: 76, height: 76 });
  }

  const cb = card.querySelector("#strictRulesConsentCheckbox");
  const btn = card.querySelector("#startTestBtn");
  if (cb && btn) {
    cb.addEventListener("change", () => {
      const ok = cb.checked;
      btn.disabled = !ok;
      btn.classList.toggle("opacity-50", !ok);
      btn.classList.toggle("cursor-not-allowed", !ok);
      btn.classList.toggle("cursor-pointer", ok);
      btn.classList.toggle("hover:bg-white", ok);
      btn.classList.toggle("hover:text-examred", ok);
    });
  }
  return btn;
}

export function renderVerificationPendingBanner(containerEl, integrity = null) {
  if (!containerEl) return;
  if (!integrity || integrity.status !== "verification_pending") {
    containerEl.innerHTML = "";
    containerEl.classList.add("hidden");
    return;
  }
  containerEl.classList.remove("hidden");
  containerEl.innerHTML = `
    <div class="border-2 border-ink bg-white px-4 py-3 mb-4 flex items-start gap-3">
      <svg class="w-5 h-5 text-ink shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 2h14M5 22h14M7 2v4a5 5 0 0 0 5 5 5 5 0 0 0 5-5V2M7 22v-4a5 5 0 0 1 5-5 5 5 0 0 1 5 5v4"/></svg>
      <div class="text-xs font-mono text-ink leading-relaxed">
        <strong class="uppercase tracking-wider block text-ink">Verification pending</strong>
        <span>${escapeHtml(
          integrity.message ||
            "Your score has been recorded. XP and leaderboard eligibility are pending a quick verification check."
        )}</span>
      </div>
    </div>
  `;
}

export function showStrikeWarningModal(
  cautionModalEl,
  { total = 1, maxStrikes = VIOLATION_MAX_STRIKES, reason = "", onReturnFullscreen = null, onForceSubmit = null } = {}
) {
  if (!cautionModalEl) return;
  const reasonText = cautionModalEl.querySelector("#cautionReasonText");
  const titleEl = cautionModalEl.querySelector("h3");
  const resumeBtn = cautionModalEl.querySelector("#resumeFullscreenBtn");
  const exitBtn = cautionModalEl.querySelector("#exitSubmitBtn");
  const maxReached = total >= maxStrikes;

  if (titleEl) {
    titleEl.textContent = `Strike ${Math.min(maxStrikes, total)} of ${maxStrikes}`;
  }
  if (reasonText) {
    reasonText.textContent = maxReached
      ? `Reason: ${reason}. Violation limit reached — auto-submitting your exam now.`
      : `Reason: ${reason}. Timer keeps running — after ${maxStrikes} strikes your test auto-submits.`;
  }
  const closeModal = openAccessibleModal(cautionModalEl, {
    role: "alertdialog",
    ariaLabelledBy: titleEl?.id || "",
    initialFocusSelector: maxReached ? "#exitSubmitBtn" : "#resumeFullscreenBtn",
    closeOnEscape: false,
    closeOnBackdrop: false,
  });

  if (resumeBtn) {
    resumeBtn.classList.toggle("hidden", maxReached);
    resumeBtn.onclick = async () => {
      closeModal();
      if (typeof onReturnFullscreen === "function") await onReturnFullscreen();
    };
  }
  if (exitBtn) {
    exitBtn.classList.remove("hidden");
    exitBtn.textContent = maxReached ? "COMPLETE / RETRY AUTO-SUBMIT" : "END & SUBMIT TEST NOW";
    exitBtn.onclick = () => {
      closeModal();
      if (typeof onForceSubmit === "function") onForceSubmit();
    };
  }
}

export function showSessionMovedModal(cautionModalEl, message = "") {
  if (!cautionModalEl) return;
  const titleEl = cautionModalEl.querySelector("h3");
  const reasonText = cautionModalEl.querySelector("#cautionReasonText");
  const resumeBtn = cautionModalEl.querySelector("#resumeFullscreenBtn");
  const exitBtn = cautionModalEl.querySelector("#exitSubmitBtn");
  if (titleEl) titleEl.textContent = "Session Moved to Another Tab";
  if (reasonText) {
    reasonText.textContent =
      message ||
      "This exam session was resumed in another tab or device after inactivity. This tab has stopped syncing so your latest progress stays safe.";
  }
  if (resumeBtn) resumeBtn.classList.add("hidden");
  if (exitBtn) {
    exitBtn.classList.remove("hidden");
    exitBtn.textContent = "RETURN TO PRACTICE HUB";
    exitBtn.onclick = () => {
      window.location.href = "practice.html";
    };
  }
  openAccessibleModal(cautionModalEl, {
    role: "alertdialog",
    ariaLabelledBy: titleEl?.id || "",
    initialFocusSelector: "#exitSubmitBtn",
    closeOnEscape: false,
    closeOnBackdrop: false,
  });
}

/**
 * Hydrate rendered question cards with server-returned answers, explanations, correctness styling,
 * and normalized question objects once exam-submit completes.
 */
export function applyServerSolutionsToCards(
  paperBodyEl,
  currentQuestions = [],
  solutions = [],
  { explanationLabel = "SOLUTION —", formatMath = (s) => s, getCorrectLettersFn } = {}
) {
  if (!paperBodyEl || !Array.isArray(solutions)) return;
  const solByIdx = new Map(solutions.map((s) => [Number(s.index), s]));

  currentQuestions.forEach((q, idx) => {
    const sol = solByIdx.get(idx);
    if (!sol) return;
    q.correctAnswer = sol.correctAnswer ?? q.correctAnswer;
    q.explanation = sol.explanation ?? q.explanation;

    const card = paperBodyEl.querySelector(`[data-index="${idx}"]`);
    if (!card) return;
    if (sol.bankId) card.dataset.bankId = sol.bankId;

    const numInput = card.querySelector(".numeric-answer");
    if (numInput) numInput.disabled = true;
    card.querySelectorAll(".num-key-btn").forEach((b) => {
      b.disabled = true;
    });

    const explanationEl = card.querySelector(".explanation");
    if (explanationEl) {
      explanationEl.classList.remove("hidden");
      explanationEl.innerHTML = `<span class="font-mono text-[11px] text-ink font-bold">${escapeHtml(explanationLabel)}</span> ${formatMath(sol.explanation || "")}`;
    }

    if (q.type !== "NUMERICAL" && typeof getCorrectLettersFn === "function") {
      const correctLetters = getCorrectLettersFn(sol);
      const givenLetters = sol.given
        ? String(sol.given)
            .split(",")
            .map((s) => s.trim().toUpperCase())
            .filter(Boolean)
        : [];
      card.querySelectorAll(".opt-row").forEach((b) => {
        b.style.cursor = "default";
        const letter = b.dataset.letter;
        if (correctLetters.includes(letter)) b.classList.add("correct");
        else if (givenLetters.includes(letter)) b.classList.add("incorrect");
      });
    }
  });
}

/**
 * Shared generator bridge used by jee-generator.html, neet-generator.html, and mht-cet-generator.html.
 * Connects Rules Consent -> /api/exam-start -> Watermark + 90s Offline-Queued /api/exam-sync ->
 * 3-Strike Auto-Submit -> /api/exam-submit -> Server Scorecard Hydration.
 */
export function createGeneratorStrictBridge({
  examKey,
  examMode = EXAM_MODES.STRICT,
  paperSurfaceEl,
  paperBodyEl,
  outputSectionEl,
  scoreBoxEl,
  startModalEl,
  cautionModalEl,
  timerDisplayEl,
  submitBtnEl,
  retryBtnEl,
  printBtnEl,
  formErrorEl,
  examRuntimeUI,
  getTimeTracker,
  setTimeTracker,
  getAnswers,
  setAnswers,
  getReviewSet,
  onSetTestFlags,
  onRenderPaper,
  onRenderSubmittedResult,
  apiPostFn = defaultApiPost,
} = {}) {
  let pendingMeta = null;
  let activeCtrl = null;
  let resumedTimeSeed = {};
  let cachedRenderedPaper = null;
  let closeConsentModalFn = null;
  let unbindUnloadGuard = null;
  let processingModalStartedAt = 0;
  let processingModalOpen = false;
  const MIN_RESULT_PROCESSING_MS = 400;

  // Upgrade the generator's chapter/topic selection section in place (CSP-safe, preserves all state/listeners)
  initChapterPicker({ examKey });

  function setSubmitButtonLocked(locked) {
    if (!submitBtnEl) return;
    submitBtnEl.disabled = Boolean(locked);
    if (locked) {
      submitBtnEl.setAttribute("aria-busy", "true");
    } else {
      submitBtnEl.removeAttribute("aria-busy");
    }
  }

  function openResultProcessing(statusText = "Please wait while we check your answers and prepare your scorecard.") {
    setSubmitButtonLocked(true);
    examRuntimeUI?.closePalette?.();
    if (!processingModalOpen) {
      processingModalStartedAt = Date.now();
      processingModalOpen = true;
    }
    showResultProcessingModal({ statusText });
  }

  function closeResultProcessingImmediate() {
    processingModalOpen = false;
    processingModalStartedAt = 0;
    hideResultProcessingModal();
    setSubmitButtonLocked(false);
  }

  async function waitForMinProcessingDisplay() {
    if (!processingModalOpen || !processingModalStartedAt) return;
    const elapsed = Date.now() - processingModalStartedAt;
    if (elapsed < MIN_RESULT_PROCESSING_MS) {
      await new Promise((resolve) => setTimeout(resolve, MIN_RESULT_PROCESSING_MS - elapsed));
    }
  }

  function revealAndFocusScorecard() {
    if (!scoreBoxEl) return;
    scoreBoxEl.classList.remove("hidden");
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    scoreBoxEl.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "start",
    });
    const heading = scoreBoxEl.querySelector("h2, h1, [role='heading']");
    if (heading && typeof heading.focus === "function") {
      if (!heading.hasAttribute("tabindex")) {
        heading.setAttribute("tabindex", "-1");
      }
      heading.focus({ preventScroll: true });
    }
  }

  function ensureStatusBannerHost() {
    if (!paperSurfaceEl) return null;
    let host = paperSurfaceEl.querySelector("#strictStatusBanner");
    if (!host) {
      host = document.createElement("div");
      host.id = "strictStatusBanner";
      host.className = "hidden mb-4 no-print";
      paperSurfaceEl.prepend(host);
    }
    return host;
  }

  function updateModeAndFsLabels(modeUsed) {
    const label = (EXAM_MODE_META[modeUsed] || EXAM_MODE_META.strict).label.toUpperCase();
    const pills = outputSectionEl?.querySelectorAll("span") || [];
    for (const sp of pills) {
      if (sp.textContent && sp.textContent.includes("FULLSCREEN ACTIVE")) {
        sp.textContent = `${label} · SERVER TIMED`;
        break;
      }
    }
  }

  function formatHms(seconds) {
    const s = Math.max(0, Math.round(Number(seconds) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  async function launchOrResumeExamSession(examRes, metaOverrides = {}) {
    const deviceId = examRes.deviceId || getOrCreateTabDeviceId();
    const sessionId = examRes.sessionId;
    const modeUsed = examRes.mode || examMode;

    saveActiveSessionHint({
      sessionId,
      exam: examKey,
      mode: modeUsed,
      page: typeof window !== "undefined" ? window.location.pathname : "",
    });

    // Hydrate saved state when resuming (merge newer local draft answers if offline changes exist)
    const draftStore = createDraftBackupStore(`paperai_strict_draft_${sessionId}`);
    const localDraft = draftStore.load();
    const nextAnswers = examRes.answers && typeof examRes.answers === "object" ? { ...examRes.answers } : {};
    if (localDraft?.answers && typeof localDraft.answers === "object") {
      Object.entries(localDraft.answers).forEach(([k, v]) => {
        if ((nextAnswers[k] === undefined || nextAnswers[k] === "") && v !== undefined && v !== "") {
          nextAnswers[k] = v;
        }
      });
    }
    setAnswers(nextAnswers);
    const reviewSet = getReviewSet();
    reviewSet.clear();
    if (examRes.markedForReview && typeof examRes.markedForReview === "object") {
      Object.entries(examRes.markedForReview).forEach(([k, v]) => {
        if (v) reviewSet.add(Number(k));
      });
    }
    if (localDraft?.markedForReview && typeof localDraft.markedForReview === "object") {
      Object.entries(localDraft.markedForReview).forEach(([k, v]) => {
        if (v) reviewSet.add(Number(k));
      });
    }
    resumedTimeSeed = examRes.perQuestionTimeSec && typeof examRes.perQuestionTimeSec === "object"
      ? { ...examRes.perQuestionTimeSec }
      : {};

    const paperData = {
      questions: examRes.questions || [],
      paper: examRes.paper || metaOverrides.paper || null,
      group: examRes.group || metaOverrides.group || null,
      class: examRes.classStd || metaOverrides.class || "both",
      classStd: examRes.classStd || metaOverrides.classStd || "Both",
      difficulty: examRes.difficulty || metaOverrides.difficulty || "Moderate",
      durationSec: examRes.durationSec,
      mode: modeUsed,
      sessionId,
    };
    cachedRenderedPaper = paperData;

    onSetTestFlags({ active: true, submitted: false, paperData });
    await onRenderPaper(paperData);

    // Visually restore restored answers on resumed cards
    if (paperBodyEl && Object.keys(nextAnswers).length > 0) {
      Object.entries(nextAnswers).forEach(([idxStr, val]) => {
        const card = paperBodyEl.querySelector(`[data-index="${idxStr}"]`);
        if (!card || !val) return;
        const numInput = card.querySelector(".numeric-answer");
        if (numInput) {
          numInput.value = String(val);
        } else {
          const letters = String(val).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
          card.querySelectorAll(".opt-row").forEach((btn) => {
            if (letters.includes(btn.dataset.letter)) btn.classList.add("selected");
          });
        }
      });
      examRuntimeUI?.refreshPalette();
    }

    outputSectionEl?.classList.remove("hidden");
    if (retryBtnEl) retryBtnEl.classList.add("hidden"); // One attempt per paper
    if (printBtnEl) printBtnEl.classList.add("hidden"); // Blocked until submitted
    if (submitBtnEl) submitBtnEl.classList.remove("hidden");
    setSubmitButtonLocked(false);
    updateModeAndFsLabels(modeUsed);

    if (paperSurfaceEl && examRes.watermark) {
      mountExamWatermark(paperSurfaceEl, examRes.watermark);
    }

    const prevTracker = getTimeTracker();
    if (prevTracker) prevTracker.finalize();
    const tracker = createQuestionTimeTracker({ totalQuestions: paperData.questions.length });
    tracker.start();
    tracker.attachToContainer(paperBodyEl);
    setTimeTracker(tracker);

    if (activeCtrl) activeCtrl.destroy();

    const handleFinalized = async (serverRes) => {
      unbindUnloadGuard?.();
      unbindUnloadGuard = null;
      draftStore.clear();
      cautionModalEl?.classList.add("hidden");
      openResultProcessing("Preparing your scorecard and solutions...");

      let renderedOk = false;
      try {
        const currentTracker = getTimeTracker();
        const timeRecords = currentTracker ? currentTracker.finalize() : [];
        setTimeTracker(null);
        onSetTestFlags({ active: false, submitted: true, paperData: cachedRenderedPaper });
        if (document.fullscreenElement || document.webkitFullscreenElement) {
          document.exitFullscreen?.().catch(() => {});
        }
        if (submitBtnEl) submitBtnEl.classList.add("hidden");
        if (retryBtnEl) retryBtnEl.classList.add("hidden");
        if (printBtnEl) printBtnEl.classList.remove("hidden");
        examRuntimeUI?.updateUrgency(0, false);
        examRuntimeUI?.closePalette();

        await onRenderSubmittedResult({
          ...serverRes,
          clientTimeRecords: timeRecords,
          resumedTimeSeed,
          paperData: cachedRenderedPaper,
        });
        renderedOk = true;

        if (Array.isArray(serverRes?.solutions) && serverRes.solutions.length > 0 && paperBodyEl) {
          try {
            const [{ attachPostSubmitVaultStars }, { auth }, { showToast }] = await Promise.all([
              import("./vault.js"),
              import("./firebase-init.js"),
              import("./ui.js"),
            ]);
            await attachPostSubmitVaultStars(paperBodyEl, serverRes.solutions, {
              exam: examKey,
              getCurrentUid: () => auth.currentUser?.uid || null,
              onToast: showToast,
            });
          } catch (err) {
            console.warn("Vault star binding skipped:", err?.message || err);
          }
        }

        await waitForMinProcessingDisplay();
      } finally {
        closeResultProcessingImmediate();
      }

      if (renderedOk) {
        revealAndFocusScorecard();
      }
    };

    const bannerHost = ensureStatusBannerHost();
    unbindUnloadGuard?.();
    unbindUnloadGuard = bindBeforeUnloadGuard(() => Boolean(activeCtrl));

    async function handleSubmitFailureDialog(err, { autoSubmitted = false, autoReason = "" } = {}) {
      const isTimeout = Boolean(err?.data?.isTimeout || err?.status === 408 || err?.status === 504);
      const choice = await showAccessibleActionModal({
        id: "strictSubmitRecoverModal",
        role: "alertdialog",
        icon: isTimeout ? "schedule" : "error",
        tone: "examred",
        title: isTimeout ? UX_STRINGS.timeout.title : "Could not submit your exam",
        body: isTimeout
          ? UX_STRINGS.timeout.examBody
          : err?.message || "Your answers are saved on this device. Check connection and try again.",
        actions: [
          {
            id: isTimeout ? "check_status" : "retry",
            label: isTimeout ? UX_STRINGS.timeout.actionCheck : UX_STRINGS.common.retry,
            variant: "primary",
          },
          { id: "dismiss", label: UX_STRINGS.common.close, variant: "secondary" },
        ],
        closeOnEscape: false,
      });
      if (choice === "check_status") {
        try {
          const syncCheck = await apiPostFn("/api/exam-sync", { sessionId, deviceId }, { timeoutMs: 15000 });
          if (syncCheck?.alreadySubmitted || syncCheck?.finalized) {
            const finalized = await activeCtrl?.submitExam({ autoSubmitted, autoReason });
            return finalized;
          }
          return await activeCtrl?.submitExam({ autoSubmitted, autoReason });
        } catch (retryErr) {
          return handleSubmitFailureDialog(retryErr, { autoSubmitted, autoReason });
        }
      }
      if (choice === "retry") {
        try {
          return await activeCtrl?.submitExam({ autoSubmitted, autoReason });
        } catch (retryErr) {
          return handleSubmitFailureDialog(retryErr, { autoSubmitted, autoReason });
        }
      }
      return null;
    }

    activeCtrl = createStrictExamController({
      sessionId,
      mode: modeUsed,
      deadlineMs: examRes.deadline,
      serverNowMs: examRes.serverNow || Date.now(),
      deviceId,
      paperSurfaceEl,
      statusBannerHostEl: bannerHost,
      draftStore,
      getAnswers: () => getAnswers(),
      getMarked: () => {
        const out = {};
        getReviewSet().forEach((idx) => {
          out[String(idx)] = true;
        });
        return out;
      },
      getPerQuestionTimeSec: () => {
        const tr = getTimeTracker();
        return tr ? tr.getPerQuestionTimeSec(resumedTimeSeed) : resumedTimeSeed;
      },
      getCurrentQuestion: () => 0,
      onTimerTick: (remSec) => {
        if (timerDisplayEl) timerDisplayEl.textContent = formatHms(remSec);
        examRuntimeUI?.updateUrgency(remSec, true);
      },
      onTimerExpired: async () => {
        try {
          await activeCtrl?.submitExam({ autoSubmitted: true, autoReason: "time_expired" });
        } catch (err) {
          await handleSubmitFailureDialog(err, { autoSubmitted: true, autoReason: "time_expired" });
        }
      },
      onViolationStrike: ({ type, reason, total, maxStrikes }) => {
        showStrikeWarningModal(cautionModalEl, {
          total,
          maxStrikes,
          reason,
          onReturnFullscreen: () => requestExamFullscreen(),
          onForceSubmit: async () => {
            try {
              await activeCtrl?.submitExam({ autoSubmitted: true, autoReason: "manual_exit_caution" });
            } catch (err) {
              await handleSubmitFailureDialog(err, { autoSubmitted: true, autoReason: "manual_exit_caution" });
            }
          },
        });
      },
      onMoved: (movedRes) => {
        closeResultProcessingImmediate();
        unbindUnloadGuard?.();
        unbindUnloadGuard = null;
        draftStore.clear();
        onSetTestFlags({ active: false, submitted: true });
        showSessionMovedModal(cautionModalEl, movedRes?.message);
      },
      onBeforeSubmit: ({ autoReason = "" } = {}) => {
        cautionModalEl?.classList.add("hidden");
        const stageMsg =
          autoReason === "time_expired"
            ? "Time is up! Submitting your answers and preparing your scorecard."
            : "Please wait while we check your answers and prepare your scorecard.";
        openResultProcessing(stageMsg);
      },
      onSubmitError: () => {
        closeResultProcessingImmediate();
      },
      onFinalized: handleFinalized,
    });

    const initRemSec = Math.ceil(Math.max(0, Number(examRes.remainingMs) || 0) / 1000);
    if (timerDisplayEl) timerDisplayEl.textContent = formatHms(initRemSec);
    examRuntimeUI?.updateUrgency(initRemSec, true);
    outputSectionEl?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function openConsentModal({ sessionId, questionCount, durationSec, meta = {}, hideShareButton = false }) {
    pendingMeta = { sessionId, questionCount, durationSec, meta };
    const startBtn = upgradeRulesConsentModal(startModalEl, {
      mode: examMode,
      durationSec,
      questionCount,
      resumed: false,
    });
    if (!hideShareButton && sessionId) {
      attachSharePaperButton(startModalEl, sessionId);
    }
    closeConsentModalFn = openAccessibleModal(startModalEl, {
      role: "dialog",
      initialFocusSelector: "#strictRulesConsentCheckbox",
      closeOnEscape: true,
      closeOnBackdrop: false,
    });
    if (startBtn) {
      startBtn.onclick = async () => {
        if (!pendingMeta) return;
        if (window.__paperMaintenanceActive?.maintenance) {
          closeConsentModalFn?.();
          if (formErrorEl) {
            formErrorEl.innerHTML = `Planned maintenance is active — new strict exams are paused cleanly until maintenance ends. <a href="/maintenance.html" class="underline font-bold">View maintenance window</a>`;
            formErrorEl.classList.remove("hidden");
          }
          return;
        }
        startBtn.disabled = true;
        startBtn.textContent = "STARTING STRICT EXAM…";
        try {
          await requestExamFullscreen();
          const examRes = await apiPostFn("/api/exam-start", {
            sessionId: pendingMeta.sessionId,
            mode: examMode,
            deviceId: getOrCreateTabDeviceId(),
            durationSec: pendingMeta.durationSec,
          }, { idempotencyKey: createIdempotencyKey("exstart") });
          try {
            const { clearCachedGenerationSession } = await import("./api.js");
            clearCachedGenerationSession();
          } catch {}
          closeConsentModalFn?.();
          await launchOrResumeExamSession(examRes, pendingMeta.meta);
        } catch (err) {
          startBtn.disabled = false;
          startBtn.textContent = "RETRY START EXAM";
          if (err?.data?.code === "ATTEMPT_ALREADY_SUBMITTED" || err?.data?.code === "SESSION_EXPIRED_FINALIZED") {
            clearActiveSessionHint(pendingMeta.sessionId);
          }
          if (formErrorEl) {
            formErrorEl.textContent = err?.message || "Could not start strict exam session.";
            formErrorEl.classList.remove("hidden");
          }
          closeConsentModalFn?.();
        }
      };
    }
  }

  async function tryResumeOnLoad() {
    const params = new URLSearchParams(window.location.search);
    if (params.get("paper")) {
      return checkAndOpenSharedPaper({
        examKey,
        formErrorEl,
        openConsentModal,
      });
    }
    const paramSessionId = (params.get("resumeSession") || "").trim();
    const hint = readActiveSessionHint();
    const targetSessionId = paramSessionId || (hint && hint.exam === examKey ? hint.sessionId : "");
    if (!targetSessionId) return false;

    try {
      const examRes = await apiPostFn("/api/exam-start", {
        sessionId: targetSessionId,
        mode: hint?.mode || examMode,
        deviceId: getOrCreateTabDeviceId(),
      });
      if (examRes?.sessionId) {
        await launchOrResumeExamSession(examRes);
        return true;
      }
    } catch (err) {
      const code = err?.data?.code;
      if (code === "ATTEMPT_ALREADY_SUBMITTED" || code === "SESSION_EXPIRED_FINALIZED" || err?.status === 404) {
        clearActiveSessionHint(targetSessionId);
      } else if (code === "SESSION_ACTIVE_ELSEWHERE" && formErrorEl) {
        formErrorEl.textContent = err.message;
        formErrorEl.classList.remove("hidden");
      }
    }
    return false;
  }

  return {
    examMode,
    openConsentModal,
    tryResumeOnLoad,
    notifyChange: (opts) => activeCtrl?.notifyAnswerOrSectionChange(opts),
    submitNow: async (opts) => {
      if (!activeCtrl) return null;
      try {
        return await activeCtrl.submitExam(opts);
      } catch (err) {
        if (err?.data?.code === "SESSION_MOVED") {
          onSetTestFlags({ active: false, submitted: true });
          showSessionMovedModal(cautionModalEl, err.message);
          return null;
        }
        throw err;
      }
    },
    destroy: () => {
      closeResultProcessingImmediate();
      unbindUnloadGuard?.();
      unbindUnloadGuard = null;
      activeCtrl?.destroy();
    },
  };
}

/**
 * Orchestrates active Strict / Simulator exam runtime:
 * server-synced non-pausing countdown, 90s autosave + offline queue, 3-strike deterrence, moved-tab screen, and server submit.
 */
export function createStrictExamController({
  sessionId,
  mode = EXAM_MODES.STRICT,
  deadlineMs,
  serverNowMs = Date.now(),
  deviceId = getOrCreateTabDeviceId(),
  paperSurfaceEl = null,
  statusBannerHostEl = null,
  draftStore = null,
  getAnswers = () => ({}),
  getMarked = () => ({}),
  getPerQuestionTimeSec = () => ({}),
  getCurrentQuestion = () => 0,
  onTimerTick = () => {},
  onTimerExpired = () => {},
  onMoved = () => {},
  onFinalized = () => {},
  onViolationStrike = () => {},
  onBeforeSubmit = null,
  onSubmitError = null,
  apiPostFn = defaultApiPost,
} = {}) {
  let destroyed = false;
  let activeDeadlineMs = Number(deadlineMs) || Date.now() + 3600_000;
  let serverOffsetMs = (Number(serverNowMs) || Date.now()) - Date.now();
  let lastViolationAt = 0;
  let totalViolations = 0;
  let pendingEvents = [];
  let offlineQueue = [];
  let syncInFlight = false;
  let submitting = false;
  let expiredTriggered = false;
  let movedDetected = false;
  let lastSyncedAnswersSig = "";
  let reconnectAttempt = 0;

  const fsSupported = supportsFullscreenApi();

  function getServerNow() {
    return Date.now() + serverOffsetMs;
  }

  let networkBannerEl = null;
  let syncRowEl = null;
  if (statusBannerHostEl) {
    statusBannerHostEl.innerHTML = `<div id="strictNetworkHost"></div><div id="strictSyncRowHost" class="flex justify-end mt-1"></div>`;
    networkBannerEl = statusBannerHostEl.querySelector("#strictNetworkHost");
    syncRowEl = statusBannerHostEl.querySelector("#strictSyncRowHost");
  }
  const syncStatusCtrl = syncRowEl
    ? createSyncStatusController(syncRowEl, { onRetry: () => syncNow({ force: true }) })
    : null;

  function setSyncState(state) {
    if (typeof syncStatusCtrl?.setState === "function") {
      syncStatusCtrl.setState(state);
    }
  }

  function updateStatusBanner(type, text) {
    if (!statusBannerHostEl) return;
    if (!text) {
      if (networkBannerEl) renderStatusBanner(networkBannerEl, { visible: false });
      statusBannerHostEl.classList.toggle("hidden", !syncRowEl || syncRowEl.classList.contains("hidden"));
      return;
    }
    statusBannerHostEl.classList.remove("hidden");
    const isOffline = type === "offline";
    renderStatusBanner(networkBannerEl, {
      visible: true,
      kind: isOffline ? "offline" : "reconnecting",
      text,
      actionLabel: isOffline ? "Retry sync" : "Retry now",
      onAction: () => syncNow({ force: true }),
    });
  }

  // Countdown tick (never pauses on blur or caution!)
  const timerHandle = window.setInterval(() => {
    if (destroyed || movedDetected || submitting) return;
    const remMs = Math.max(0, activeDeadlineMs - getServerNow());
    const remSec = Math.ceil(remMs / 1000);
    onTimerTick(remSec, remMs);
    if (remMs <= 0 && !expiredTriggered) {
      expiredTriggered = true;
      onTimerExpired();
    }
  }, 1000);

  async function syncNow({ force = false, flushViolations = false } = {}) {
    if (destroyed || movedDetected || submitting || syncInFlight) return null;

    const answers = getAnswers() || {};
    const answersSig = JSON.stringify(answers);
    const hasPendingEvents = pendingEvents.length > 0 || offlineQueue.length > 0;
    if (!force && !flushViolations && !hasPendingEvents && answersSig === lastSyncedAnswersSig) {
      // Keep heartbeat going cleanly even if no new answers
    }

    const eventsToSend = [...offlineQueue, ...pendingEvents];
    pendingEvents = [];
    offlineQueue = [];

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      offlineQueue.push(...eventsToSend);
      draftStore?.save({
        answers,
        markedForReview: getMarked() || {},
        perQuestionTimeSec: getPerQuestionTimeSec() || {},
      });
      setSyncState("local");
      updateStatusBanner("offline", UX_STRINGS.offline.examStrictBanner);
      return null;
    }

    syncInFlight = true;
    try {
      const res = await apiPostFn("/api/exam-sync", {
        sessionId,
        deviceId,
        answers,
        markedForReview: getMarked() || {},
        perQuestionTimeSec: getPerQuestionTimeSec() || {},
        currentQuestion: getCurrentQuestion() || 0,
        violationsDelta: eventsToSend.length > 0 ? { events: eventsToSend } : undefined,
      }, { timeoutMs: 15000 });

      reconnectAttempt = 0;
      lastSyncedAnswersSig = answersSig;
      setSyncState("synced");
      updateStatusBanner("", "");

      if (res.serverNow) {
        serverOffsetMs = Number(res.serverNow) - Date.now();
      }
      if (Number.isFinite(Number(res.remainingMs)) && res.serverNow) {
        activeDeadlineMs = Number(res.serverNow) + Number(res.remainingMs);
      }
      if (res.serverViolations && Number.isFinite(Number(res.serverViolations.total))) {
        totalViolations = Math.max(totalViolations, Number(res.serverViolations.total));
      }

      if (res.moved) {
        movedDetected = true;
        destroy();
        onMoved(res);
        return res;
      }

      if (res.finalized && res.submission) {
        submitting = true;
        destroy();
        onFinalized(res.submission);
        return res;
      }

      return res;
    } catch (err) {
      offlineQueue.unshift(...eventsToSend);
      reconnectAttempt = Math.min(5, reconnectAttempt + 1);
      setSyncState("failed");
      updateStatusBanner(
        "reconnecting",
        UX_STRINGS.reconnecting.attempt(reconnectAttempt, 5)
      );
      return null;
    } finally {
      syncInFlight = false;
    }
  }

  // 90s periodic autosave & heartbeat
  const syncIntervalHandle = window.setInterval(() => {
    syncNow({ force: true });
  }, EXAM_SYNC_INTERVAL_MS);

  // Debounced change trigger (waits 15s quiet window before syncing dirty changes or flushes via 90s loop)
  let answerDebounceHandle = null;
  function notifyAnswerOrSectionChange({ immediate = false } = {}) {
    if (destroyed || movedDetected || submitting) return;
    draftStore?.save({
      answers: getAnswers() || {},
      markedForReview: getMarked() || {},
      perQuestionTimeSec: getPerQuestionTimeSec() || {},
    });
    setSyncState("local");
    if (immediate) {
      if (answerDebounceHandle) clearTimeout(answerDebounceHandle);
      syncNow({ force: true });
      return;
    }
    if (answerDebounceHandle) clearTimeout(answerDebounceHandle);
    answerDebounceHandle = window.setTimeout(() => {
      syncNow({ force: true });
    }, 15000);
  }

  function recordViolation(type, reasonLabel) {
    if (destroyed || movedDetected || submitting) return;
    const now = Date.now();
    if (now - lastViolationAt < VIOLATION_DEBOUNCE_MS) return;
    lastViolationAt = now;

    totalViolations += 1;
    pendingEvents.push({ type, at: getServerNow() });

    onViolationStrike({
      type,
      reason: reasonLabel,
      total: totalViolations,
      maxStrikes: VIOLATION_MAX_STRIKES,
    });

    syncNow({ force: true, flushViolations: true });
  }

  // Browser deterrence listeners
  document.body?.classList?.add("strict-exam-active");
  if (paperSurfaceEl) paperSurfaceEl.classList.add("exam-deterred-select");

  const onVisibility = () => {
    if (document.hidden) recordViolation("tabSwitch", "Switched browser tab or minimized window");
  };
  const onBlur = () => {
    recordViolation("blur", "Window focus lost");
  };
  const onFullscreenChange = () => {
    if (!fsSupported) return;
    const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    if (!isFs) recordViolation("fullscreenExit", "Exited Fullscreen mode");
  };
  const onCopyCut = (e) => {
    e.preventDefault();
    recordViolation("shortcut", "Copy/Cut is blocked during active exam");
  };
  const onPaste = (e) => {
    e.preventDefault();
    recordViolation("pasteAttempt", "Paste is blocked during active exam");
  };
  const onContextMenu = (e) => {
    if (paperSurfaceEl && paperSurfaceEl.contains(e.target)) {
      e.preventDefault();
    }
  };
  const onKeyDown = (e) => {
    const key = String(e.key || "").toLowerCase();
    const ctrlOrMeta = e.ctrlKey || e.metaKey;
    if (
      (ctrlOrMeta && ["c", "x", "v", "p", "s", "u"].includes(key)) ||
      e.key === "F12" ||
      e.key === "PrintScreen"
    ) {
      e.preventDefault();
      recordViolation(key === "v" ? "pasteAttempt" : "shortcut", `Restricted shortcut (${e.key.toUpperCase()}) blocked`);
    }
  };
  const onOnline = () => {
    updateStatusBanner("", "");
    syncNow({ force: true });
  };
  const onOffline = () => {
    setSyncState("local");
    updateStatusBanner("offline", UX_STRINGS.offline.examStrictBanner);
  };

  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("blur", onBlur);
  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);
  document.addEventListener("copy", onCopyCut);
  document.addEventListener("cut", onCopyCut);
  document.addEventListener("paste", onPaste);
  document.addEventListener("contextmenu", onContextMenu);
  document.addEventListener("keydown", onKeyDown);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);

  async function submitExam({ autoSubmitted = false, autoReason = "" } = {}) {
    if (submitting || movedDetected) return null;
    submitting = true;
    const eventsToSend = [...offlineQueue, ...pendingEvents];
    pendingEvents = [];
    offlineQueue = [];
    if (typeof onBeforeSubmit === "function") {
      onBeforeSubmit({ autoSubmitted, autoReason });
    }

    let res;
    try {
      res = await apiPostFn("/api/exam-submit", {
        sessionId,
        deviceId,
        answers: getAnswers() || {},
        markedForReview: getMarked() || {},
        perQuestionTimeSec: getPerQuestionTimeSec() || {},
        violationsDelta: eventsToSend.length > 0 ? { events: eventsToSend } : undefined,
        autoSubmitted,
        autoReason,
      });
    } catch (err) {
      submitting = false;
      if (typeof onSubmitError === "function") {
        onSubmitError(err);
      }
      throw err;
    }

    destroy();
    clearActiveSessionHint(sessionId);
    await onFinalized(res);
    return res;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    window.clearInterval(timerHandle);
    window.clearInterval(syncIntervalHandle);
    if (answerDebounceHandle) clearTimeout(answerDebounceHandle);
    document.body?.classList?.remove("strict-exam-active");
    if (typeof window !== "undefined") window.dispatchEvent(new Event("paper:exam-ended"));
    if (paperSurfaceEl) paperSurfaceEl.classList.remove("exam-deterred-select");
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("blur", onBlur);
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
    document.removeEventListener("copy", onCopyCut);
    document.removeEventListener("cut", onCopyCut);
    document.removeEventListener("paste", onPaste);
    document.removeEventListener("contextmenu", onContextMenu);
    document.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
    updateStatusBanner("", "");
  }

  return {
    mode,
    sessionId,
    deviceId,
    getTotalViolations: () => totalViolations,
    notifyAnswerOrSectionChange,
    syncNow,
    submitExam,
    destroy,
  };
}

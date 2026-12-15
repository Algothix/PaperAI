/**
 * Stitch-styled UI controller for "Open in Gemini Notebook" on notebook.html (Mistakes tab only).
 * Handles scope menu, 24h recent-export shortcut, single-exam chooser, first-time consent modal
 * (focus-trapped + Escape), live progress stepper, success card, retry, and Markdown fallbacks.
 */

import {
  escapeHtml,
  showToast,
} from "../ui.js";
import { renderMascot } from "../mascot.js";
import { FEATURES } from "../gamification-config.js";
import { buildExportModel } from "./model.js";
import { buildNotebookSources } from "./markdown.js";
import { createNotebookClient, DEFAULT_USER_PROJECT } from "./client.js";
import { requestNotebookAccessToken, clearNotebookToken } from "./auth.js";
import {
  exportToGeminiNotebook,
  triggerMarkdownDownloads,
  copyMarkdownSources,
  isRecentExportRecord,
} from "./exporter.js";

const CONSENT_STORAGE_KEY = "paper_notebook_consent_v1";

function trapFocusInModal(modalEl, onClose) {
  const focusableSel = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const prevActive = document.activeElement;
  const focusables = [...modalEl.querySelectorAll(focusableSel)];
  focusables[0]?.focus?.();

  const onKeyDown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      cleanup();
      onClose?.();
      return;
    }
    if (e.key === "Tab" && focusables.length > 0) {
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  document.addEventListener("keydown", onKeyDown);
  function cleanup() {
    document.removeEventListener("keydown", onKeyDown);
    if (prevActive && typeof prevActive.focus === "function") {
      prevActive.focus();
    }
  }
  return cleanup;
}

/**
 * Mount the Gemini Notebook export controls inside notebook.html header action bar & status panel.
 */
export function initNotebookExportUI({
  mountContainer,
  statusContainer,
  getData,
  getFilters,
  apiPostFn,
  loadExportRecordsFn,
  saveExportRecordFn,
} = {}) {
  if (!FEATURES.notebookExport || !mountContainer || !statusContainer) {
    return { refresh() {} };
  }

  let recentExportsByScope = {};
  let menuOpen = false;
  let lastPartialExport = null;

  mountContainer.innerHTML = `
    <div id="geminiExportBlock" class="hidden flex flex-col items-start sm:items-end gap-1 relative">
      <span class="font-label text-[10px] text-pencil uppercase tracking-widest">STUDY IN GEMINI NOTEBOOK</span>
      <div id="geminiExportPrimaryWrap" class="flex flex-wrap items-center gap-xs">
        <div class="relative inline-block">
          <button id="openGeminiNotebookBtn" type="button" aria-haspopup="menu" aria-expanded="false"
            class="paper-btn-secondary py-2 px-3 text-xs inline-flex items-center gap-xs">
            <span class="material-symbols-outlined text-[16px] text-jeeblue" aria-hidden="true">menu_book</span>
            <span id="openGeminiNotebookBtnText">Open in Gemini Notebook</span>
            <span class="material-symbols-outlined text-[15px]" aria-hidden="true">arrow_downward</span>
          </button>
          <div id="geminiExportMenu" role="menu" aria-label="Export options"
            class="hidden absolute right-0 sm:left-auto left-0 mt-1 w-64 bg-white border-2 border-ink paper-card-shadow z-40 py-1">
            <button type="button" role="menuitem" data-export-scope="filtered"
              class="w-full text-left px-md py-sm hover:bg-paper font-label text-xs text-ink flex flex-col gap-0.5 cursor-pointer border-b border-gridline">
              <span class="font-bold">Export these mistakes</span>
              <span class="text-[10px] text-pencil">Uses active filters (max 40 questions)</span>
            </button>
            <button type="button" role="menuitem" data-export-scope="weak5"
              class="w-full text-left px-md py-sm hover:bg-paper font-label text-xs text-ink flex flex-col gap-0.5 cursor-pointer">
              <span class="font-bold">Export my 5 weakest chapters</span>
              <span class="text-[10px] text-pencil">Ranked from accuracy &amp; errors (max 40 Qs)</span>
            </button>
          </div>
        </div>
      </div>
      <div id="geminiExistingWrap" class="hidden flex flex-wrap items-center gap-xs">
        <a id="geminiOpenExistingLink" href="https://notebooklm.google.com/" target="_blank" rel="noopener noreferrer"
          class="paper-btn-secondary py-2 px-3 text-xs inline-flex items-center gap-xs">
          <span class="material-symbols-outlined text-[16px] text-emerald" aria-hidden="true">menu_book</span>
          <span>Open existing notebook</span>
        </a>
        <button id="geminiExportAgainBtn" type="button" class="font-label text-[11px] text-jeeblue underline hover:text-examred cursor-pointer px-1">
          Export again
        </button>
      </div>
    </div>`;

  const blockEl = mountContainer.querySelector("#geminiExportBlock");
  const primaryWrap = mountContainer.querySelector("#geminiExportPrimaryWrap");
  const existingWrap = mountContainer.querySelector("#geminiExistingWrap");
  const openBtn = mountContainer.querySelector("#openGeminiNotebookBtn");
  const menuEl = mountContainer.querySelector("#geminiExportMenu");
  const openExistingLink = mountContainer.querySelector("#geminiOpenExistingLink");
  const exportAgainBtn = mountContainer.querySelector("#geminiExportAgainBtn");

  // Modal container appended to body once
  let modalRoot = document.getElementById("geminiNotebookModalRoot");
  if (!modalRoot) {
    modalRoot = document.createElement("div");
    modalRoot.id = "geminiNotebookModalRoot";
    document.body.appendChild(modalRoot);
  }

  function closeMenu() {
    menuOpen = false;
    menuEl?.classList.add("hidden");
    openBtn?.setAttribute("aria-expanded", "false");
  }

  openBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    menuOpen = !menuOpen;
    menuEl?.classList.toggle("hidden", !menuOpen);
    openBtn?.setAttribute("aria-expanded", String(menuOpen));
  });

  document.addEventListener("click", (e) => {
    if (menuOpen && !mountContainer.contains(e.target)) closeMenu();
  });

  async function syncRecentExports() {
    if (typeof loadExportRecordsFn === "function") {
      try {
        recentExportsByScope = (await loadExportRecordsFn()) || {};
      } catch {
        recentExportsByScope = {};
      }
    }
  }

  function resolveCurrentModel(scopeMode, chosenExam = null) {
    const data = getData?.() || {};
    const filters = getFilters?.() || {};
    return buildExportModel({
      mistakes: data.mistakes || [],
      testHistory: data.testHistory || [],
      topicAnalytics: data.topicAnalytics || {},
      attempts: data.attempts || [],
      scopeMode,
      filters,
      targetExam: chosenExam,
    });
  }

  function refresh() {
    const data = getData?.() || {};
    const filters = getFilters?.() || {};
    const probe = buildExportModel({
      mistakes: data.mistakes || [],
      testHistory: data.testHistory || [],
      topicAnalytics: data.topicAnalytics || {},
      attempts: data.attempts || [],
      scopeMode: "filtered",
      filters,
      targetExam: filters.exam && filters.exam !== "all" ? filters.exam : null,
    });

    const hasUnresolved =
      probe.needsExamChoice
        ? probe.availableExams.some((e) => e.count > 0)
        : probe.questions.length > 0;

    // Also verify weak5 has any unresolved mistakes across chosen/available exams
    const anyUnresolved = hasUnresolved || (data.mistakes || []).some((m) => !m.resolved);
    if (!FEATURES.notebookExport || !anyUnresolved || (filters.status === "resolved")) {
      blockEl?.classList.add("hidden");
      return;
    }

    blockEl?.classList.remove("hidden");

    const scopeKey = probe.scopeKey || "";
    const recent = scopeKey ? recentExportsByScope[scopeKey] : null;
    if (!probe.needsExamChoice && isRecentExportRecord(recent)) {
      primaryWrap?.classList.add("hidden");
      existingWrap?.classList.remove("hidden");
      if (openExistingLink) openExistingLink.href = recent.notebookUrl;
    } else {
      primaryWrap?.classList.remove("hidden");
      existingWrap?.classList.add("hidden");
    }
  }

  function showExamChooserModal(availableExams, onSelectExam) {
    modalRoot.innerHTML = `
      <div class="fixed inset-0 z-50 bg-ink/80 backdrop-blur-sm flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="examChooserTitle">
        <div class="bg-paper border-2 border-ink w-full max-w-md p-lg paper-card-shadow space-y-md">
          <div class="flex items-start justify-between gap-sm border-b-2 border-ink pb-sm">
            <div>
              <span class="font-label text-[10px] text-pencil uppercase block">ONE EXAM PER NOTEBOOK</span>
              <h2 id="examChooserTitle" class="font-display text-headline-md text-ink">Choose Exam to Export</h2>
            </div>
            <button type="button" data-modal-close class="font-mono text-xs text-examred font-bold uppercase cursor-pointer">Close [Esc]</button>
          </div>
          <p class="font-body text-sm text-graphite">
            Your filter includes mistakes from multiple exams. Pick which exam to put in this Gemini Notebook:
          </p>
          <div class="space-y-xs">
            ${availableExams
              .map(
                (ex) => `
              <button type="button" data-pick-exam="${escapeHtml(ex.exam)}"
                class="w-full p-md border-2 border-ink bg-white hover:bg-paper flex items-center justify-between cursor-pointer text-left">
                <span class="font-title text-sm font-bold text-ink">${escapeHtml(ex.label)}</span>
                <span class="font-label text-xs text-pencil tabular-nums">${ex.count} unresolved</span>
              </button>`
              )
              .join("")}
          </div>
          <div class="pt-xs flex justify-end">
            <button type="button" data-modal-close class="paper-btn-secondary py-2 px-4 text-xs">Cancel</button>
          </div>
        </div>
      </div>`;

    const cleanup = trapFocusInModal(modalRoot, () => {
      modalRoot.innerHTML = "";
    });
    modalRoot.querySelectorAll("[data-modal-close]").forEach((btn) =>
      btn.addEventListener("click", () => {
        cleanup();
        modalRoot.innerHTML = "";
      })
    );
    modalRoot.querySelectorAll("[data-pick-exam]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const picked = btn.dataset.pickExam;
        cleanup();
        modalRoot.innerHTML = "";
        onSelectExam(picked);
      })
    );
  }

  function showConsentModal(exportModel, { onContinue, onDownloadMd }) {
    modalRoot.innerHTML = `
      <div class="fixed inset-0 z-50 bg-ink/80 backdrop-blur-sm flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="consentTitle">
        <div class="bg-paper border-2 border-ink w-full max-w-lg p-xl paper-card-shadow space-y-md max-h-[90vh] overflow-y-auto">
          <div class="flex items-start justify-between gap-sm border-b-2 border-ink pb-sm">
            <div>
              <span class="font-label text-[10px] text-pencil uppercase block">GEMINI NOTEBOOK EXPORT</span>
              <h2 id="consentTitle" class="font-display text-headline-md text-ink">Create Notebook in Your Google Account</h2>
            </div>
            <button type="button" data-modal-close class="font-mono text-xs text-examred font-bold uppercase cursor-pointer">Close [Esc]</button>
          </div>

          <div class="space-y-sm font-body text-sm text-graphite leading-relaxed">
            <p>
              Paper AI will create a new notebook titled <strong class="text-ink">${escapeHtml(exportModel.title)}</strong>
              and upload <strong>${exportModel.totalExported}</strong> missed question${exportModel.totalExported === 1 ? "" : "s"} organized by weak chapter.
            </p>
            <ul class="list-disc pl-5 space-y-1">
              <li><strong>What is sent:</strong> Your wrong questions, solutions, mistake tags, and short original chapter summaries (no email, user ID, or other students' data).</li>
              <li><strong>Where it lands:</strong> Inside your personal Gemini Notebook account, using your own Google storage and quota.</li>
              <li><strong>Permission requested:</strong> Google will ask permission to create and edit notebooks and sources in your Gemini Notebook account. Paper AI keeps the token in memory for this export only and never saves it.</li>
            </ul>
          </div>

          <div class="border-t-2 border-ink pt-md flex flex-col sm:flex-row sm:flex-wrap gap-sm">
            <button type="button" id="consentContinueBtn" class="paper-btn-primary text-xs">
              Continue with Google
            </button>
            <button type="button" id="consentDownloadBtn" class="paper-btn-secondary text-xs">
              Download Markdown instead
            </button>
            <button type="button" data-modal-close class="paper-btn-secondary text-xs sm:ml-auto">
              Cancel
            </button>
          </div>
        </div>
      </div>`;

    const cleanup = trapFocusInModal(modalRoot, () => {
      modalRoot.innerHTML = "";
    });
    modalRoot.querySelectorAll("[data-modal-close]").forEach((btn) =>
      btn.addEventListener("click", () => {
        cleanup();
        modalRoot.innerHTML = "";
      })
    );
    modalRoot.querySelector("#consentDownloadBtn")?.addEventListener("click", () => {
      cleanup();
      modalRoot.innerHTML = "";
      onDownloadMd();
    });
    modalRoot.querySelector("#consentContinueBtn")?.addEventListener("click", () => {
      try {
        localStorage.setItem(CONSENT_STORAGE_KEY, "1");
      } catch {}
      cleanup();
      modalRoot.innerHTML = "";
      // Call directly from click handler so browser allows popup synchronously!
      onContinue();
    });
  }

  function renderStepperStatus({ stage, current = 0, total = 0, message = "" }) {
    const stages = [
      { key: "preparing", label: "Preparing" },
      { key: "creating_notebook", label: "Creating notebook" },
      { key: "adding_sources", label: total > 0 ? `Adding sources (${current} of ${total})` : "Adding sources" },
      { key: "done", label: "Done" },
    ];
    const activeIdx = Math.max(0, stages.findIndex((s) => s.key === stage));

    statusContainer.classList.remove("hidden");
    statusContainer.innerHTML = `
      <div class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-md" role="status" aria-live="polite">
        <div class="flex items-center justify-between gap-sm">
          <span class="font-label text-xs uppercase font-bold text-ink">Exporting to Gemini Notebook</span>
          <span class="font-mono text-xs text-jeeblue tabular-nums">${activeIdx + 1} / ${stages.length}</span>
        </div>
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-xs">
          ${stages
            .map((s, idx) => {
              const done = idx < activeIdx;
              const curr = idx === activeIdx;
              const cls = done
                ? "border-emerald bg-emerald-tint text-ink"
                : curr
                ? "border-ink bg-ink text-paper font-bold"
                : "border-gridline bg-paper text-pencil";
              return `<div class="border px-sm py-xs font-label text-[11px] ${cls}">${escapeHtml(s.label)}</div>`;
            })
            .join("")}
        </div>
        ${message ? `<p class="font-mono text-xs text-pencil">${escapeHtml(message)}</p>` : ""}
      </div>`;
  }

  function renderSuccessCard(exportResult) {
    statusContainer.classList.remove("hidden");
    statusContainer.innerHTML = `
      <section class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-md motion-enter">
        <div class="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-md">
          <div class="flex items-center gap-md">
            <div id="exportSuccessMascot" class="shrink-0"></div>
            <div class="space-y-xs">
              <span class="font-label text-[10px] text-emerald uppercase font-bold tracking-widest">NOTEBOOK READY</span>
              <h3 class="font-display text-headline-md text-ink">${escapeHtml(exportResult.title)}</h3>
              <p class="font-body text-sm text-graphite">
                Created with <strong>${exportResult.sourceCount}</strong> structured Markdown source${exportResult.sourceCount === 1 ? "" : "s"} (${exportResult.questionCount} questions).
              </p>
            </div>
          </div>
          <a href="${escapeHtml(exportResult.notebookUrl)}" target="_blank" rel="noopener noreferrer" class="paper-btn-primary shrink-0">
            <span class="material-symbols-outlined text-[16px]" aria-hidden="true">menu_book</span>
            <span>Open in Gemini Notebook</span>
          </a>
        </div>
        <div class="bg-paper border-l-2 border-amber px-md py-sm font-body text-sm text-ink">
          Try <strong>Audio Overview</strong> for your commute, a <strong>Mind Map</strong> for quick revision, or a <strong>Study Guide</strong> before your next test.
        </div>
        <div class="flex flex-wrap items-center gap-sm pt-xs">
          <button type="button" id="successDownloadMdBtn" class="paper-btn-secondary py-2 px-3 text-xs">Download .md files</button>
          <button type="button" id="successCopyMdBtn" class="paper-btn-secondary py-2 px-3 text-xs">Copy Markdown</button>
          <button type="button" id="dismissExportPanelBtn" class="font-label text-xs text-pencil hover:text-ink ml-auto cursor-pointer">Dismiss</button>
        </div>
      </section>`;

    const mascotBox = statusContainer.querySelector("#exportSuccessMascot");
    if (mascotBox) mascotBox.innerHTML = renderMascot("celebrate", { size: 72 });
    statusContainer.querySelector("#successDownloadMdBtn")?.addEventListener("click", () => {
      triggerMarkdownDownloads(exportResult.sources);
    });
    statusContainer.querySelector("#successCopyMdBtn")?.addEventListener("click", async () => {
      await copyMarkdownSources(exportResult.sources);
      showToast("Markdown copied to clipboard.", "success", 2200);
    });
    statusContainer.querySelector("#dismissExportPanelBtn")?.addEventListener("click", () => {
      statusContainer.classList.add("hidden");
    });
  }

  function renderErrorCard(err, exportModel, { onRetry, onRetryPopup }) {
    const partial = err?.partialState || lastPartialExport;
    if (err?.partialState) lastPartialExport = err.partialState;

    const sources = partial?.sources || buildNotebookSources(exportModel);
    const hasPartial = Boolean(partial?.notebookName);
    const isPopupBlocked = err?.code === "popup_blocked";

    statusContainer.classList.remove("hidden");
    statusContainer.innerHTML = `
      <section class="bg-white border-2 border-examred p-lg paper-card-shadow space-y-md" role="alert">
        <div class="space-y-xs">
          <span class="font-label text-[10px] text-examred uppercase font-bold">NOTEBOOK EXPORT PAUSED</span>
          <h3 class="font-display text-title-md text-ink">${escapeHtml(err?.message || "Could not complete Gemini Notebook export.")}</h3>
          ${
            hasPartial
              ? `<p class="font-body text-sm text-graphite">Your notebook was created, and ${partial.uploadedIndices.length} of ${sources.length} sources uploaded. Retry will resume on the same notebook without creating a duplicate.</p>`
              : ""
          }
        </div>
        <div class="flex flex-wrap items-center gap-sm">
          ${
            isPopupBlocked
              ? `<button type="button" id="retryExportPopupBtn" class="paper-btn-primary text-xs">Retry Google Sign-In Popup</button>`
              : hasPartial
              ? `<button type="button" id="retryPartialExportBtn" class="paper-btn-primary text-xs">Retry remaining sources</button>`
              : `<button type="button" id="retryFullExportBtn" class="paper-btn-secondary text-xs">Try again</button>`
          }
          <button type="button" id="fallbackDownloadMdBtn" class="paper-btn-secondary text-xs">Download Markdown (.md)</button>
          <button type="button" id="fallbackCopyMdBtn" class="paper-btn-secondary text-xs">Copy Markdown</button>
          <button type="button" id="dismissErrPanelBtn" class="font-label text-xs text-pencil hover:text-ink ml-auto cursor-pointer">Dismiss</button>
        </div>
      </section>`;

    statusContainer.querySelector("#retryExportPopupBtn")?.addEventListener("click", () => onRetryPopup?.());
    statusContainer.querySelector("#retryPartialExportBtn")?.addEventListener("click", () => onRetry?.(partial));
    statusContainer.querySelector("#retryFullExportBtn")?.addEventListener("click", () => onRetry?.(null));
    statusContainer.querySelector("#fallbackDownloadMdBtn")?.addEventListener("click", () => {
      const n = triggerMarkdownDownloads(sources);
      showToast(UX_STRINGS.p1.download.exportDone(n, sources.length), n > 0 ? "info" : "error", 2800);
    });
    statusContainer.querySelector("#fallbackCopyMdBtn")?.addEventListener("click", async () => {
      await copyMarkdownSources(sources);
      showToast("All Markdown sources copied to clipboard.", "success", 2400);
    });
    statusContainer.querySelector("#dismissErrPanelBtn")?.addEventListener("click", () => {
      statusContainer.classList.add("hidden");
    });
  }

  async function runExportFlow(exportModel, { resumeState = null } = {}) {
    let token;
    try {
      // Request OAuth token immediately on user click before any awaited calls
      token = await requestNotebookAccessToken();
    } catch (authErr) {
      if (authErr?.code === "popup_closed" || authErr?.code === "consent_denied") {
        showToast(authErr.message, "info", 3200);
      }
      renderErrorCard(authErr, exportModel, {
        onRetryPopup: () => runExportFlow(exportModel, { resumeState }),
        onRetry: (p) => runExportFlow(exportModel, { resumeState: p }),
      });
      return;
    }

    const corsProxyFn = async (url, init) => {
      if (typeof apiPostFn !== "function") throw new Error("CORS proxy unavailable");
      const endpointPath = String(url).replace("https://notebook.googleapis.com/v1/", "");
      const hdrAuth = init?.headers?.Authorization || "";
      const rawTok = hdrAuth.replace(/^Bearer\s+/i, "");
      const payload = JSON.parse(init?.body || "{}");
      return apiPostFn(
        "/api/notebook-proxy",
        { endpointPath, payload, projectId: DEFAULT_USER_PROJECT },
        { extraHeaders: { "X-Notebook-Token": rawTok } }
      );
    };

    const client = createNotebookClient({
      projectId: DEFAULT_USER_PROJECT,
      corsProxyFn: typeof apiPostFn === "function" ? corsProxyFn : null,
    });

    const fetchSummaryFn =
      typeof apiPostFn === "function"
        ? (ch) => apiPostFn("/api/chapter-summary", { exam: ch.exam, subject: ch.subject, chapter: ch.chapter })
        : null;

    try {
      const result = await exportToGeminiNotebook({
        exportModel,
        client,
        getTokenFn: async () => token,
        refreshTokenFn: async () => {
          clearNotebookToken();
          token = await requestNotebookAccessToken({ forcePrompt: true });
          return token;
        },
        fetchSummaryFn,
        saveExportRecordFn: async (meta) => {
          recentExportsByScope[meta.scopeKey] = meta;
          if (typeof saveExportRecordFn === "function") {
            await saveExportRecordFn(meta);
          }
          refresh();
        },
        onProgress: renderStepperStatus,
        resumeState,
      });

      lastPartialExport = null;
      renderSuccessCard(result);
    } catch (err) {
      renderErrorCard(err, exportModel, {
        onRetryPopup: () => runExportFlow(exportModel, { resumeState: err?.partialState || resumeState }),
        onRetry: (p) => runExportFlow(exportModel, { resumeState: p }),
      });
    }
  }

  function startExportForScope(scopeMode, chosenExam = null) {
    closeMenu();
    const model = resolveCurrentModel(scopeMode, chosenExam);

    if (model.needsExamChoice) {
      showExamChooserModal(model.availableExams, (picked) => startExportForScope(scopeMode, picked));
      return;
    }

    if (!model.questions || model.questions.length === 0) {
      showToast("No unresolved mistakes match this export scope.", "info", 2800);
      return;
    }

    const acceptedConsent = (() => {
      try {
        return localStorage.getItem(CONSENT_STORAGE_KEY) === "1";
      } catch {
        return false;
      }
    })();

    if (!acceptedConsent) {
      showConsentModal(model, {
        onContinue: () => runExportFlow(model),
        onDownloadMd: () => {
          const sources = buildNotebookSources(model);
          const count = triggerMarkdownDownloads(sources);
          showToast(UX_STRINGS.p1.download.exportDone(count, sources.length), count > 0 ? "info" : "error", 2800);
        },
      });
      return;
    }

    runExportFlow(model);
  }

  menuEl?.querySelectorAll("[data-export-scope]").forEach((btn) => {
    btn.addEventListener("click", () => startExportForScope(btn.dataset.exportScope));
  });

  exportAgainBtn?.addEventListener("click", () => startExportForScope("filtered"));

  syncRecentExports().then(refresh);
  return { refresh, syncRecentExports };
}

/**
 * Shared accessible UX state primitives for Paper AI (Student, Exam, Teacher, Guest).
 * Strict fidelity to Stitch tokens (zero amber warnings; examred errors; square ink cards).
 */
import { UX_STRINGS } from "./ux-strings.js";
import { escapeHtml, showToast } from "./ui.js";
import { getMascotSvg } from "./mascot.js";

const ACTIVE_MODALS = [];

function getFocusableElements(container) {
  if (!container) return [];
  const candidates = container.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  );
  return [...candidates].filter((el) => {
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && !el.closest(".hidden");
  });
}

/**
 * Open an accessible modal with focus trap, optional Escape/backdrop close, and focus restoration.
 */
export function openAccessibleModal(
  modalEl,
  {
    role = "dialog",
    ariaLabelledBy = "",
    initialFocusSelector = "",
    closeOnEscape = true,
    closeOnBackdrop = false,
    returnFocusTo = null,
    onClose = null,
  } = {}
) {
  if (!modalEl) {
    const noop = () => {};
    noop.close = noop;
    return noop;
  }

  const previousFocus =
    returnFocusTo && typeof returnFocusTo.focus === "function"
      ? returnFocusTo
      : document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

  modalEl.setAttribute("role", role);
  modalEl.setAttribute("aria-modal", "true");
  if (ariaLabelledBy) modalEl.setAttribute("aria-labelledby", ariaLabelledBy);
  modalEl.classList.remove("hidden");

  let closed = false;

  const focusInitial = () => {
    const target =
      (initialFocusSelector && modalEl.querySelector(initialFocusSelector)) ||
      getFocusableElements(modalEl)[0] ||
      modalEl;
    if (target && typeof target.focus === "function") {
      if (!target.hasAttribute("tabindex") && target === modalEl) {
        modalEl.setAttribute("tabindex", "-1");
      }
      target.focus({ preventScroll: true });
    }
  };

  requestAnimationFrame(focusInitial);

  const onKeyDown = (e) => {
    if (closed) return;
    if (ACTIVE_MODALS[ACTIVE_MODALS.length - 1] !== modalEl) return;

    if (e.key === "Escape" && closeOnEscape) {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }

    if (e.key === "Tab") {
      const focusables = getFocusableElements(modalEl);
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !modalEl.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !modalEl.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  const onBackdropClick = (e) => {
    if (!closeOnBackdrop || closed) return;
    if (e.target === modalEl) {
      close(true);
    }
  };

  ACTIVE_MODALS.push(modalEl);
  document.addEventListener("keydown", onKeyDown, true);
  if (closeOnBackdrop) modalEl.addEventListener("click", onBackdropClick);

  function close(userDismissed = false) {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKeyDown, true);
    modalEl.removeEventListener("click", onBackdropClick);
    const idx = ACTIVE_MODALS.indexOf(modalEl);
    if (idx >= 0) ACTIVE_MODALS.splice(idx, 1);
    modalEl.classList.add("hidden");
    if (previousFocus && document.contains(previousFocus)) {
      previousFocus.focus({ preventScroll: true });
    }
    if (typeof onClose === "function") onClose(userDismissed);
  }

  close.close = close;
  return close;
}

/**
 * Show an accessible Paper AI dialog for Confirmations, Warnings, Unsaved Changes, or Conflicts.
 * Safe option is focused initially unless focusConfirm is explicitly requested.
 */
export function showAccessibleActionModal({
  id = "paperUxActionModal",
  role = "alertdialog",
  title = "",
  body = "",
  icon = "warning",
  tone = "danger", // "danger" | "neutral" | "info"
  actions = [], // [{ label, variant: "primary"|"secondary"|"danger", autofocus?: boolean, onClick }]
  closeOnEscape = true,
  returnFocusTo = null,
  onDismiss = null,
} = {}) {
  document.getElementById(id)?.remove();

  const overlay = document.createElement("div");
  overlay.id = id;
  overlay.className = "fixed inset-0 z-[70] bg-ink/80 backdrop-blur-xs flex items-center justify-center p-lg";

  const iconColor = tone === "danger" || tone === "examred" ? "text-examred" : "text-ink";
  const borderClass = tone === "danger" || tone === "examred" ? "border-examred" : "border-ink";
  const safeActions = Array.isArray(actions) && actions.length > 0
    ? actions
    : [{ id: "close", label: UX_STRINGS.common.close, variant: "secondary", autofocus: true }];

  const buttonsHtml = safeActions
    .map((act, idx) => {
      const cls =
        act.variant === "danger"
          ? "paper-btn-danger min-h-[44px] px-4 py-2 text-xs"
          : act.variant === "primary"
          ? "paper-btn-primary min-h-[44px] px-4 py-2 text-xs"
          : "paper-btn-secondary min-h-[44px] px-4 py-2 text-xs";
      return `<button type="button" data-modal-action="${idx}" class="${cls}">${escapeHtml(act.label)}</button>`;
    })
    .join("");

  overlay.innerHTML = `
    <div class="bg-white border-2 ${borderClass} max-w-md w-full p-xl paper-card-shadow space-y-md text-ink">
      <div class="flex items-start gap-sm">
        <span class="material-symbols-outlined text-2xl ${iconColor} shrink-0" aria-hidden="true">${escapeHtml(icon)}</span>
        <div class="space-y-xs min-w-0">
          <h2 id="${id}Title" class="font-display text-headline-md text-ink">${escapeHtml(title)}</h2>
          <p id="${id}Desc" class="font-body text-sm text-graphite leading-relaxed">${escapeHtml(body)}</p>
        </div>
      </div>
      <div class="flex flex-wrap items-center justify-end gap-sm pt-xs">
        ${buttonsHtml}
      </div>
    </div>`;

  overlay.setAttribute("aria-describedby", `${id}Desc`);
  document.body.appendChild(overlay);

  const autoIdx = Math.max(
    0,
    safeActions.findIndex((a) => a.autofocus)
  );

  let handle = null;
  let settled = false;
  let resolvePromise = null;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });
  const settle = (val) => {
    if (settled) return;
    settled = true;
    resolvePromise(val);
  };

  handle = openAccessibleModal(overlay, {
    role,
    ariaLabelledBy: `${id}Title`,
    initialFocusSelector: `[data-modal-action="${autoIdx}"]`,
    closeOnEscape,
    closeOnBackdrop: closeOnEscape,
    returnFocusTo,
    onClose: (userDismissed) => {
      overlay.remove();
      if (userDismissed && typeof onDismiss === "function") onDismiss();
      if (userDismissed) settle(null);
      else settle(null);
    },
  });

  overlay.querySelectorAll("[data-modal-action]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const idx = Number(btn.dataset.modalAction);
      const action = safeActions[idx];
      const actionVal = action?.id ?? null;
      handle.close(false);
      if (action && typeof action.onClick === "function") {
        await action.onClick();
      }
      settle(actionVal);
    });
  });

  promise.close = handle.close;
  return promise;
}

export function confirmDangerDialog({
  title,
  body,
  confirmLabel = "Confirm",
  cancelLabel = UX_STRINGS.common.cancel,
  variant = "danger",
  returnFocusTo = null,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    showAccessibleActionModal({
      role: "alertdialog",
      title,
      body,
      icon: "warning",
      tone: variant === "danger" ? "danger" : "neutral",
      returnFocusTo,
      closeOnEscape: true,
      onDismiss: () => finish(false),
      actions: [
        {
          label: cancelLabel,
          variant: "secondary",
          autofocus: true,
          onClick: () => finish(false),
        },
        {
          label: confirmLabel,
          variant,
          onClick: () => finish(true),
        },
      ],
    });
  });
}

export function confirmUnsavedChangesDialog({
  itemName = "this form",
  canSave = true,
  returnFocusTo = null,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const actions = [
      {
        label: UX_STRINGS.unsavedChanges.stay,
        variant: "secondary",
        autofocus: true,
        onClick: () => finish("stay"),
      },
      {
        label: UX_STRINGS.unsavedChanges.discard,
        variant: "danger",
        onClick: () => finish("discard"),
      },
    ];
    if (canSave) {
      actions.push({
        label: UX_STRINGS.unsavedChanges.save,
        variant: "primary",
        onClick: () => finish("save"),
      });
    }
    showAccessibleActionModal({
      id: "paperUnsavedModal",
      role: "alertdialog",
      title: UX_STRINGS.unsavedChanges.title,
      body: UX_STRINGS.unsavedChanges.body(itemName),
      icon: "edit_document",
      tone: "neutral",
      returnFocusTo,
      closeOnEscape: true,
      onDismiss: () => finish("stay"),
      actions,
    });
  });
}

export function confirmConflictDialog({
  title = UX_STRINGS.conflict.title,
  body = UX_STRINGS.conflict.body(),
  returnFocusTo = null,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    showAccessibleActionModal({
      id: "paperConflictModal",
      role: "alertdialog",
      title,
      body,
      icon: "sync_problem",
      tone: "danger",
      returnFocusTo,
      closeOnEscape: true,
      onDismiss: () => finish("review"),
      actions: [
        {
          label: UX_STRINGS.conflict.review,
          variant: "secondary",
          autofocus: true,
          onClick: () => finish("review"),
        },
        {
          label: UX_STRINGS.conflict.saveCopy,
          variant: "secondary",
          onClick: () => finish("save_copy"),
        },
        {
          label: UX_STRINGS.conflict.keepMine,
          variant: "danger",
          onClick: () => finish("keep_mine"),
        },
      ],
    });
  });
}

/**
 * Generate a client idempotency key safe for API headers & bodies.
 */
export function createIdempotencyKey(prefix = "req") {
  let rand = "";
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    rand = crypto.randomUUID();
  } else {
    const buf = new Uint8Array(12);
    crypto.getRandomValues(buf);
    rand = Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${String(prefix || "req").replace(/[^a-z0-9_-]/gi, "")}_${rand}`.slice(0, 100);
}

/**
 * Toggle button busy/saving state reliably without permanently losing button text.
 */
export function setButtonBusy(btn, busy, busyLabel = UX_STRINGS.common.saving) {
  if (!btn) return () => {};
  if (busy) {
    if (!btn.dataset.origHtml) {
      btn.dataset.origHtml = btn.innerHTML;
    }
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    btn.innerHTML = `<span class="inline-block w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin shrink-0" aria-hidden="true"></span><span>${escapeHtml(busyLabel)}</span>`;
    return () => setButtonBusy(btn, false);
  }
  btn.disabled = false;
  btn.removeAttribute("aria-busy");
  if (btn.dataset.origHtml !== undefined) {
    btn.innerHTML = btn.dataset.origHtml;
    delete btn.dataset.origHtml;
  }
  return () => {};
}

/**
 * Render an accessible neutral/offline/reconnecting/error banner with optional action button.
 */
export function renderStatusBanner(
  elOrId,
  { visible = true, kind = "info", text = "", actionLabel = "", onAction = null, icon = "" } = {}
) {
  const el = typeof elOrId === "string" ? document.getElementById(elOrId) : elOrId;
  if (!el) return;
  if (!visible || !text) {
    el.classList.add("hidden");
    el.replaceChildren();
    return;
  }

  const isAlert = kind === "offline" || kind === "error";
  el.setAttribute("role", isAlert ? "alert" : "status");
  el.setAttribute("aria-live", isAlert ? "assertive" : "polite");

  const paletteCls =
    kind === "offline" || kind === "error"
      ? "bg-examred text-paper border-ink"
      : "bg-gridline text-ink border-pencil";

  const iconName =
    icon ||
    (kind === "offline"
      ? "wifi_off"
      : kind === "error"
      ? "error"
      : kind === "reconnecting"
      ? "sync"
      : "info");

  el.className = `px-lg py-xs border-t border-b font-label text-xs flex flex-wrap items-center justify-center gap-sm ${paletteCls}`;
  el.replaceChildren();

  const iconSpan = document.createElement("span");
  iconSpan.className = "material-symbols-outlined text-[16px] shrink-0";
  iconSpan.setAttribute("aria-hidden", "true");
  iconSpan.textContent = iconName;

  const textSpan = document.createElement("span");
  textSpan.textContent = text;

  el.appendChild(iconSpan);
  el.appendChild(textSpan);

  if (actionLabel && typeof onAction === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "hit-target-24 underline font-bold uppercase cursor-pointer ml-2";
    btn.textContent = actionLabel;
    btn.addEventListener("click", onAction);
    el.appendChild(btn);
  }
  el.classList.remove("hidden");
}

/**
 * Sync status pill helper distinguishing Saved on device / Syncing / Synced / Sync failed.
 */
export function createSyncStatusController(elOrId, { onRetry = null } = {}) {
  let state = "idle";
  const getEl = () => (typeof elOrId === "string" ? document.getElementById(elOrId) : elOrId);

  function render(nextState, detail = "") {
    state = nextState;
    const el = getEl();
    if (!el) return;
    el.setAttribute("role", nextState === "failed" ? "alert" : "status");
    el.setAttribute("aria-live", "polite");
    el.replaceChildren();

    const text =
      nextState === "device"
        ? detail || UX_STRINGS.sync.deviceOnly
        : nextState === "syncing"
        ? detail || UX_STRINGS.sync.syncing
        : nextState === "synced"
        ? detail || UX_STRINGS.sync.synced
        : nextState === "failed"
        ? detail || UX_STRINGS.sync.failed
        : "";

    if (!text) {
      el.classList.add("hidden");
      return;
    }

    el.classList.remove("hidden");
    const cls =
      nextState === "failed"
        ? "text-examred border-examred bg-examred/5"
        : nextState === "synced"
        ? "text-emerald border-emerald bg-emerald-tint"
        : "text-ink border-pencil bg-paper";
    el.className = `inline-flex items-center gap-xs px-2.5 py-1 border font-mono text-[11px] ${cls}`;

    const span = document.createElement("span");
    span.textContent = text;
    el.appendChild(span);

    if ((nextState === "failed" || nextState === "device") && typeof onRetry === "function") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "hit-target-24 underline font-bold uppercase ml-1 cursor-pointer";
      btn.textContent = "Sync now";
      btn.addEventListener("click", () => onRetry());
      el.appendChild(btn);
    }
  }

  return {
    getState: () => state,
    setDeviceSaved: (msg) => render("device", msg),
    setSyncing: (msg) => render("syncing", msg),
    setSynced: (msg) => render("synced", msg),
    setFailed: (msg) => render("failed", msg),
    clear: () => render("idle"),
  };
}

/**
 * Live 1s countdown lock tied to a server reset timestamp / retryAfterSec; auto-unlocks at zero.
 */
export function startCountdownLock(
  btnEl,
  { resetAtMs = 0, retryAfterSec = 0, lockedTextFn = UX_STRINGS.rateLimit.lockedBtn, readyText = "", onUnlock = null } = {}
) {
  if (!btnEl) return () => {};
  const targetMs = resetAtMs > Date.now() ? resetAtMs : Date.now() + Math.max(1, Number(retryAfterSec) || 0) * 1000;
  const origText = readyText || btnEl.dataset.origLabel || btnEl.textContent || "Retry";
  btnEl.dataset.origLabel = origText;

  let timer = null;
  const tick = () => {
    const leftSec = Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
    if (leftSec <= 0) {
      clearInterval(timer);
      btnEl.disabled = false;
      btnEl.textContent = origText;
      if (typeof onUnlock === "function") onUnlock();
      return;
    }
    btnEl.disabled = true;
    btnEl.textContent = lockedTextFn(leftSec);
  };

  tick();
  timer = window.setInterval(tick, 1000);
  return () => clearInterval(timer);
}

/**
 * Accessible field validation on blur (never clearing user entries; error clears on input fix).
 */
export function bindFieldValidation(inputEl, validateFn, errorElId = "") {
  if (!inputEl || typeof validateFn !== "function") return () => true;
  const errId = errorElId || `${inputEl.id || "field"}Error`;
  let errEl = document.getElementById(errId);
  if (!errEl) {
    errEl = document.createElement("p");
    errEl.id = errId;
    errEl.className = "hidden font-label text-[11px] text-examred mt-1";
    errEl.setAttribute("role", "alert");
    inputEl.insertAdjacentElement("afterend", errEl);
  }
  const existingDesc = String(inputEl.getAttribute("aria-describedby") || "")
    .split(/\s+/)
    .filter(Boolean);
  if (!existingDesc.includes(errId)) {
    inputEl.setAttribute("aria-describedby", [...existingDesc, errId].join(" "));
  }

  const runCheck = () => {
    const msg = validateFn(inputEl.value, inputEl);
    if (msg) {
      inputEl.setAttribute("aria-invalid", "true");
      inputEl.classList.add("border-examred");
      errEl.textContent = msg;
      errEl.classList.remove("hidden");
      return false;
    }
    inputEl.removeAttribute("aria-invalid");
    inputEl.classList.remove("border-examred");
    errEl.textContent = "";
    errEl.classList.add("hidden");
    return true;
  };

  inputEl.addEventListener("blur", runCheck);
  inputEl.addEventListener("input", () => {
    if (inputEl.getAttribute("aria-invalid") === "true") runCheck();
  });
  return runCheck;
}

/**
 * Persist non-sensitive form drafts safely across 401/session expiry or accidental refresh.
 */
export function createDraftBackupStore(storageKey, { sensitiveKeys = ["apiKey", "token", "secret", "password", "pin"] } = {}) {
  const safeKey = `paperai_draft_${String(storageKey || "form").replace(/[^a-z0-9_-]/gi, "_")}`;

  function sanitizeObj(data) {
    if (!data || typeof data !== "object") return {};
    const out = Array.isArray(data) ? [] : {};
    for (const [k, v] of Object.entries(data)) {
      if (sensitiveKeys.some((s) => k.toLowerCase().includes(s.toLowerCase()))) continue;
      out[k] = v && typeof v === "object" ? sanitizeObj(v) : v;
    }
    return out;
  }

  return {
    save(data) {
      try {
        window.sessionStorage?.setItem(
          safeKey,
          JSON.stringify({ savedAt: Date.now(), data: sanitizeObj(data) })
        );
        return true;
      } catch {
        return false;
      }
    },
    read() {
      try {
        const raw = window.sessionStorage?.getItem(safeKey);
        if (!raw) return null;
        return JSON.parse(raw);
      } catch {
        return null;
      }
    },
    load() {
      return this.read()?.data || null;
    },
    clear() {
      try {
        window.sessionStorage?.removeItem(safeKey);
      } catch {}
    },
  };
}

/**
 * Bind clean beforeunload guard when isDirtyFn() returns true (skipped inside strict active exams).
 */
export function bindBeforeUnloadGuard(isDirtyFn) {
  if (typeof window === "undefined") return () => {};
  const onBeforeUnload = (e) => {
    if (document.body?.classList?.contains("strict-exam-active")) return;
    if (typeof isDirtyFn === "function" && isDirtyFn()) {
      e.preventDefault();
      e.returnValue = "";
    }
  };
  window.addEventListener("beforeunload", onBeforeUnload);
  return () => window.removeEventListener("beforeunload", onBeforeUnload);
}

/* ============================================================================
 * Phase 3 (P1): Clarity State Primitives (Empty, No results, Loading, Error,
 * Permission Denied, Old/Stale Data Bar, Retry with Backoff)
 * ============================================================================ */

function resolveContainer(containerOrId) {
  return typeof containerOrId === "string"
    ? document.getElementById(containerOrId)
    : containerOrId;
}

/**
 * Shared Empty State component (never styled as an error).
 */
export function renderEmptyState(
  containerOrId,
  {
    title = UX_STRINGS.p1.empty.defaultTitle,
    body = UX_STRINGS.p1.empty.defaultBody,
    icon = "inbox",
    actionLabel = "",
    actionHref = "",
    onAction = null,
    secondaryLabel = "",
    secondaryHref = "",
    withMascot = true,
    mascotState = "idle",
    compact = false,
  } = {}
) {
  const el = resolveContainer(containerOrId);
  if (!el) return;
  el.removeAttribute("aria-busy");
  const padCls = compact ? "p-lg" : "p-2xl";
  const mascotHtml = withMascot
    ? `<div class="flex justify-center">${getMascotSvg(mascotState, { width: 64, height: 56 })}</div>`
    : `<span class="material-symbols-outlined text-3xl text-pencil inline-block" aria-hidden="true">${escapeHtml(icon)}</span>`;

  let ctaHtml = "";
  if (actionLabel) {
    ctaHtml += actionHref && !onAction
      ? `<a href="${escapeHtml(actionHref)}" class="paper-btn-primary min-h-[44px] inline-flex items-center px-5 py-2.5 text-xs">${escapeHtml(actionLabel)}</a>`
      : `<button type="button" data-empty-primary class="paper-btn-primary min-h-[44px] inline-flex items-center px-5 py-2.5 text-xs">${escapeHtml(actionLabel)}</button>`;
  }
  if (secondaryLabel) {
    ctaHtml += secondaryHref
      ? `<a href="${escapeHtml(secondaryHref)}" class="paper-btn-secondary min-h-[44px] inline-flex items-center px-4 py-2 text-xs">${escapeHtml(secondaryLabel)}</a>`
      : "";
  }

  el.innerHTML = `
    <div class="bg-white border-2 border-ink ${padCls} text-center paper-card-shadow space-y-sm max-w-xl mx-auto">
      ${mascotHtml}
      <h2 class="font-display text-headline-md text-ink">${escapeHtml(title)}</h2>
      <p class="font-body text-sm text-graphite max-w-md mx-auto">${escapeHtml(body)}</p>
      ${ctaHtml ? `<div class="pt-xs flex flex-wrap justify-center gap-sm">${ctaHtml}</div>` : ""}
    </div>`;

  if (typeof onAction === "function") {
    el.querySelector("[data-empty-primary]")?.addEventListener("click", onAction);
  }
}

/**
 * Shared No Results State (distinct from Empty; shows query/filters + Clear filters).
 */
export function renderNoResultsState(
  containerOrId,
  {
    query = "",
    filters = [],
    title = UX_STRINGS.p1.noResults.title,
    body = "",
    clearLabel = UX_STRINGS.p1.noResults.clearLabel,
    onClear = null,
  } = {}
) {
  const el = resolveContainer(containerOrId);
  if (!el) return;
  el.removeAttribute("aria-busy");
  const cleanFilters = (Array.isArray(filters) ? filters : []).filter(Boolean);
  const filterSummary = cleanFilters.join(", ");
  const desc = body || UX_STRINGS.p1.noResults.body(String(query || "").trim(), filterSummary);

  const chipHtml = [
    query ? `<span class="px-2 py-0.5 border border-control-aa bg-paper font-label text-[11px] text-ink">Query: &ldquo;${escapeHtml(query)}&rdquo;</span>` : "",
    ...cleanFilters.map(
      (f) => `<span class="px-2 py-0.5 border border-control-aa bg-paper font-label text-[11px] text-ink">${escapeHtml(f)}</span>`
    ),
  ]
    .filter(Boolean)
    .join("");

  el.innerHTML = `
    <div class="bg-paper border-2 border-control-aa p-xl text-center space-y-sm">
      <span class="material-symbols-outlined text-3xl text-pencil" aria-hidden="true">filter_alt_off</span>
      <h3 class="font-display text-headline-sm text-ink">${escapeHtml(title)}</h3>
      <p class="font-body text-sm text-graphite max-w-md mx-auto">${escapeHtml(desc)}</p>
      ${chipHtml ? `<div class="flex flex-wrap justify-center gap-xs pt-xs">${chipHtml}</div>` : ""}
      ${
        typeof onClear === "function"
          ? `<div class="pt-xs"><button type="button" data-noresults-clear class="paper-btn-secondary min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2 text-xs"><span class="material-symbols-outlined text-[15px]" aria-hidden="true">restart_alt</span><span>${escapeHtml(clearLabel)}</span></button></div>`
          : ""
      }
    </div>`;

  if (typeof onClear === "function") {
    el.querySelector("[data-noresults-clear]")?.addEventListener("click", onClear);
  }
}

/**
 * Shared accessible Loading Skeleton (sets aria-busy="true", honors reduced motion).
 */
export function renderLoadingSkeleton(
  containerOrId,
  { label = UX_STRINGS.common.loading, rows = 3, variant = "cards" } = {}
) {
  const el = resolveContainer(containerOrId);
  if (!el) return;
  el.setAttribute("aria-busy", "true");
  const safeRows = Math.max(1, Math.min(8, Number(rows) || 3));

  let skeletonBody = "";
  if (variant === "table") {
    const trs = Array.from({ length: safeRows })
      .map(
        () => `<div class="grid grid-cols-4 gap-3 py-3 border-b border-gridline">
          <div class="h-4 bg-gridline col-span-2"></div>
          <div class="h-4 bg-gridline"></div>
          <div class="h-4 bg-gridline"></div>
        </div>`
      )
      .join("");
    skeletonBody = `<div class="bg-white border-2 border-control-aa p-lg">${trs}</div>`;
  } else if (variant === "list") {
    const items = Array.from({ length: safeRows })
      .map(
        () => `<div class="bg-white border-2 border-control-aa p-lg flex items-center justify-between gap-md">
          <div class="space-y-2 flex-1">
            <div class="h-3 w-24 bg-gridline"></div>
            <div class="h-4 w-3/4 bg-gridline"></div>
          </div>
          <div class="h-8 w-20 bg-gridline shrink-0"></div>
        </div>`
      )
      .join("");
    skeletonBody = `<div class="space-y-sm">${items}</div>`;
  } else {
    const gridCols = safeRows === 1 ? "grid-cols-1" : safeRows === 2 ? "sm:grid-cols-2" : "sm:grid-cols-2 lg:grid-cols-3";
    const cards = Array.from({ length: safeRows })
      .map(
        () => `<div class="bg-white border-2 border-control-aa p-lg space-y-sm">
          <div class="h-3 w-20 bg-gridline"></div>
          <div class="h-5 w-2/3 bg-gridline"></div>
          <div class="h-3 w-full bg-gridline"></div>
          <div class="h-3 w-4/5 bg-gridline"></div>
        </div>`
      )
      .join("");
    skeletonBody = `<div class="grid ${gridCols} gap-md">${cards}</div>`;
  }

  el.innerHTML = `
    <div role="status" aria-live="polite" class="space-y-xs">
      <span class="sr-only">${escapeHtml(label)}</span>
      <div class="motion-safe:animate-pulse" aria-hidden="true">${skeletonBody}</div>
    </div>`;
}

/**
 * Shared accessible Error State with Retry button.
 */
export function renderErrorState(
  containerOrId,
  {
    title = UX_STRINGS.p1.error.defaultTitle,
    body = UX_STRINGS.p1.error.defaultBody,
    retryLabel = UX_STRINGS.p1.error.retryLabel,
    onRetry = null,
    secondaryLabel = "",
    secondaryHref = "",
  } = {}
) {
  const el = resolveContainer(containerOrId);
  if (!el) return;
  el.removeAttribute("aria-busy");

  el.innerHTML = `
    <div role="alert" class="bg-white border-2 border-examred p-xl text-center paper-card-shadow space-y-sm max-w-xl mx-auto">
      <span class="material-symbols-outlined text-3xl text-examred" aria-hidden="true">error</span>
      <h2 class="font-display text-headline-md text-ink">${escapeHtml(title)}</h2>
      <p class="font-body text-sm text-graphite max-w-md mx-auto">${escapeHtml(body)}</p>
      <div class="pt-xs flex flex-wrap justify-center gap-sm">
        ${
          typeof onRetry === "function"
            ? `<button type="button" data-error-retry class="paper-btn-primary min-h-[44px] inline-flex items-center gap-1.5 px-5 py-2 text-xs"><span class="material-symbols-outlined text-[15px]" aria-hidden="true">refresh</span><span>${escapeHtml(retryLabel)}</span></button>`
            : ""
        }
        ${
          secondaryLabel && secondaryHref
            ? `<a href="${escapeHtml(secondaryHref)}" class="paper-btn-secondary min-h-[44px] inline-flex items-center px-4 py-2 text-xs">${escapeHtml(secondaryLabel)}</a>`
            : ""
        }
      </div>
    </div>`;

  if (typeof onRetry === "function") {
    el.querySelector("[data-error-retry]")?.addEventListener("click", onRetry);
  }
}

/**
 * Shared Permission Denied State (401/403). Never leaks private server info.
 */
export function renderPermissionDeniedState(
  containerOrId,
  {
    err = null,
    title = "",
    body = "",
    primaryLabel = "",
    primaryHref = "",
    onPrimary = null,
    secondaryLabel = UX_STRINGS.p1.permissionDenied.homeLabel,
    secondaryHref = "/",
  } = {}
) {
  const el = resolveContainer(containerOrId);
  if (!el) return;
  el.removeAttribute("aria-busy");

  const status = Number(err?.status || 0);
  const code = String(err?.data?.code || "").toUpperCase();
  const isAuth = status === 401;
  const isSuspended = code.includes("SUSPENDED") || String(err?.message || "").toLowerCase().includes("suspend");
  const isOwner = code.includes("OWNER") || code.includes("NOT_OWNER") || String(err?.message || "").toLowerCase().includes("own");

  const resolvedTitle =
    title ||
    (isAuth
      ? UX_STRINGS.p1.permissionDenied.signInTitle
      : isSuspended
      ? UX_STRINGS.p1.permissionDenied.suspendedTitle
      : isOwner
      ? UX_STRINGS.p1.permissionDenied.ownerTitle
      : UX_STRINGS.p1.permissionDenied.roleTitle);

  const resolvedBody =
    body ||
    (isAuth
      ? UX_STRINGS.p1.permissionDenied.signInBody
      : isSuspended
      ? UX_STRINGS.p1.permissionDenied.suspendedBody
      : isOwner
      ? UX_STRINGS.p1.permissionDenied.ownerBody
      : err?.message || UX_STRINGS.p1.permissionDenied.roleBody);

  const resolvedPrimaryLabel = primaryLabel || (isAuth ? "Sign in" : UX_STRINGS.p1.permissionDenied.teacherHomeLabel);
  const resolvedPrimaryHref = primaryHref || (isAuth ? "" : "/teacher/index.html");

  const primaryBtn = onPrimary
    ? `<button type="button" data-perm-primary class="paper-btn-primary min-h-[44px] inline-flex items-center px-5 py-2 text-xs">${escapeHtml(resolvedPrimaryLabel)}</button>`
    : resolvedPrimaryHref
    ? `<a href="${escapeHtml(resolvedPrimaryHref)}" class="paper-btn-primary min-h-[44px] inline-flex items-center px-5 py-2 text-xs">${escapeHtml(resolvedPrimaryLabel)}</a>`
    : "";

  el.innerHTML = `
    <div role="alert" class="bg-white border-2 border-ink p-2xl text-center paper-card-shadow max-w-xl mx-auto space-y-sm">
      <div class="flex justify-center">${getMascotSvg("idle", { width: 76, height: 64 })}</div>
      <span class="font-label text-label-md text-examred uppercase tracking-widest">ACCESS RESTRICTED</span>
      <h2 class="font-display text-headline-lg text-ink">${escapeHtml(resolvedTitle)}</h2>
      <p class="font-body text-sm text-graphite">${escapeHtml(resolvedBody)}</p>
      <div class="flex flex-wrap justify-center gap-sm pt-xs">
        ${primaryBtn}
        ${secondaryLabel && secondaryHref ? `<a href="${escapeHtml(secondaryHref)}" class="paper-btn-secondary min-h-[44px] inline-flex items-center px-4 py-2 text-xs">${escapeHtml(secondaryLabel)}</a>` : ""}
      </div>
    </div>`;

  if (typeof onPrimary === "function") {
    el.querySelector("[data-perm-primary]")?.addEventListener("click", onPrimary);
  }
}

/**
 * Shared Old / Cached Data Bar ("Updated X min ago" + manual Refresh; stale warning if aged).
 */
export function renderStaleDataBar(
  containerOrId,
  {
    fetchedAt = 0,
    thresholdMs = 5 * 60 * 1000,
    onRefresh = null,
    isCached = false,
  } = {}
) {
  const el = resolveContainer(containerOrId);
  if (!el) return;
  if (!fetchedAt) {
    el.classList.add("hidden");
    el.replaceChildren();
    return;
  }

  const ageMs = Math.max(0, Date.now() - Number(fetchedAt));
  const mins = Math.floor(ageMs / 60000);
  const hours = Math.floor(mins / 60);
  const timeText =
    mins < 1
      ? UX_STRINGS.p1.oldData.justNow
      : mins < 60
      ? UX_STRINGS.p1.oldData.minsAgo(mins)
      : UX_STRINGS.p1.oldData.hoursAgo(hours);
  const isStale = isCached || ageMs >= thresholdMs;

  el.className = "px-md py-xs bg-gridline border border-control-aa text-ink font-label text-xs flex flex-wrap items-center justify-between gap-sm";
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  el.innerHTML = `
    <span class="inline-flex items-center gap-1.5">
      <span class="material-symbols-outlined text-[15px] text-pencil shrink-0" aria-hidden="true">schedule</span>
      <span>${escapeHtml(timeText)}</span>
      ${isStale ? `<span class="text-graphite">&middot; ${escapeHtml(UX_STRINGS.p1.oldData.staleNotice)}</span>` : ""}
    </span>
    ${
      typeof onRefresh === "function"
        ? `<button type="button" data-stale-refresh class="hit-target-24 inline-flex items-center gap-1 underline font-bold uppercase cursor-pointer">
            <span class="material-symbols-outlined text-[14px]" aria-hidden="true">refresh</span>
            <span>${escapeHtml(UX_STRINGS.p1.oldData.refreshLabel)}</span>
          </button>`
        : ""
    }`;

  el.classList.remove("hidden");
  if (typeof onRefresh === "function") {
    el.querySelector("[data-stale-refresh]")?.addEventListener("click", onRefresh);
  }
}

/**
 * Shared Retry with Exponential Backoff (respects AbortSignal).
 */
export async function retryWithBackoff(
  fn,
  { maxAttempts = 3, baseDelayMs = 600, signal = null, shouldRetry = null, onAttempt = null } = {}
) {
  let lastErr = null;
  for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt++) {
    if (signal?.aborted) {
      const abortErr = new Error("Request cancelled.");
      abortErr.name = "AbortError";
      abortErr.isAborted = true;
      throw abortErr;
    }
    if (typeof onAttempt === "function") onAttempt(attempt, maxAttempts);
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (err?.name === "AbortError" || err?.isAborted || signal?.aborted) throw err;
      const canRetry =
        attempt < maxAttempts &&
        (typeof shouldRetry === "function"
          ? shouldRetry(err, attempt)
          : !err?.status || err.status >= 500 || err.status === 429 || err.status === 408);
      if (!canRetry) throw err;
      const waitMs = Math.round(baseDelayMs * Math.pow(2, attempt - 1));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, waitMs);
        const onAbort = () => {
          clearTimeout(timer);
          const e = new Error("Request cancelled.");
          e.name = "AbortError";
          e.isAborted = true;
          reject(e);
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
  throw lastErr;
}

/* ============================================================================
 * Phase 4 (P2): Polish Primitives (Undo Toast, Optimistic Update, First-Time
 * Checklist, Completion Card, Hover/Focus Utilities, Version & Maintenance Poller)
 * ============================================================================ */

let activeUndoController = null;

/**
 * Accessible Undo Toast (role="status", pauses countdown on hover/focus-within,
 * commits any superseded pending undo cleanly).
 */
export function showUndoToast({
  message = "",
  undoLabel = UX_STRINGS.p2.undo.undoLabel,
  restoredMessage = UX_STRINGS.p2.undo.restored,
  durationMs = 6000,
  onUndo = null,
  onCommit = null,
} = {}) {
  if (typeof document === "undefined") {
    return { dismiss: () => {}, commitNow: () => {} };
  }

  if (activeUndoController) {
    activeUndoController.commitNow();
  }

  const prevNormal = document.getElementById("paper-toast");
  if (prevNormal) prevNormal.remove();

  const el = document.createElement("div");
  el.id = "paper-undo-toast";
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  el.className =
    "fixed bottom-20 left-1/2 -translate-x-1/2 z-[65] bg-white border-2 border-ink px-4 py-2.5 paper-card-shadow max-w-md w-[calc(100%-2rem)] flex items-center justify-between gap-3 text-ink";

  const msgSpan = document.createElement("span");
  msgSpan.className = "font-mono text-xs text-ink min-w-0";
  msgSpan.textContent = String(message || "");

  const actionsWrap = document.createElement("div");
  actionsWrap.className = "flex items-center gap-2 shrink-0";

  const undoBtn = document.createElement("button");
  undoBtn.type = "button";
  undoBtn.className = "paper-btn-secondary py-1 px-3 text-[11px] min-h-[36px] font-bold";
  undoBtn.textContent = undoLabel;

  const dismissBtn = document.createElement("button");
  dismissBtn.type = "button";
  dismissBtn.className = "hit-target-24 text-pencil hover:text-ink font-mono text-xs px-1 cursor-pointer";
  dismissBtn.setAttribute("aria-label", UX_STRINGS.common.close);
  dismissBtn.textContent = "✕";

  actionsWrap.append(undoBtn, dismissBtn);
  el.append(msgSpan, actionsWrap);
  document.body.appendChild(el);

  let settled = false;
  let timerId = null;

  const cleanup = () => {
    if (timerId) {
      clearTimeout(timerId);
      timerId = null;
    }
    el.remove();
    if (activeUndoController === handle) activeUndoController = null;
  };

  const commitNow = () => {
    if (settled) return;
    settled = true;
    cleanup();
    if (typeof onCommit === "function") {
      Promise.resolve().then(() => onCommit()).catch(() => {});
    }
  };

  const scheduleExpiry = () => {
    if (settled || timerId) return;
    timerId = setTimeout(commitNow, Math.max(2500, Number(durationMs) || 6000));
  };

  const pauseExpiry = () => {
    if (timerId) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  undoBtn.addEventListener("click", async () => {
    if (settled) return;
    settled = true;
    cleanup();
    try {
      if (typeof onUndo === "function") await onUndo();
      if (restoredMessage) showToast(restoredMessage, "success", 2200);
    } catch (err) {
      showToast(err?.message || UX_STRINGS.p2.optimistic.failedRollback("undo action"), "error", 3600);
    }
  });

  dismissBtn.addEventListener("click", commitNow);
  el.addEventListener("mouseenter", pauseExpiry);
  el.addEventListener("mouseleave", scheduleExpiry);
  el.addEventListener("focusin", pauseExpiry);
  el.addEventListener("focusout", scheduleExpiry);

  const handle = { dismiss: commitNow, commitNow };
  activeUndoController = handle;
  scheduleExpiry();
  return handle;
}

/**
 * Low-risk optimistic UI wrapper with instant update + guaranteed rollback on server failure.
 */
export async function runOptimisticUpdate({
  apply = null,
  commit = null,
  rollback = null,
  errorLabel = "save change",
  successMessage = "",
} = {}) {
  const snapshot = typeof apply === "function" ? apply() : null;
  try {
    const result = typeof commit === "function" ? await commit() : null;
    if (successMessage) showToast(successMessage, "success", 2200);
    return { ok: true, result };
  } catch (err) {
    if (typeof rollback === "function") {
      try {
        await rollback(snapshot, err);
      } catch {}
    }
    showToast(err?.message || UX_STRINGS.p2.optimistic.failedRollback(errorLabel), "error", 3600);
    return { ok: false, error: err };
  }
}

/**
 * Pure First-Time User Checklist model derived strictly from real user progress.
 */
export function buildFirstTimeChecklistModel({
  onboardingCompleted = false,
  historyCount = 0,
  reviewedMistakesCount = 0,
  weekendPrefSet = false,
  dismissed = false,
} = {}) {
  const stepDoneMap = {
    firstTest: Number(historyCount) >= 1,
    reviewMistake: Number(reviewedMistakesCount) >= 1,
    planWeekend: Boolean(weekendPrefSet),
  };
  const steps = UX_STRINGS.p2.firstTime.steps.map((st) => ({
    ...st,
    done: Boolean(stepDoneMap[st.key]),
  }));
  const completedCount = steps.filter((s) => s.done).length;
  const visible = Boolean(onboardingCompleted) && !dismissed && completedCount < steps.length;
  return {
    visible,
    completedCount,
    totalCount: steps.length,
    steps,
  };
}

/**
 * Render the post-onboarding 3-step Welcome Checklist card into containerOrId.
 */
export function renderFirstTimeChecklist(
  containerOrId,
  model,
  { onSkip = null } = {}
) {
  const el = resolveContainer(containerOrId);
  if (!el) return;
  if (!model || !model.visible) {
    el.classList.add("hidden");
    el.replaceChildren();
    return;
  }

  const rowsHtml = model.steps
    .map(
      (s) => `
      <a href="${escapeHtml(s.href)}" class="flex items-start gap-sm border ${s.done ? "border-emerald bg-emerald-tint" : "border-control-aa bg-paper hover:border-ink"} p-sm transition-colors">
        <span class="material-symbols-outlined text-[18px] mt-0.5 shrink-0 ${s.done ? "text-emerald" : "text-pencil"}" aria-hidden="true">${s.done ? "check_circle" : "radio_button_unchecked"}</span>
        <div class="min-w-0">
          <span class="font-display text-xs font-bold block ${s.done ? "line-through text-graphite" : "text-ink"}">${escapeHtml(s.label)}</span>
          <span class="font-body text-[11px] text-graphite block">${escapeHtml(s.detail)}</span>
        </div>
      </a>`
    )
    .join("");

  el.className = "bg-white border-2 border-ink p-lg paper-card-shadow space-y-md";
  el.innerHTML = `
    <div class="flex flex-wrap items-start justify-between gap-sm">
      <div class="space-y-xs">
        <span class="font-label text-[10px] text-jeeblue uppercase font-bold tracking-widest">${escapeHtml(UX_STRINGS.p2.firstTime.badge)} · ${model.completedCount}/${model.totalCount} DONE</span>
        <h2 class="font-display text-headline-md text-ink">${escapeHtml(UX_STRINGS.p2.firstTime.title)}</h2>
        <p class="font-body text-xs sm:text-sm text-graphite">${escapeHtml(UX_STRINGS.p2.firstTime.body)}</p>
      </div>
      <button type="button" data-checklist-skip class="paper-btn-secondary py-1.5 px-3 text-xs min-h-[44px] shrink-0">${escapeHtml(UX_STRINGS.p2.firstTime.skipLabel)}</button>
    </div>
    <div class="grid sm:grid-cols-3 gap-sm">${rowsHtml}</div>
    <div class="flex flex-wrap items-center justify-between gap-sm pt-xs border-t border-gridline">
      <a href="practice.html" class="paper-btn-primary text-xs min-h-[44px]">${escapeHtml(UX_STRINGS.p2.firstTime.ctaLabel)} &rarr;</a>
    </div>`;

  el.classList.remove("hidden");
  if (typeof onSkip === "function") {
    el.querySelector("[data-checklist-skip]")?.addEventListener("click", onSkip);
  }
}

/**
 * Pure version-comparison helper for /version.json polling.
 */
export function evaluateVersionPoll(baselineVersion, payload) {
  const next = typeof payload?.version === "string" ? payload.version.trim() : "";
  if (!next) return { baselineVersion: baselineVersion || "", hasUpdate: false, nextVersion: "" };
  if (!baselineVersion) return { baselineVersion: next, hasUpdate: false, nextVersion: next };
  return {
    baselineVersion,
    hasUpdate: next !== baselineVersion,
    nextVersion: next,
  };
}

/**
 * Format maintenance window time in both UTC and IST (Asia/Kolkata).
 */
export function formatMaintenanceWindow(returnTimeIso = "") {
  if (!returnTimeIso) return "";
  const d = new Date(returnTimeIso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    const utc = d.toLocaleString("en-GB", {
      timeZone: "UTC",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }) + " UTC";
    const ist = d.toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }) + " IST";
    return `${ist} (${utc})`;
  } catch {
    return d.toISOString();
  }
}

function isStrictExamRunningClient() {
  return typeof document !== "undefined" && Boolean(document.body?.classList?.contains("strict-exam-active"));
}

/**
 * Poll static /version.json and /status.json safely (NO Service Worker).
 * Strictly defers update banners & maintenance notices while an exam is running.
 */
export function initVersionAndStatusMonitor({
  versionUrl = "/version.json",
  statusUrl = "/status.json",
  intervalMs = 5 * 60 * 1000,
  onMaintenanceActive = null,
} = {}) {
  if (typeof window === "undefined" || typeof fetch !== "function" || window.__paperVersionMonitorActive) {
    return () => {};
  }
  window.__paperVersionMonitorActive = true;

  let baselineVersion = "";
  let pendingUpdate = false;
  let pendingMaintenance = null;
  let updateDismissed = false;

  const ensureSlot = (id) => {
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement("div");
      el.id = id;
      el.className = "hidden";
      const header = document.querySelector("header");
      if (header) header.insertAdjacentElement("afterend", el);
      else document.body?.prepend(el);
    }
    return el;
  };

  const syncBanners = () => {
    window.__paperMaintenanceActive = pendingMaintenance?.maintenance ? pendingMaintenance : null;
    if (isStrictExamRunningClient()) return;

    if (pendingMaintenance && pendingMaintenance.maintenance) {
      const mSlot = ensureSlot("paperMaintenanceBanner");
      const timeStr = formatMaintenanceWindow(pendingMaintenance.returnTimeIso);
      const customMsg = String(pendingMaintenance.message || "").trim();
      const text = customMsg
        ? `${customMsg}${timeStr ? ` (Back by ${timeStr})` : ""}`
        : UX_STRINGS.p2.maintenance.scheduledText(timeStr);
      const rawExtUrl = String(pendingMaintenance.statusPageUrl || "").trim();
      const extUrl = /^https?:\/\//i.test(rawExtUrl) ? rawExtUrl : "";
      mSlot.className =
        "bg-gridline border-b-2 border-ink text-ink px-lg py-xs font-label text-xs flex flex-wrap items-center justify-center gap-sm no-print";
      mSlot.setAttribute("role", "status");
      mSlot.setAttribute("aria-live", "polite");
      mSlot.innerHTML = `
        <span class="material-symbols-outlined text-[16px] text-examred shrink-0" aria-hidden="true">engineering</span>
        <span>${escapeHtml(text)}</span>
        <a href="/maintenance.html${pendingMaintenance.returnTimeIso ? `?until=${encodeURIComponent(pendingMaintenance.returnTimeIso)}` : ""}" class="underline font-bold uppercase">${escapeHtml(UX_STRINGS.p2.maintenance.detailsLabel)}</a>
        ${extUrl ? `<a href="${escapeHtml(extUrl)}" target="_blank" rel="noopener noreferrer" class="underline uppercase">${escapeHtml(UX_STRINGS.p2.maintenance.statusLinkLabel)}</a>` : ""}`;
      mSlot.classList.remove("hidden");
      if (typeof onMaintenanceActive === "function") onMaintenanceActive(pendingMaintenance);
    }

    if (pendingUpdate && !updateDismissed) {
      const uSlot = ensureSlot("paperUpdateBanner");
      uSlot.className =
        "bg-white border-b-2 border-ink text-ink px-lg py-xs font-label text-xs flex flex-wrap items-center justify-center gap-sm no-print";
      uSlot.setAttribute("role", "status");
      uSlot.setAttribute("aria-live", "polite");
      uSlot.innerHTML = `
        <span class="material-symbols-outlined text-[16px] text-jeeblue shrink-0" aria-hidden="true">system_update</span>
        <span>${escapeHtml(UX_STRINGS.p2.update.bannerText)}</span>
        <button type="button" id="paperUpdateRefreshBtn" class="paper-btn-primary py-1 px-3 text-[11px] min-h-[36px]">${escapeHtml(UX_STRINGS.p2.update.refreshBtn)}</button>
        <button type="button" id="paperUpdateLaterBtn" class="hit-target-24 underline uppercase text-[11px] text-pencil hover:text-ink cursor-pointer">${escapeHtml(UX_STRINGS.p2.update.dismissBtn)}</button>`;
      uSlot.classList.remove("hidden");
      uSlot.querySelector("#paperUpdateRefreshBtn")?.addEventListener("click", () => {
        if (!isStrictExamRunningClient()) window.location.reload();
      });
      uSlot.querySelector("#paperUpdateLaterBtn")?.addEventListener("click", () => {
        updateDismissed = true;
        uSlot.classList.add("hidden");
      });
    }
  };

  const pollOnce = async () => {
    if (isStrictExamRunningClient()) return;
    try {
      const vRes = await fetch(`${versionUrl}?t=${Date.now()}`, { cache: "no-store" });
      if (vRes.ok) {
        const vJson = await vRes.json().catch(() => null);
        const evalRes = evaluateVersionPoll(baselineVersion, vJson);
        baselineVersion = evalRes.baselineVersion;
        if (evalRes.hasUpdate) pendingUpdate = true;
      }
    } catch {}

    try {
      const sRes = await fetch(`${statusUrl}?t=${Date.now()}`, { cache: "no-store" });
      if (sRes.ok) {
        const sJson = await sRes.json().catch(() => null);
        if (sJson && typeof sJson === "object") pendingMaintenance = sJson;
      }
    } catch {}

    syncBanners();
  };

  pollOnce();
  window.addEventListener("paper:exam-ended", syncBanners);
  const timer = setInterval(pollOnce, Math.max(30000, Number(intervalMs) || 300000));
  return () => {
    clearInterval(timer);
    window.removeEventListener("paper:exam-ended", syncBanners);
    window.__paperVersionMonitorActive = false;
  };
}

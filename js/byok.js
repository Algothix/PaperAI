import { DEFAULT_GEMINI_MODEL, BYOK_MODEL_RE, QUOTA_LIMIT } from "./config.js";

const STORAGE_KEY_VALUE = "paper_byok_gemini_key";
const STORAGE_META_ENABLED = "paper_byok_enabled";
const STORAGE_META_MODEL = "paper_byok_model";
const STORAGE_META_REMEMBER = "paper_byok_remember";
const STORAGE_META_VALIDATED = "paper_byok_validated";
const STORAGE_META_MODELS_CACHE = "paper_byok_models_list";

const BYOK_AI_ROUTES = new Set([
  "/api/session-start",
  "/api/generate-batch",
  "/api/verify-batch",
  "/api/classify-mistakes",
  "/api/chapter-summary",
]);

function safeSessionStorage() {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

function safeLocalStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function shouldSendByokForPath(path = "") {
  const cleanPath = String(path || "").split("?")[0].trim();
  return BYOK_AI_ROUTES.has(cleanPath);
}

export function isRememberDeviceEnabled() {
  return safeLocalStorage()?.getItem(STORAGE_META_REMEMBER) === "1";
}

export function getByokKey() {
  const ssKey = safeSessionStorage()?.getItem(STORAGE_KEY_VALUE) || "";
  if (ssKey.trim()) return ssKey.trim();
  if (isRememberDeviceEnabled()) {
    const lsKey = safeLocalStorage()?.getItem(STORAGE_KEY_VALUE) || "";
    if (lsKey.trim()) return lsKey.trim();
  }
  return "";
}

export function getByokModel() {
  const raw = String(safeLocalStorage()?.getItem(STORAGE_META_MODEL) || "").trim();
  return raw && BYOK_MODEL_RE.test(raw) ? raw : DEFAULT_GEMINI_MODEL;
}

export function getByokValidatedModels() {
  try {
    const raw = safeSessionStorage()?.getItem(STORAGE_META_MODELS_CACHE);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function isByokActive() {
  const enabled = safeLocalStorage()?.getItem(STORAGE_META_ENABLED) === "1";
  const validated = safeLocalStorage()?.getItem(STORAGE_META_VALIDATED) === "1";
  return Boolean(enabled && validated && getByokKey().length > 0);
}

export function getByokStatus() {
  const key = getByokKey();
  const enabled = safeLocalStorage()?.getItem(STORAGE_META_ENABLED) === "1";
  const validated = safeLocalStorage()?.getItem(STORAGE_META_VALIDATED) === "1";
  const remember = isRememberDeviceEnabled();
  const model = getByokModel();
  return {
    enabled,
    validated,
    remember,
    hasKey: key.length > 0,
    active: Boolean(enabled && validated && key.length > 0),
    model,
    models: getByokValidatedModels(),
  };
}

export function saveByokLocal({
  key,
  model = DEFAULT_GEMINI_MODEL,
  remember = false,
  enabled = true,
  validated = true,
  models = null,
} = {}) {
  const cleanKey = String(key ?? "").trim();
  const cleanModel = BYOK_MODEL_RE.test(String(model || "").trim())
    ? String(model).trim()
    : DEFAULT_GEMINI_MODEL;

  const ss = safeSessionStorage();
  const ls = safeLocalStorage();

  if (cleanKey) {
    if (remember) {
      ls?.setItem(STORAGE_KEY_VALUE, cleanKey);
      ss?.removeItem(STORAGE_KEY_VALUE);
      ls?.setItem(STORAGE_META_REMEMBER, "1");
    } else {
      ss?.setItem(STORAGE_KEY_VALUE, cleanKey);
      ls?.removeItem(STORAGE_KEY_VALUE);
      ls?.setItem(STORAGE_META_REMEMBER, "0");
    }
  } else {
    ss?.removeItem(STORAGE_KEY_VALUE);
    ls?.removeItem(STORAGE_KEY_VALUE);
    ls?.setItem(STORAGE_META_REMEMBER, remember ? "1" : "0");
  }

  ls?.setItem(STORAGE_META_ENABLED, enabled ? "1" : "0");
  ls?.setItem(STORAGE_META_VALIDATED, validated ? "1" : "0");
  ls?.setItem(STORAGE_META_MODEL, cleanModel);

  if (Array.isArray(models) && models.length > 0) {
    try {
      ss?.setItem(STORAGE_META_MODELS_CACHE, JSON.stringify(models.slice(0, 40)));
    } catch {
      // ignore storage quota
    }
  }

  return getByokStatus();
}

export function setByokEnabledFlag(enabled, { model = null } = {}) {
  const ls = safeLocalStorage();
  ls?.setItem(STORAGE_META_ENABLED, enabled ? "1" : "0");
  if (model && BYOK_MODEL_RE.test(String(model).trim())) {
    ls?.setItem(STORAGE_META_MODEL, String(model).trim());
  }
  return getByokStatus();
}

export function clearByokKey({ resetToggle = true } = {}) {
  const ss = safeSessionStorage();
  const ls = safeLocalStorage();
  ss?.removeItem(STORAGE_KEY_VALUE);
  ss?.removeItem(STORAGE_META_MODELS_CACHE);
  ls?.removeItem(STORAGE_KEY_VALUE);
  ls?.removeItem(STORAGE_META_VALIDATED);
  ls?.removeItem(STORAGE_META_REMEMBER);
  if (resetToggle) {
    ls?.setItem(STORAGE_META_ENABLED, "0");
  }
}

export function getByokRequestHeaders() {
  if (!isByokActive()) return {};
  const key = getByokKey();
  const model = getByokModel();
  if (!key) return {};
  return {
    "X-User-Gemini-Key": key,
    "X-User-Gemini-Model": model,
  };
}

export function formatKeySourceChipText({ remainingSharedTests = null } = {}) {
  if (isByokActive()) {
    return "Using your key";
  }
  if (Number.isFinite(Number(remainingSharedTests))) {
    const rem = Math.max(0, Math.min(QUOTA_LIMIT, Number(remainingSharedTests)));
    return `Using Paper AI key (${rem} of ${QUOTA_LIMIT} tests left)`;
  }
  return "Using Paper AI key";
}

/**
 * Safely render generator errors (no innerHTML), showing helpful action links on quota exhaustion or invalid BYOK key.
 */
export function renderGenerationError(containerEl, err) {
  if (!containerEl) return;
  containerEl.replaceChildren();
  const msgEl = document.createElement("p");
  msgEl.textContent = err?.message || "Something went wrong generating the paper.";
  containerEl.appendChild(msgEl);

  const isQuotaOut = Number(err?.status) === 429 && (err?.data?.quota || /used your \d+ tests/i.test(String(err?.message || "")));
  const isBadKey = Boolean(err?.data?.invalidKey);
  if (isQuotaOut || isBadKey) {
    const actions = document.createElement("div");
    actions.className = "flex flex-wrap gap-2 mt-2";

    const byokLink = document.createElement("a");
    byokLink.href = "profile.html#ai-settings";
    byokLink.className = "px-2.5 py-1 border border-jeeblue bg-jeeblue text-white hover:bg-ink font-mono text-[11px] uppercase";
    byokLink.textContent = isBadKey ? "Fix Gemini key in Profile" : "Use my own key for unlimited tests";
    actions.appendChild(byokLink);

    if (isQuotaOut) {
      const revLink = document.createElement("a");
      revLink.href = "notebook.html";
      revLink.className = "px-2.5 py-1 border border-ink bg-paper text-ink hover:bg-ink hover:text-paper font-mono text-[11px] uppercase";
      revLink.textContent = "Revise Mistakes";
      actions.appendChild(revLink);

      const topLink = document.createElement("a");
      topLink.href = "top-questions.html";
      topLink.className = "px-2.5 py-1 border border-ink bg-white text-ink hover:bg-ink hover:text-paper font-mono text-[11px] uppercase";
      topLink.textContent = "Most Missed";
      actions.appendChild(topLink);
    }

    containerEl.appendChild(actions);
  }
  containerEl.classList.remove("hidden");
}

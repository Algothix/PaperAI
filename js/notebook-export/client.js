/**
 * Gemini Notebook REST API client (https://notebook.googleapis.com/v1).
 * Uses student's OAuth 2.0 Bearer token + x-goog-user-project attribution header.
 */

import { clampDisplayName } from "./markdown.js";

export const NOTEBOOK_API_BASE = "https://notebook.googleapis.com/v1";
export const DEFAULT_USER_PROJECT = "paper-ai-1a2c9";
export const DEFAULT_STEP_DELAY_MS = 280;

export class NotebookApiError extends Error {
  constructor(code, message, { status = 0, detail = "", isAuth = false, isDisabled = false, isPersonalOnly = false, isRateLimit = false, isNetwork = false } = {}) {
    super(message);
    this.name = "NotebookApiError";
    this.code = code;
    this.status = status;
    this.detail = detail;
    this.isAuth = isAuth;
    this.isDisabled = isDisabled;
    this.isPersonalOnly = isPersonalOnly;
    this.isRateLimit = isRateLimit;
    this.isNetwork = isNetwork;
  }
}

export function buildNotebookWebUrl(notebookName = "") {
  const id = String(notebookName || "").replace(/^notebooks\//, "").trim();
  return id ? `https://notebooklm.google.com/notebook/${encodeURIComponent(id)}` : "https://notebooklm.google.com/";
}

function sleep(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

export function mapApiHttpError(status, payload = {}) {
  const errObj = payload?.error || payload || {};
  const rawMsg = String(errObj.message || payload?.message || "");
  const statusStr = String(errObj.status || "");
  const reasons = Array.isArray(errObj.details)
    ? errObj.details.map((d) => String(d?.reason || "")).filter(Boolean)
    : [];
  const combined = `${statusStr} ${reasons.join(" ")} ${rawMsg}`.toUpperCase();

  if (status === 401) {
    return new NotebookApiError("AUTH_EXPIRED", "Your Google session expired. Please sign in to Google again.", {
      status,
      detail: rawMsg,
      isAuth: true,
    });
  }

  if (status === 403) {
    if (combined.includes("SERVICE_DISABLED") || combined.includes("ACCESS_NOT_CONFIGURED") || combined.includes("API_KEY") || combined.includes("HAS NOT BEEN USED IN PROJECT")) {
      // Log diagnostic reason for maintainer only; keep student message plain
      console.error("[Notebook Export] API disabled/unconfigured detail:", rawMsg);
      return new NotebookApiError("SERVICE_DISABLED", "Notebook export is not available right now.", {
        status,
        detail: rawMsg,
        isDisabled: true,
      });
    }
    return new NotebookApiError(
      "PERSONAL_ACCOUNT_REQUIRED",
      "Gemini Notebook export currently works only with personal Google accounts.",
      {
        status,
        detail: rawMsg,
        isPersonalOnly: true,
      }
    );
  }

  if (status === 429) {
    return new NotebookApiError("RATE_LIMITED", "Gemini Notebook is busy right now. Try again in a minute.", {
      status,
      detail: rawMsg,
      isRateLimit: true,
    });
  }

  if (status >= 500) {
    return new NotebookApiError("SERVER_ERROR", "Gemini Notebook had a temporary server error. Please try again.", {
      status,
      detail: rawMsg,
    });
  }

  return new NotebookApiError("API_ERROR", rawMsg || `Gemini Notebook request failed (${status}).`, {
    status,
    detail: rawMsg,
  });
}

async function fetchWithRetry(url, init, { fetchFn = fetch, maxRetries = 3, baseDelayMs = 450, corsProxyFn = null } = {}) {
  let attempt = 0;
  while (true) {
    let res;
    try {
      res = await fetchFn(url, init);
    } catch (err) {
      // If direct browser call was blocked by CORS/network while online and proxy fallback is provided, try proxy once
      if (corsProxyFn && (typeof navigator === "undefined" || navigator.onLine !== false)) {
        try {
          return await corsProxyFn(url, init);
        } catch (proxyErr) {
          if (proxyErr?.status) {
            throw mapApiHttpError(proxyErr.status, proxyErr.data || {});
          }
          throw new NotebookApiError("NETWORK_ERROR", "Network error. Check your connection or download Markdown files instead.", {
            detail: proxyErr?.message || String(proxyErr),
            isNetwork: true,
          });
        }
      }
      throw new NotebookApiError("NETWORK_ERROR", "Network error. Check your connection or download Markdown files instead.", {
        detail: err?.message || String(err),
        isNetwork: true,
      });
    }

    if (res.ok) {
      return res.json();
    }

    let errPayload = {};
    try {
      errPayload = await res.json();
    } catch {}

    const shouldRetry = (res.status === 429 || res.status >= 500) && attempt < maxRetries - 1;
    if (!shouldRetry) {
      throw mapApiHttpError(res.status, errPayload);
    }

    attempt += 1;
    const jitter = Math.round(Math.random() * 120);
    await sleep(baseDelayMs * Math.pow(2, attempt - 1) + jitter);
  }
}

export function createNotebookClient({
  fetchFn = fetch,
  projectId = DEFAULT_USER_PROJECT,
  maxRetries = 3,
  baseDelayMs = 450,
  stepDelayMs = DEFAULT_STEP_DELAY_MS,
  corsProxyFn = null,
} = {}) {
  const buildHeaders = (token) => ({
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    ...(projectId ? { "x-goog-user-project": projectId } : {}),
  });

  return {
    async createNotebook(token, title) {
      if (!token) throw new NotebookApiError("AUTH_REQUIRED", "Google authorization token is required.", { isAuth: true });
      const data = await fetchWithRetry(
        `${NOTEBOOK_API_BASE}/notebooks`,
        {
          method: "POST",
          headers: buildHeaders(token),
          body: JSON.stringify({
            display_name: clampDisplayName(title || "Paper AI Study Notebook"),
          }),
        },
        { fetchFn, maxRetries, baseDelayMs, corsProxyFn }
      );
      const name = String(data?.name || "");
      return {
        name,
        displayName: data?.displayName || data?.display_name || title,
        id: name.replace(/^notebooks\//, ""),
        webUrl: buildNotebookWebUrl(name),
      };
    },

    async addSource(token, notebookName, { displayName, content, markdown, mimeType = "text/markdown" }) {
      if (!token) throw new NotebookApiError("AUTH_REQUIRED", "Google authorization token is required.", { isAuth: true });
      if (!notebookName) throw new NotebookApiError("INVALID_NOTEBOOK", "Missing target notebook name.");
      const safePath = String(notebookName).startsWith("notebooks/") ? notebookName : `notebooks/${notebookName}`;
      const bodyText = markdown ?? content ?? "";
      return fetchWithRetry(
        `${NOTEBOOK_API_BASE}/${safePath}/sources`,
        {
          method: "POST",
          headers: buildHeaders(token),
          body: JSON.stringify({
            display_name: clampDisplayName(displayName || "Study Notes"),
            mime_type: mimeType,
            text_content: {
              content: String(bodyText),
            },
          }),
        },
        { fetchFn, maxRetries, baseDelayMs, corsProxyFn }
      );
    },

    async paceDelay() {
      await sleep(stepDelayMs);
    },
  };
}

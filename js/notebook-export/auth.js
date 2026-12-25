/**
 * Incremental OAuth 2.0 scope request for Gemini Notebook.
 * Keeps the access token in module memory only (never written to storage or sent to Paper AI DB).
 */

import {
  auth,
  GoogleAuthProvider,
  reauthenticateWithPopup,
} from "../firebase-init.js";

export const NOTEBOOK_SCOPE = "https://www.googleapis.com/auth/notebook";
const TOKEN_LIFETIME_SAFE_MS = 50 * 60 * 1000;

let memoryToken = null;
let memoryTokenExpiresAt = 0;

export class NotebookAuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "NotebookAuthError";
    this.code = code;
  }
}

export function getCachedNotebookToken(now = Date.now()) {
  if (memoryToken && now < memoryTokenExpiresAt) {
    return memoryToken;
  }
  return null;
}

export function clearNotebookToken() {
  memoryToken = null;
  memoryTokenExpiresAt = 0;
}

/**
 * Request incremental consent via reauthenticateWithPopup directly inside a user click handler
 * so popup blockers allow it and Firebase uid stays locked to the signed-in account.
 */
export async function requestNotebookAccessToken({ forcePrompt = false, now = Date.now() } = {}) {
  const user = auth.currentUser;
  if (!user) {
    throw new NotebookAuthError("not_signed_in", "Please sign in with Google first.");
  }

  if (!forcePrompt) {
    const existing = getCachedNotebookToken(now);
    if (existing) return existing;
  }

  const scopedProvider = new GoogleAuthProvider();
  scopedProvider.addScope(NOTEBOOK_SCOPE);
  if (user.email) {
    scopedProvider.setCustomParameters({ login_hint: user.email });
  }

  let result;
  try {
    result = await reauthenticateWithPopup(user, scopedProvider);
  } catch (err) {
    const code = err?.code || "";
    if (code === "auth/popup-blocked") {
      throw new NotebookAuthError("popup_blocked", "Sign-in popup was blocked by your browser. Click Retry to allow the popup.");
    }
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
      throw new NotebookAuthError("popup_closed", "Google permission popup was closed before completing.");
    }
    if (code === "auth/user-mismatch") {
      throw new NotebookAuthError("wrong_account", "Please select the same Google account you used to sign into Paper AI.");
    }
    if (code === "auth/access-denied" || /access_denied/i.test(err?.message || "")) {
      throw new NotebookAuthError("consent_denied", "Notebook permission was declined. You can download Markdown files instead.");
    }
    throw new NotebookAuthError("auth_failed", err?.message || "Could not obtain Google permission for Gemini Notebook.");
  }

  const cred = GoogleAuthProvider.credentialFromResult(result);
  const accessToken = cred?.accessToken || "";
  if (!accessToken) {
    throw new NotebookAuthError("missing_token", "Google did not return a Notebook access token. Try again or download Markdown.");
  }

  memoryToken = accessToken;
  memoryTokenExpiresAt = Date.now() + TOKEN_LIFETIME_SAFE_MS;
  return memoryToken;
}

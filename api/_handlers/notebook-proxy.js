import { authenticateRequest, sendJson } from "../_lib/auth.js";
import { getHeader, sendRaw } from "../_lib/http.js";

const NOTEBOOK_API_BASE = "https://notebook.googleapis.com/v1";
const ALLOWED_PATH_RE = /^notebooks(?:\/[A-Za-z0-9._-]+\/sources)?$/;
const DEFAULT_USER_PROJECT = "paper-ai-1a2c9";

/**
 * Zero-log CORS fallback proxy used only if the browser blocks direct fetch to notebook.googleapis.com.
 * Forwards the single call with the student's OAuth token from X-Notebook-Token without logging tokens or payloads.
 */
export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST" });
  if (!auth.ok) return;

  const { body, corsHeaders } = auth;
  const notebookToken = getHeader(req, "x-notebook-token");

  if (!notebookToken || typeof notebookToken !== "string") {
    return sendJson(res, 401, { error: "Missing Notebook access token." }, corsHeaders);
  }

  const endpointPath = String(body?.endpointPath || "").replace(/^\/+/, "");
  if (!ALLOWED_PATH_RE.test(endpointPath)) {
    return sendJson(res, 400, { error: "Disallowed Gemini Notebook endpoint path." }, corsHeaders);
  }

  const payload = body?.payload;
  if (!payload || typeof payload !== "object") {
    return sendJson(res, 400, { error: "Missing payload." }, corsHeaders);
  }

  const projectId = String(body?.projectId || DEFAULT_USER_PROJECT).replace(/[^a-zA-Z0-9_-]/g, "");

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const upstream = await fetch(`${NOTEBOOK_API_BASE}/${endpointPath}`, {
      method: "POST",
      redirect: "error",
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${notebookToken}`,
        "Content-Type": "application/json",
        ...(projectId ? { "x-goog-user-project": projectId } : {}),
      },
      body: JSON.stringify(payload),
    });

    const text = (await upstream.text()).slice(0, 524288);
    return sendRaw(res, upstream.status, text || "{}", corsHeaders);
  } catch {
    return sendJson(res, 502, { error: "Upstream Gemini Notebook request failed." }, corsHeaders);
  } finally {
    clearTimeout(timer);
  }
}

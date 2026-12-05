import { authenticateRequest, jsonResponse } from "./_lib/auth.js";

const NOTEBOOK_API_BASE = "https://notebook.googleapis.com/v1";
const ALLOWED_PATH_RE = /^notebooks(?:\/[A-Za-z0-9._-]+\/sources)?$/;
const DEFAULT_USER_PROJECT = "paper-ai-1a2c9";

/**
 * Zero-log CORS fallback proxy used only if the browser blocks direct fetch to notebook.googleapis.com.
 * Forwards the single call with the student's OAuth token from X-Notebook-Token without logging tokens or payloads.
 */
export const handler = async (event) => {
  const auth = await authenticateRequest(event, { allowedMethod: "POST" });
  if (!auth.ok) return auth.response;

  const { corsHeaders } = auth;
  const notebookToken =
    event?.headers?.["x-notebook-token"] ||
    event?.headers?.["X-Notebook-Token"] ||
    "";

  if (!notebookToken || typeof notebookToken !== "string") {
    return jsonResponse(401, { error: "Missing Notebook access token." }, corsHeaders);
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return jsonResponse(400, { error: "Invalid JSON request body." }, corsHeaders);
  }

  const endpointPath = String(body?.endpointPath || "").replace(/^\/+/, "");
  if (!ALLOWED_PATH_RE.test(endpointPath)) {
    return jsonResponse(400, { error: "Disallowed Gemini Notebook endpoint path." }, corsHeaders);
  }

  const payload = body?.payload;
  if (!payload || typeof payload !== "object") {
    return jsonResponse(400, { error: "Missing payload." }, corsHeaders);
  }

  const projectId = String(body?.projectId || DEFAULT_USER_PROJECT).replace(/[^a-zA-Z0-9_-]/g, "");

  try {
    const upstream = await fetch(`${NOTEBOOK_API_BASE}/${endpointPath}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${notebookToken}`,
        "Content-Type": "application/json",
        ...(projectId ? { "x-goog-user-project": projectId } : {}),
      },
      body: JSON.stringify(payload),
    });

    const text = await upstream.text();
    return {
      statusCode: upstream.status,
      headers: { ...corsHeaders },
      body: text || "{}",
    };
  } catch {
    return jsonResponse(502, { error: "Upstream Gemini Notebook request failed." }, corsHeaders);
  }
};

import { getCurrentIdToken } from "/js/firebase-init.js";
import { ApiError } from "/js/api.js";

/**
 * Authenticated fetch wrapper for /api/teacher/* endpoints.
 * Attaches Firebase ID token cleanly (personal BYOK keys are disabled for Teacher Portal).
 */
export function resolveTeacherApiUrl(rawPath) {
  const s = String(rawPath || "").trim();
  if (s.startsWith("/")) return s;
  return `/api/teacher/${s}`;
}

export async function teacherApiRequest(
  path,
  { method = "POST", body = null, signal = null, timeoutMs = 30000, idempotencyKey = "" } = {}
) {
  const url = resolveTeacherApiUrl(path);
  let token = await getCurrentIdToken(false);

  const send = async (idToken) => {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timedOut = false;
    let timerId = null;
    const onExternalAbort = () => {
      try {
        controller?.abort();
      } catch {}
    };
    if (signal && controller) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener?.("abort", onExternalAbort, { once: true });
    }
    if (controller && Number(timeoutMs) > 0) {
      timerId = setTimeout(() => {
        timedOut = true;
        try {
          controller.abort();
        } catch {}
      }, Number(timeoutMs));
    }

    let res;
    try {
      res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
          ...(idempotencyKey ? { "Idempotency-Key": String(idempotencyKey) } : {}),
        },
        body: body != null && method !== "GET" ? JSON.stringify(body) : undefined,
        signal: controller ? controller.signal : signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new ApiError("Request timed out waiting for the server. Check status before retrying.", 408, {
          code: "CLIENT_TIMEOUT",
          isTimeout: true,
        });
      }
      throw err;
    } finally {
      if (timerId) clearTimeout(timerId);
      if (signal) signal.removeEventListener?.("abort", onExternalAbort);
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { res, data };
  };

  let { res, data } = await send(token);
  if (res.status === 401) {
    try {
      token = await getCurrentIdToken(true);
      ({ res, data } = await send(token));
    } catch {
      // fall through
    }
  }

  if (!res.ok) {
    const fallback =
      res.status === 401
        ? "Your session expired. Sign in with Google to continue."
        : res.status === 403
        ? "Access restricted."
        : res.status === 429
        ? "Too many requests right now. Please wait a moment and try again."
        : res.status === 502 || res.status === 503 || res.status === 504
        ? "Server took too long to respond. Retrying usually resolves this."
        : `Request failed (HTTP ${res.status}).`;
    throw new ApiError(data?.error || fallback, res.status, data);
  }

  return data;
}

export function teacherApiGet(path, opts = {}) {
  return teacherApiRequest(path, { method: "GET", body: null, ...opts });
}

export function teacherApiPost(path, body = {}, opts = {}) {
  return teacherApiRequest(path, { method: "POST", body, ...opts });
}

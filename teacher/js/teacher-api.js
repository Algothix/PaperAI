import { getCurrentIdToken } from "/js/firebase-init.js";
import { getByokRequestHeaders } from "/js/byok.js";
import { ApiError } from "/js/api.js";

/**
 * Authenticated fetch wrapper for /api/teacher/* endpoints.
 * Attaches Firebase ID token and optionally forwards BYOK headers on teacher-generate.
 */
export function resolveTeacherApiUrl(rawPath) {
  const s = String(rawPath || "").trim();
  if (s.startsWith("/")) return s;
  return `/api/teacher/${s}`;
}

export async function teacherApiRequest(
  path,
  { method = "POST", body = null, signal = null, includeByok = false } = {}
) {
  const url = resolveTeacherApiUrl(path);
  let token = await getCurrentIdToken(false);
  const byokHeaders = includeByok ? getByokRequestHeaders() : {};

  const send = async (idToken) => {
    const res = await fetch(url, {
      method,
      headers: {
        ...byokHeaders,
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
      },
      body: body != null && method !== "GET" ? JSON.stringify(body) : undefined,
      signal,
    });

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
        ? "Please sign in with Google to continue."
        : res.status === 403
        ? "Access restricted."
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

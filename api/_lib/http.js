const DEFAULT_MAX_BODY_BYTES = 262144; // 256 KB
export const SAFE_FIRESTORE_DOC_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

const RESERVED_DOC_IDS = new Set([".", "..", "__proto__", "constructor", "prototype", "toString", "valueOf"]);

export function isValidFirestoreDocId(rawId) {
  const s = String(rawId || "").trim();
  if (!s || RESERVED_DOC_IDS.has(s)) return false;
  return Boolean(SAFE_FIRESTORE_DOC_ID_RE.test(s) && !s.includes("..") && !s.includes("/"));
}

export function getHeader(req, name) {
  const target = String(name || "").toLowerCase();
  if (!req || !req.headers || !target) return "";
  if (typeof req.headers.get === "function") {
    return String(req.headers.get(target) || "");
  }
  for (const [k, v] of Object.entries(req.headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? String(v[0] || "") : String(v || "");
    }
  }
  return "";
}

export function getQueryParams(req) {
  if (req?.query && typeof req.query === "object") {
    return req.query;
  }
  const rawUrl = String(req?.url || "");
  const qIdx = rawUrl.indexOf("?");
  if (qIdx === -1) return {};
  const out = {};
  const sp = new URLSearchParams(rawUrl.slice(qIdx + 1));
  for (const [k, v] of sp.entries()) {
    out[k] = v;
  }
  return out;
}

/**
 * Resolve CORS origin strictly from ALLOWED_ORIGIN (no wildcard *).
 * Same-origin Vercel /api/* calls do not receive an Access-Control-Allow-Origin header unless
 * the request Origin matches ALLOWED_ORIGIN or single ALLOWED_ORIGIN is configured.
 */
export function getCorsHeaders(
  req,
  { allowMethods = ["POST", "OPTIONS"], cacheControl = "no-store", extraAllowHeaders = [] } = {}
) {
  const rawAllowed = String(process.env.ALLOWED_ORIGIN || "").trim();
  const allowedList = rawAllowed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const reqOrigin = getHeader(req, "origin").trim();
  let allowOrigin = "";
  if (allowedList.length > 0 && reqOrigin && allowedList.includes(reqOrigin)) {
    allowOrigin = reqOrigin;
  } else if (allowedList.length === 1 && !reqOrigin) {
    allowOrigin = allowedList[0];
  }

  const methodsSet = new Set([...allowMethods, "OPTIONS"]);
  const allowHeaders = [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "X-Notebook-Token",
    "X-User-Gemini-Key",
    "X-User-Gemini-Model",
    "X-User-Groq-Key",
    ...extraAllowHeaders,
  ];
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    Vary: "Origin",
    "Access-Control-Allow-Methods": [...methodsSet].join(", "),
    "Access-Control-Allow-Headers": [...new Set(allowHeaders)].join(", "),
    "Cache-Control": cacheControl,
  };

  if (allowOrigin) {
    headers["Access-Control-Allow-Origin"] = allowOrigin;
  }

  return { headers, allowedList, reqOrigin };
}

export function applyHeaders(res, headers = {}) {
  if (!res || !headers) return;
  if (typeof res.setHeader === "function") {
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined && v !== null) res.setHeader(k, v);
    }
  } else if (res.headers && typeof res.headers === "object") {
    Object.assign(res.headers, headers);
  }
}

export function sendRaw(res, statusCode, bodyStr = "", headers = {}) {
  applyHeaders(res, headers);
  if (typeof res.status === "function" && typeof res.send === "function") {
    res.status(statusCode);
    return res.send(bodyStr);
  }
  res.statusCode = statusCode;
  if (typeof res.end === "function") {
    res.end(bodyStr);
    return res;
  }
  res.body = bodyStr;
  return res;
}

export function sendJson(res, statusCode, body, headers = {}) {
  const mergedHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": headers["Cache-Control"] || "no-store",
    ...headers,
  };
  return sendRaw(res, statusCode, JSON.stringify(body), mergedHeaders);
}

/**
 * Parse a JSON body safely from either Vercel pre-parsed req.body or raw Node request streams,
 * enforcing maxBodyBytes. Never logs request bodies.
 */
export async function readJsonBody(req, { maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = {}) {
  const method = String(req?.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return { ok: true, body: {} };
  }

  if (req?.body !== undefined && req?.body !== null) {
    if (typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
      const approxBytes = Buffer.byteLength(JSON.stringify(req.body), "utf8");
      if (approxBytes > maxBodyBytes) {
        return { ok: false, status: 413, error: "Request body too large." };
      }
      return { ok: true, body: req.body };
    }
    const rawStr = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : String(req.body);
    if (Buffer.byteLength(rawStr, "utf8") > maxBodyBytes) {
      return { ok: false, status: 413, error: "Request body too large." };
    }
    if (!rawStr.trim()) return { ok: true, body: {} };
    try {
      return { ok: true, body: JSON.parse(rawStr) };
    } catch {
      return { ok: false, status: 400, error: "Invalid JSON request body." };
    }
  }

  if (typeof req?.[Symbol.asyncIterator] === "function") {
    let totalBytes = 0;
    const chunks = [];
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        return { ok: false, status: 413, error: "Request body too large." };
      }
      chunks.push(buf);
    }
    const rawStr = Buffer.concat(chunks).toString("utf8");
    if (!rawStr.trim()) return { ok: true, body: {} };
    try {
      return { ok: true, body: JSON.parse(rawStr) };
    } catch {
      return { ok: false, status: 400, error: "Invalid JSON request body." };
    }
  }

  return { ok: true, body: {} };
}

export function checkMethodAndCors(
  req,
  res,
  { allowedMethod = "POST", allowedMethods = null, cacheControl = "no-store" } = {}
) {
  const validMethods =
    Array.isArray(allowedMethods) && allowedMethods.length > 0
      ? allowedMethods
      : allowedMethod
      ? [allowedMethod]
      : ["POST"];

  const { headers: corsHeaders, allowedList, reqOrigin } = getCorsHeaders(req, {
    allowMethods: validMethods,
    cacheControl,
  });

  const isProd = process.env.VERCEL_ENV === "production" || process.env.CONTEXT === "production";
  if (isProd && allowedList.length === 0) {
    sendJson(res, 500, { error: "Server CORS configuration missing." }, corsHeaders);
    return { ok: false, handled: true, corsHeaders };
  }

  if (allowedList.length > 0 && reqOrigin && !allowedList.includes(reqOrigin)) {
    sendJson(res, 403, { error: "Origin not allowed." }, corsHeaders);
    return { ok: false, handled: true, corsHeaders };
  }

  const method = String(req?.method || "GET").toUpperCase();
  if (method === "OPTIONS") {
    sendRaw(res, 204, "", corsHeaders);
    return { ok: false, handled: true, corsHeaders };
  }

  if (!validMethods.includes(method)) {
    sendJson(res, 405, { error: `Method ${method} not allowed.` }, corsHeaders);
    return { ok: false, handled: true, corsHeaders };
  }

  return { ok: true, method, corsHeaders, query: getQueryParams(req) };
}

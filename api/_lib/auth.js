import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { checkMethodAndCors, getCorsHeaders, getHeader, readJsonBody, sendJson } from "./http.js";

let cachedDb = null;
let cachedAuth = null;

function parseServiceAccountFromEnv(env = process.env) {
  const rawJson = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (rawJson) {
    try {
      return JSON.parse(rawJson);
    } catch {
      throw new Error("Server misconfiguration: FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.");
    }
  }

  const rawB64 = String(env.FIREBASE_SERVICE_ACCOUNT_B64 || "").trim();
  if (rawB64) {
    try {
      const jsonStr = Buffer.from(rawB64, "base64").toString("utf8");
      return JSON.parse(jsonStr);
    } catch {
      throw new Error("Server misconfiguration: FIREBASE_SERVICE_ACCOUNT_B64 is not valid base64 JSON.");
    }
  }

  throw new Error(
    "Server misconfiguration: neither FIREBASE_SERVICE_ACCOUNT_JSON nor FIREBASE_SERVICE_ACCOUNT_B64 is set."
  );
}

/**
 * Initialize firebase-admin once per serverless container from FIREBASE_SERVICE_ACCOUNT_JSON
 * (preferred) or legacy FIREBASE_SERVICE_ACCOUNT_B64.
 */
export function getFirebaseAdmin() {
  if (getApps().length === 0) {
    const serviceAccount = parseServiceAccountFromEnv(process.env);
    initializeApp({
      credential: cert(serviceAccount),
    });
  }
  if (!cachedAuth) cachedAuth = getAuth();
  if (!cachedDb) cachedDb = getFirestore();
  return { auth: cachedAuth, db: cachedDb };
}

const DEFAULT_ADMIN_EMAILS = [
  "adityagawande2709@gmail.com",
  "paperaitestgenerator@gmail.com",
];

export const RECENT_AUTH_WINDOW_SEC = 300;

export function getAllowedAdminEmails() {
  const raw = (process.env.ADMIN_EMAILS || "").trim();
  if (!raw) {
    const isProd =
      process.env.VERCEL_ENV === "production" ||
      process.env.CONTEXT === "production" ||
      process.env.NODE_ENV === "production";
    return isProd ? [] : DEFAULT_ADMIN_EMAILS;
  }
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isAdminIdentity(auth) {
  if (!auth || !auth.ok) return false;
  if (auth.token?.admin === true || auth.token?.role === "admin") return true;
  const email = String(auth.email || "").toLowerCase();
  return Boolean(auth.token?.email_verified && getAllowedAdminEmails().includes(email));
}

export function hasRecentAuthTime(token = {}, maxAgeSec = RECENT_AUTH_WINDOW_SEC, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  const authTimeSec = Number(token?.auth_time) || 0;
  if (!authTimeSec) return false;
  const ageSec = nowSec - authTimeSec;
  return ageSec <= maxAgeSec && ageSec >= -60;
}

export { getCorsHeaders, sendJson };

/**
 * Authenticate a Vercel Node Function request via Firebase ID token (Authorization: Bearer <token>).
 * Enforces ALLOWED_ORIGIN, allowed HTTP methods, body size cap, optional revocation & auth_time checks.
 */
export async function authenticateRequest(
  req,
  res,
  {
    allowedMethod = "POST",
    allowedMethods = null,
    maxBodyBytes = 262144,
    cacheControl = "no-store",
    checkRevoked = false,
    requireRecentAuth = false,
    recentAuthMaxAgeSec = RECENT_AUTH_WINDOW_SEC,
  } = {}
) {
  const precheck = checkMethodAndCors(req, res, { allowedMethod, allowedMethods, cacheControl });
  if (!precheck.ok) {
    return { ok: false, corsHeaders: precheck.corsHeaders };
  }

  const { method, corsHeaders, query } = precheck;

  const authHeader = getHeader(req, "authorization");
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) {
    sendJson(res, 401, { error: "Authentication required. Missing Bearer token." }, corsHeaders);
    return { ok: false, corsHeaders };
  }

  let admin;
  try {
    admin = getFirebaseAdmin();
  } catch (err) {
    sendJson(res, 500, { error: err?.message || "Server initialization error." }, corsHeaders);
    return { ok: false, corsHeaders };
  }

  let decoded;
  try {
    decoded = await admin.auth.verifyIdToken(match[1].trim(), Boolean(checkRevoked));
  } catch (err) {
    const isRevoked = err?.code === "auth/id-token-revoked";
    sendJson(
      res,
      401,
      {
        error: isRevoked ? "Session has been revoked. Please sign in again." : "Invalid or expired authentication token.",
        ...(isRevoked ? { code: "auth/id-token-revoked" } : {}),
      },
      corsHeaders
    );
    return { ok: false, corsHeaders };
  }

  if (requireRecentAuth && !hasRecentAuthTime(decoded, recentAuthMaxAgeSec)) {
    sendJson(
      res,
      401,
      {
        error: "Recent sign-in required for this sensitive action. Please sign in again.",
        code: "auth/requires-recent-login",
      },
      corsHeaders
    );
    return { ok: false, corsHeaders };
  }

  const parsed = await readJsonBody(req, { maxBodyBytes });
  if (!parsed.ok) {
    sendJson(res, parsed.status || 400, { error: parsed.error || "Invalid JSON request body." }, corsHeaders);
    return { ok: false, corsHeaders };
  }

  return {
    ok: true,
    uid: decoded.uid,
    email: decoded.email || "",
    name: decoded.name || "",
    picture: decoded.picture || "",
    token: decoded,
    db: admin.db,
    authAdmin: admin.auth,
    method,
    query,
    body: parsed.body || {},
    corsHeaders,
  };
}

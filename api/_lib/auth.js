import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { checkMethodAndCors, getCorsHeaders, getHeader, readJsonBody, sendJson } from "./http.js";

let cachedDb = null;
let cachedAuth = null;

/**
 * Initialize firebase-admin once per serverless container from FIREBASE_SERVICE_ACCOUNT_B64.
 */
export function getFirebaseAdmin() {
  if (getApps().length === 0) {
    const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_B64;
    if (!b64) {
      throw new Error("Server misconfiguration: FIREBASE_SERVICE_ACCOUNT_B64 is not set.");
    }
    let serviceAccount;
    try {
      const jsonStr = Buffer.from(b64, "base64").toString("utf8");
      serviceAccount = JSON.parse(jsonStr);
    } catch {
      throw new Error("Server misconfiguration: FIREBASE_SERVICE_ACCOUNT_B64 is not valid base64 JSON.");
    }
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

export function getAllowedAdminEmails() {
  const raw = (process.env.ADMIN_EMAILS || "").trim();
  if (!raw) return DEFAULT_ADMIN_EMAILS;
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isAdminIdentity(auth) {
  if (!auth || !auth.ok) return false;
  if (auth.token?.admin === true) return true;
  const email = String(auth.email || "").toLowerCase();
  return Boolean(auth.token?.email_verified && getAllowedAdminEmails().includes(email));
}

export { getCorsHeaders, sendJson };

/**
 * Authenticate a Vercel Node Function request via Firebase ID token (Authorization: Bearer <token>).
 * Enforces ALLOWED_ORIGIN, allowed HTTP methods, body size cap, and fails closed on auth/config errors.
 */
export async function authenticateRequest(
  req,
  res,
  { allowedMethod = "POST", allowedMethods = null, maxBodyBytes = 262144, cacheControl = "no-store" } = {}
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
    decoded = await admin.auth.verifyIdToken(match[1].trim());
  } catch {
    sendJson(res, 401, { error: "Invalid or expired authentication token." }, corsHeaders);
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

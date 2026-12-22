/**
 * Firebase Admin singleton & request authentication helpers for the Paper AI Pi engine.
 * Reads FIREBASE_SERVICE_ACCOUNT_JSON first, falling back to legacy FIREBASE_SERVICE_ACCOUNT_B64.
 * Supports dependency injection (authAdmin, db, allowedEmails, env) for unit tests.
 */

import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

const DEFAULT_DEV_ADMIN_EMAILS = [
  "adityagawande2709@gmail.com",
  "paperaitestgenerator@gmail.com",
];

let cachedAuth = null;
let cachedDb = null;

function readHeader(req, name) {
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
      const decoded = Buffer.from(rawB64, "base64").toString("utf8");
      return JSON.parse(decoded);
    } catch {
      throw new Error("Server misconfiguration: FIREBASE_SERVICE_ACCOUNT_B64 is not valid base64 JSON.");
    }
  }

  throw new Error(
    "Server misconfiguration: neither FIREBASE_SERVICE_ACCOUNT_JSON nor FIREBASE_SERVICE_ACCOUNT_B64 is set."
  );
}

export function resetFirebaseAdminCache() {
  cachedAuth = null;
  cachedDb = null;
}

export function getFirebaseAdmin(deps = {}) {
  if (deps.authAdmin && deps.db) {
    return { auth: deps.authAdmin, db: deps.db };
  }
  const env = deps.env || process.env;
  if (getApps().length === 0) {
    const serviceAccount = parseServiceAccountFromEnv(env);
    initializeApp({
      credential: cert(serviceAccount),
    });
  }
  if (!cachedAuth) cachedAuth = getAuth();
  if (!cachedDb) cachedDb = getFirestore();
  return {
    auth: deps.authAdmin || cachedAuth,
    db: deps.db || cachedDb,
  };
}

export function getAllowedAdminEmails(env = process.env) {
  const raw = String(env.ADMIN_EMAILS || "").trim();
  if (!raw) {
    const isProd =
      env.VERCEL_ENV === "production" ||
      env.CONTEXT === "production" ||
      env.NODE_ENV === "production";
    return isProd ? [] : [...DEFAULT_DEV_ADMIN_EMAILS];
  }
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function extractBearerToken(req) {
  const authHeader = readHeader(req, "authorization");
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match && match[1] ? match[1].trim() : "";
}

export function isAdminToken(decoded, allowedEmails = getAllowedAdminEmails()) {
  if (!decoded || typeof decoded !== "object") return false;
  if (decoded.role === "admin" || decoded.admin === true) return true;
  const email = String(decoded.email || "").trim().toLowerCase();
  if (!email) return false;
  const normalizedAllowed = Array.isArray(allowedEmails)
    ? allowedEmails.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)
    : [];
  return decoded.email_verified === true && normalizedAllowed.includes(email);
}

export async function verifyUser(req, deps = {}) {
  const idToken = extractBearerToken(req);
  if (!idToken) {
    return { ok: false, status: 401, error: "Authentication required. Missing Bearer token." };
  }

  let admin;
  try {
    admin = getFirebaseAdmin(deps);
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: err?.message || "Server authentication initialization failed.",
    };
  }

  let decoded;
  try {
    decoded = await admin.auth.verifyIdToken(idToken, Boolean(deps.checkRevoked));
  } catch (err) {
    const isRevoked = err?.code === "auth/id-token-revoked";
    return {
      ok: false,
      status: 401,
      error: isRevoked
        ? "Session has been revoked. Please sign in again."
        : "Invalid or expired authentication token.",
      ...(isRevoked ? { code: "auth/id-token-revoked" } : {}),
    };
  }

  if (!decoded?.uid) {
    return { ok: false, status: 401, error: "Invalid authentication token payload." };
  }

  return {
    ok: true,
    uid: decoded.uid,
    email: String(decoded.email || ""),
    name: String(decoded.name || ""),
    decoded,
    token: decoded,
    db: admin.db,
    authAdmin: admin.auth,
  };
}

export async function verifyAdmin(req, deps = {}) {
  const auth = await verifyUser(req, deps);
  if (!auth.ok) return auth;

  const allowedEmails = Array.isArray(deps.allowedEmails)
    ? deps.allowedEmails.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
    : getAllowedAdminEmails(deps.env || process.env);

  if (!isAdminToken(auth.token, allowedEmails)) {
    return {
      ok: false,
      status: 403,
      error: "Forbidden: admin privileges required.",
    };
  }

  return auth;
}

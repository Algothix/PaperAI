import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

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

/**
 * Resolve CORS origin strictly from ALLOWED_ORIGIN (no wildcard).
 * Supports a single origin or comma-separated exact origins.
 */
export function getCorsHeaders(event, { allowMethods = ["POST", "OPTIONS"], cacheControl = "no-store" } = {}) {
  const rawAllowed = (process.env.ALLOWED_ORIGIN || "").trim();
  const allowedList = rawAllowed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const reqOrigin =
    event?.headers?.origin ||
    event?.headers?.Origin ||
    "";

  let allowOrigin = "";
  if (allowedList.length === 1) {
    allowOrigin = allowedList[0];
  } else if (allowedList.length > 1) {
    allowOrigin = allowedList.includes(reqOrigin) ? reqOrigin : allowedList[0];
  }

  const methodsSet = new Set([...allowMethods, "OPTIONS"]);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Vary": "Origin",
    "Access-Control-Allow-Methods": [...methodsSet].join(", "),
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Notebook-Token",
    "Cache-Control": cacheControl,
  };

  if (allowOrigin) {
    headers["Access-Control-Allow-Origin"] = allowOrigin;
  }

  return { headers, allowedList, reqOrigin };
}

export function jsonResponse(statusCode, body, corsHeaders = {}) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders,
    },
    body: JSON.stringify(body),
  };
}

const MAX_REQUEST_BODY_BYTES = 262144; // 256 KB

/**
 * Authenticate a Netlify Function request via Firebase ID token (Authorization: Bearer <token>).
 * Enforces ALLOWED_ORIGIN, body size cap, and fails closed on auth/config errors.
 */
export async function authenticateRequest(
  event,
  { allowedMethod = "POST", allowedMethods = null, maxBodyBytes = MAX_REQUEST_BODY_BYTES } = {}
) {
  const validMethods = Array.isArray(allowedMethods) && allowedMethods.length > 0
    ? allowedMethods
    : allowedMethod
    ? [allowedMethod]
    : ["POST"];
  const { headers: corsHeaders, allowedList, reqOrigin } = getCorsHeaders(event, { allowMethods: validMethods });

  if (event.httpMethod === "OPTIONS") {
    return {
      ok: false,
      response: { statusCode: 204, headers: corsHeaders, body: "" },
    };
  }

  // In production Netlify deploys, require ALLOWED_ORIGIN to be explicitly configured
  if (process.env.CONTEXT === "production" && allowedList.length === 0) {
    return {
      ok: false,
      response: jsonResponse(500, { error: "Server CORS configuration missing." }, corsHeaders),
    };
  }

  if (allowedList.length > 0 && reqOrigin && !allowedList.includes(reqOrigin)) {
    return {
      ok: false,
      response: jsonResponse(403, { error: "Origin not allowed." }, corsHeaders),
    };
  }

  if (!validMethods.includes(event.httpMethod)) {
    return {
      ok: false,
      response: jsonResponse(405, { error: `Method ${event.httpMethod} not allowed.` }, corsHeaders),
    };
  }

  if (Buffer.byteLength(event.body || "", "utf8") > maxBodyBytes) {
    return {
      ok: false,
      response: jsonResponse(413, { error: "Request body too large." }, corsHeaders),
    };
  }

  const authHeader = event.headers?.authorization || event.headers?.Authorization || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) {
    return {
      ok: false,
      response: jsonResponse(401, { error: "Authentication required. Missing Bearer token." }, corsHeaders),
    };
  }

  let admin;
  try {
    admin = getFirebaseAdmin();
  } catch (err) {
    return {
      ok: false,
      response: jsonResponse(500, { error: err.message || "Server initialization error." }, corsHeaders),
    };
  }

  try {
    const decoded = await admin.auth.verifyIdToken(match[1].trim());
    return {
      ok: true,
      uid: decoded.uid,
      email: decoded.email || "",
      name: decoded.name || "",
      picture: decoded.picture || "",
      token: decoded,
      db: admin.db,
      corsHeaders,
    };
  } catch {
    return {
      ok: false,
      response: jsonResponse(401, { error: "Invalid or expired authentication token." }, corsHeaders),
    };
  }
}

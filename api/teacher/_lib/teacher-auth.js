import crypto from "node:crypto";
import { authenticateRequest, isAdminIdentity, sendJson } from "../../_lib/auth.js";
import { getHeader } from "../../_lib/http.js";
import { TEACHER_COLLECTIONS, TEACHER_STATUSES, TEACHER_TOKEN_BYTES } from "./teacher-config.js";

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

export function getTeacherHmacVersion() {
  return String(process.env.TEACHER_HMAC_KEY_VERSION || "v1").trim() || "v1";
}

export function getTeacherHmacKey() {
  const raw = String(process.env.TEACHER_HMAC_SECRET || "").trim();
  if (raw.length >= 16) return raw;
  const sa = String(process.env.FIREBASE_SERVICE_ACCOUNT_B64 || "").trim();
  if (sa) {
    return crypto.createHash("sha256").update(`teacher-hmac-derived:${sa}`, "utf8").digest("hex");
  }
  const isProd = process.env.VERCEL_ENV === "production" || process.env.CONTEXT === "production";
  if (isProd) {
    throw new Error("Server misconfiguration: TEACHER_HMAC_SECRET is required in production.");
  }
  return "paper-ai-local-test-hmac-secret-do-not-use-in-prod";
}

/**
 * Keyed HMAC-SHA-256 hex digest (64 hex chars) for low-entropy secrets (PINs, invites, email locks).
 */
export function hmacSha256Hex(purpose, value, secretOverride = "") {
  const key = String(secretOverride || getTeacherHmacKey());
  return crypto
    .createHmac("sha256", key)
    .update(`${String(purpose || "default")}:${String(value ?? "")}`, "utf8")
    .digest("hex");
}

export function timingSafeHashEqual(hexA, hexB) {
  const a = String(hexA || "");
  const b = String(hexB || "");
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}

export function generateOpaqueToken(bytes = TEACHER_TOKEN_BYTES) {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function getClientIpAddress(req) {
  // Ignore spoofable client X-Forwarded-For; trust only platform-set ingress headers or socket peer
  const vercelIp = getHeader(req, "x-vercel-forwarded-for");
  if (vercelIp) {
    return vercelIp.split(",")[0].trim().slice(0, 64);
  }
  const cfIp = getHeader(req, "cf-connecting-ip");
  if (cfIp) {
    return cfIp.trim().slice(0, 64);
  }
  const xReal = getHeader(req, "x-real-ip");
  if (xReal) {
    return xReal.trim().slice(0, 64);
  }
  return String(req?.socket?.remoteAddress || "").trim().slice(0, 64);
}

export function hashClientIp(req) {
  const ip = getClientIpAddress(req) || "unknown";
  const salt = String(process.env.TEACHER_IP_HASH_SALT || "").trim() || getTeacherHmacKey();
  return hmacSha256Hex("ip", ip, salt);
}

export function parseCookies(req) {
  const raw = getHeader(req, "cookie");
  const out = {};
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function buildHttpOnlyCookieHeader(name, value, { maxAgeSec = 31536000, path = "/api/teacher", secure = true } = {}) {
  const parts = [
    `${name}=${encodeURIComponent(String(value ?? ""))}`,
    `Path=${path}`,
    `Max-Age=${Math.max(0, Math.round(Number(maxAgeSec) || 0))}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * CSRF protection for cookie-authenticated state-changing endpoints (#20, B03):
 * Requires non-simple custom header (`X-Requested-With: PaperAI`) and validates Origin/Referer when present.
 */
export function verifyCookieCsrf(req) {
  const xrw = getHeader(req, "x-requested-with").trim();
  if (xrw !== "PaperAI") {
    return { ok: false, status: 403, error: "CSRF check failed: missing custom request header." };
  }
  const rawAllowed = String(process.env.ALLOWED_ORIGIN || "").trim();
  const allowedList = rawAllowed.split(",").map((s) => s.trim()).filter(Boolean);
  const origin = getHeader(req, "origin").trim();
  if (origin && allowedList.length > 0 && !allowedList.includes(origin)) {
    return { ok: false, status: 403, error: "CSRF origin mismatch." };
  }
  if (!origin) {
    const referer = getHeader(req, "referer").trim();
    if (referer && allowedList.length > 0) {
      try {
        const refOrigin = new URL(referer).origin;
        if (!allowedList.includes(refOrigin)) {
          return { ok: false, status: 403, error: "CSRF referer mismatch." };
        }
      } catch {
        return { ok: false, status: 403, error: "Invalid referer header." };
      }
    }
  }
  return { ok: true };
}

/**
 * Auto-verify any clean signed-in Paper AI user as an approved educator so they can
 * create, publish, and manage strict tests immediately without admin approval.
 * Suspended or rejected teacher records are NEVER overwritten or re-approved.
 */
export async function ensureAutoVerifiedTeacher(db, auth, nowMs = Date.now()) {
  const uid = auth?.uid;
  if (!db || !uid) return null;

  const ref = db.collection(TEACHER_COLLECTIONS.TEACHERS).doc(uid);
  const snap = await ref.get();
  const prev = snap?.exists ? snap.data() || {} : null;
  if (prev && prev.status === TEACHER_STATUSES.APPROVED) {
    return prev;
  }
  if (prev && (prev.status === TEACHER_STATUSES.SUSPENDED || prev.status === TEACHER_STATUSES.REJECTED)) {
    return prev;
  }

  const email = String(auth.email || prev?.email || "").toLowerCase().slice(0, 254);
  const fallbackName = String(auth.token?.name || email.split("@")[0] || prev?.name || "Educator")
    .trim()
    .slice(0, 80);

  const nextDoc = {
    ...(prev || {}),
    uid,
    email,
    name: prev?.name || fallbackName || "Educator",
    institute: prev?.institute || "",
    exams: Array.isArray(prev?.exams) && prev.exams.length > 0 ? prev.exams : ["jee", "neet", "mhtcet"],
    subjects: Array.isArray(prev?.subjects) ? prev.subjects : [],
    note: prev?.note || "",
    status: TEACHER_STATUSES.APPROVED,
    autoVerified: true,
    appliedAt: prev?.appliedAt || nowMs,
    approvedAt: prev?.approvedAt || nowMs,
    updatedAt: nowMs,
  };

  await ref.set(nextDoc, { merge: true });
  return nextDoc;
}

/**
 * Revoke Firebase Auth refresh tokens and persist suspended status atomically when suspending a teacher.
 */
export async function suspendTeacherAccount(db, authAdmin, uid, { reason = "", nowMs = Date.now() } = {}) {
  if (!db || !uid) return null;
  await db.collection(TEACHER_COLLECTIONS.TEACHERS).doc(uid).set(
    {
      status: TEACHER_STATUSES.SUSPENDED,
      suspendedAt: nowMs,
      suspensionReason: String(reason || "").slice(0, 240),
      updatedAt: nowMs,
    },
    { merge: true }
  );
  if (authAdmin && typeof authAdmin.revokeRefreshTokens === "function") {
    await authAdmin.revokeRefreshTokens(uid).catch((err) => {
      if (err?.code !== "auth/user-not-found") throw err;
    });
  }
  return true;
}

/**
 * Authenticate a signed-in Paper AI user and auto-verify them unless suspended/rejected.
 */
export async function authenticateTeacher(req, res, opts = {}) {
  const auth = await authenticateRequest(req, res, { checkRevoked: true, ...opts });
  if (!auth.ok) return auth;

  const { db, corsHeaders } = auth;
  let teacherDoc;
  try {
    teacherDoc = await ensureAutoVerifiedTeacher(db, auth, Date.now());
  } catch {
    sendJson(res, 503, { error: "Could not verify educator account." }, corsHeaders);
    return { ok: false, corsHeaders };
  }

  if (!teacherDoc || teacherDoc.status !== TEACHER_STATUSES.APPROVED) {
    sendJson(
      res,
      403,
      {
        code: teacherDoc?.status === TEACHER_STATUSES.SUSPENDED ? "TEACHER_SUSPENDED" : "TEACHER_FORBIDDEN",
        error: "Your teacher access has been suspended or revoked.",
      },
      corsHeaders
    );
    return { ok: false, corsHeaders };
  }

  return {
    ...auth,
    teacherDoc,
  };
}

export { authenticateRequest, isAdminIdentity, sendJson };

import crypto from "node:crypto";
import { authenticateRequest, isAdminIdentity, sendJson } from "../../_lib/auth.js";
import { getHeader } from "../../_lib/http.js";
import { TEACHER_COLLECTIONS, TEACHER_STATUSES, TEACHER_TOKEN_BYTES } from "./teacher-config.js";

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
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
  const xff = getHeader(req, "x-forwarded-for");
  if (xff) {
    return xff.split(",")[0].trim().slice(0, 64);
  }
  const xReal = getHeader(req, "x-real-ip");
  if (xReal) return xReal.trim().slice(0, 64);
  return String(req?.socket?.remoteAddress || "").trim().slice(0, 64);
}

export function hashClientIp(req) {
  const ip = getClientIpAddress(req) || "unknown";
  const salt = String(process.env.TEACHER_IP_HASH_SALT || process.env.ALLOWED_ORIGIN || "paper-ai-teacher").slice(0, 64);
  return sha256Hex(`${salt}|${ip}`);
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
 * Authenticate a signed-in Paper AI user and require teachers/{uid}.status === "approved".
 */
export async function authenticateTeacher(req, res, opts = {}) {
  const auth = await authenticateRequest(req, res, opts);
  if (!auth.ok) return auth;

  const { db, uid, corsHeaders } = auth;
  let snap;
  try {
    snap = await db.collection(TEACHER_COLLECTIONS.TEACHERS).doc(uid).get();
  } catch {
    sendJson(res, 503, { error: "Could not verify teacher authorization." }, corsHeaders);
    return { ok: false, corsHeaders };
  }

  if (!snap.exists) {
    sendJson(
      res,
      403,
      {
        code: "TEACHER_NOT_APPLIED",
        error: "Teacher dashboard access requires an approved teacher application.",
      },
      corsHeaders
    );
    return { ok: false, corsHeaders };
  }

  const teacherDoc = snap.data() || {};
  if (teacherDoc.status === TEACHER_STATUSES.SUSPENDED) {
    sendJson(
      res,
      403,
      {
        code: "TEACHER_SUSPENDED",
        error: "Your teacher account has been suspended by Paper AI administration.",
      },
      corsHeaders
    );
    return { ok: false, corsHeaders };
  }

  if (teacherDoc.status !== TEACHER_STATUSES.APPROVED) {
    sendJson(
      res,
      403,
      {
        code: "TEACHER_NOT_APPROVED",
        status: teacherDoc.status || TEACHER_STATUSES.PENDING,
        error: "Your teacher application is not approved yet.",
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

/**
 * Authenticate Paper AI owner/admin using unchanged isAdminIdentity from api/_lib/auth.js.
 */
export async function authenticateOwner(req, res, opts = {}) {
  const auth = await authenticateRequest(req, res, opts);
  if (!auth.ok) return auth;
  if (!isAdminIdentity(auth)) {
    sendJson(
      res,
      403,
      { code: "OWNER_ONLY", error: "Owner administrator privileges required." },
      auth.corsHeaders
    );
    return { ok: false, corsHeaders: auth.corsHeaders };
  }
  return auth;
}

export { authenticateRequest, isAdminIdentity, sendJson };

import { authenticateRequest, ensureAutoVerifiedTeacher, sendJson } from "../_lib/teacher-auth.js";
import { TEACHER_COLLECTIONS, TEACHER_RATE_LIMITS, TEACHER_STATUSES } from "../_lib/teacher-config.js";
import { enforceTeacherRateLimit } from "../_lib/teacher-rate-limit.js";
import { validateTeacherApplicationPayload } from "../_lib/teacher-validators.js";

function sanitizeTeacherProfileView(docData = null) {
  if (!docData) {
    return { status: TEACHER_STATUSES.APPROVED, autoVerified: true };
  }
  const st = docData.status || TEACHER_STATUSES.APPROVED;
  return {
    status: st,
    autoVerified: st === TEACHER_STATUSES.APPROVED,
    name: docData.name || "",
    institute: docData.institute || "",
    exams: Array.isArray(docData.exams) ? docData.exams : [],
    subjects: Array.isArray(docData.subjects) ? docData.subjects : [],
    note: docData.note || "",
    appliedAt: docData.appliedAt || null,
    approvedAt: docData.approvedAt || null,
    suspendedAt: docData.suspendedAt || null,
    updatedAt: docData.updatedAt || null,
  };
}

export async function runTeacherApply({
  db,
  uid,
  email = "",
  token = {},
  method = "GET",
  body = {},
  nowMs = Date.now(),
  rateLimitFn = enforceTeacherRateLimit,
} = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const ref = db.collection(TEACHER_COLLECTIONS.TEACHERS).doc(uid);

  if (method === "GET") {
    const teacherDoc = await ensureAutoVerifiedTeacher(db, { uid, email, token }, nowMs);
    if (
      teacherDoc &&
      (teacherDoc.status === TEACHER_STATUSES.SUSPENDED || teacherDoc.status === TEACHER_STATUSES.REJECTED)
    ) {
      return {
        status: 403,
        body: {
          code: teacherDoc.status === TEACHER_STATUSES.SUSPENDED ? "TEACHER_SUSPENDED" : "TEACHER_FORBIDDEN",
          error: "Your teacher access has been suspended or revoked.",
        },
      };
    }
    return {
      status: 200,
      body: {
        ok: true,
        application: sanitizeTeacherProfileView(teacherDoc),
      },
    };
  }

  const rl = await rateLimitFn(db, {
    scope: "t_apply",
    keyMaterial: uid,
    limit: TEACHER_RATE_LIMITS.APPLY_PER_HOUR,
    windowMs: 60 * 60 * 1000,
    nowMs,
  });
  if (!rl.allowed) {
    return {
      status: 429,
      body: {
        error: "Too many profile updates. Please wait a little before saving again.",
        retryAfterSec: rl.retryAfterSec,
      },
    };
  }

  const validated = validateTeacherApplicationPayload(body);
  if (!validated.ok) {
    return { status: 400, body: { error: validated.error } };
  }

  const outcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const prev = snap.exists ? snap.data() || {} : null;

    if (prev && (prev.status === TEACHER_STATUSES.SUSPENDED || prev.status === TEACHER_STATUSES.REJECTED)) {
      return {
        status: 403,
        body: {
          code: prev.status === TEACHER_STATUSES.SUSPENDED ? "TEACHER_SUSPENDED" : "TEACHER_FORBIDDEN",
          error: "Suspended or rejected teacher accounts cannot self-reapprove.",
        },
      };
    }

    const nextDoc = {
      uid,
      email: String(email || prev?.email || "").toLowerCase().slice(0, 254),
      status: TEACHER_STATUSES.APPROVED,
      autoVerified: true,
      name: validated.data.name,
      institute: validated.data.institute,
      exams: validated.data.exams,
      subjects: validated.data.subjects,
      note: validated.data.note,
      appliedAt: prev?.appliedAt || nowMs,
      approvedAt: prev?.approvedAt || nowMs,
      updatedAt: nowMs,
    };

    tx.set(ref, nextDoc, { merge: false });
    return {
      status: 200,
      body: {
        ok: true,
        application: sanitizeTeacherProfileView(nextDoc),
      },
    };
  });

  return outcome;
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, {
    allowedMethods: ["GET", "POST"],
    maxBodyBytes: 16384,
  });
  if (!auth.ok) return;

  const { db, uid, email, token, method, body, corsHeaders } = auth;
  const out = await runTeacherApply({ db, uid, email, token, method, body: body || {} });
  return sendJson(res, out.status, out.body, corsHeaders);
}

import { authenticateRequest, sendJson } from "../_lib/teacher-auth.js";
import { TEACHER_COLLECTIONS, TEACHER_RATE_LIMITS, TEACHER_STATUSES } from "../_lib/teacher-config.js";
import { enforceTeacherRateLimit } from "../_lib/teacher-rate-limit.js";
import { validateTeacherApplicationPayload } from "../_lib/teacher-validators.js";

function sanitizeTeacherProfileView(docData = null) {
  if (!docData) {
    return { status: TEACHER_STATUSES.NONE };
  }
  return {
    status: docData.status || TEACHER_STATUSES.PENDING,
    name: docData.name || "",
    institute: docData.institute || "",
    exams: Array.isArray(docData.exams) ? docData.exams : [],
    subjects: Array.isArray(docData.subjects) ? docData.subjects : [],
    note: docData.note || "",
    appliedAt: docData.appliedAt || null,
    approvedAt: docData.approvedAt || null,
    reviewedAt: docData.reviewedAt || null,
    reviewNote: docData.reviewNote || "",
  };
}

export async function runTeacherApply({
  db,
  uid,
  email = "",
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
    const snap = await ref.get();
    return {
      status: 200,
      body: {
        ok: true,
        application: sanitizeTeacherProfileView(snap.exists ? snap.data() || {} : null),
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
        error: "Too many application updates. Please wait a little before submitting again.",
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

    if (prev?.status === TEACHER_STATUSES.APPROVED) {
      return {
        status: 409,
        body: {
          code: "ALREADY_APPROVED",
          error: "Your teacher application is already approved.",
          application: sanitizeTeacherProfileView(prev),
        },
      };
    }

    if (prev?.status === TEACHER_STATUSES.SUSPENDED) {
      return {
        status: 403,
        body: {
          code: "TEACHER_SUSPENDED",
          error: "Your teacher access is currently suspended. Contact Paper AI support.",
          application: sanitizeTeacherProfileView(prev),
        },
      };
    }

    const nextDoc = {
      uid,
      email: String(email || "").toLowerCase().slice(0, 254),
      status: TEACHER_STATUSES.PENDING,
      name: validated.data.name,
      institute: validated.data.institute,
      exams: validated.data.exams,
      subjects: validated.data.subjects,
      note: validated.data.note,
      appliedAt: prev?.appliedAt && prev?.status === TEACHER_STATUSES.PENDING ? prev.appliedAt : nowMs,
      updatedAt: nowMs,
      approvedAt: null,
      reviewedAt: null,
      reviewedBy: null,
      reviewNote: "",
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

  const { db, uid, email, method, body, corsHeaders } = auth;
  const out = await runTeacherApply({ db, uid, email, method, body: body || {} });
  return sendJson(res, out.status, out.body, corsHeaders);
}

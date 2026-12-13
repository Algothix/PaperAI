import crypto from "node:crypto";
import { authenticateOwner, isAdminIdentity, sendJson } from "../_lib/teacher-auth.js";
import { TEACHER_COLLECTIONS, TEACHER_STATUSES } from "../_lib/teacher-config.js";
import { cleanPlainText, hasRejectedMarkupOrUrl } from "../_lib/teacher-validators.js";
import { sanitizeDraftQuestion } from "../_lib/teacher-questions.js";
import { hashQuestion } from "../../_lib/bank.js";
import {
  BANK_SUBMISSION_STATUSES,
  runBlindSolveBatch,
  promoteSubmissionToBank,
} from "../_lib/teacher-bank.js";

const VALID_TEACHER_ACTIONS = new Set(["approve", "reject", "suspend", "reinstate"]);
const VALID_BANK_ACTIONS = new Set(["bank_approve", "bank_reject", "bank_verify", "bank_remove"]);
const SAFE_UID_RE = /^[a-zA-Z0-9_.:-]{4,128}$/;
const SAFE_SUB_ID_RE = /^bsub_[a-f0-9]{12,32}$/;

function sanitizeAdminApplicationRow(id, d = {}) {
  return {
    uid: id,
    email: d.email || "",
    status: d.status || TEACHER_STATUSES.PENDING,
    name: d.name || "",
    institute: d.institute || "",
    exams: Array.isArray(d.exams) ? d.exams : [],
    subjects: Array.isArray(d.subjects) ? d.subjects : [],
    note: d.note || "",
    appliedAt: d.appliedAt || null,
    updatedAt: d.updatedAt || null,
    approvedAt: d.approvedAt || null,
    reviewedAt: d.reviewedAt || null,
    reviewedBy: d.reviewedBy || null,
    reviewNote: d.reviewNote || "",
  };
}

function sanitizeAdminBankRow(id, d = {}) {
  return {
    id,
    subId: id,
    ownerUid: d.ownerUid || "",
    testId: d.testId || "",
    testTitle: d.testTitle || "Untitled Test",
    questionHash: d.questionHash || "",
    status: d.status || BANK_SUBMISSION_STATUSES.PENDING_VERIFICATION,
    verificationStatus: d.verificationStatus || "pending",
    verificationReason: d.verificationReason || "",
    removalRequested: Boolean(d.removalRequested),
    removalReason: d.removalReason || "",
    bankQuestionId: d.bankQuestionId || null,
    reviewNote: d.reviewNote || "",
    reviewedBy: d.reviewedBy || null,
    reviewedAt: d.reviewedAt || null,
    snapshot: d.snapshot || {},
    createdAt: d.createdAt || null,
    updatedAt: d.updatedAt || null,
  };
}

export async function runTeacherAdmin({
  db,
  auth = null,
  method = "GET",
  query = {},
  body = {},
  nowMs = Date.now(),
  verifyFn = null,
} = {}) {
  if (!db) {
    return { status: 500, body: { error: "Service unavailable." } };
  }
  if (!isAdminIdentity(auth)) {
    return { status: 403, body: { code: "OWNER_ONLY", error: "Owner administrator privileges required." } };
  }

  if (method === "GET") {
    const view = String(query?.view || "applications").trim().toLowerCase();
    const statusFilter = String(query?.status || "all").trim().toLowerCase();

    if (view === "applications" || view === "all") {
      const snap = await db.collection(TEACHER_COLLECTIONS.TEACHERS).limit(200).get();
      const rows = (snap?.docs || []).map((d) => sanitizeAdminApplicationRow(d.id, d.data() || {}));
      rows.sort((a, b) => (Number(b.updatedAt || b.appliedAt) || 0) - (Number(a.updatedAt || a.appliedAt) || 0));

      const counts = {
        total: rows.length,
        pending: rows.filter((r) => r.status === TEACHER_STATUSES.PENDING).length,
        approved: rows.filter((r) => r.status === TEACHER_STATUSES.APPROVED).length,
        rejected: rows.filter((r) => r.status === TEACHER_STATUSES.REJECTED).length,
        suspended: rows.filter((r) => r.status === TEACHER_STATUSES.SUSPENDED).length,
      };

      const filtered =
        statusFilter === "all" ? rows : rows.filter((r) => r.status === statusFilter);

      return {
        status: 200,
        body: {
          ok: true,
          view: "applications",
          counts,
          applications: filtered,
        },
      };
    }

    if (view === "audits") {
      const snap = await db.collection(TEACHER_COLLECTIONS.RESET_AUDIT).limit(150).get().catch(() => null);
      const audits = (snap?.docs || []).map((d) => ({ id: d.id, ...d.data() }));
      audits.sort((a, b) => (Number(b.at || b.createdAt) || 0) - (Number(a.at || a.createdAt) || 0));
      return {
        status: 200,
        body: { ok: true, view: "audits", audits },
      };
    }

    if (view === "bank") {
      const snap = await db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).limit(200).get().catch(() => null);
      const rows = (snap?.docs || []).map((d) => sanitizeAdminBankRow(d.id, d.data() || {}));
      rows.sort((a, b) => (Number(b.updatedAt || b.createdAt) || 0) - (Number(a.updatedAt || a.createdAt) || 0));

      const counts = {
        total: rows.length,
        pendingReview: rows.filter((r) => r.status === BANK_SUBMISSION_STATUSES.PENDING_REVIEW).length,
        pendingVerification: rows.filter((r) => r.status === BANK_SUBMISSION_STATUSES.PENDING_VERIFICATION).length,
        rejectedVerification: rows.filter((r) => r.status === BANK_SUBMISSION_STATUSES.REJECTED_VERIFICATION).length,
        removalRequested: rows.filter((r) => r.removalRequested && r.status === BANK_SUBMISSION_STATUSES.APPROVED).length,
        approved: rows.filter((r) => r.status === BANK_SUBMISSION_STATUSES.APPROVED).length,
        rejected: rows.filter((r) => r.status === BANK_SUBMISSION_STATUSES.REJECTED).length,
      };

      let filtered = rows;
      if (statusFilter === "removal_requested") {
        filtered = rows.filter((r) => r.removalRequested && r.status === BANK_SUBMISSION_STATUSES.APPROVED);
      } else if (statusFilter !== "all") {
        filtered = rows.filter((r) => r.status === statusFilter);
      }

      return {
        status: 200,
        body: { ok: true, view: "bank", counts, submissions: filtered },
      };
    }

    return { status: 400, body: { error: "Unsupported admin view." } };
  }

  // POST: moderate teacher application status OR bank question submission
  const action = String(body?.action || "").trim().toLowerCase();
  const reviewer = String(auth?.email || "owner").slice(0, 120);
  const rawNote = String(body?.note ?? "").replace(/<[^>]*>/g, "");
  const reviewNote = cleanPlainText(rawNote, { maxLen: 300 });
  if (hasRejectedMarkupOrUrl(reviewNote)) {
    return { status: 400, body: { error: "Review note cannot contain links or HTML tags." } };
  }

  if (VALID_BANK_ACTIONS.has(action)) {
    const subId = String(body?.subId || "").trim();
    if (!SAFE_SUB_ID_RE.test(subId)) {
      return { status: 400, body: { error: "Valid submission ID (subId) is required." } };
    }

    const subRef = db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).doc(subId);
    const snap = await subRef.get();
    if (!snap.exists) {
      return { status: 404, body: { error: "Bank submission not found." } };
    }
    const subDoc = snap.data() || {};

    if (action === "bank_verify") {
      if (subDoc.status === BANK_SUBMISSION_STATUSES.WITHDRAWN) {
        return { status: 409, body: { error: "This submission was withdrawn by its author." } };
      }
      const baseSnap = subDoc.snapshot || {};
      const edits = body?.edits && typeof body.edits === "object" ? body.edits : null;
      const cleanQ = edits
        ? sanitizeDraftQuestion({ ...baseSnap, ...edits, origin: "edited" }, 0, null)
        : sanitizeDraftQuestion(baseSnap, 0, null);
      const nextSnap = { ...baseSnap, ...cleanQ };
      const vOut = await runBlindSolveBatch([nextSnap], { exam: baseSnap.exam || "jee" }, { verifyFn });
      const vr = vOut.results[0] || { passed: false, status: "pending", reason: "Verification unavailable." };

      const nextStatus = vr.passed
        ? BANK_SUBMISSION_STATUSES.PENDING_REVIEW
        : vr.status === "failed"
        ? BANK_SUBMISSION_STATUSES.REJECTED_VERIFICATION
        : BANK_SUBMISSION_STATUSES.PENDING_VERIFICATION;

      const patch = {
        snapshot: nextSnap,
        questionHash: hashQuestion(nextSnap.question),
        status: nextStatus,
        verificationStatus: vr.status,
        verificationReason: vr.reason || "",
        updatedAt: nowMs,
      };
      await subRef.set(patch, { merge: true });
      return { status: 200, body: { ok: true, submission: sanitizeAdminBankRow(subId, { ...subDoc, ...patch }) } };
    }

    if (action === "bank_approve") {
      if (subDoc.status === BANK_SUBMISSION_STATUSES.WITHDRAWN) {
        return { status: 409, body: { error: "Submission was withdrawn by the teacher and cannot be approved." } };
      }
      if (subDoc.verificationStatus !== "verified") {
        return {
          status: 400,
          body: {
            code: "VERIFICATION_REQUIRED",
            error: "Item must pass blind-solve verification before entering the Paper AI Question Bank.",
          },
        };
      }

      const promo = await promoteSubmissionToBank({
        db,
        subId,
        submissionDoc: subDoc,
        edits: body?.edits && typeof body.edits === "object" ? body.edits : null,
        reviewerEmail: reviewer,
        reviewNote,
        nowMs,
      });
      if (!promo.ok) {
        return { status: promo.status || 400, body: { error: promo.error } };
      }

      const auditId = `bapp_${nowMs}_${crypto.randomBytes(4).toString("hex")}`;
      await db.collection(TEACHER_COLLECTIONS.RESET_AUDIT).doc(auditId).set({
        kind: "bank_moderation",
        action: "approve",
        subId,
        testId: subDoc.testId || "",
        bankQuestionId: promo.bankQuestionId,
        duplicate: Boolean(promo.duplicate),
        actorEmail: reviewer,
        note: reviewNote,
        at: nowMs,
      });

      const updatedSnap = await subRef.get();
      return {
        status: 200,
        body: {
          ok: true,
          bankQuestionId: promo.bankQuestionId,
          duplicate: Boolean(promo.duplicate),
          submission: sanitizeAdminBankRow(subId, updatedSnap.data() || {}),
        },
      };
    }

    if (action === "bank_reject") {
      if (subDoc.status === BANK_SUBMISSION_STATUSES.APPROVED) {
        return { status: 409, body: { error: "Already approved into bank; use Remove from Bank instead." } };
      }
      const patch = {
        status: BANK_SUBMISSION_STATUSES.REJECTED,
        reviewNote: reviewNote || "Did not meet bank quality criteria.",
        reviewedBy: reviewer,
        reviewedAt: nowMs,
        updatedAt: nowMs,
      };
      const auditId = `brej_${nowMs}_${crypto.randomBytes(4).toString("hex")}`;
      await Promise.all([
        subRef.set(patch, { merge: true }),
        db.collection(TEACHER_COLLECTIONS.RESET_AUDIT).doc(auditId).set({
          kind: "bank_moderation",
          action: "reject",
          subId,
          testId: subDoc.testId || "",
          actorEmail: reviewer,
          note: patch.reviewNote,
          at: nowMs,
        }),
      ]);
      return { status: 200, body: { ok: true, submission: sanitizeAdminBankRow(subId, { ...subDoc, ...patch }) } };
    }

    if (action === "bank_remove") {
      if (subDoc.status !== BANK_SUBMISSION_STATUSES.APPROVED) {
        return { status: 400, body: { error: "Only approved bank questions can be removed." } };
      }
      const qBankId = subDoc.bankQuestionId || subDoc.questionHash;
      if (qBankId) {
        const qbRef = db.collection("questionBank").doc(qBankId);
        const qbSnap = await qbRef.get();
        if (qbSnap.exists && qbSnap.data()?.source === "teacher") {
          await qbRef.delete();
        }
      }

      const patch = {
        status: BANK_SUBMISSION_STATUSES.REMOVED,
        removalRequested: false,
        reviewNote: reviewNote || "Removed from Question Bank by administrator.",
        reviewedBy: reviewer,
        reviewedAt: nowMs,
        updatedAt: nowMs,
      };
      const auditId = `brem_${nowMs}_${crypto.randomBytes(4).toString("hex")}`;
      await Promise.all([
        subRef.set(patch, { merge: true }),
        db.collection(TEACHER_COLLECTIONS.RESET_AUDIT).doc(auditId).set({
          kind: "bank_moderation",
          action: "remove",
          subId,
          bankQuestionId: qBankId || "",
          actorEmail: reviewer,
          note: patch.reviewNote,
          at: nowMs,
        }),
      ]);
      return { status: 200, body: { ok: true, submission: sanitizeAdminBankRow(subId, { ...subDoc, ...patch }) } };
    }
  }

  // Teacher application / suspension actions
  const targetUid = String(body?.targetUid || "").trim();
  if (!VALID_TEACHER_ACTIONS.has(action)) {
    return { status: 400, body: { error: "Invalid action." } };
  }
  if (!SAFE_UID_RE.test(targetUid) || targetUid.includes("/")) {
    return { status: 400, body: { error: "Valid targetUid is required." } };
  }

  const nextStatus =
    action === "approve" || action === "reinstate"
      ? TEACHER_STATUSES.APPROVED
      : action === "reject"
      ? TEACHER_STATUSES.REJECTED
      : TEACHER_STATUSES.SUSPENDED;

  const teacherRef = db.collection(TEACHER_COLLECTIONS.TEACHERS).doc(targetUid);
  const snap = await teacherRef.get();
  if (!snap.exists) {
    return { status: 404, body: { error: "Teacher application not found." } };
  }

  const prev = snap.data() || {};
  const patch = {
    status: nextStatus,
    reviewedBy: reviewer,
    reviewedAt: nowMs,
    updatedAt: nowMs,
    reviewNote,
  };
  if (nextStatus === TEACHER_STATUSES.APPROVED) {
    patch.approvedAt = prev.approvedAt || nowMs;
  }

  const auditId = `tstat_${nowMs}_${crypto.randomBytes(4).toString("hex")}`;
  const auditRef = db.collection(TEACHER_COLLECTIONS.RESET_AUDIT).doc(auditId);

  await Promise.all([
    teacherRef.set(patch, { merge: true }),
    auditRef.set({
      kind: "teacher_status",
      targetUid,
      action,
      prevStatus: prev.status || TEACHER_STATUSES.PENDING,
      nextStatus,
      actorEmail: reviewer,
      note: reviewNote,
      at: nowMs,
    }),
  ]);

  return {
    status: 200,
    body: {
      ok: true,
      application: sanitizeAdminApplicationRow(targetUid, { ...prev, ...patch }),
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateOwner(req, res, {
    allowedMethods: ["GET", "POST"],
    maxBodyBytes: 32768,
  });
  if (!auth.ok) return;

  const { db, method, query, body, corsHeaders } = auth;
  const out = await runTeacherAdmin({
    db,
    auth,
    method,
    query: query || {},
    body: body || {},
  });
  return sendJson(res, out.status, out.body, corsHeaders);
}

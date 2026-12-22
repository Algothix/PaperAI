import { isValidFirestoreDocId, readJsonBody, sendJson } from "../../../api/_lib/http.js";
import { verifyAdmin } from "../auth.js";
import { ReviewTaskResolveSchema } from "../schemas.js";
import {
  KB_COLLECTIONS,
  listReviewTasks,
  getQuestionById,
  updateQuestion,
  promoteQuestionToBank,
} from "../kb.js";

export async function handleAdminReviewTasksList(req, res, ctx) {
  const auth = await verifyAdmin(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 403, { error: auth.error || "Forbidden." }, ctx.corsHeaders);
  }

  const rawStatus = String(ctx.query?.status || "open").trim().toLowerCase();
  const statusFilter = rawStatus === "all" ? "" : rawStatus;
  const typeFilter = String(ctx.query?.type || "all").trim().toLowerCase();
  const limitRaw = Number(ctx.query?.limit);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.round(limitRaw))) : 50;

  let tasks = await listReviewTasks(auth.db, { status: statusFilter, limit });
  if (typeFilter && typeFilter !== "all") {
    tasks = tasks.filter((t) => String(t.type || "").toLowerCase() === typeFilter);
  }

  let pendingCount = tasks.filter((t) => t.status === "open" || t.status === "pending").length;
  if (statusFilter && statusFilter !== "open") {
    try {
      const openTasks = await listReviewTasks(auth.db, { status: "open", limit: 200 });
      pendingCount = openTasks.length;
    } catch {
      // keep fallback count
    }
  }

  return sendJson(
    res,
    200,
    {
      ok: true,
      tasks,
      total: tasks.length,
      pendingCount,
    },
    ctx.corsHeaders
  );
}

export async function handleAdminReviewTaskResolve(req, res, ctx) {
  const auth = await verifyAdmin(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 403, { error: auth.error || "Forbidden." }, ctx.corsHeaders);
  }

  const id = String(ctx.params?.id || "").trim();
  if (!isValidFirestoreDocId(id)) {
    return sendJson(res, 400, { error: "Invalid review task ID." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const check = ReviewTaskResolveSchema.safeParse({
    decision: body.decision || body.action,
    notes: body.notes ?? body.adminNotes ?? "",
    edits: body.edits,
  });
  if (!check.success) {
    return sendJson(
      res,
      400,
      {
        error: "Invalid review task resolution.",
        issues: (check.error?.issues || []).map((i) => ({ path: i.path?.join?.(".") || "", message: i.message })),
      },
      ctx.corsHeaders
    );
  }

  const { decision, notes, edits } = check.data;
  const taskRef = auth.db.collection(KB_COLLECTIONS.REVIEW_TASKS).doc(id);
  const snap = await taskRef.get();
  if (!snap?.exists) {
    return sendJson(res, 404, { error: "Review task not found." }, ctx.corsHeaders);
  }

  const task = { id: snap.id, ...(snap.data() || {}) };
  const nowIso = new Date().toISOString();
  let promotedInfo = null;

  const isApproveVariantOnly = decision === "approve" || decision === "approve_variant";
  const isApprovePromote = decision === "approve_promote" || decision === "approve_and_promote";
  const isEditAndApprove = decision === "edit_and_approve";

  // Apply decision to linked question/variant if applicable (dismiss leaves question untouched)
  if (task.questionId && decision !== "dismiss") {
    const preferVariant =
      task.collection === KB_COLLECTIONS.QUESTION_VARIANTS ||
      task.type === "ai_uncertain" ||
      decision === "approve_variant" ||
      isApprovePromote;
    const col = preferVariant ? KB_COLLECTIONS.QUESTION_VARIANTS : KB_COLLECTIONS.QUESTIONS;
    const altCol = col === KB_COLLECTIONS.QUESTIONS ? KB_COLLECTIONS.QUESTION_VARIANTS : KB_COLLECTIONS.QUESTIONS;

    let qCol = col;
    let existing = await getQuestionById(auth.db, task.questionId, qCol);
    if (!existing) {
      qCol = altCol;
      existing = await getQuestionById(auth.db, task.questionId, qCol);
    }

    if (existing) {
      if (isApproveVariantOnly || isEditAndApprove || isApprovePromote) {
        const hasEdits = edits && typeof edits === "object" && Object.keys(edits).length > 0;
        const patch = {
          ...((isEditAndApprove || isApprovePromote) && hasEdits ? edits : {}),
          publicationStatus: "approved",
          rights: {
            ...(existing.rights || {}),
            redistributionAllowed: existing.rights?.redistributionAllowed !== false,
          },
          verification: {
            ...(existing.verification || {}),
            status: "PASSED",
            humanVerified: true,
            verifiedAt: nowIso,
            notes: notes || "Approved by admin",
          },
        };
        await updateQuestion(auth.db, task.questionId, patch, { actorUid: auth.uid, collection: qCol });

        if (isApprovePromote) {
          promotedInfo = await promoteQuestionToBank(auth.db, task.questionId, {
            actorUid: auth.uid,
            bankType: body.bankType || "official_bank",
          });
        }
      } else if (decision === "reject") {
        await updateQuestion(
          auth.db,
          task.questionId,
          {
            publicationStatus: "rejected",
            adminNotes: notes || existing.adminNotes || "",
          },
          { actorUid: auth.uid, collection: qCol }
        );
      }
    }
  }

  const statusMap = {
    approve: "resolved",
    approve_variant: "resolved",
    approve_promote: "resolved",
    approve_and_promote: "resolved",
    edit_and_approve: "resolved",
    reject: "rejected",
    dismiss: "dismissed",
  };
  const updatedTask = {
    ...task,
    status: statusMap[decision] || "resolved",
    decision,
    action: decision,
    ...(promotedInfo?.masterId ? { promotedToMasterId: promotedInfo.masterId } : {}),
    resolutionNotes: notes || "",
    resolvedBy: auth.uid,
    resolvedByEmail: auth.email || "",
    resolvedAt: nowIso,
    updatedAt: nowIso,
  };
  await taskRef.set(updatedTask, { merge: true });

  return sendJson(
    res,
    200,
    {
      ok: true,
      task: updatedTask,
      ...(promotedInfo
        ? {
            masterId: promotedInfo.masterId || promotedInfo.id,
            alreadyPromoted: Boolean(promotedInfo.alreadyPromoted),
            promotedQuestion: promotedInfo.question || null,
          }
        : {}),
    },
    ctx.corsHeaders
  );
}

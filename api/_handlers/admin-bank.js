/**
 * Authenticated Admin Question Bank CRUD & JSON Import API.
 * Routed via api/[route].js under slug "admin-bank" (0 new standalone Vercel functions).
 * Strictly gated by authenticateRequest(..., { checkRevoked: true }) + isAdminIdentity(auth).
 * Destructive deletes require recent sign-in (hasRecentAuthTime <= 30m).
 */
import { authenticateRequest, hasRecentAuthTime, isAdminIdentity, sendJson } from "../_lib/auth.js";
import { recordAdminAudit } from "../_lib/telemetry.js";
import {
  listBankQuestionsAdmin,
  getBankQuestionAdmin,
  createBankQuestionAdmin,
  updateBankQuestionAdmin,
  deleteBankQuestionsAdmin,
  bulkVerifyBankQuestionsAdmin,
  importBankQuestionsAdmin,
} from "../_lib/admin-bank-ops.js";

const RECENT_AUTH_ACTIONS = new Set(["delete", "bulk-delete"]);

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST", checkRevoked: true });
  if (!auth.ok) return;

  const { db, email, body, token, corsHeaders } = auth;
  if (!isAdminIdentity(auth)) {
    return sendJson(res, 403, { error: "Admin access required." }, corsHeaders);
  }

  const action = String(body?.action || "list").trim().toLowerCase();
  if (RECENT_AUTH_ACTIONS.has(action) && !hasRecentAuthTime(token, 1800)) {
    return sendJson(
      res,
      401,
      {
        error: "Recent sign-in required for deleting questions. Click LOCK PORTAL and sign in again.",
        code: "auth/requires-recent-login",
      },
      corsHeaders
    );
  }

  try {
    if (action === "list") {
      const out = await listBankQuestionsAdmin(db, body || {});
      return sendJson(res, 200, out, corsHeaders);
    }

    if (action === "get") {
      const out = await getBankQuestionAdmin(db, body?.id);
      return sendJson(res, out.statusCode, out.body, corsHeaders);
    }

    if (action === "create") {
      const out = await createBankQuestionAdmin(db, body?.question || body || {}, {
        adminEmail: email || "",
      });
      if (out.statusCode === 200) {
        recordAdminAudit(db, {
          adminEmail: email || "",
          action: "bank_create",
          category: "question_bank",
          targetId: out.body.id,
          summary: `${out.body.overwritten ? "Overwrote" : "Added"} ${out.body.item?.exam}/${out.body.item?.subject}/${out.body.item?.topic}`,
        }).catch(() => {});
      }
      return sendJson(res, out.statusCode, out.body, corsHeaders);
    }

    if (action === "update") {
      const out = await updateBankQuestionAdmin(db, body?.id, body?.question || body?.patch || {}, {
        adminEmail: email || "",
      });
      if (out.statusCode === 200) {
        recordAdminAudit(db, {
          adminEmail: email || "",
          action: "bank_update",
          category: "question_bank",
          targetId: out.body.id,
          summary: body?.patch?.verifiedOnly
            ? `Set verified=${Boolean(body.patch.verified)}`
            : `Updated ${out.body.item?.exam}/${out.body.item?.subject}/${out.body.item?.topic}`,
        }).catch(() => {});
      }
      return sendJson(res, out.statusCode, out.body, corsHeaders);
    }

    if (action === "delete" || action === "bulk-delete") {
      const ids = action === "delete" ? [body?.id] : body?.ids;
      const out = await deleteBankQuestionsAdmin(db, ids);
      if (out.statusCode === 200) {
        recordAdminAudit(db, {
          adminEmail: email || "",
          action: action === "delete" ? "bank_delete" : "bank_bulk_delete",
          category: "question_bank",
          targetId: out.body.deletedIds?.[0] || "",
          summary: `Deleted ${out.body.deletedCount} question(s) from questionBank`,
        }).catch(() => {});
      }
      return sendJson(res, out.statusCode, out.body, corsHeaders);
    }

    if (action === "bulk-verify") {
      const out = await bulkVerifyBankQuestionsAdmin(db, body?.ids, body?.verified !== false, {
        adminEmail: email || "",
      });
      if (out.statusCode === 200) {
        recordAdminAudit(db, {
          adminEmail: email || "",
          action: "bank_bulk_verify",
          category: "question_bank",
          targetId: "",
          summary: `Set verified=${out.body.verified} on ${out.body.updatedCount} question(s)`,
        }).catch(() => {});
      }
      return sendJson(res, out.statusCode, out.body, corsHeaders);
    }

    if (action === "import") {
      const out = await importBankQuestionsAdmin(db, body?.questions, {
        defaults: body?.defaults || {},
        overwriteDuplicates: Boolean(body?.overwriteDuplicates),
        adminEmail: email || "",
      });
      if (out.statusCode === 200) {
        recordAdminAudit(db, {
          adminEmail: email || "",
          action: "bank_import_json",
          category: "question_bank",
          targetId: "",
          summary: `Imported JSON: +${out.body.inserted} inserted, ${out.body.updated} updated, ${out.body.skippedExisting} skipped, ${out.body.invalidCount} invalid`,
        }).catch(() => {});
      }
      return sendJson(res, out.statusCode, out.body, corsHeaders);
    }

    return sendJson(res, 400, { error: `Unknown admin-bank action: ${action}` }, corsHeaders);
  } catch (err) {
    console.error("admin-bank error:", err?.message || "unknown");
    return sendJson(res, 500, { error: "Question bank operation failed." }, corsHeaders);
  }
}

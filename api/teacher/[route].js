import { sendJson } from "../_lib/http.js";
import teacherApply from "./_handlers/teacher-apply.js";
import teacherTestsList from "./_handlers/teacher-tests-list.js";
import teacherTestUpdate from "./_handlers/teacher-test-update.js";
import teacherTestDelete from "./_handlers/teacher-test-delete.js";
import teacherDraftSave from "./_handlers/teacher-draft-save.js";
import teacherDraftLoad from "./_handlers/teacher-draft-load.js";
import teacherGenerate from "./_handlers/teacher-generate.js";
import teacherTestPublish from "./_handlers/teacher-test-publish.js";
import teacherInvites from "./_handlers/teacher-invites.js";
import testJoin from "./_handlers/test-join.js";
import teacherExamStart from "./_handlers/teacher-exam-start.js";
import teacherExamSync from "./_handlers/teacher-exam-sync.js";
import teacherExamSubmit from "./_handlers/teacher-exam-submit.js";
import resultView from "./_handlers/result-view.js";
import teacherResults from "./_handlers/teacher-results.js";
import teacherResetAttempt from "./_handlers/teacher-reset-attempt.js";
import teacherBankSubmit from "./_handlers/teacher-bank-submit.js";
import teacherPurgeExpired from "./_handlers/teacher-purge-expired.js";
import teacherExportData from "./_handlers/teacher-export-data.js";
import teacherDeleteAccountData from "./_handlers/teacher-delete-account-data.js";

export const config = {
  maxDuration: 60,
};

export const TEACHER_ROUTES = {
  "teacher-apply": teacherApply,
  "teacher-tests-list": teacherTestsList,
  "teacher-test-update": teacherTestUpdate,
  "teacher-test-delete": teacherTestDelete,
  "teacher-draft-save": teacherDraftSave,
  "teacher-draft-load": teacherDraftLoad,
  "teacher-generate": teacherGenerate,
  "teacher-test-publish": teacherTestPublish,
  "teacher-invites": teacherInvites,
  "test-join": testJoin,
  "teacher-exam-start": teacherExamStart,
  "teacher-exam-sync": teacherExamSync,
  "teacher-exam-submit": teacherExamSubmit,
  "result-view": resultView,
  "teacher-results": teacherResults,
  "teacher-reset-attempt": teacherResetAttempt,
  "teacher-bank-submit": teacherBankSubmit,
  "teacher-purge-expired": teacherPurgeExpired,
  "teacher-export-data": teacherExportData,
  "teacher-delete-account-data": teacherDeleteAccountData,
};

export function resolveTeacherRouteSlug(req) {
  const qRoute = req?.query?.route;
  if (typeof qRoute === "string" && qRoute.trim()) {
    return qRoute.trim().replace(/\.js$/, "");
  }
  if (Array.isArray(qRoute) && qRoute[0]) {
    return String(qRoute[0]).trim().replace(/\.js$/, "");
  }
  const rawUrl = String(req?.url || "");
  const pathname = rawUrl.split("?")[0];
  const m = pathname.match(/\/api\/teacher\/([^/]+?)(?:\.js)?\/?$/);
  return m ? m[1] : "";
}

export default async function handler(req, res) {
  const slug = resolveTeacherRouteSlug(req);
  const fn = Object.hasOwn(TEACHER_ROUTES, slug) ? TEACHER_ROUTES[slug] : null;
  if (!fn) {
    return sendJson(
      res,
      404,
      { error: "Teacher API endpoint not found." },
      { "Cache-Control": "no-store" }
    );
  }
  return fn(req, res);
}

import { sendJson } from "./_lib/http.js";
import adminFeedback from "./_handlers/admin-feedback.js";
import adminAnalytics from "./_handlers/admin-analytics.js";
import adminBank from "./_handlers/admin-bank.js";
import adminMetrics from "./_handlers/admin-metrics.js";
import adminTestimonials from "./_handlers/admin-testimonials.js";
import examStart from "./_handlers/exam-start.js";
import examSync from "./_handlers/exam-sync.js";
import notebookProxy from "./_handlers/notebook-proxy.js";
import savePreferences from "./_handlers/save-preferences.js";
import sessionStart from "./_handlers/session-start.js";
import sharedPapers from "./_handlers/shared-papers.js";
import submitAttempt from "./_handlers/submit-attempt.js";
import submitFeedback from "./_handlers/submit-feedback.js";
import submitRevision from "./_handlers/submit-revision.js";
import syncGamification from "./_handlers/sync-gamification.js";
import topQuestionSubmit from "./_handlers/top-question-submit.js";
import topQuestions from "./_handlers/top-questions.js";

const ROUTES = {
  "admin-analytics": adminAnalytics,
  "admin-bank": adminBank,
  "admin-feedback": adminFeedback,
  "admin-metrics": adminMetrics,
  "admin-testimonials": adminTestimonials,
  "exam-start": examStart,
  "exam-sync": examSync,
  "notebook-proxy": notebookProxy,
  "save-preferences": savePreferences,
  "session-start": sessionStart,
  "shared-papers": sharedPapers,
  "submit-attempt": submitAttempt,
  "submit-feedback": submitFeedback,
  "submit-revision": submitRevision,
  "sync-gamification": syncGamification,
  "top-question-submit": topQuestionSubmit,
  "top-questions": topQuestions,
};

export function resolveApiRouteSlug(req) {
  const qRoute = req?.query?.route;
  if (typeof qRoute === "string" && qRoute.trim()) {
    return qRoute.trim().replace(/\.js$/, "");
  }
  if (Array.isArray(qRoute) && qRoute[0]) {
    return String(qRoute[0]).trim().replace(/\.js$/, "");
  }
  const rawUrl = String(req?.url || "");
  const pathname = rawUrl.split("?")[0];
  const m = pathname.match(/\/api\/([^/]+?)(?:\.js)?\/?$/);
  return m ? m[1] : "";
}

export default async function handler(req, res) {
  const slug = resolveApiRouteSlug(req);
  const fn = Object.hasOwn(ROUTES, slug) ? ROUTES[slug] : null;
  if (!fn) {
    return sendJson(res, 404, { error: "API endpoint not found." }, { "Cache-Control": "no-store" });
  }
  return fn(req, res);
}

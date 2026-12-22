import { checkMethodAndCors, getCorsHeaders, isValidFirestoreDocId, sendJson } from "../../_lib/http.js";
import {
  handleAdminQuestionsCollection,
  handleAdminQuestionItem,
  handleAdminQuestionsPromote,
  handleAdminQuestionsBulk,
  handleAdminQuestionsVerify,
  handleAdminQuestionsImport,
  handleAdminQuestionsExport,
} from "../../../lib/pi/routes/admin-questions.js";
import {
  handleAdminReviewTasksList,
  handleAdminReviewTaskResolve,
} from "../../../lib/pi/routes/admin-review.js";
import { handleAdminTaxonomy } from "../../../lib/pi/routes/admin-taxonomy.js";

const BLOCKED_SEGMENTS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);
const VALID_TAXONOMY_KINDS = new Set([
  "exams",
  "subjects",
  "chapters",
  "concepts",
  "syllabus_versions",
  "sources",
]);

const STATIC_ADMIN_ROUTES = Object.freeze([
  // Static questions routes MUST precede questions/:id
  { path: "questions/promote", methods: ["POST"], handler: handleAdminQuestionsPromote, routeName: "admin/questions/promote" },
  { path: "questions/bulk", methods: ["POST"], handler: handleAdminQuestionsBulk, routeName: "admin/questions/bulk" },
  { path: "questions/verify", methods: ["POST"], handler: handleAdminQuestionsVerify, routeName: "admin/questions/verify" },
  { path: "questions/import", methods: ["POST"], handler: handleAdminQuestionsImport, routeName: "admin/questions/import" },
  { path: "questions/export", methods: ["GET", "POST"], handler: handleAdminQuestionsExport, routeName: "admin/questions/export" },
  { path: "questions", methods: ["GET", "POST"], handler: handleAdminQuestionsCollection, routeName: "admin/questions" },
  { path: "review-tasks", methods: ["GET"], handler: handleAdminReviewTasksList, routeName: "admin/review-tasks" },
  { path: "taxonomy", methods: ["GET", "POST", "PATCH", "DELETE"], handler: handleAdminTaxonomy, routeName: "admin/taxonomy" },
  {
    path: "sources",
    methods: ["GET", "POST", "PATCH", "DELETE"],
    handler: (req, res, ctx) =>
      handleAdminTaxonomy(req, res, {
        ...ctx,
        params: { ...ctx.params, kind: "sources" },
      }),
    routeName: "admin/sources",
  },
]);

const STATIC_ADMIN_ROUTE_MAP = new Map(STATIC_ADMIN_ROUTES.map((r) => [r.path, r]));

export function extractAdminPiPath(req) {
  let raw = "";
  const qp = req?.query?.__piPath ?? req?.query?.__pi_path;
  if (typeof qp === "string" && qp.trim()) {
    raw = qp.trim();
  } else if (Array.isArray(qp) && qp.length > 0) {
    raw = qp.map((s) => String(s || "").trim()).filter(Boolean).join("/");
  } else {
    const rawUrl = String(req?.url || "");
    const pathname = rawUrl.split("?")[0];
    const match = pathname.match(/\/api\/v1\/admin\/?(.*)$/);
    raw = match ? match[1] : "";
  }

  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }

  let normalized = decoded.replace(/^\/+|\/+$/g, "");
  if (normalized.startsWith("admin/")) {
    normalized = normalized.slice("admin/".length);
  } else if (normalized === "admin") {
    normalized = "";
  }
  if (!normalized) return "";
  if (normalized.includes("\\") || normalized.includes("\0")) return null;

  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || BLOCKED_SEGMENTS.has(seg)) {
      return null;
    }
  }
  return segments.join("/");
}

export function resolveAdminPiRoute(req) {
  const pathStr = extractAdminPiPath(req);
  if (pathStr === null || pathStr === "") {
    return null;
  }

  const exact = STATIC_ADMIN_ROUTE_MAP.get(pathStr);
  if (exact) {
    return {
      route: exact.routeName || exact.path,
      path: pathStr,
      methods: exact.methods,
      params: {},
      handler: exact.handler,
    };
  }

  const segments = pathStr.split("/");

  // GET/PATCH/DELETE /api/v1/admin/questions/:id
  if (segments.length === 2 && segments[0] === "questions") {
    const id = segments[1];
    if (!isValidFirestoreDocId(id)) return null;
    return {
      route: "admin/questions/:id",
      path: pathStr,
      methods: ["GET", "PATCH", "DELETE"],
      params: { id },
      handler: handleAdminQuestionItem,
    };
  }

  // PATCH/POST /api/v1/admin/review-tasks/:id
  if (segments.length === 2 && segments[0] === "review-tasks") {
    const id = segments[1];
    if (!isValidFirestoreDocId(id)) return null;
    return {
      route: "admin/review-tasks/:id",
      path: pathStr,
      methods: ["PATCH", "POST"],
      params: { id },
      handler: handleAdminReviewTaskResolve,
    };
  }

  // GET/POST /api/v1/admin/taxonomy/:kind
  if (segments.length === 2 && segments[0] === "taxonomy") {
    const kind = segments[1].toLowerCase();
    if (!VALID_TAXONOMY_KINDS.has(kind)) return null;
    return {
      route: "admin/taxonomy/:kind",
      path: pathStr,
      methods: ["GET", "POST", "PATCH", "DELETE"],
      params: { kind },
      handler: handleAdminTaxonomy,
    };
  }

  // GET/POST/PATCH/DELETE /api/v1/admin/taxonomy/:kind/:id
  if (segments.length === 3 && segments[0] === "taxonomy") {
    const kind = segments[1].toLowerCase();
    const id = segments[2];
    if (!VALID_TAXONOMY_KINDS.has(kind) || !isValidFirestoreDocId(id)) return null;
    return {
      route: "admin/taxonomy/:kind/:id",
      path: pathStr,
      methods: ["GET", "POST", "PATCH", "DELETE"],
      params: { kind, id },
      handler: handleAdminTaxonomy,
    };
  }

  // GET/PATCH/DELETE /api/v1/admin/sources/:id
  if (segments.length === 2 && segments[0] === "sources") {
    const id = segments[1];
    if (!isValidFirestoreDocId(id)) return null;
    return {
      route: "admin/sources/:id",
      path: pathStr,
      methods: ["GET", "PATCH", "DELETE"],
      params: { kind: "sources", id },
      handler: handleAdminTaxonomy,
    };
  }

  return null;
}

export default async function handler(req, res) {
  const matched = resolveAdminPiRoute(req);
  if (!matched) {
    const { headers } = getCorsHeaders(req, {
      allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      cacheControl: "no-store",
    });
    return sendJson(res, 404, { error: "Admin API v1 endpoint not found." }, headers);
  }

  const precheck = checkMethodAndCors(req, res, {
    allowedMethods: matched.methods,
    cacheControl: "no-store",
  });
  if (!precheck.ok) {
    return;
  }

  const ctx = {
    method: precheck.method,
    query: precheck.query,
    params: matched.params,
    corsHeaders: precheck.corsHeaders,
    route: matched.route,
    path: matched.path,
  };

  try {
    return await matched.handler(req, res, ctx);
  } catch (err) {
    if (res?.headersSent) {
      if (typeof res.end === "function") res.end();
      return;
    }
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    const message = status < 500 ? err.message : "Internal server error.";
    return sendJson(res, status, { error: message }, precheck.corsHeaders);
  }
}

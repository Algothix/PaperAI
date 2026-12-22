import { checkMethodAndCors, getCorsHeaders, isValidFirestoreDocId, sendJson } from "../_lib/http.js";
import { handleInterpretRequest } from "../../lib/pi/routes/requests.js";
import {
  handleRetrieveQuestions,
  handleGenerateQuestions,
  handleVerifyQuestions,
  handleReportQuestion,
} from "../../lib/pi/routes/questions.js";
import { handleGenerateTest } from "../../lib/pi/routes/tests.js";
import {
  handleCreateSession,
  handleGetSession,
  handleSessionViolation,
  handleSubmitSession,
} from "../../lib/pi/routes/sessions.js";
import {
  handleStudentProfile,
  handleStudentAttempts,
  handleStudentMastery,
} from "../../lib/pi/routes/students.js";
import {
  handleNextQuestion,
  handleRecommendations,
} from "../../lib/pi/routes/learning.js";

const BLOCKED_SEGMENTS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);

const STATIC_ROUTES = Object.freeze([
  { path: "requests/interpret", methods: ["POST"], handler: handleInterpretRequest },
  { path: "questions/retrieve", methods: ["POST"], handler: handleRetrieveQuestions },
  { path: "questions/generate", methods: ["POST"], handler: handleGenerateQuestions },
  { path: "questions/verify", methods: ["POST"], handler: handleVerifyQuestions },
  { path: "questions/report", methods: ["POST"], handler: handleReportQuestion },
  { path: "tests/generate", methods: ["POST"], handler: handleGenerateTest },
  { path: "sessions", methods: ["POST"], handler: handleCreateSession },
  { path: "sessions/start", methods: ["POST"], handler: handleCreateSession },
  { path: "students/profile", methods: ["GET", "PATCH"], handler: handleStudentProfile },
  { path: "students/attempts", methods: ["GET"], handler: handleStudentAttempts },
  { path: "students/mastery", methods: ["GET"], handler: handleStudentMastery },
  { path: "learning/next-question", methods: ["GET", "POST"], handler: handleNextQuestion },
  { path: "learning/recommendations", methods: ["GET"], handler: handleRecommendations },
]);

const STATIC_ROUTE_MAP = new Map(STATIC_ROUTES.map((r) => [r.path, r]));

export function extractPiPath(req) {
  let raw = "";
  const qp = req?.query?.__piPath ?? req?.query?.__pi_path;
  if (typeof qp === "string" && qp.trim()) {
    raw = qp.trim();
  } else if (Array.isArray(qp) && qp.length > 0) {
    raw = qp.map((s) => String(s || "").trim()).filter(Boolean).join("/");
  } else {
    const rawUrl = String(req?.url || "");
    const pathname = rawUrl.split("?")[0];
    const match = pathname.match(/\/api\/v1\/?(.*)$/);
    raw = match ? match[1] : "";
  }

  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }

  const normalized = decoded.replace(/^\/+|\/+$/g, "");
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

export function resolvePiRoute(req) {
  const pathStr = extractPiPath(req);
  if (pathStr === null || pathStr === "") {
    return null;
  }

  // 1. Exact static route match ALWAYS takes precedence over parameterized :id routes
  const exact = STATIC_ROUTE_MAP.get(pathStr);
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

  // 2. GET /api/v1/sessions/:id
  if (segments.length === 2 && segments[0] === "sessions") {
    const sessionId = segments[1];
    if (!isValidFirestoreDocId(sessionId)) return null;
    return {
      route: "sessions/:id",
      path: pathStr,
      methods: ["GET"],
      params: { id: sessionId },
      handler: handleGetSession,
    };
  }

  // 3. POST /api/v1/sessions/:id/violation
  if (segments.length === 3 && segments[0] === "sessions" && segments[2] === "violation") {
    const sessionId = segments[1];
    if (!isValidFirestoreDocId(sessionId)) return null;
    return {
      route: "sessions/:id/violation",
      path: pathStr,
      methods: ["POST"],
      params: { id: sessionId },
      handler: handleSessionViolation,
    };
  }

  // 4. POST /api/v1/sessions/:id/submit
  if (segments.length === 3 && segments[0] === "sessions" && segments[2] === "submit") {
    const sessionId = segments[1];
    if (!isValidFirestoreDocId(sessionId)) return null;
    return {
      route: "sessions/:id/submit",
      path: pathStr,
      methods: ["POST"],
      params: { id: sessionId },
      handler: handleSubmitSession,
    };
  }

  return null;
}

export default async function handler(req, res) {
  const matched = resolvePiRoute(req);
  if (!matched) {
    const { headers } = getCorsHeaders(req, {
      allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      cacheControl: "no-store",
    });
    return sendJson(res, 404, { error: "API v1 endpoint not found." }, headers);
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

import { isValidFirestoreDocId, readJsonBody, sendJson } from "../../../api/_lib/http.js";
import { verifyUser } from "../auth.js";
import {
  createPiExamSession,
  getPiExamSession,
  recordSessionViolation,
  submitPiExamSession,
} from "../sessions.js";
import { normalizeExamId } from "../../shared/syllabus.js";

const VALID_EXAM_MODES = new Set(["practice", "strict", "simulator"]);
const VALID_LEARNING_MODES = new Set([
  "user_directed",
  "adaptive",
  "hybrid",
  "revision",
  "mistake_focused",
  "exam_simulation",
]);

export async function handleCreateSession(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const questions = Array.isArray(body.questions) ? body.questions : [];
  if (questions.length === 0 || questions.length > 180) {
    return sendJson(
      res,
      400,
      { error: "Provide between 1 and 180 questions to start a session." },
      ctx.corsHeaders
    );
  }

  const examId = normalizeExamId(body.examId || body.exam || "jee_main") || "jee_main";
  const rawExamMode = String(body.examMode || "strict").toLowerCase();
  const examMode = VALID_EXAM_MODES.has(rawExamMode) ? rawExamMode : "strict";
  const rawLearningMode = String(body.learningMode || body.mode || "hybrid").toLowerCase();
  const learningMode = VALID_LEARNING_MODES.has(rawLearningMode) ? rawLearningMode : "hybrid";
  const durationMin = Number.isFinite(Number(body.durationMin)) && Number(body.durationMin) > 0
    ? Math.round(Number(body.durationMin))
    : null;
  const title = typeof body.title === "string" ? body.title.trim().slice(0, 160) : "";
  const shuffle = body.shuffle !== false;

  const bankCount = questions.filter((q) => q?.origin === "bank" || q?.bankType !== "ai_generated").length;
  const aiCount = questions.length - bankCount;
  const sourceBreakdown =
    body.sourceBreakdown && typeof body.sourceBreakdown === "object"
      ? {
          bank: Number(body.sourceBreakdown.bank) || 0,
          ai: Number(body.sourceBreakdown.ai) || 0,
        }
      : { bank: bankCount, ai: aiCount };

  const session = await createPiExamSession(auth.db, {
    uid: auth.uid,
    examId,
    examMode,
    learningMode,
    questions,
    durationMin,
    shuffle,
    title,
    sourceBreakdown,
    nowMs: Date.now(),
  });

  return sendJson(res, 201, { ok: true, ...session }, ctx.corsHeaders);
}

export async function handleGetSession(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const sessionId = String(ctx.params?.id || "").trim();
  if (!isValidFirestoreDocId(sessionId)) {
    return sendJson(res, 400, { error: "Invalid session ID." }, ctx.corsHeaders);
  }

  const result = await getPiExamSession(auth.db, {
    sessionId,
    uid: auth.uid,
  });

  if (!result.ok) {
    return sendJson(
      res,
      result.status || 404,
      { ok: false, error: result.error || "Exam session not found." },
      ctx.corsHeaders
    );
  }

  return sendJson(res, result.status || 200, { ok: true, session: result.session }, ctx.corsHeaders);
}

export async function handleSessionViolation(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const sessionId = String(ctx.params?.id || "").trim();
  if (!isValidFirestoreDocId(sessionId)) {
    return sendJson(res, 400, { error: "Invalid session ID." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const result = await recordSessionViolation(auth.db, {
    sessionId,
    uid: auth.uid,
    type: body.type || "tab_switch",
    detail: body.detail || "",
    nowMs: Date.now(),
  });

  if (!result.ok) {
    return sendJson(
      res,
      result.status || 400,
      { ok: false, error: result.error || "Failed to record session violation." },
      ctx.corsHeaders
    );
  }

  return sendJson(res, result.status || 200, result, ctx.corsHeaders);
}

export async function handleSubmitSession(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const sessionId = String(ctx.params?.id || "").trim();
  if (!isValidFirestoreDocId(sessionId)) {
    return sendJson(res, 400, { error: "Invalid session ID." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  // Never trust client-supplied violations or isCorrect flags
  const result = await submitPiExamSession(auth.db, {
    sessionId,
    uid: auth.uid,
    answers: body.answers || {},
    timeByQuestionSec: body.timeByQuestionSec || body.timings || body.timePerQuestion || {},
    nowMs: Date.now(),
  });

  if (!result.ok) {
    return sendJson(
      res,
      result.status || 400,
      {
        ok: false,
        error: result.error || "Failed to submit exam session.",
        ...(result.result ? { result: result.result } : {}),
      },
      ctx.corsHeaders
    );
  }

  return sendJson(res, 200, result, ctx.corsHeaders);
}

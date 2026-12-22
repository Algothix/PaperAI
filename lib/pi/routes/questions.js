import { FieldValue } from "firebase-admin/firestore";
import { getHeader, isValidFirestoreDocId, readJsonBody, sendJson } from "../../../api/_lib/http.js";
import { verifyUser } from "../auth.js";
import { ReportQuestionSchema } from "../schemas.js";
import { KB_COLLECTIONS, retrieveBankQuestions } from "../kb.js";
import { generateQuestionsWithGroq } from "../groq.js";
import { verifyQuestionBatch } from "../verify.js";
import { checkAndConsumePiQuota, refundPiQuota } from "../quota.js";
import { normalizeExamId, normalizeSubjectId } from "../../shared/syllabus.js";

export async function handleRetrieveQuestions(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const examId = body.examId || body.exam ? normalizeExamId(body.examId || body.exam) : undefined;
  const subjectId = body.subjectId || body.subject ? normalizeSubjectId(body.subjectId || body.subject) : undefined;
  const countRaw = Number(body.count ?? body.limit ?? 20);
  const count = Number.isFinite(countRaw) ? Math.max(1, Math.min(200, Math.round(countRaw))) : 20;

  const questions = await retrieveBankQuestions(auth.db, {
    examId,
    subjectId,
    chapterId: body.chapterId || undefined,
    chapterIds: Array.isArray(body.chapterIds) ? body.chapterIds : undefined,
    difficulty: body.difficulty && body.difficulty !== "mixed" ? String(body.difficulty).toLowerCase() : undefined,
    questionType: body.questionType || undefined,
    isPyq: typeof body.isPyqOnly === "boolean" ? body.isPyqOnly : body.isPyq,
    excludeIds: Array.isArray(body.excludeIds) ? body.excludeIds : [],
    count,
  });

  const list = Array.isArray(questions) ? questions : [];
  return sendJson(
    res,
    200,
    {
      ok: true,
      questions: list,
      count: list.length,
    },
    ctx.corsHeaders
  );
}

export async function handleGenerateQuestions(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const userGroqKey = getHeader(req, "x-user-groq-key").trim();
  const hasUserGroqKey = Boolean(userGroqKey);
  const countRaw = Number(body.count ?? body.questionCount ?? 5);
  const count = Number.isFinite(countRaw) ? Math.max(1, Math.min(30, Math.round(countRaw))) : 5;
  const examId = normalizeExamId(body.examId || body.exam || "jee_main") || "jee_main";
  const subjectId = body.subjectId || body.subject ? normalizeSubjectId(body.subjectId || body.subject) : undefined;

  const quota = await checkAndConsumePiQuota(auth.db, auth.uid, {
    isByok: hasUserGroqKey,
    bankOnly: false,
  });
  if (quota && quota.allowed === false) {
    return sendJson(
      res,
      429,
      {
        ok: false,
        code: "PI_QUOTA_EXCEEDED",
        error: "AI generation quota exceeded. Please try again later or add your own API key.",
        remaining: quota.remaining ?? 0,
        resetAt: quota.resetAt ?? null,
        retryAfterSec: quota.retryAfterSec ?? 0,
      },
      ctx.corsHeaders
    );
  }

  let genResult;
  try {
    genResult = await generateQuestionsWithGroq(
      {
        examId,
        subjectId,
        subjectIds: Array.isArray(body.subjectIds) ? body.subjectIds : subjectId ? [subjectId] : undefined,
        chapterId: body.chapterId || undefined,
        chapterIds: Array.isArray(body.chapterIds) ? body.chapterIds : undefined,
        conceptIds: Array.isArray(body.conceptIds) ? body.conceptIds : undefined,
        difficulty: body.difficulty || "medium",
        questionTypes: Array.isArray(body.questionTypes) ? body.questionTypes : ["MCQ_SINGLE"],
        count,
      },
      hasUserGroqKey ? { apiKey: userGroqKey } : {}
    );
  } catch (err) {
    if (quota && !quota.skipped && quota.allowed) {
      await refundPiQuota(auth.db, auth.uid, { isByok: hasUserGroqKey, bankOnly: false }).catch(() => null);
    }
    const status = Number(err?.status) === 429 ? 429 : 502;
    return sendJson(res, status, { ok: false, error: err?.message || "Question generation failed." }, ctx.corsHeaders);
  }

  const rawQuestions = Array.isArray(genResult?.questions) ? genResult.questions : [];
  let questionsOut = rawQuestions;
  let verificationSummary = null;

  if (body.skipVerify !== true && rawQuestions.length > 0) {
    const vRes = await verifyQuestionBatch(rawQuestions, {
      db: body.persistOutcomes === true ? auth.db : null,
      skipStage2: body.runBlindSolver === false,
      ...(hasUserGroqKey ? { apiKey: userGroqKey } : {}),
    });
    questionsOut = (vRes.outcomes || []).map((o) => o.question || o);
    verificationSummary = vRes.summary || null;
  }

  return sendJson(
    res,
    200,
    {
      ok: true,
      questions: questionsOut,
      count: questionsOut.length,
      modelsUsed: genResult?.modelsUsed || [],
      verificationSummary,
      quota: quota ? { remaining: quota.remaining, limit: quota.limit, resetAt: quota.resetAt } : null,
    },
    ctx.corsHeaders
  );
}

export async function handleVerifyQuestions(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const questions = Array.isArray(body.questions)
    ? body.questions.slice(0, 30)
    : body.question
    ? [body.question]
    : [];

  if (questions.length === 0) {
    return sendJson(res, 400, { error: "Provide at least one question to verify." }, ctx.corsHeaders);
  }

  const vRes = await verifyQuestionBatch(questions, {
    db: null,
    existingQuestions: Array.isArray(body.existingQuestions)
      ? body.existingQuestions
      : Array.isArray(body.existingPool)
      ? body.existingPool
      : [],
    skipStage2: body.runBlindSolver === false,
  });

  return sendJson(
    res,
    200,
    {
      ok: true,
      outcomes: vRes.outcomes,
      summary: vRes.summary,
    },
    ctx.corsHeaders
  );
}

export async function handleReportQuestion(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  const rawBody = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const normalizedInput = {
    questionId: rawBody.questionId,
    reason: rawBody.reason || "other",
    details: rawBody.details ?? rawBody.comment ?? "",
    sessionId: rawBody.sessionId,
  };

  const check = ReportQuestionSchema.safeParse(normalizedInput);
  if (!check.success) {
    return sendJson(
      res,
      400,
      {
        error: "Invalid report payload.",
        issues: (check.error?.issues || []).map((i) => ({ path: i.path?.join?.(".") || "", message: i.message })),
      },
      ctx.corsHeaders
    );
  }

  const report = check.data;
  const questionId = String(report.questionId || "").trim();
  if (!isValidFirestoreDocId(questionId)) {
    return sendJson(res, 400, { error: "Invalid questionId." }, ctx.corsHeaders);
  }

  let targetCol = KB_COLLECTIONS.QUESTIONS;
  let qRef = auth.db.collection(targetCol).doc(questionId);
  let qSnap = await qRef.get();

  if (!qSnap?.exists) {
    const altRef = auth.db.collection(KB_COLLECTIONS.QUESTION_VARIANTS).doc(questionId);
    const altSnap = await altRef.get();
    if (altSnap?.exists) {
      targetCol = KB_COLLECTIONS.QUESTION_VARIANTS;
      qRef = altRef;
      qSnap = altSnap;
    }
  }

  const qData = qSnap?.exists ? qSnap.data() || {} : {};
  const nowIso = new Date().toISOString();

  // Increment reportCount on question/variant document
  if (qSnap?.exists) {
    const nextReportCount = (Number(qData.stats?.reportCount ?? qData.reportCount) || 0) + 1;
    try {
      await qRef.update({
        "stats.reportCount": FieldValue.increment(1),
        reportCount: FieldValue.increment(1),
        updatedAt: nowIso,
      });
    } catch {
      await qRef.set(
        {
          stats: { ...(qData.stats || {}), reportCount: nextReportCount },
          reportCount: nextReportCount,
          updatedAt: nowIso,
        },
        { merge: true }
      );
    }
  }

  const taskPayload = {
    type: "user_report",
    reason: report.reason,
    details: report.details || "",
    comment: report.details || "",
    questionId,
    collection: targetCol,
    sessionId: report.sessionId || null,
    storedAnswer: qData.answer ?? null,
    stemSnapshot: typeof qData.stem === "string" ? qData.stem.slice(0, 1200) : "",
    reportedBy: auth.uid,
    status: "open",
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  let taskId = null;
  const tasksCol = auth.db.collection(KB_COLLECTIONS.REVIEW_TASKS);
  if (typeof tasksCol.add === "function") {
    const ref = await tasksCol.add(taskPayload);
    taskId = ref?.id || null;
  } else {
    const ref = tasksCol.doc();
    await ref.set(taskPayload);
    taskId = ref?.id || null;
  }

  return sendJson(
    res,
    201,
    {
      ok: true,
      taskId,
      questionId,
      reportCountIncremented: Boolean(qSnap?.exists),
    },
    ctx.corsHeaders
  );
}

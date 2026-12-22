import { readJsonBody, sendJson } from "../../../api/_lib/http.js";
import { verifyUser } from "../auth.js";
import { GenerationSpecSchema } from "../schemas.js";
import { interpretPromptWithGroq } from "../groq.js";
import {
  CANONICAL_EXAM_IDS,
  getSubjectsForExam,
  listChaptersForExam,
  normalizeExamId,
  normalizeSubjectId,
  slugifyTaxonomy,
} from "../../shared/syllabus.js";

function normalizeExplicitSpec(raw = {}) {
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  if (raw.examId !== undefined || raw.exam !== undefined) {
    const eid = normalizeExamId(raw.examId || raw.exam);
    if (eid) out.examId = eid;
  }
  if (raw.subjectId !== undefined || raw.subject !== undefined) {
    const sid = normalizeSubjectId(raw.subjectId || raw.subject);
    if (sid) {
      out.subjectId = sid;
      out.subjectIds = [sid];
    }
  }
  if (Array.isArray(raw.subjectIds) && raw.subjectIds.length > 0) {
    out.subjectIds = raw.subjectIds.map((s) => normalizeSubjectId(s) || slugifyTaxonomy(s)).filter(Boolean).slice(0, 6);
    if (!out.subjectId) out.subjectId = out.subjectIds[0];
  }
  if (Array.isArray(raw.chapterIds) && raw.chapterIds.length > 0) {
    out.chapterIds = raw.chapterIds.map((c) => String(c || "").trim()).filter(Boolean).slice(0, 20);
    if (!out.chapterId) out.chapterId = out.chapterIds[0];
  } else if (Array.isArray(raw.chapters) && raw.chapters.length > 0) {
    out.chapterIds = raw.chapters.map((c) => slugifyTaxonomy(String(c || ""))).filter(Boolean).slice(0, 20);
    if (!out.chapterId) out.chapterId = out.chapterIds[0];
  }
  if (raw.chapterId) {
    out.chapterId = String(raw.chapterId).trim();
    if (!out.chapterIds) out.chapterIds = [out.chapterId];
  }
  if (Array.isArray(raw.conceptIds) && raw.conceptIds.length > 0) {
    out.conceptIds = raw.conceptIds.map((c) => String(c || "").trim()).filter(Boolean).slice(0, 30);
  }
  if (raw.difficulty && ["easy", "medium", "hard", "mixed"].includes(String(raw.difficulty).toLowerCase())) {
    out.difficulty = String(raw.difficulty).toLowerCase();
  }
  const countVal = raw.count ?? raw.questionCount;
  if (countVal !== undefined && Number.isFinite(Number(countVal))) {
    out.count = Math.max(1, Math.min(200, Math.round(Number(countVal))));
  }
  if (raw.durationMin !== undefined && Number.isFinite(Number(raw.durationMin))) {
    out.durationMin = Math.max(5, Math.min(300, Math.round(Number(raw.durationMin))));
  }
  if (Array.isArray(raw.questionTypes) && raw.questionTypes.length > 0) {
    out.questionTypes = raw.questionTypes
      .map((t) => String(t).toUpperCase())
      .filter((t) => ["MCQ_SINGLE", "MCQ_MULTIPLE", "NUMERICAL"].includes(t));
  }
  const modeVal = raw.learningMode || raw.mode;
  if (
    modeVal &&
    ["user_directed", "adaptive", "hybrid", "revision", "mistake_focused", "exam_simulation"].includes(
      String(modeVal).toLowerCase()
    )
  ) {
    out.mode = String(modeVal).toLowerCase();
  }
  if (raw.examMode && ["practice", "strict", "simulator"].includes(String(raw.examMode).toLowerCase())) {
    out.examMode = String(raw.examMode).toLowerCase();
  }
  if (raw.bankRatio !== undefined && Number.isFinite(Number(raw.bankRatio))) {
    out.bankRatio = Math.max(0, Math.min(1, Number(raw.bankRatio)));
  }
  if (typeof raw.bankOnly === "boolean") {
    out.bankOnly = raw.bankOnly;
  }
  if (typeof raw.includePyq === "boolean") {
    out.includePyq = raw.includePyq;
  }
  return out;
}

function mergeRespectingExplicit(inferred = {}, explicit = {}) {
  const merged = { ...(inferred && typeof inferred === "object" ? inferred : {}) };
  for (const [k, v] of Object.entries(explicit)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    merged[k] = v;
  }
  return merged;
}

async function loadFirestoreCollection(db, colName, examId = "") {
  if (!db || typeof db.collection !== "function") return [];
  try {
    let q = db.collection(colName);
    if (examId && typeof q.where === "function") {
      q = q.where("examId", "==", examId);
    }
    const snap = await q.get();
    return (snap?.docs || []).map((d) => ({
      id: d.id,
      ...(typeof d.data === "function" ? d.data() || {} : d),
    }));
  } catch {
    return [];
  }
}

async function validateInferredTaxonomy(db, merged, rawInferred, explicit) {
  const fsExams = await loadFirestoreCollection(db, "exams");
  const validExams = fsExams.length > 0
    ? new Set(fsExams.filter((e) => e.active !== false).map((e) => normalizeExamId(e.id || e.name) || String(e.id || "").toLowerCase()).filter(Boolean))
    : new Set(CANONICAL_EXAM_IDS);

  const issues = [];
  const rawExam = String(rawInferred?.examId || rawInferred?.exam || "").trim();
  const explicitExam = Boolean(explicit.examId);
  const examId = merged.examId || "";

  if (!explicitExam) {
    if (rawExam && (!examId || !validExams.has(examId))) {
      issues.push(`Unsupported exam "${rawExam}". Choose from: ${[...validExams].join(", ")}.`);
      delete merged.examId;
    } else if (examId && !validExams.has(examId)) {
      issues.push(`Unsupported exam "${examId}".`);
      delete merged.examId;
    }
  }

  const effectiveExam = merged.examId && validExams.has(merged.examId) ? merged.examId : "";
  if (!effectiveExam) {
    return {
      validExams: [...validExams],
      unsupported: issues,
      needsTaxonomyClarification: issues.length > 0,
    };
  }

  const [fsSubjects, fsChapters] = await Promise.all([
    loadFirestoreCollection(db, "subjects", effectiveExam),
    loadFirestoreCollection(db, "chapters", effectiveExam),
  ]);

  const fallbackSubjects = getSubjectsForExam(effectiveExam).map((s) => normalizeSubjectId(s)).filter(Boolean);
  const allowedSubjects = new Set(
    fsSubjects.length > 0
      ? fsSubjects.filter((s) => s.active !== false).map((s) => normalizeSubjectId(s.subjectId || s.name || s.id)).filter(Boolean)
      : fallbackSubjects
  );
  // Ensure fallback subjects remain recognized if Firestore subjects doc uses custom IDs
  for (const s of fallbackSubjects) {
    if (fsSubjects.length === 0) allowedSubjects.add(s);
  }

  const hasExplicitSubject = Boolean(explicit.subjectId) || (Array.isArray(explicit.subjectIds) && explicit.subjectIds.length > 0);
  if (!hasExplicitSubject && Array.isArray(merged.subjectIds) && merged.subjectIds.length > 0) {
    const validSubjs = [];
    const badSubjs = [];
    for (const sid of merged.subjectIds) {
      if (allowedSubjects.has(sid)) validSubjs.push(sid);
      else badSubjs.push(sid);
    }
    if (badSubjs.length > 0) {
      issues.push(`Subject(s) not in ${effectiveExam}: ${badSubjs.join(", ")}. Available: ${[...allowedSubjects].join(", ")}.`);
      merged.subjectIds = validSubjs;
      merged.subjectId = validSubjs[0];
    }
  } else if (!hasExplicitSubject && Array.isArray(rawInferred?.subjectIds) && rawInferred.subjectIds.length > 0 && (!merged.subjectIds || merged.subjectIds.length === 0)) {
    issues.push(`Requested subject is not supported for ${effectiveExam}. Available: ${[...allowedSubjects].join(", ")}.`);
  }

  const fallbackChapters = listChaptersForExam(effectiveExam);
  const chapterPool = fsChapters.length > 0
    ? fsChapters.filter((c) => c.active !== false)
    : fallbackChapters;

  const hasExplicitChapter = Boolean(explicit.chapterId) || (Array.isArray(explicit.chapterIds) && explicit.chapterIds.length > 0);
  if (!hasExplicitChapter && Array.isArray(merged.chapterIds) && merged.chapterIds.length > 0) {
    const validChaps = [];
    const badChaps = [];
    for (const rawCh of merged.chapterIds) {
      const q = String(rawCh || "").trim();
      const qSlug = slugifyTaxonomy(q);
      const match = chapterPool.find(
        (c) =>
          c.id === q ||
          c.slug === qSlug ||
          String(c.name || c.chapterName || "").toLowerCase() === q.toLowerCase() ||
          slugifyTaxonomy(c.name || c.chapterName || "") === qSlug
      );
      if (match) {
        validChaps.push(match.id);
      } else {
        badChaps.push(q);
      }
    }
    if (badChaps.length > 0) {
      issues.push(`Chapter(s) not found in ${effectiveExam} syllabus: ${badChaps.join(", ")}.`);
      merged.chapterIds = validChaps;
      if (validChaps.length > 0) merged.chapterId = validChaps[0];
      else delete merged.chapterId;
    } else if (validChaps.length > 0) {
      merged.chapterIds = validChaps;
      merged.chapterId = validChaps[0];
    }
  }

  return {
    validExams: [...validExams],
    unsupported: issues,
    needsTaxonomyClarification: issues.length > 0,
  };
}

export async function handleInterpretRequest(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) {
    return sendJson(res, parsedBody.status || 400, { error: parsedBody.error }, ctx.corsHeaders);
  }

  const body = parsedBody.body && typeof parsedBody.body === "object" ? parsedBody.body : {};
  const prompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 1500) : "";
  const explicit = normalizeExplicitSpec(body.spec || body.explicit || body.currentSpec || body);

  // Structured UI mode: deterministic Zod validation only (zero LLM cost)
  if (!prompt) {
    const candidate = {
      examId: explicit.examId || "jee_main",
      count: explicit.count || 20,
      difficulty: explicit.difficulty || "mixed",
      ...explicit,
    };
    const validation = GenerationSpecSchema.safeParse(candidate);
    if (!validation.success) {
      return sendJson(
        res,
        400,
        {
          error: "Invalid generation specification.",
          issues: (validation.error?.issues || []).map((i) => ({ path: i.path?.join?.(".") || "", message: i.message })),
        },
        ctx.corsHeaders
      );
    }
    return sendJson(
      res,
      200,
      {
        ok: true,
        source: "deterministic",
        spec: { ...validation.data, questionCount: validation.data.count },
        needsClarification: false,
        clarificationPrompt: null,
        recommendation: null,
      },
      ctx.corsHeaders
    );
  }

  // Natural-language mode: gpt-oss-20b fast interpretation with strict JSON + taxonomy validation
  let interpreted;
  try {
    interpreted = await interpretPromptWithGroq(
      prompt,
      {
        explicitSelections: explicit,
        availableExams: [...CANONICAL_EXAM_IDS],
      },
      {
        model: process.env.PI_FAST_MODEL || "openai/gpt-oss-20b",
      }
    );
  } catch (err) {
    const status = Number(err?.status) === 429 ? 429 : 502;
    return sendJson(
      res,
      status,
      {
        ok: false,
        error: err?.message || "Failed to interpret request prompt.",
        needsClarification: true,
        clarificationPrompt: "Could you select your exam, subject, and chapter directly in the form below?",
      },
      ctx.corsHeaders
    );
  }

  const rawInferred = interpreted?.spec || {};
  const normalizedInferred = normalizeExplicitSpec(rawInferred);
  const merged = mergeRespectingExplicit(normalizedInferred, explicit);

  const taxonomyCheck = await validateInferredTaxonomy(auth.db, merged, rawInferred, explicit);

  const missingExam = !merged.examId;
  const hasSubject = Boolean(merged.subjectId) || (Array.isArray(merged.subjectIds) && merged.subjectIds.length > 0);
  const hasChapter = Boolean(merged.chapterId) || (Array.isArray(merged.chapterIds) && merged.chapterIds.length > 0);
  const needsClarification =
    Boolean(rawInferred?.needsClarification) ||
    taxonomyCheck.needsTaxonomyClarification ||
    missingExam ||
    (!hasSubject && !hasChapter);

  let clarificationPrompt = rawInferred?.clarificationPrompt || rawInferred?.clarificationQuestion || null;
  if (taxonomyCheck.needsTaxonomyClarification && taxonomyCheck.unsupported.length > 0) {
    clarificationPrompt = taxonomyCheck.unsupported.join(" ");
  } else if (needsClarification && !clarificationPrompt) {
    if (missingExam && !hasSubject && !hasChapter) {
      clarificationPrompt = "Which exam (JEE Main, JEE Advanced, NEET UG, or MHT-CET) and subject/chapter would you like to practice?";
    } else if (missingExam) {
      clarificationPrompt = "Which target exam should I use (JEE Main, JEE Advanced, NEET UG, or MHT-CET)?";
    } else {
      clarificationPrompt = "Which subject or chapter should this practice set focus on?";
    }
  }

  const candidate = {
    examId: merged.examId || "jee_main",
    count: merged.count || 20,
    difficulty: merged.difficulty || "mixed",
    ...merged,
  };
  const checked = GenerationSpecSchema.safeParse(candidate);
  const finalSpec = checked.success ? checked.data : candidate;

  return sendJson(
    res,
    200,
    {
      ok: true,
      source: "llm_fast",
      model: interpreted?.model || process.env.PI_FAST_MODEL || "openai/gpt-oss-20b",
      spec: { ...finalSpec, questionCount: finalSpec.count },
      needsClarification,
      clarificationPrompt,
      recommendation: rawInferred?.recommendation || null,
      explicitPreserved: Object.keys(explicit),
    },
    ctx.corsHeaders
  );
}

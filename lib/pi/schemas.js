/**
 * Canonical Zod schemas & normalization helpers for the Paper AI Pi engine.
 */

import { z } from "./deps.js";
import { normalizeExamId, normalizeSubjectId, normalizeClassLevel, slugifyTaxonomy } from "../shared/syllabus.js";

export const CANONICAL_QUESTION_TYPES = ["MCQ_SINGLE", "MCQ_MULTIPLE", "NUMERICAL"];
export const DIFFICULTY_LEVELS = ["easy", "medium", "hard"];
export const PUBLICATION_STATUSES = ["draft", "pending_review", "approved", "rejected", "archived"];
export const BANK_TYPES = ["official_bank", "ai_generated", "pyq", "qbp_import", "teacher_custom", "variant"];
export const LEARNING_MODES = [
  "user_directed",
  "adaptive",
  "hybrid",
  "revision",
  "mistake_focused",
  "exam_simulation",
];

export const QuestionOptionSchema = z.union([
  z.string().min(1),
  z.object({
    key: z.string().min(1).optional(),
    label: z.string().min(1).optional(),
    text: z.string().min(1),
  }),
]);

export const SourceMetaSchema = z.object({
  type: z.string().default("internal"),
  name: z.string().default(""),
  refId: z.string().default(""),
  url: z.string().default(""),
  model: z.string().default(""),
  promptVersion: z.string().default(""),
}).passthrough();

export const RightsMetaSchema = z.object({
  license: z.string().default("proprietary"),
  attribution: z.string().default(""),
  commercialUse: z.boolean().default(true),
  redistributionAllowed: z.boolean().default(false),
}).passthrough();

export const VerificationSchema = z.object({
  status: z.enum(["pending", "PASSED", "UNCERTAIN", "FAILED"]).default("pending"),
  stage1Passed: z.boolean().default(false),
  stage1Issues: z.array(z.string()).default([]),
  duplicateOf: z.string().nullable().default(null),
  duplicateScore: z.number().min(0).max(100).default(0),
  stage2Model: z.string().default(""),
  stage2Answer: z.string().nullable().default(null),
  stage2Agreed: z.boolean().nullable().default(null),
  stage2Confidence: z.number().min(0).max(1).nullable().default(null),
  notes: z.string().default(""),
  verifiedAt: z.string().nullable().default(null),
}).passthrough();

export const QuestionStatsSchema = z.object({
  served: z.number().int().nonnegative().default(0),
  attempted: z.number().int().nonnegative().default(0),
  correct: z.number().int().nonnegative().default(0),
  wrong: z.number().int().nonnegative().default(0),
  skipped: z.number().int().nonnegative().default(0),
  reportCount: z.number().int().nonnegative().default(0),
  totalTimeSec: z.number().nonnegative().default(0),
  avgTimeSec: z.number().nonnegative().default(0),
}).passthrough();

export const QuestionSchema = z.object({
  id: z.string().min(1).optional(),
  bankType: z.enum(BANK_TYPES).default("official_bank"),
  parentQuestionId: z.string().nullable().default(null),
  promotedToMasterId: z.string().nullable().default(null),
  stem: z.string().min(3),
  questionType: z.enum(CANONICAL_QUESTION_TYPES).default("MCQ_SINGLE"),
  options: z.array(z.any()).default([]),
  answer: z.union([z.string(), z.number(), z.array(z.string())]),
  numericTolerance: z.number().nonnegative().default(0.05),
  solution: z.string().default(""),
  hint: z.string().default(""),
  examIds: z.array(z.string().min(1)).min(1),
  subjectId: z.string().min(1),
  chapterId: z.string().min(1),
  conceptIds: z.array(z.string()).default([]),
  classLevel: z.number().int().min(11).max(12).default(12),
  difficulty: z.enum(DIFFICULTY_LEVELS).default("medium"),
  difficultyScore: z.number().min(0).max(1).default(0.55),
  examWeightage: z.number().min(0).max(1).default(0.6),
  estimatedTimeSec: z.number().int().min(10).max(1800).default(120),
  isPyq: z.boolean().default(false),
  pyqYear: z.number().int().min(1980).max(2100).nullable().default(null),
  tags: z.array(z.string()).default([]),
  searchTokens: z.array(z.string()).default([]),
  source: SourceMetaSchema.default({}),
  rights: RightsMetaSchema.default({}),
  verification: VerificationSchema.default({}),
  publicationStatus: z.enum(PUBLICATION_STATUSES).default("draft"),
  tenantId: z.string().default("global"),
  stats: QuestionStatsSchema.default({}),
  accuracyRate: z.number().min(0).max(100).nullable().default(null),
  adminNotes: z.string().default(""),
  createdBy: z.string().default(""),
  updatedBy: z.string().default(""),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

export const GenerationSpecSchema = z.object({
  examId: z.string().min(1),
  subjectIds: z.array(z.string().min(1)).default([]),
  subjectId: z.string().optional(),
  chapterIds: z.array(z.string().min(1)).default([]),
  chapterId: z.string().optional(),
  conceptIds: z.array(z.string().min(1)).default([]),
  questionTypes: z.array(z.enum(CANONICAL_QUESTION_TYPES)).default(["MCQ_SINGLE"]),
  difficulty: z.enum(["easy", "medium", "hard", "mixed"]).default("mixed"),
  count: z.number().int().min(1).max(180).default(10),
  mode: z.enum(LEARNING_MODES).default("hybrid"),
  examMode: z.enum(["practice", "strict", "simulator"]).default("strict"),
  bankRatio: z.number().min(0).max(1).optional(),
  bankOnly: z.boolean().default(false),
  isByok: z.boolean().default(false),
  durationMin: z.number().int().min(5).max(300).optional(),
  group: z.enum(["PCM", "PCB"]).optional(),
  prompt: z.string().max(1500).optional(),
  excludeIds: z.array(z.string()).default([]),
  includePyq: z.boolean().default(true),
  title: z.string().max(160).optional(),
}).passthrough();

export const AdminQuestionCreateSchema = QuestionSchema.omit
  ? QuestionSchema.omit({ id: true })
  : z.object({
      ...QuestionSchema.shape,
      id: z.string().optional(),
    });

export const AdminQuestionUpdateSchema = QuestionSchema.partial();

export const BulkActionSchema = z.object({
  action: z.enum(["approve", "reject", "archive", "delete", "promote", "tag", "assign_status"]),
  ids: z.array(z.string().min(1)).min(1).max(400),
  publicationStatus: z.enum(PUBLICATION_STATUSES).optional(),
  bankType: z.enum(BANK_TYPES).optional(),
  tags: z.array(z.string()).optional(),
  adminNotes: z.string().max(2000).optional(),
  hard: z.boolean().default(false),
});

export const QbpImportSchema = z.object({
  records: z.array(z.record(z.any())).min(1).max(2000),
  target: z.enum(["questions", "question_variants"]).default("question_variants"),
  dryRun: z.boolean().default(false),
  defaultExamId: z.string().default("jee_main"),
  defaultBankType: z.enum(BANK_TYPES).default("qbp_import"),
  defaultStatus: z.enum(PUBLICATION_STATUSES).default("pending_review"),
  sourceName: z.string().default("qbp_import"),
});

export const ReportQuestionSchema = z.object({
  questionId: z.string().min(1),
  reason: z.enum(["wrong_answer", "latex_error", "ambiguous", "out_of_syllabus", "duplicate", "typo", "other"]),
  details: z.string().max(1000).default(""),
  sessionId: z.string().optional(),
});

export const TAXONOMY_KINDS = ["exams", "subjects", "chapters", "concepts", "sources", "syllabus_versions"];

export function resolveTaxonomyKind(input = {}) {
  if (typeof input === "string") {
    const k = input.trim().toLowerCase();
    return TAXONOMY_KINDS.includes(k) ? k : "";
  }
  const raw = String(input?.kind || input?.type || input?.collection || "").trim().toLowerCase();
  return TAXONOMY_KINDS.includes(raw) ? raw : "";
}

const TaxonomyBaseSchema = z.object({
  kind: z.enum(TAXONOMY_KINDS).optional(),
  type: z.enum(TAXONOMY_KINDS).optional(),
  collection: z.enum(TAXONOMY_KINDS).optional(),
  id: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(200),
  examId: z.string().optional(),
  subjectId: z.string().optional(),
  chapterId: z.string().optional(),
  classLevel: z.number().int().min(11).max(12).optional(),
  weightageTier: z.enum(["High", "Medium", "Low"]).optional(),
  active: z.boolean().default(true),
  metadata: z.record(z.any()).default({}),
}).passthrough();

export const TaxonomyCreateSchema = TaxonomyBaseSchema.refine(
  (val) => Boolean(val.kind || val.type || val.collection),
  { message: "Taxonomy kind, type, or collection is required." }
);

export const TaxonomyUpdateSchema = TaxonomyBaseSchema.partial()
  .extend({
    id: z.string().min(1).max(120),
  })
  .refine(
    (val) => Boolean(val.kind || val.type || val.collection),
    { message: "Taxonomy kind, type, or collection is required." }
  );

export const REVIEW_TASK_DECISIONS = [
  "approve",
  "approve_variant",
  "approve_promote",
  "approve_and_promote",
  "edit_and_approve",
  "reject",
  "dismiss",
];

export const ReviewTaskResolveSchema = z
  .object({
    decision: z.enum(REVIEW_TASK_DECISIONS).optional(),
    action: z.enum(REVIEW_TASK_DECISIONS).optional(),
    notes: z.string().max(2000).default(""),
    edits: z.record(z.any()).optional(),
  })
  .refine((val) => Boolean(val.decision || val.action), {
    message: "Either decision or action is required.",
  });

const SEARCH_STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "what", "find", "which",
  "when", "where", "are", "was", "were", "has", "have", "had", "into", "of",
  "in", "to", "is", "it", "an", "as", "at", "by", "on", "or", "be", "if",
]);

export function normalizeDifficulty(val) {
  const s = String(val || "").trim().toLowerCase();
  if (s === "easy" || s === "e") return { difficulty: "easy", score: 0.3 };
  if (s === "hard" || s === "difficult" || s === "challenging" || s === "h") {
    return { difficulty: "hard", score: 0.8 };
  }
  if (s === "moderate" || s === "medium" || s === "standard" || s === "m") {
    return { difficulty: "medium", score: 0.55 };
  }
  return { difficulty: "medium", score: 0.55 };
}

export function computeAccuracyRate(stats) {
  return stats && Number(stats.attempted) > 0
    ? Number(Math.max(0, Math.min(100, (Number(stats.correct || 0) / Number(stats.attempted)) * 100)).toFixed(2))
    : null;
}

export function buildSearchTokens(doc = {}) {
  const d = doc && typeof doc === "object" ? doc : {};
  const tokens = [];
  const seen = new Set();

  const addToken = (raw) => {
    if (tokens.length >= 40) return;
    const tok = String(raw ?? "").trim().toLowerCase();
    if (!tok || seen.has(tok)) return;
    seen.add(tok);
    tokens.push(tok);
  };

  if (d.id) addToken(d.id);
  if (Array.isArray(d.examIds)) {
    for (const e of d.examIds) addToken(e);
  }
  if (d.subjectId) addToken(d.subjectId);
  if (d.chapterId) addToken(d.chapterId);
  if (Array.isArray(d.conceptIds)) {
    for (const c of d.conceptIds) addToken(c);
  }
  if (Array.isArray(d.tags)) {
    for (const t of d.tags) addToken(t);
  }
  if (d.source?.name) addToken(d.source.name);
  if (d.source?.refId) addToken(d.source.refId);
  if (d.pyqYear !== null && d.pyqYear !== undefined && String(d.pyqYear).trim() !== "") {
    addToken(String(d.pyqYear));
  }

  const stemClean = String(d.stem ?? d.question ?? "")
    .replace(/[\\{}]/g, " ")
    .toLowerCase();
  const stemWords = stemClean.match(/[a-z0-9]{2,}/g) || [];
  for (const w of stemWords) {
    if (tokens.length >= 40) break;
    if (SEARCH_STOPWORDS.has(w)) continue;
    addToken(w);
  }

  // Also add sub-tokens from chapterId, conceptIds, tags, and source.name if room remains
  const subParts = [
    d.chapterId,
    ...(Array.isArray(d.conceptIds) ? d.conceptIds : []),
    ...(Array.isArray(d.tags) ? d.tags : []),
    d.source?.name,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .match(/[a-z0-9]{2,}/g) || [];

  for (const w of subParts) {
    if (tokens.length >= 40) break;
    if (SEARCH_STOPWORDS.has(w)) continue;
    addToken(w);
  }

  return tokens.slice(0, 40);
}

export function parseBoolFlag(val, fallback = false) {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isNaN(val) ? fallback : val !== 0;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes") return true;
    if (s === "false" || s === "0" || s === "no" || s === "") return false;
    return fallback;
  }
  return fallback;
}

function normalizeQuestionType(val, options) {
  const s = String(val || "").trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (s === "NUMERICAL" || s === "NUMERIC" || s === "INTEGER" || s === "INT" || s === "NVQ") {
    return "NUMERICAL";
  }
  if (s === "MCQ_MULTIPLE" || s === "MULTIPLE" || s === "MULTI" || s === "MSQ") {
    return "MCQ_MULTIPLE";
  }
  if (Array.isArray(options) && options.length === 0 && s !== "MCQ_SINGLE") {
    return "NUMERICAL";
  }
  return "MCQ_SINGLE";
}

function normalizeOptionsArray(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  return rawOptions
    .map((opt) => {
      if (typeof opt === "string") return opt.trim();
      if (opt && typeof opt === "object") {
        return String(opt.text ?? opt.label ?? opt.value ?? "").trim();
      }
      return String(opt ?? "").trim();
    })
    .filter((s) => s.length > 0);
}

/**
 * Normalizes legacy or canonical question objects into the canonical Pi QuestionSchema shape.
 * Handles stem <-> question, answer <-> correctAnswer, solution <-> explanation.
 */
export function normalizeQuestionDoc(raw = {}, defaults = {}) {
  const nowIso = new Date().toISOString();
  const src = raw && typeof raw === "object" ? raw : {};

  const stem = String(src.stem ?? src.question ?? src.text ?? "").trim();
  const options = normalizeOptionsArray(src.options ?? src.choices ?? []);
  const questionType = normalizeQuestionType(src.questionType ?? src.type, options);
  const answerRaw = src.answer ?? src.correctAnswer ?? src.correct_answer ?? "";
  const answer = Array.isArray(answerRaw)
    ? answerRaw.map((a) => String(a).trim()).filter(Boolean)
    : typeof answerRaw === "number"
    ? answerRaw
    : String(answerRaw).trim();
  const solution = String(src.solution ?? src.explanation ?? src.rationale ?? "").trim();
  const hint = String(src.hint ?? "").trim();

  const rawExams = Array.isArray(src.examIds)
    ? src.examIds
    : src.examId
    ? [src.examId]
    : src.exam
    ? [src.exam]
    : defaults.examId
    ? [defaults.examId]
    : ["jee_main"];
  const examIds = [...new Set(rawExams.map((e) => normalizeExamId(e)).filter(Boolean))];
  if (examIds.length === 0) examIds.push("jee_main");

  const subjectId = normalizeSubjectId(src.subjectId ?? src.subject ?? defaults.subjectId ?? "physics") || "physics";
  const chapterRaw = String(src.chapterId ?? src.chapter ?? src.topic ?? defaults.chapterId ?? "general").trim();
  const chapterId = chapterRaw.includes("__") ? chapterRaw : slugifyTaxonomy(chapterRaw) || "general";
  const conceptIds = Array.isArray(src.conceptIds)
    ? [...new Set(src.conceptIds.map((c) => slugifyTaxonomy(c)).filter(Boolean))]
    : Array.isArray(src.concepts)
    ? [...new Set(src.concepts.map((c) => slugifyTaxonomy(c)).filter(Boolean))]
    : [];

  const diffInfo = normalizeDifficulty(src.difficulty ?? defaults.difficulty ?? "medium");
  const difficultyScore = Number.isFinite(Number(src.difficultyScore))
    ? Math.max(0, Math.min(1, Number(src.difficultyScore)))
    : diffInfo.score;
  const examWeightage = Number.isFinite(Number(src.examWeightage))
    ? Math.max(0, Math.min(1, Number(src.examWeightage)))
    : 0.6;

  const stats = {
    served: Math.max(0, Number(src.stats?.served) || 0),
    attempted: Math.max(0, Number(src.stats?.attempted) || 0),
    correct: Math.max(0, Number(src.stats?.correct) || 0),
    wrong: Math.max(0, Number(src.stats?.wrong) || 0),
    skipped: Math.max(0, Number(src.stats?.skipped) || 0),
    reportCount: Math.max(0, Number(src.stats?.reportCount) || 0),
    totalTimeSec: Math.max(0, Number(src.stats?.totalTimeSec) || 0),
    avgTimeSec: Math.max(0, Number(src.stats?.avgTimeSec) || 0),
  };

  const accuracyRate =
    typeof src.accuracyRate === "number" && Number.isFinite(src.accuracyRate)
      ? Math.max(0, Math.min(100, src.accuracyRate))
      : computeAccuracyRate(stats);

  const doc = {
    ...(src.id ? { id: String(src.id).trim() } : {}),
    bankType: BANK_TYPES.includes(src.bankType) ? src.bankType : defaults.bankType || "official_bank",
    parentQuestionId: src.parentQuestionId ? String(src.parentQuestionId) : null,
    promotedToMasterId: src.promotedToMasterId ? String(src.promotedToMasterId).trim() || null : null,
    stem,
    questionType,
    options,
    answer,
    numericTolerance: src.numericTolerance !== null && src.numericTolerance !== undefined && src.numericTolerance !== "" && Number.isFinite(Number(src.numericTolerance))
      ? Math.max(0, Number(src.numericTolerance))
      : 0.05,
    solution,
    hint,
    examIds,
    subjectId,
    chapterId,
    conceptIds,
    classLevel: normalizeClassLevel(src.classLevel ?? defaults.classLevel ?? 12),
    difficulty: diffInfo.difficulty,
    difficultyScore,
    examWeightage,
    estimatedTimeSec: Number.isFinite(Number(src.estimatedTimeSec))
      ? Math.max(10, Math.min(1800, Math.round(Number(src.estimatedTimeSec))))
      : questionType === "NUMERICAL"
      ? 150
      : 120,
    isPyq:
      src.isPyq !== undefined && src.isPyq !== null
        ? parseBoolFlag(src.isPyq, Boolean(src.pyqYear))
        : Boolean(src.pyqYear),
    pyqYear: src.pyqYear !== null && src.pyqYear !== undefined && src.pyqYear !== "" && Number.isFinite(Number(src.pyqYear)) ? Number(src.pyqYear) : null,
    tags: Array.isArray(src.tags)
      ? [...new Set(src.tags.map((t) => String(t).trim()).filter(Boolean))]
      : [],
    source: {
      type: String(src.source?.type ?? defaults.sourceType ?? "internal"),
      name: String(src.source?.name ?? defaults.sourceName ?? ""),
      refId: String(src.source?.refId ?? ""),
      url: String(src.source?.url ?? ""),
      model: String(src.source?.model ?? ""),
      promptVersion: String(src.source?.promptVersion ?? ""),
      ...(src.source && typeof src.source === "object" ? src.source : {}),
    },
    rights: {
      license: String(src.rights?.license ?? defaults.license ?? "proprietary"),
      attribution: String(src.rights?.attribution ?? defaults.attribution ?? ""),
      commercialUse: parseBoolFlag(
        src.rights?.commercialUse ?? src.commercialUse,
        parseBoolFlag(defaults.commercialUse, true)
      ),
      redistributionAllowed: parseBoolFlag(
        src.rights?.redistributionAllowed ?? src.redistributionAllowed,
        parseBoolFlag(defaults.redistributionAllowed, false)
      ),
    },
    verification: {
      status: ["pending", "PASSED", "UNCERTAIN", "FAILED"].includes(src.verification?.status)
        ? src.verification.status
        : "pending",
      stage1Passed: Boolean(src.verification?.stage1Passed),
      stage1Issues: Array.isArray(src.verification?.stage1Issues) ? src.verification.stage1Issues : [],
      duplicateOf: src.verification?.duplicateOf || null,
      duplicateScore: Number(src.verification?.duplicateScore) || 0,
      stage2Model: String(src.verification?.stage2Model || ""),
      stage2Answer: src.verification?.stage2Answer ?? null,
      stage2Agreed: typeof src.verification?.stage2Agreed === "boolean" ? src.verification.stage2Agreed : null,
      stage2Confidence: src.verification?.stage2Confidence !== null && src.verification?.stage2Confidence !== undefined && src.verification?.stage2Confidence !== "" && Number.isFinite(Number(src.verification?.stage2Confidence))
        ? Number(src.verification.stage2Confidence)
        : null,
      notes: String(src.verification?.notes || ""),
      verifiedAt: src.verification?.verifiedAt || null,
    },
    publicationStatus: PUBLICATION_STATUSES.includes(src.publicationStatus)
      ? src.publicationStatus
      : defaults.publicationStatus || "draft",
    tenantId: String(src.tenantId || defaults.tenantId || "global"),
    stats,
    accuracyRate,
    searchTokens: [],
    adminNotes: String(src.adminNotes || ""),
    createdBy: String(src.createdBy || defaults.createdBy || ""),
    updatedBy: String(src.updatedBy || defaults.updatedBy || ""),
    createdAt: src.createdAt || nowIso,
    updatedAt: src.updatedAt || nowIso,
  };

  const explicitTokens = Array.isArray(src.searchTokens)
    ? src.searchTokens.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
    : [];
  const computedTokens = buildSearchTokens(doc);
  doc.searchTokens = [...new Set([...computedTokens, ...explicitTokens])].slice(0, 40);

  return doc;
}

/**
 * Maps a Question Bank Pipeline (QBP) JSON/JSONL record into canonical Pi Question format.
 */
export function fromQbpRecord(record = {}, defaults = {}) {
  const r = record && typeof record === "object" ? record : {};
  const pyqYearRaw = r.pyqYear ?? r.pyq_year ?? r.year ?? null;
  const isPyq = parseBoolFlag(r.isPyq ?? r.is_pyq, Boolean(pyqYearRaw));
  const mapped = {
    id: r.id || r.question_id || r.qid || undefined,
    bankType: r.bankType || defaults.bankType || (isPyq || r.year ? "pyq" : "qbp_import"),
    parentQuestionId: r.parentQuestionId ?? null,
    promotedToMasterId: r.promotedToMasterId ?? null,
    stem: r.stem ?? r.question ?? r.question_text ?? r.prompt ?? "",
    questionType: r.questionType ?? r.question_type ?? r.type ?? "MCQ_SINGLE",
    options: Array.isArray(r.options)
      ? r.options
      : [r.option_a ?? r.A, r.option_b ?? r.B, r.option_c ?? r.C, r.option_d ?? r.D].filter(
          (v) => v !== undefined && v !== null && String(v).trim() !== ""
        ),
    answer: r.answer ?? r.correctAnswer ?? r.correct_answer ?? r.correct_option ?? "",
    numericTolerance: r.numericTolerance ?? r.tolerance ?? 0.05,
    solution: r.solution ?? r.explanation ?? r.detailed_solution ?? "",
    hint: r.hint ?? "",
    examIds: r.examIds ?? r.exams ?? (r.exam ? [r.exam] : [defaults.examId || "jee_main"]),
    subjectId: r.subjectId ?? r.subject ?? defaults.subjectId ?? "physics",
    chapterId: r.chapterId ?? r.chapter ?? r.topic ?? defaults.chapterId ?? "general",
    conceptIds: r.conceptIds ?? r.concepts ?? (r.subtopic ? [r.subtopic] : []),
    classLevel: r.classLevel ?? r.class_level ?? r.class ?? 12,
    difficulty: r.difficulty ?? r.difficulty_level ?? "medium",
    isPyq,
    pyqYear: pyqYearRaw,
    tags: r.tags ?? r.keywords ?? [],
    searchTokens: r.searchTokens,
    source: {
      type: "qbp",
      name: defaults.sourceName || r.source_name || r.source || "qbp_import",
      refId: String(r.source_id ?? r.ref_id ?? r.id ?? ""),
      url: String(r.source_url ?? ""),
    },
    rights: {
      license: String(r.rights?.license ?? r.license ?? defaults.license ?? "proprietary"),
      attribution: String(r.rights?.attribution ?? r.attribution ?? defaults.attribution ?? ""),
      commercialUse: parseBoolFlag(
        r.rights?.commercialUse ?? r.commercialUse,
        parseBoolFlag(defaults.commercialUse, true)
      ),
      redistributionAllowed: parseBoolFlag(
        r.rights?.redistributionAllowed ?? r.redistributionAllowed,
        parseBoolFlag(defaults.redistributionAllowed, false)
      ),
    },
    stats: r.stats,
    accuracyRate: r.accuracyRate,
    publicationStatus: r.publicationStatus || defaults.publicationStatus || "pending_review",
    createdBy: defaults.createdBy || "qbp_import",
    updatedBy: defaults.updatedBy || "qbp_import",
  };
  return normalizeQuestionDoc(mapped, defaults);
}

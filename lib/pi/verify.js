/**
 * 3-stage verification pipeline for the Paper AI Pi engine:
 * - Stage 1: Deterministic checks (balanced unescaped $...$ LaTeX, MCQ 4 non-empty options,
 *            safe regex + mathjs numeric check, fuzzball token_set_ratio duplicate threshold 87).
 * - Stage 2: Blind Qwen solver receiving ONLY index, questionType, stem, options (NEVER answer/solution).
 * - Stage 3: Outcome policy:
 *            PASSED    -> publicationStatus: "approved"
 *            UNCERTAIN -> publicationStatus: "pending_review" + review_tasks entry
 *            FAILED    -> publicationStatus: "rejected" + model_evaluations entry
 */

import { createHash } from "node:crypto";
import { evaluateMath, tokenSetRatio } from "./deps.js";
import { blindVerifyWithQwen } from "./groq.js";
import { parseOptionLetters } from "../shared/marking.js";
import { sanitizeForLlm, assertNoPii, buildBlindVerificationItem } from "./privacy.js";

const SAFE_NUMERIC_RE = /^[0-9A-Za-z_+\-*/^().,\s\\{}]+$/;
export const DUPLICATE_THRESHOLD = 87;

const SEARCH_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "what", "which", "when", "where", "who", "how", "find", "calculate", "value",
  "given", "two", "one", "into", "onto", "than", "then", "its", "their", "each",
  "has", "have", "had", "not", "can", "will", "all", "any", "per", "such", "use",
]);

function buildSearchTokensFallback(q = {}, id = "") {
  if (Array.isArray(q.searchTokens) && q.searchTokens.length > 0) {
    return q.searchTokens.slice(0, 40);
  }
  const parts = [
    id || q.id || "",
    ...(Array.isArray(q.examIds) ? q.examIds : []),
    q.subjectId || "",
    q.chapterId || "",
    ...(Array.isArray(q.conceptIds) ? q.conceptIds : []),
    ...(Array.isArray(q.tags) ? q.tags : []),
    q.source?.name || "",
    q.stem || q.question || "",
  ];
  const seen = new Set();
  for (const p of parts) {
    const raw = String(p || "").toLowerCase();
    if (!raw) continue;
    for (const tok of raw.split(/[^a-z0-9_]+/)) {
      const t = tok.trim();
      if (t.length >= 2 && !SEARCH_STOPWORDS.has(t)) {
        seen.add(t);
        if (seen.size >= 40) return [...seen];
      }
    }
  }
  return [...seen];
}

function computeAccuracyRateFallback(q = {}) {
  if (typeof q.accuracyRate === "number" && Number.isFinite(q.accuracyRate)) {
    return q.accuracyRate;
  }
  const attempted = Number(q.stats?.attempted) || 0;
  if (attempted > 0) {
    const correct = Number(q.stats?.correct) || 0;
    return Number(((correct / attempted) * 100).toFixed(2));
  }
  return null;
}

function generateVariantId(q = {}) {
  const canonical = [
    String(q.stem ?? q.question ?? "").trim().toLowerCase().replace(/\s+/g, " "),
    String(q.questionType || q.type || "MCQ_SINGLE").toUpperCase(),
    (Array.isArray(q.examIds) ? q.examIds : []).slice().sort().join(","),
  ].join("|");
  return `var_${createHash("sha256").update(canonical).digest("hex").slice(0, 22)}`;
}

export function extractNumericConstants(text) {
  const s = String(text ?? "");
  const matches = s.match(/-?\d+(?:\.\d+)?/g);
  if (!matches) return [];
  return matches
    .map((m) => Number(m))
    .filter((n) => Number.isFinite(n))
    .map((n) => String(n));
}

function numericListsEqual(a = [], b = []) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function checkLatexBalanced(text) {
  const s = String(text ?? "");
  let singleDollars = 0;
  let doubleDollars = 0;

  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") {
      // Skip escaped character (e.g. \$ or \\)
      i += 1;
      continue;
    }
    if (s[i] === "$") {
      if (s[i + 1] === "$") {
        doubleDollars += 1;
        i += 1;
      } else {
        singleDollars += 1;
      }
    }
  }

  const balancedSingle = singleDollars % 2 === 0;
  const balancedDouble = doubleDollars % 2 === 0;
  const ok = balancedSingle && balancedDouble;
  return {
    ok,
    singleDollars,
    doubleDollars,
    issues: [
      ...(balancedSingle ? [] : ["Unbalanced inline LaTeX delimiter ($)"]),
      ...(balancedDouble ? [] : ["Unbalanced block LaTeX delimiter ($$)"]),
    ],
  };
}

export function checkOptionsFormat(question) {
  const qType = String(question?.questionType || question?.type || "MCQ_SINGLE").toUpperCase();
  if (qType === "NUMERICAL") {
    return { ok: true, issues: [] };
  }

  const options = Array.isArray(question?.options) ? question.options : [];
  if (options.length !== 4) {
    return { ok: false, issues: [`MCQ requires exactly 4 options, found ${options.length}`] };
  }

  const texts = options.map((opt) =>
    typeof opt === "object" && opt !== null ? String(opt.text ?? opt.label ?? "").trim() : String(opt ?? "").trim()
  );

  const emptyIdx = texts.findIndex((t) => t.length === 0);
  if (emptyIdx !== -1) {
    return { ok: false, issues: [`Option ${emptyIdx + 1} is empty`] };
  }

  const uniqueTexts = new Set(texts.map((t) => t.toLowerCase()));
  if (uniqueTexts.size < texts.length) {
    return { ok: false, issues: ["Duplicate option values detected"] };
  }

  return { ok: true, issues: [] };
}

export function checkNumericAnswer(answer) {
  if (answer === null || answer === undefined) {
    return { ok: false, value: null, issues: ["Numerical answer is missing"] };
  }
  const str = String(answer).trim();
  if (!str) {
    return { ok: false, value: null, issues: ["Numerical answer is empty"] };
  }
  if (!SAFE_NUMERIC_RE.test(str)) {
    return { ok: false, value: null, issues: ["Numerical answer contains disallowed characters"] };
  }

  const normalized = str
    .replace(/^\$+|\$+$/g, "")
    .replace(/\\frac\{([^}]+)\}\{([^}]+)\}/g, "($1)/($2)")
    .replace(/\\sqrt\{([^}]+)\}/g, "sqrt($1)")
    .replace(/\\pi\b/g, "pi")
    .trim();

  try {
    const val = evaluateMath(normalized);
    const num = typeof val === "number" ? val : Number(val?.valueOf?.());
    if (!Number.isFinite(num)) {
      return { ok: false, value: null, issues: ["Numerical answer did not evaluate to a finite number"] };
    }
    return { ok: true, value: num, issues: [] };
  } catch {
    return { ok: false, value: null, issues: [`Unable to evaluate numerical answer "${str}"`] };
  }
}

export function findDuplicates(candidate, existingQuestions = [], threshold = DUPLICATE_THRESHOLD) {
  const stem = String(candidate?.stem ?? candidate?.question ?? "").trim();
  if (!stem) return [];
  const candNums = extractNumericConstants(stem);
  const hasParent =
    candidate?.parentQuestionId !== null &&
    candidate?.parentQuestionId !== undefined &&
    String(candidate.parentQuestionId).trim() !== "";
  const matches = [];
  for (const existing of existingQuestions) {
    if (!existing) continue;
    if (candidate.id && existing.id && candidate.id === existing.id) continue;
    const otherStem = String(existing.stem ?? existing.question ?? "").trim();
    if (!otherStem) continue;
    const score = tokenSetRatio(stem, otherStem);
    if (score >= threshold) {
      const otherNums = extractNumericConstants(otherStem);
      const isNumericSwapVariant = hasParent || !numericListsEqual(candNums, otherNums);
      matches.push({
        id: existing.id || null,
        score,
        stem: otherStem.slice(0, 140),
        isNumericSwapVariant,
      });
    }
  }
  matches.sort((a, b) => b.score - a.score);
  return matches;
}

export function runStage1Checks(question, { existingQuestions = [], duplicateThreshold = DUPLICATE_THRESHOLD } = {}) {
  const issues = [];
  const warnings = [];
  let duplicateWarning = false;

  const stem = String(question?.stem ?? question?.question ?? "").trim();
  if (stem.length < 10) {
    issues.push("Question stem is too short (< 10 chars)");
  }

  const stemLatex = checkLatexBalanced(stem);
  issues.push(...stemLatex.issues);

  if (question?.solution) {
    const solLatex = checkLatexBalanced(question.solution);
    if (!solLatex.ok) issues.push(...solLatex.issues.map((i) => `Solution: ${i}`));
  }

  const optionsCheck = checkOptionsFormat(question);
  issues.push(...optionsCheck.issues);

  const qType = String(question?.questionType || question?.type || "MCQ_SINGLE").toUpperCase();
  const answer = question?.answer ?? question?.correctAnswer;
  if (qType === "NUMERICAL") {
    const numCheck = checkNumericAnswer(answer);
    issues.push(...numCheck.issues);
  } else {
    const letters = parseOptionLetters(answer, question?.options);
    if (letters.length === 0) {
      issues.push("MCQ answer does not map to any valid option letter (A-D)");
    } else if (qType === "MCQ_SINGLE" && letters.length > 1) {
      issues.push("MCQ_SINGLE must have exactly 1 correct option");
    }
    if (Array.isArray(question?.options)) {
      question.options.forEach((opt, idx) => {
        const txt = typeof opt === "object" && opt !== null ? opt.text : opt;
        const optLatex = checkLatexBalanced(txt);
        if (!optLatex.ok) issues.push(`Option ${idx + 1}: ${optLatex.issues.join(", ")}`);
      });
    }
  }

  const duplicates = findDuplicates(question, existingQuestions, duplicateThreshold);
  const blockingDuplicates = duplicates.filter((d) => !d.isNumericSwapVariant);
  if (blockingDuplicates.length > 0) {
    issues.push(
      `Potential duplicate (${blockingDuplicates[0].score}% match${blockingDuplicates[0].id ? ` with ${blockingDuplicates[0].id}` : ""})`
    );
  } else if (duplicates.length > 0) {
    duplicateWarning = true;
    warnings.push("numeric_swap_variant");
  }

  return {
    passed: issues.length === 0,
    issues,
    warnings,
    duplicateWarning,
    duplicateOf: duplicates[0]?.id || null,
    duplicateScore: duplicates[0]?.score || 0,
    duplicates,
  };
}

function answersAgree(question, solverAnswer) {
  const qType = String(question?.questionType || "MCQ_SINGLE").toUpperCase();
  if (qType === "NUMERICAL") {
    const expected = checkNumericAnswer(question.answer ?? question.correctAnswer);
    const predicted = checkNumericAnswer(solverAnswer);
    if (!expected.ok || !predicted.ok) return false;
    const tol = Number.isFinite(Number(question.numericTolerance)) ? Number(question.numericTolerance) : 0.05;
    return Math.abs(expected.value - predicted.value) <= tol;
  }
  const expLetters = parseOptionLetters(question.answer ?? question.correctAnswer, question.options);
  const predLetters = parseOptionLetters(solverAnswer, question.options);
  if (expLetters.length === 0 || predLetters.length === 0) return false;
  return expLetters.length === predLetters.length && expLetters.every((l) => predLetters.includes(l));
}

/**
 * Runs the full 3-stage verification pipeline on a batch of questions.
 * NEVER sends `answer` or `solution` to the blind Qwen verifier.
 */
export async function verifyQuestionBatch(questions = [], opts = {}) {
  const list = Array.isArray(questions) ? questions : [];
  const {
    existingQuestions = [],
    duplicateThreshold = DUPLICATE_THRESHOLD,
    skipStage2 = false,
    db = null,
    blindVerifyFn = blindVerifyWithQwen,
    apiKey = process.env.GROQ_API_KEY,
    verifierModel = process.env.PI_VERIFIER_MODEL || "qwen/qwen3.8-27b",
    nowIso = new Date().toISOString(),
  } = opts;

  // Stage 1 for all questions
  const stage1Results = list.map((q) =>
    runStage1Checks(q, { existingQuestions, duplicateThreshold })
  );

  // Stage 2 blind payload: strictly ONLY index, questionType, stem, options
  const blindCandidates = [];
  list.forEach((q, index) => {
    if (stage1Results[index].passed && !skipStage2) {
      const blindItem = buildBlindVerificationItem(q, index);
      assertNoPii(blindItem);
      blindCandidates.push(blindItem);
    }
  });

  let solverMap = new Map();
  if (blindCandidates.length > 0 && apiKey) {
    try {
      assertNoPii(blindCandidates);
      const blindOut = await blindVerifyFn(blindCandidates, {
        apiKey,
        model: verifierModel,
      });
      const results = Array.isArray(blindOut?.results) ? blindOut.results : [];
      for (const r of results) {
        if (typeof r?.index === "number") solverMap.set(r.index, r);
      }
    } catch {
      // Solver unavailable -> items stay UNCERTAIN for human review rather than crashing
    }
  }

  // Stage 3 outcome policy
  const outcomes = [];
  const reviewTasks = [];
  const modelEvaluations = [];
  const variantsToPersist = [];

  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    const s1 = stage1Results[i];
    const s2 = solverMap.get(i) || null;

    let status = "UNCERTAIN";
    let publicationStatus = "pending_review";
    let stage2Agreed = null;
    let notes = "";
    let predicted = null;
    let confidence = null;

    if (!s1.passed) {
      // Duplicate or structural failure -> FAILED
      status = "FAILED";
      publicationStatus = "rejected";
      notes = s1.issues.join("; ");
    } else if (skipStage2) {
      status = "UNCERTAIN";
      publicationStatus = "pending_review";
      notes = "Stage 1 passed; Stage 2 blind check skipped";
    } else if (!s2) {
      status = "UNCERTAIN";
      publicationStatus = "pending_review";
      notes = "Stage 1 passed; Stage 2 solver did not return a verdict";
    } else {
      predicted = s2.solvedAnswer !== undefined ? s2.solvedAnswer : s2.answer;
      const hasExplicitConfidence =
        s2.confidence !== undefined && s2.confidence !== null && Number.isFinite(Number(s2.confidence));
      confidence = hasExplicitConfidence ? Number(s2.confidence) : s2.isValid !== false ? 0.85 : 0.5;
      const hasNewSchemaPass = s2.solvedAnswer !== undefined && s2.isValid === true && !s2.ambiguityFlag;

      if (s2.isValid === false || s2.syllabusFit === false) {
        status = "FAILED";
        publicationStatus = "rejected";
        stage2Agreed =
          predicted !== undefined && predicted !== null && String(predicted).trim() !== ""
            ? answersAgree(q, predicted)
            : false;
        notes = s2.reason
          ? String(s2.reason)
          : s2.isValid === false
          ? "Blind verifier marked question invalid"
          : "Blind verifier flagged question as out of syllabus";
      } else if (s2.ambiguityFlag === true) {
        status = "UNCERTAIN";
        publicationStatus = "pending_review";
        stage2Agreed =
          predicted !== undefined && predicted !== null && String(predicted).trim() !== ""
            ? answersAgree(q, predicted)
            : null;
        notes = s2.reason ? String(s2.reason) : "Blind verifier flagged ambiguity";
      } else {
        stage2Agreed = answersAgree(q, predicted);
        if (stage2Agreed && confidence >= 0.65) {
          status = "PASSED";
          publicationStatus = "approved";
          notes = s2.reason ? String(s2.reason) : "Stage 1 passed and blind verifier agreed";
        } else if (!stage2Agreed && (confidence >= 0.85 || hasNewSchemaPass)) {
          status = "FAILED";
          publicationStatus = "rejected";
          notes = s2.reason
            ? String(s2.reason)
            : `Blind verifier disagreed with high confidence (${predicted})`;
        } else {
          status = "UNCERTAIN";
          publicationStatus = "pending_review";
          notes = s2.reason
            ? String(s2.reason)
            : stage2Agreed
            ? "Blind verifier agreed with low confidence"
            : `Blind verifier returned ${predicted} (disagreed with keyed answer)`;
        }
      }
    }

    const verification = {
      status,
      stage1Passed: s1.passed,
      stage1Issues: s1.issues,
      stage1Warnings: s1.warnings,
      duplicateWarning: s1.duplicateWarning,
      duplicateOf: s1.duplicateOf,
      duplicateScore: s1.duplicateScore,
      stage2Model: s2 ? verifierModel : "",
      stage2Answer: predicted !== undefined && predicted !== null ? String(predicted) : null,
      stage2Agreed,
      stage2Confidence: s2 ? confidence : null,
      stage2IsValid: s2 && typeof s2.isValid === "boolean" ? s2.isValid : null,
      stage2AmbiguityFlag: s2 && typeof s2.ambiguityFlag === "boolean" ? s2.ambiguityFlag : null,
      stage2SyllabusFit: s2 && typeof s2.syllabusFit === "boolean" ? s2.syllabusFit : null,
      stage2DifficultyEstimate: s2?.difficultyEstimate ? String(s2.difficultyEstimate) : null,
      stage2Reason: s2?.reason ? String(s2.reason) : "",
      notes,
      verifiedAt: nowIso,
    };

    const resolvedVariantId =
      status === "PASSED" || status === "UNCERTAIN"
        ? q.id
          ? String(q.id)
          : db
          ? generateVariantId(q)
          : null
        : q.id || null;

    const enrichedRights =
      status === "PASSED" || status === "UNCERTAIN"
        ? {
            ...(q.rights || {}),
            redistributionAllowed: q.rights?.redistributionAllowed !== false,
          }
        : q.rights;

    const updatedQuestion = {
      ...q,
      ...(resolvedVariantId ? { id: resolvedVariantId } : {}),
      ...(enrichedRights ? { rights: enrichedRights } : {}),
      ...(status === "PASSED" || status === "UNCERTAIN"
        ? {
            promotedToMasterId: q.promotedToMasterId ?? null,
            searchTokens: buildSearchTokensFallback(q, resolvedVariantId || ""),
            accuracyRate: computeAccuracyRateFallback(q),
          }
        : {}),
      verification,
      publicationStatus,
      updatedAt: nowIso,
    };

    outcomes.push({
      index: i,
      questionId: resolvedVariantId,
      status,
      publicationStatus,
      verification,
      question: updatedQuestion,
    });

    if (status === "PASSED" || status === "UNCERTAIN") {
      variantsToPersist.push({
        id: resolvedVariantId,
        doc: updatedQuestion,
      });
    }

    if (status === "UNCERTAIN") {
      reviewTasks.push({
        type: "ai_uncertain",
        collection: "question_variants",
        status: "open",
        questionId: resolvedVariantId,
        reason: notes,
        verification,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    } else if (status === "FAILED") {
      const evalDoc = sanitizeForLlm({
        questionId: q.id || null,
        model: q.source?.model || verifierModel,
        verifierModel: s2 ? verifierModel : "",
        outcome: "FAILED",
        stage1Passed: s1.passed,
        stage1Issues: s1.issues,
        stage1Warnings: s1.warnings,
        stage2Answer: verification.stage2Answer,
        stage2Agreed,
        notes,
        createdAt: nowIso,
      });
      modelEvaluations.push(evalDoc);
    }
  }

  // Persist variants (question_variants ONLY, never master questions), review_tasks, and model_evaluations
  if (db) {
    const variantsCol = db.collection("question_variants");
    for (const item of variantsToPersist) {
      if (item.id && typeof variantsCol.doc === "function") {
        await variantsCol.doc(String(item.id)).set(item.doc, { merge: true });
      } else if (typeof variantsCol.add === "function") {
        await variantsCol.add(item.doc);
      }
    }
    for (const task of reviewTasks) {
      await db.collection("review_tasks").add(task);
    }
    for (const evalDoc of modelEvaluations) {
      const safeEval = sanitizeForLlm(evalDoc);
      assertNoPii(safeEval);
      await db.collection("model_evaluations").add(safeEval);
    }
  }

  return {
    outcomes,
    reviewTasks,
    modelEvaluations,
    summary: {
      total: outcomes.length,
      passed: outcomes.filter((o) => o.status === "PASSED").length,
      uncertain: outcomes.filter((o) => o.status === "UNCERTAIN").length,
      failed: outcomes.filter((o) => o.status === "FAILED").length,
    },
  };
}

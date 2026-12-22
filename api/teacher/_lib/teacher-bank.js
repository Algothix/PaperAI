/**
 * Server-side helpers for teacher question bank submissions, blind-solve verification,
 * hash deduplication, and owner-moderated promotion into Paper AI's questionBank.
 *
 * Isolation rule: imports hashQuestion and saveVerifiedQuestions unchanged from api/_lib/bank.js
 * and blind-solve prompts/matcher unchanged from api/_lib/prompts.js.
 */
import { hashQuestion, saveVerifiedQuestions } from "../../_lib/bank.js";
import { callGemini } from "../../_lib/gemini.js";
import {
  VERIFY_RESPONSE_SCHEMA,
  getVerifySystemPrompt,
  buildVerificationPrompt,
  answersMatch,
} from "../../_lib/prompts.js";
import { TEACHER_COLLECTIONS } from "./teacher-config.js";
import { sha256Hex } from "./teacher-auth.js";
import { sanitizeDraftQuestion, validateQuestionsForPublish } from "./teacher-questions.js";

export const BANK_SUBMISSION_STATUSES = Object.freeze({
  PENDING_VERIFICATION: "pending_verification",
  PENDING_REVIEW: "pending_review",
  REJECTED_VERIFICATION: "rejected_verification",
  APPROVED: "approved",
  REJECTED: "rejected",
  WITHDRAWN: "withdrawn",
  REMOVED: "removed",
});

export function makeBankSubmissionId(ownerUid, questionHash) {
  return `bsub_${sha256Hex(`bsub:${ownerUid}:${questionHash}`).slice(0, 24)}`;
}

export function buildSubmissionSnapshot(rawQ = {}, testDoc = {}) {
  const cleanQ = sanitizeDraftQuestion(
    {
      ...rawQ,
      // Re-authored / edited teacher content should not bypass fresh bank verification
      origin: rawQ?.origin === "ai_verified" && rawQ?.verified ? "ai_verified" : rawQ?.origin || "manual",
    },
    0,
    null
  );
  const questionHash = hashQuestion(cleanQ.question);
  return {
    questionHash,
    snapshot: {
      exam: String(testDoc.exam || rawQ.exam || "jee").toLowerCase(),
      paper: testDoc.paper || null,
      classLevel: String(testDoc.classLevel || rawQ.classLevel || "12"),
      subject: cleanQ.subject,
      topic: cleanQ.topic,
      type: cleanQ.type,
      difficulty: cleanQ.difficulty,
      question: cleanQ.question,
      options: cleanQ.options,
      correctAnswer: cleanQ.correctAnswer,
      explanation: cleanQ.explanation,
      origin: cleanQ.origin,
    },
  };
}

/**
 * Runs blind-solve verification over a list of question snapshots using Paper AI's verifier prompt.
 * Never logs keys or question bodies; degrades cleanly to unavailable when no Gemini key is configured.
 */
export async function runBlindSolveBatch(
  questions = [],
  meta = {},
  { verifyFn = null, byok = null } = {}
) {
  const list = Array.isArray(questions) ? questions : [];
  if (list.length === 0) {
    return { ran: false, unavailableReason: "empty", results: [] };
  }

  const useByok = Boolean(byok?.hasKeyHeader && byok?.keyValid);
  const hasSharedKey = Boolean(String(process.env.GEMINI_API_KEY || "").trim());

  if (!verifyFn && !useByok && !hasSharedKey) {
    return {
      ran: false,
      unavailableReason: "no_gemini_key",
      results: list.map(() => ({ passed: false, status: "pending", reason: "Awaiting automated verification pass." })),
    };
  }

  const genFn = verifyFn || callGemini;
  const keyMode = useByok ? "byok" : "shared";
  const genOpts = {
    keyMode,
    apiKey: useByok ? byok.userKey : undefined,
    model: useByok ? byok.model : undefined,
    systemInstruction: getVerifySystemPrompt(meta.exam || "jee"),
    temperature: 0.1,
    timeoutMs: 20000,
    maxRetries: 1,
  };

  const out = list.map(() => ({
    passed: false,
    status: "failed",
    reason: "Did not pass independent blind-solve verification.",
  }));

  const chunkSize = 15;
  for (let start = 0; start < list.length; start += chunkSize) {
    const chunk = list.slice(start, start + chunkSize);
    try {
      const prompt = buildVerificationPrompt({ exam: meta.exam || "jee" }, chunk);
      const res = await genFn(prompt, VERIFY_RESPONSE_SCHEMA, genOpts);
      const items = Array.isArray(res?.results) ? res.results : [];
      const seenIndexes = new Set();

      for (const item of items) {
        const localIdx = Number(item?.index);
        if (!Number.isInteger(localIdx) || localIdx < 0 || localIdx >= chunk.length) continue;
        seenIndexes.add(localIdx);
        const q = chunk[localIdx];
        const verdict = String(item?.verdict || "").toLowerCase();
        if (verdict === "accept" && answersMatch(q, item?.solvedAnswer)) {
          out[start + localIdx] = { passed: true, status: "verified", reason: "" };
        } else {
          const reason = String(item?.reason || "Solved answer did not match claimed answer.")
            .replace(/<[^>]*>/g, "")
            .slice(0, 240);
          out[start + localIdx] = { passed: false, status: "failed", reason };
        }
      }

      for (let j = 0; j < chunk.length; j++) {
        if (!seenIndexes.has(j)) {
          out[start + j] = { passed: false, status: "pending", reason: "Verifier omitted this item." };
        }
      }
    } catch {
      return {
        ran: false,
        unavailableReason: "verifier_error",
        results: out.map((r) => (r.status === "verified" ? r : { passed: false, status: "pending", reason: "Verification pass deferred due to timeout." })),
      };
    }
  }

  return { ran: true, unavailableReason: null, results: out };
}

/**
 * Queues a test's validated questions into server-only bankSubmissions/{id}.
 * Never writes directly to questionBank; only verified items enter pending_review.
 */
export async function queueBankSubmissionsForTest({
  db,
  uid,
  testId,
  testDoc = {},
  questions = [],
  consentAt = Date.now(),
  nowMs = Date.now(),
  verifyFn = null,
  byok = null,
} = {}) {
  const result = {
    total: 0,
    queuedForReview: 0,
    pendingVerification: 0,
    rejectedVerification: 0,
    duplicateSkipped: 0,
    alreadyApprovedOrPending: 0,
  };

  if (!db || !uid || !testId || !Array.isArray(questions) || questions.length === 0) {
    return result;
  }

  const seenHashes = new Set();
  const candidates = [];
  for (const q of questions) {
    const built = buildSubmissionSnapshot(q, testDoc);
    if (!built.snapshot.question || seenHashes.has(built.questionHash)) {
      result.duplicateSkipped += 1;
      continue;
    }
    seenHashes.add(built.questionHash);
    candidates.push({
      subId: makeBankSubmissionId(uid, built.questionHash),
      ...built,
    });
  }
  result.total = candidates.length;
  if (candidates.length === 0) return result;

  // Check existing submissions and existing questionBank hashes
  const toVerify = [];
  for (const cand of candidates) {
    const [existingBankSnap, existingSubSnap] = await Promise.all([
      db.collection("questionBank").doc(cand.questionHash).get().catch(() => null),
      db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).doc(cand.subId).get().catch(() => null),
    ]);

    if (existingBankSnap?.exists) {
      result.duplicateSkipped += 1;
      continue;
    }
    if (existingSubSnap?.exists) {
      const prevStatus = existingSubSnap.data()?.status;
      if (
        prevStatus === BANK_SUBMISSION_STATUSES.APPROVED ||
        prevStatus === BANK_SUBMISSION_STATUSES.PENDING_REVIEW
      ) {
        result.alreadyApprovedOrPending += 1;
        continue;
      }
    }
    toVerify.push(cand);
  }

  if (toVerify.length === 0) return result;

  const verifyOut = await runBlindSolveBatch(
    toVerify.map((c) => c.snapshot),
    { exam: testDoc.exam || "jee" },
    { verifyFn, byok }
  );

  for (let i = 0; i < toVerify.length; i++) {
    const cand = toVerify[i];
    const vr = verifyOut.results[i] || { passed: false, status: "pending", reason: "Awaiting verification." };
    let status = BANK_SUBMISSION_STATUSES.PENDING_VERIFICATION;
    if (vr.passed) {
      status = BANK_SUBMISSION_STATUSES.PENDING_REVIEW;
      result.queuedForReview += 1;
    } else if (vr.status === "failed") {
      status = BANK_SUBMISSION_STATUSES.REJECTED_VERIFICATION;
      result.rejectedVerification += 1;
    } else {
      result.pendingVerification += 1;
    }

    await db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).doc(cand.subId).set({
      subId: cand.subId,
      ownerUid: uid,
      testId,
      testTitle: String(testDoc.title || "Untitled Test").slice(0, 120),
      questionHash: cand.questionHash,
      snapshot: cand.snapshot,
      status,
      verificationStatus: vr.status,
      verificationReason: vr.reason || "",
      showAuthorName: false,
      removalRequested: false,
      removalReason: "",
      bankConsentAt: consentAt || nowMs,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
  }

  return result;
}

/**
 * Promotes a verified, owner-reviewed bank submission into Paper AI's questionBank
 * through the existing unchanged saveVerifiedQuestions helper, deduplicated by hash,
 * then adds neutral source:'teacher' metadata without exposing teacher identity.
 */
export async function promoteSubmissionToBank({
  db,
  subId,
  submissionDoc,
  edits = null,
  reviewerEmail = "owner",
  reviewNote = "",
  nowMs = Date.now(),
} = {}) {
  const baseSnap = submissionDoc?.snapshot || {};
  const mergedInput = edits && typeof edits === "object"
    ? {
        ...baseSnap,
        subject: edits.subject ?? baseSnap.subject,
        topic: edits.topic ?? baseSnap.topic,
        type: edits.type ?? baseSnap.type,
        difficulty: edits.difficulty ?? baseSnap.difficulty,
        question: edits.question ?? baseSnap.question,
        options: Array.isArray(edits.options) ? edits.options : baseSnap.options,
        correctAnswer: edits.correctAnswer ?? baseSnap.correctAnswer,
        explanation: edits.explanation ?? baseSnap.explanation,
        origin: "edited",
      }
    : baseSnap;

  const cleanQ = sanitizeDraftQuestion(mergedInput, 0, null);
  const valCheck = validateQuestionsForPublish([cleanQ]);
  if (!valCheck.ok) {
    return { ok: false, status: 400, error: valCheck.error };
  }

  const finalHash = hashQuestion(cleanQ.question);
  const existingBank = await db.collection("questionBank").doc(finalHash).get();
  if (existingBank.exists) {
    // Deduplicate by hash without overwriting an already-accepted bank question
    await db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).doc(subId).set(
      {
        status: BANK_SUBMISSION_STATUSES.APPROVED,
        questionHash: finalHash,
        bankQuestionId: finalHash,
        duplicateOfExisting: true,
        reviewNote,
        reviewedBy: reviewerEmail,
        reviewedAt: nowMs,
        updatedAt: nowMs,
      },
      { merge: true }
    );
    return { ok: true, bankQuestionId: finalHash, duplicate: true };
  }

  const savedIds = await saveVerifiedQuestions(
    db,
    [
      {
        subject: cleanQ.subject,
        topic: cleanQ.topic,
        type: cleanQ.type,
        difficulty: cleanQ.difficulty,
        question: cleanQ.question,
        options: cleanQ.options,
        correctAnswer: cleanQ.correctAnswer,
        explanation: cleanQ.explanation,
      },
    ],
    {
      exam: baseSnap.exam || "jee",
      classStd: baseSnap.classLevel || "12",
      difficulty: cleanQ.difficulty,
    }
  );

  const bankQuestionId = savedIds[0] || finalHash;
  await db.collection("questionBank").doc(bankQuestionId).set(
    {
      source: "teacher",
      teacherSubmissionId: subId,
      showAuthorName: false,
      approvedAt: nowMs,
    },
    { merge: true }
  );

  await db.collection(TEACHER_COLLECTIONS.BANK_SUBMISSIONS).doc(subId).set(
    {
      status: BANK_SUBMISSION_STATUSES.APPROVED,
      questionHash: finalHash,
      bankQuestionId,
      duplicateOfExisting: false,
      snapshot: {
        ...baseSnap,
        subject: cleanQ.subject,
        topic: cleanQ.topic,
        type: cleanQ.type,
        difficulty: cleanQ.difficulty,
        question: cleanQ.question,
        options: cleanQ.options,
        correctAnswer: cleanQ.correctAnswer,
        explanation: cleanQ.explanation,
      },
      reviewNote,
      reviewedBy: reviewerEmail,
      reviewedAt: nowMs,
      updatedAt: nowMs,
    },
    { merge: true }
  );

  return { ok: true, bankQuestionId, duplicate: false };
}

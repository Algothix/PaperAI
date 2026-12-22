/**
 * Zero-Trust Guest Attempt & Strict Exam Lifecycle Library for Teacher Platform.
 * - Opaque per-attempt question/option IDs (prevents cross-attempt key mapping)
 * - Answer/explanation stripping via api/_lib/exam-engine.js
 * - Privacy-minimized whitelisted result documents & aggregate class question stats
 * - One-way SHA-256 token tombstones & attempt-token verification
 */
import crypto from "node:crypto";
import {
  stripSecretsFromValue,
  shufflePaperForStudent,
  buildWatermarkMeta,
  mergeViolations,
  evaluateIntegrityFlags,
  mergePerQuestionTimeSec,
} from "../../_lib/exam-engine.js";
import {
  TEACHER_COLLECTIONS,
  TEACHER_COOKIE_PREFIX,
  TEACHER_FAST_QUESTION_THRESHOLD_MS,
  TEACHER_HEARTBEAT_GAP_MS,
  TEACHER_RESULT_RETENTION_MS,
  TEACHER_STATUSES,
  TEACHER_VIOLATION_MAX_STRIKES,
  isTurnstileRequired,
} from "./teacher-config.js";
import {
  hmacSha256Hex,
  sha256Hex,
  timingSafeHashEqual,
  generateOpaqueToken,
  parseCookies,
} from "./teacher-auth.js";
import { normalizeEmail } from "./teacher-validators.js";
import { scoreTeacherPaper } from "./teacher-scoring.js";

const LETTER_OPTS = ["A", "B", "C", "D", "E"];

export function canonicalizeEmailForLock(email) {
  const norm = normalizeEmail(email);
  const atIdx = norm.indexOf("@");
  if (atIdx <= 0) return norm;
  const local = norm.slice(0, atIdx);
  const domain = norm.slice(atIdx + 1);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    const cleanLocal = local.split("+")[0].replace(/\./g, "");
    return `${cleanLocal}@gmail.com`;
  }
  return norm;
}

export function emailResultDocId(email) {
  const canon = canonicalizeEmailForLock(email);
  return hmacSha256Hex("email", canon);
}

export function normalizeDuplicateNameKey(name) {
  return String(name || "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function attemptTokenHash(rawToken) {
  const t = String(rawToken || "").trim();
  if (!t) return "";
  return sha256Hex(`att:${t}`);
}

export function resultTokenHash(rawToken) {
  const t = String(rawToken || "").trim();
  if (!t) return "";
  return sha256Hex(`res:${t}`);
}

export function testCookieName(testId) {
  return `${TEACHER_COOKIE_PREFIX}${sha256Hex(`cookie:${testId}`).slice(0, 16)}`;
}

export function extractAttemptToken(req, testId) {
  if (!testId) return "";
  const cookies = parseCookies(req);
  return String(cookies?.[testCookieName(testId)] || "").trim();
}

export function extractCookieTokenForTest(req, testId) {
  if (!testId) return "";
  const cookies = parseCookies(req);
  return String(cookies?.[testCookieName(testId)] || "").trim();
}

export async function verifyTurnstileIfEnabled(token, remoteIp = "") {
  if (!isTurnstileRequired()) {
    return { ok: true };
  }
  const secret = String(process.env.TURNSTILE_SECRET_KEY || "").trim();
  const cleanToken = String(token || "").trim();
  if (!cleanToken) {
    return { ok: false, error: "Complete the verification check before starting." };
  }
  try {
    const form = new URLSearchParams();
    form.set("secret", secret);
    form.set("response", cleanToken);
    if (remoteIp) form.set("remoteip", remoteIp);

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    let data = null;
    try {
      const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        body: form,
        redirect: "error",
        signal: ctrl.signal,
      });
      data = await res.json();
    } finally {
      clearTimeout(timer);
    }
    if (data?.success) return { ok: true };
    return { ok: false, error: "Bot verification failed. Refresh and try again." };
  } catch {
    return { ok: false, error: "Could not reach bot verification service." };
  }
}

/**
 * Look up a published test by shareCode and verify teacher is still approved & link enabled.
 * Always returns null on missing/disabled/suspended so callers emit uniform 404 responses.
 */
export async function resolvePublishedTestByCode(db, rawCode) {
  const code = String(rawCode || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{10,24}$/.test(code)) {
    return null;
  }

  const codeSnap = await db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(code).get();
  if (!codeSnap.exists) return null;
  const codeData = codeSnap.data() || {};
  if (codeData.linkEnabled === false || !codeData.testId) return null;

  const testId = codeData.testId;
  const [paperSnap, testSnap] = await Promise.all([
    db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId).get(),
    db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId).get(),
  ]);
  if (!paperSnap.exists || !testSnap.exists) return null;

  const paper = paperSnap.data() || {};
  const testDoc = testSnap.data() || {};
  if (paper.linkEnabled === false || testDoc.linkEnabled === false || testDoc.status === "archived") {
    return null;
  }

  const teacherSnap = await db.collection(TEACHER_COLLECTIONS.TEACHERS).doc(paper.ownerUid).get().catch(() => null);
  const teacherData = teacherSnap?.exists ? teacherSnap.data() || {} : { name: paper.teacherName || "Educator" };
  if (
    teacherData.status === TEACHER_STATUSES.SUSPENDED ||
    teacherData.status === TEACHER_STATUSES.REJECTED
  ) {
    return null;
  }

  return {
    code,
    testId,
    paper,
    testDoc,
    teacher: teacherData,
  };
}

/**
 * Build opaque per-attempt questions array with zero answer/solution/canonical-id leakage.
 */
export function buildOpaqueAttemptPaper({ paper, sessionId, guestName, guestEmail }) {
  const canonicalQuestions = (Array.isArray(paper.questions) ? paper.questions : []).map((q, i) => ({
    ...q,
    bankId: q.qId || `q_${i}`,
  }));
  const canonicalById = new Map(canonicalQuestions.map((q) => [q.bankId, q]));

  const shuffled = shufflePaperForStudent({
    questions: canonicalQuestions,
    seedStr: crypto.randomBytes(16).toString("hex"),
    examKey: paper.exam || "jee",
  });

  const qIndexByOpaqueId = {};
  const optionMappingByQIdx = {};

  const publicQuestions = shuffled.publicQuestions.map((q, idx) => {
    const opaqueQId = `oq_${sha256Hex(`${sessionId}:q:${idx}:${q.bankId || idx}`).slice(0, 12)}`;
    qIndexByOpaqueId[opaqueQId] = idx;

    const cleanOpts = Array.isArray(q.options)
      ? q.options.map((optText, optIdx) => ({
          id: LETTER_OPTS[optIdx] || String(optIdx),
          opaqueOptId: `oo_${sha256Hex(`${sessionId}:o:${idx}:${optIdx}`).slice(0, 8)}`,
          text: String(optText ?? ""),
        }))
      : [];

    optionMappingByQIdx[String(idx)] = cleanOpts.map((o) => o.opaqueOptId);

    return stripSecretsFromValue({
      qId: opaqueQId,
      index: idx,
      subject: q.subject,
      topic: q.topic,
      type: q.type,
      difficulty: q.difficulty,
      question: q.question,
      options: cleanOpts.map((o) => o.text),
      optionIds: cleanOpts.map((o) => o.opaqueOptId),
    });
  });

  const keyEntries = shuffled.keyEntries.map((ke, idx) => {
    const origMatch = canonicalById.get(ke.bankId) || {};
    return {
      ...ke,
      opaqueQId: publicQuestions[idx]?.qId,
      canonicalQId: ke.bankId || `q_${idx}`,
      marksOverride: origMatch.marksOverride ?? null,
      options: shuffled.publicQuestions[idx]?.options || [],
    };
  });

  const watermark = buildWatermarkMeta(guestName, guestEmail, sessionId);

  return {
    publicQuestions,
    keyEntries,
    qIndexByOpaqueId,
    sectionOrder: shuffled.sectionOrder,
    watermark,
  };
}

/**
 * Validate incoming answers strictly against opaqueQIds or 0..N-1 indexes belonging ONLY to this attempt.
 * Rejects any forged/unknown question key.
 */
export function validateAndNormalizeAttemptAnswers(rawAnswers, sessionDoc) {
  if (rawAnswers === undefined || rawAnswers === null) {
    return { ok: true, answers: {} };
  }
  if (typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) {
    return { ok: false, error: "Invalid answers payload format." };
  }

  const qCount = Math.max(0, Number(sessionDoc?.questionCount) || 0);
  const opaqueMap = sessionDoc?.qIndexByOpaqueId || {};
  const normalized = {};

  for (const [rawKey, rawVal] of Object.entries(rawAnswers)) {
    let idx = null;
    if (Object.prototype.hasOwnProperty.call(opaqueMap, rawKey)) {
      idx = Number(opaqueMap[rawKey]);
    } else if (/^\d+$/.test(rawKey)) {
      const n = Number(rawKey);
      if (Number.isInteger(n) && n >= 0 && n < qCount) idx = n;
    }

    if (idx === null || !Number.isInteger(idx) || idx < 0 || idx >= qCount) {
      return { ok: false, error: `Unknown question identifier rejected: ${String(rawKey).slice(0, 32)}` };
    }

    if (rawVal === null || rawVal === undefined || rawVal === "") continue;
    const cleanVal = String(rawVal).trim().slice(0, 64);
    normalized[String(idx)] = cleanVal;
  }

  return { ok: true, answers: normalized };
}

export function getScoreBucketIndex(scorePct) {
  const clamped = Math.max(0, Math.min(100, Number(scorePct) || 0));
  return Math.min(19, Math.floor(clamped / 5));
}

function buildNeutralIntegrityLabel({
  scoreResult = {},
  perQuestionTimeSec = {},
  violations = {},
  heartbeatAnomalies = 0,
  elapsedMs = 0,
}) {
  const engineEval = evaluateIntegrityFlags({
    scoreResult,
    perQuestionTimeSec,
    violations,
    elapsedMs,
  });

  const attempted = Array.isArray(scoreResult?.perQuestion)
    ? scoreResult.perQuestion.filter((p) => p && p.result !== "skipped")
    : [];
  let implausiblyFastCorrect = 0;
  for (const pq of attempted) {
    const tSec = Number(perQuestionTimeSec?.[String(pq.index)] || 0);
    if (pq.result === "correct" && tSec > 0 && tSec < TEACHER_FAST_QUESTION_THRESHOLD_MS / 1000) {
      implausiblyFastCorrect += 1;
    }
  }

  const totalViolations = Number(violations?.total) || 0;
  if (
    engineEval.held ||
    totalViolations >= TEACHER_VIOLATION_MAX_STRIKES ||
    heartbeatAnomalies >= 2 ||
    (attempted.length >= 4 && implausiblyFastCorrect / attempted.length >= 0.75)
  ) {
    return totalViolations >= TEACHER_VIOLATION_MAX_STRIKES ? "flagged" : "verification_pending";
  }
  return "verified";
}

/**
 * Idempotently finalize & grade an attempt on the server, persist whitelisted result summary,
 * update class aggregate question stats, record tombstone, and DELETE transient session + answers.
 */
export async function finalizeTeacherAttempt(
  db,
  {
    testId,
    sessionId,
    sessionDoc,
    keyDoc,
    candidateAnswers = null,
    timeSecMap = null,
    violationsDelta = null,
    nowMs = Date.now(),
  } = {}
) {
  const emailHash = sessionDoc?.emailHash;
  const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
  const resultRef = testRef.collection("results").doc(emailHash);
  const statsRef = testRef.collection("stats").doc("summary");
  const sessionRef = db.collection(TEACHER_COLLECTIONS.EXAM_SESSIONS).doc(sessionId);
  const keyRef = db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(sessionId);
  const tombstoneRef = db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`tomb_${sessionDoc.attemptTokenHash}`);

  // Check if already finalized via tombstone or result document
  const existingTomb = await tombstoneRef.get();
  if (existingTomb.exists) {
    const td = existingTomb.data() || {};
    return {
      alreadyFinalized: true,
      resultsReleaseAt: td.resultsReleaseAt || sessionDoc.resultsReleaseAt,
      submittedAt: td.submittedAt || nowMs,
      resultToken: null,
    };
  }

  const finalAnswers = candidateAnswers !== null ? candidateAnswers : sessionDoc.answers || {};
  const mergedTime = mergePerQuestionTimeSec(
    sessionDoc.perQuestionTimeSec || {},
    timeSecMap || {},
    Math.max(200, Number(sessionDoc.questionCount) || 180)
  );
  const mergedViolations = violationsDelta
    ? mergeViolations(sessionDoc.violations || {}, violationsDelta, nowMs)
    : sessionDoc.violations || { total: 0, tabSwitch: 0, fullscreenExit: 0, blur: 0, pasteAttempt: 0, shortcut: 0 };

  const graded = scoreTeacherPaper(
    keyDoc.exam || "jee",
    keyDoc.entries || [],
    finalAnswers,
    keyDoc.marking || {}
  );

  const startedAt = Number(sessionDoc.startedAt) || nowMs;
  const effectiveEndMs = Math.min(nowMs, Number(sessionDoc.deadlineAt) || nowMs);
  const elapsedMs = Math.max(1000, effectiveEndMs - startedAt);
  const timeTakenSec = Math.round(elapsedMs / 1000);

  const integrityLabel = buildNeutralIntegrityLabel({
    scoreResult: graded,
    perQuestionTimeSec: mergedTime,
    violations: mergedViolations,
    heartbeatAnomalies: Number(sessionDoc.heartbeatAnomalies) || 0,
    elapsedMs,
  });

  const rawResultToken = generateOpaqueToken(24);
  const resHash = resultTokenHash(rawResultToken);
  const expireAt = nowMs + TEACHER_RESULT_RETENTION_MS;

  // Duplicate-name heuristic across distinct emails (single equality filter, no composite index needed)
  const normName = normalizeDuplicateNameKey(sessionDoc.guestName);
  let possibleDuplicate = false;
  if (normName) {
    const dupSnap = await testRef
      .collection("results")
      .where("normalizedName", "==", normName)
      .limit(3)
      .get()
      .catch(() => null);
    for (const d of dupSnap?.docs || []) {
      if (d.id !== emailHash) {
        possibleDuplicate = true;
        break;
      }
    }
  }

  const whitelistedResultDoc = {
    name: sessionDoc.guestName || "Student",
    normalizedName: normName,
    email: sessionDoc.guestEmail || "",
    score: graded.score,
    maxMarks: graded.maxMarks,
    scorePct: graded.scorePct,
    correct: graded.correct,
    wrong: graded.wrong,
    unattempted: graded.skipped,
    subjectMarks: graded.subjectBreakdown,
    timeTakenSec,
    violationCounts: {
      total: Number(mergedViolations.total) || 0,
      tabSwitch: Number(mergedViolations.tabSwitch) || 0,
      fullscreenExit: Number(mergedViolations.fullscreenExit) || 0,
      blur: Number(mergedViolations.blur) || 0,
      pasteAttempt: Number(mergedViolations.pasteAttempt) || 0,
      shortcut: Number(mergedViolations.shortcut) || 0,
      heartbeatGaps: Number(sessionDoc.heartbeatAnomalies) || 0,
    },
    integrityLabel,
    submittedAt: nowMs,
    resultTokenHash: resHash,
    possibleDuplicate,
    teacherNote: "",
    expireAt,
  };

  const resultLookupRef = db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`resptr_${resHash}`);
  const activeLockRef = db.collection(TEACHER_COLLECTIONS.EXAM_KEYS).doc(`lock_${testId}_${emailHash}`);
  let txFinalized = true;

  await db.runTransaction(async (tx) => {
    const [tSnap, sSnap, existResSnap] = await Promise.all([
      tx.get(testRef),
      tx.get(statsRef),
      tx.get(resultRef),
    ]);

    if (existResSnap.exists) {
      txFinalized = false;
      tx.delete(activeLockRef);
      tx.delete(sessionRef);
      tx.delete(keyRef);
      return;
    }

    const tDoc = tSnap.exists ? tSnap.data() || {} : {};
    const prevCounts = tDoc.counts || {};
    const prevSubmitted = Math.max(0, Number(prevCounts.submitted) || 0);
    const prevScorePctSum = Number(prevCounts.scorePctSum) || 0;

    const prevStats = sSnap.exists ? sSnap.data() || {} : {};
    const qStats = { ...(prevStats.questions || {}) };
    const histogram = Array.isArray(prevStats.histogram) && prevStats.histogram.length === 20
      ? [...prevStats.histogram]
      : new Array(20).fill(0);
    histogram[getScoreBucketIndex(graded.scorePct)] += 1;

    // Update aggregate counters per canonical question (never per-student!)
    const keyList = Array.isArray(keyDoc.entries) ? keyDoc.entries : [];
    for (let idx = 0; idx < keyList.length; idx++) {
      const ke = keyList[idx];
      const pq = graded.perQuestion[idx];
      const cqId = ke.canonicalQId || `q_${idx}`;
      if (cqId === "__proto__" || cqId === "constructor" || cqId === "prototype") continue;
      const cur = (Object.hasOwn(qStats, cqId) ? qStats[cqId] : null) || {
        qId: cqId,
        subject: ke.subject,
        topic: ke.topic,
        correct: 0,
        wrong: 0,
        skipped: 0,
        totalTimeSec: 0,
        optionCounts: {},
      };

      if (pq?.result === "correct") cur.correct += 1;
      else if (pq?.result === "wrong") cur.wrong += 1;
      else cur.skipped += 1;

      cur.totalTimeSec += Math.round(Number(mergedTime?.[String(idx)] || 0));

      // Map shuffled option index back to canonical letter A..E using optionOrder if shuffled
      if (ke.type !== "NUMERICAL" && pq?.result !== "skipped") {
        const pickedStr = String(finalAnswers?.[String(idx)] || "").toUpperCase();
        const pickedLetters = pickedStr.split(",").map((s) => s.trim()).filter(Boolean);
        for (const shownLetter of pickedLetters) {
          const shownIdx = LETTER_OPTS.indexOf(shownLetter);
          const origIdx = Array.isArray(ke.optionOrder) && shownIdx >= 0 ? ke.optionOrder[shownIdx] : shownIdx;
          const canonicalLetter = LETTER_OPTS[origIdx] || shownLetter;
          if (canonicalLetter && !["__proto__", "constructor", "prototype"].includes(canonicalLetter)) {
            const prevOpt = Object.hasOwn(cur.optionCounts, canonicalLetter) ? cur.optionCounts[canonicalLetter] : 0;
            cur.optionCounts[canonicalLetter] = prevOpt + 1;
          }
        }
      }

      qStats[cqId] = cur;
    }

    tx.set(resultRef, whitelistedResultDoc);
    tx.set(statsRef, {
      attempts: (Number(prevStats.attempts) || 0) + 1,
      scoreSum: Number(((Number(prevStats.scoreSum) || 0) + graded.score).toFixed(2)),
      highestScore: Math.max(Number(prevStats.highestScore ?? -Infinity), graded.score),
      lowestScore: Math.min(Number(prevStats.lowestScore ?? Infinity), graded.score),
      totalTimeSec: (Number(prevStats.totalTimeSec) || 0) + timeTakenSec,
      histogram,
      questions: qStats,
      updatedAt: nowMs,
    });
    tx.set(
      testRef,
      {
        counts: {
          ...prevCounts,
          started: Math.max(prevSubmitted + 1, Number(prevCounts.started) || 0),
          submitted: prevSubmitted + 1,
          scorePctSum: Number((prevScorePctSum + graded.scorePct).toFixed(2)),
        },
        updatedAt: nowMs,
      },
      { merge: true }
    );
    tx.set(resultLookupRef, {
      isResultPointer: true,
      testId,
      emailHash,
      resultsReleaseAt: sessionDoc.resultsReleaseAt,
      expireAt,
    });
    tx.set(tombstoneRef, {
      isTombstone: true,
      testId,
      emailHash,
      resultTokenHash: resHash,
      submittedAt: nowMs,
      resultsReleaseAt: sessionDoc.resultsReleaseAt,
      expireAt,
    });
    // DELETE transient session, lock, & keys holding student answers
    tx.delete(activeLockRef);
    tx.delete(sessionRef);
    tx.delete(keyRef);
  });

  if (!txFinalized) {
    return {
      alreadyFinalized: true,
      resultsReleaseAt: sessionDoc.resultsReleaseAt,
      submittedAt: nowMs,
      resultToken: null,
    };
  }

  return {
    alreadyFinalized: false,
    resultsReleaseAt: sessionDoc.resultsReleaseAt,
    submittedAt: nowMs,
    resultToken: rawResultToken,
  };
}

export function computeExpectedHeartbeatAnomalies(prevLastAt, nowMs) {
  if (!prevLastAt) return 0;
  return nowMs - Number(prevLastAt) > TEACHER_HEARTBEAT_GAP_MS ? 1 : 0;
}

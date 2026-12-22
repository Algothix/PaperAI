/**
 * POST /api/teacher/teacher-test-publish
 * Validates a teacher's draft questions, schedule window, marking scheme, and access mode,
 * freezes an immutable server-only answer-key snapshot in testPapers/{testId},
 * and mints an unguessable 10+ character shareCode in shareCodes/{code}.
 */
import { authenticateTeacher, sendJson } from "../_lib/teacher-auth.js";
import {
  TEACHER_COLLECTIONS,
  TEACHER_TEST_STATUSES,
  TEACHER_ACCESS_MODES,
  TEACHER_MAX_QUESTIONS_PER_TEST,
  TEACHER_DEFAULT_TIMEZONE,
} from "../_lib/teacher-config.js";
import { cleanPlainText } from "../_lib/teacher-validators.js";
import {
  SAFE_TEST_ID_RE,
  computeResultsReleaseAt,
  formatTeacherTestSummary,
} from "../_lib/teacher-tests.js";
import { sanitizeDraftQuestion, validateQuestionsForPublish } from "../_lib/teacher-questions.js";
import { sanitizeMarkingScheme, computeMaxMarksForQuestions } from "../_lib/teacher-scoring.js";
import {
  generateUniqueShareCode,
  sanitizeLivePin,
  hashLivePin,
} from "../_lib/teacher-invites.js";
import { queueBankSubmissionsForTest } from "../_lib/teacher-bank.js";
import { runTeacherWithIdempotency } from "../_lib/teacher-idempotency.js";

const ACCESS_SET = new Set(Object.values(TEACHER_ACCESS_MODES));

export async function runTeacherTestPublish({
  db,
  uid,
  userEmail = "",
  headers = {},
  body = {},
  nowMs = Date.now(),
  verifyFn = null,
} = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const testId = String(body?.testId || "").trim();
  if (!SAFE_TEST_ID_RE.test(testId)) {
    return { status: 400, body: { error: "Valid testId is required to publish." } };
  }

  return runTeacherWithIdempotency({
    db,
    uid,
    route: "teacher-test-publish",
    headers,
    body,
    payloadForHash: {
      testId,
      title: body?.title,
      accessMode: body?.accessMode,
      window: body?.window || { opensAt: body?.opensAt, closesAt: body?.closesAt, hardStop: body?.hardStop },
      settings: body?.settings || null,
      marking: body?.marking || null,
      saveToBank: body?.saveToBank,
      bankConsent: body?.bankConsent,
      releaseAnswerKey: body?.releaseAnswerKey,
    },
    nowMs,
    executeFn: async () => {

  const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
  const [snap, qSnap, teacherSnap] = await Promise.all([
    testRef.get(),
    testRef.collection("questions").limit(TEACHER_MAX_QUESTIONS_PER_TEST + 20).get(),
    db.collection(TEACHER_COLLECTIONS.TEACHERS).doc(uid).get(),
  ]);

  if (!snap.exists) {
    return { status: 404, body: { error: "Test draft not found." } };
  }

  const testDoc = snap.data() || {};
  if (testDoc.ownerUid !== uid) {
    return { status: 403, body: { error: "You do not have permission to publish this test." } };
  }
  if (testDoc.status === TEACHER_TEST_STATUSES.ARCHIVED) {
    return { status: 400, body: { error: "Unarchive this test before publishing." } };
  }
  if (Number(testDoc.counts?.started) > 0) {
    return {
      status: 409,
      body: {
        code: "TEST_LOCKED_AFTER_ATTEMPTS",
        error: "Cannot re-publish after students have already started attempts.",
      },
    };
  }

  const rawQuestions = (qSnap?.docs || [])
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));

  const questions = rawQuestions.map((q, idx) => sanitizeDraftQuestion(q, idx, q));
  const qCheck = validateQuestionsForPublish(questions);
  if (!qCheck.ok) {
    return { status: 400, body: { error: qCheck.error } };
  }

  const title = cleanPlainText(body?.title ?? testDoc.title ?? "", { maxLen: 120 });
  if (title.length < 3) {
    return { status: 400, body: { error: "Enter a test title (at least 3 characters) before publishing." } };
  }

  const instructions = cleanPlainText(body?.instructions ?? testDoc.settings?.instructions ?? "", {
    maxLen: 2000,
    singleLine: false,
  });

  const durSecRaw = body?.durationMin !== undefined
    ? Math.round(Number(body.durationMin) * 60)
    : Number(testDoc.settings?.durationSec) || 3600;
  const durationSec = Math.max(5 * 60, Math.min(240 * 60, Number.isFinite(durSecRaw) ? durSecRaw : 3600));

  const winInput = body?.window && typeof body.window === "object" ? body.window : testDoc.window || {};
  const opensAt = Number(winInput.opensAt);
  const closesAt = Number(winInput.closesAt);
  const hardStop = Boolean(winInput.hardStop);
  const tz = cleanPlainText(winInput.tz || TEACHER_DEFAULT_TIMEZONE, { maxLen: 64 }) || TEACHER_DEFAULT_TIMEZONE;

  if (!Number.isFinite(opensAt) || !Number.isFinite(closesAt)) {
    return { status: 400, body: { error: "Valid opensAt and closesAt schedule timestamps are required." } };
  }
  if (closesAt <= nowMs) {
    return { status: 400, body: { error: "Closing time must be in the future." } };
  }
  if (closesAt <= opensAt) {
    return { status: 400, body: { error: "Closing time must be after opening time." } };
  }
  if (closesAt - opensAt < durationSec * 1000) {
    return {
      status: 400,
      body: {
        error: `Active window must be at least as long as the test duration (${Math.round(durationSec / 60)} minutes).`,
      },
    };
  }

  const resultsReleaseAt = computeResultsReleaseAt({ closesAt, durationSec, hardStop });

  const requestedAccessMode = String(body?.accessMode || testDoc.accessMode || TEACHER_ACCESS_MODES.OPEN)
    .trim()
    .toLowerCase();
  const accessMode = ACCESS_SET.has(requestedAccessMode) ? requestedAccessMode : TEACHER_ACCESS_MODES.OPEN;
  const needsPin = accessMode === TEACHER_ACCESS_MODES.PIN || accessMode === TEACHER_ACCESS_MODES.INVITE_PIN;

  let pinHash = "";
  let pinDeadlineAt = null;
  if (needsPin) {
    const cleanPin = sanitizeLivePin(body?.livePin);
    if (cleanPin) {
      pinHash = hashLivePin(cleanPin);
    } else if (testDoc.pinConfig?.pinHash) {
      pinHash = testDoc.pinConfig.pinHash;
    } else {
      return {
        status: 400,
        body: { error: "Enter a 4 to 8 character Live PIN (letters/digits) when Live PIN mode is enabled." },
      };
    }

    const rawPinDeadline = Number(body?.pinDeadlineAt ?? testDoc.pinConfig?.deadlineAt ?? closesAt);
    pinDeadlineAt = Number.isFinite(rawPinDeadline)
      ? Math.max(opensAt + 60 * 1000, Math.min(closesAt, rawPinDeadline))
      : closesAt;
  }

  const saveToBank = Boolean(body?.saveToBank);
  if (saveToBank && body?.bankConsent !== true) {
    return {
      status: 400,
      body: { error: "Tick the originality & sharing consent statement to share questions with the bank." },
    };
  }

  const marking = sanitizeMarkingScheme(
    body?.marking ?? testDoc.marking ?? {},
    testDoc.exam || "jee",
    testDoc.paper || "main"
  );
  const maxMarks = computeMaxMarksForQuestions(questions, marking, testDoc.exam || "jee");

  const examModeRaw = String(body?.examMode ?? testDoc.settings?.examMode ?? "strict").toLowerCase();
  const examMode = examModeRaw === "simulator" ? "simulator" : "strict";
  const releaseAnswerKey =
    typeof body?.releaseAnswerKey === "boolean"
      ? body.releaseAnswerKey
      : testDoc.settings?.releaseAnswerKey !== false;

  const shareCode =
    testDoc.shareCode && /^[A-Z0-9]{10,20}$/.test(testDoc.shareCode)
      ? testDoc.shareCode
      : await generateUniqueShareCode(db);

  const effectiveStatus = opensAt > nowMs ? TEACHER_TEST_STATUSES.SCHEDULED : TEACHER_TEST_STATUSES.LIVE;
  const teacherData = teacherSnap?.exists ? teacherSnap.data() || {} : {};
  const teacherName = cleanPlainText(teacherData.name || userEmail.split("@")[0] || "Educator", { maxLen: 80 });
  const teacherInstitute = cleanPlainText(teacherData.institute || "", { maxLen: 120 });

  const windowObj = {
    opensAt,
    closesAt,
    hardStop,
    resultsReleaseAt,
    tz,
  };

  const settingsObj = {
    durationSec,
    instructions,
    examMode,
    shuffleQuestions: true,
    shuffleOptions: true,
    releaseAnswerKey,
  };

  const pinConfigObj = needsPin
    ? { hasPin: true, pinHash, deadlineAt: pinDeadlineAt, updatedAt: nowMs }
    : { hasPin: false, pinHash: "", deadlineAt: null, updatedAt: nowMs };

  const frozenPaperDoc = {
    testId,
    ownerUid: uid,
    teacherName,
    teacherInstitute,
    title,
    exam: testDoc.exam || "jee",
    paper: testDoc.paper || null,
    group: testDoc.group || null,
    classLevel: testDoc.classLevel || "12",
    status: effectiveStatus,
    linkEnabled: true,
    shareCode,
    accessMode,
    pinHash: needsPin ? pinHash : "",
    pinDeadlineAt,
    settings: settingsObj,
    marking,
    window: windowObj,
    questionCount: questions.length,
    maxMarks,
    questions: questions.map((q, idx) => ({
      qId: q.id || `q_${idx}`,
      order: idx,
      subject: q.subject,
      topic: q.topic,
      type: q.type,
      difficulty: q.difficulty,
      question: q.question,
      options: q.options,
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      marksOverride: q.marksOverride ?? null,
    })),
    publishedAt: testDoc.publishedAt || nowMs,
    updatedAt: nowMs,
  };

  const testPatch = {
    title,
    status: effectiveStatus,
    shareCode,
    linkEnabled: true,
    accessMode,
    pinConfig: pinConfigObj,
    settings: settingsObj,
    marking,
    window: windowObj,
    questionCount: questions.length,
    maxMarks,
    saveToBank,
    bankConsentAt: saveToBank ? (testDoc.bankConsentAt || nowMs) : null,
    publishedAt: testDoc.publishedAt || nowMs,
    updatedAt: nowMs,
  };

  const shareCodeDoc = {
    testId,
    ownerUid: uid,
    linkEnabled: true,
    accessMode,
    updatedAt: nowMs,
  };

  const batch = typeof db.batch === "function" ? db.batch() : null;
  const paperRef = db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId);
  const shareRef = db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(shareCode);

  if (batch) {
    batch.set(testRef, testPatch, { merge: true });
    batch.set(paperRef, frozenPaperDoc);
    batch.set(shareRef, shareCodeDoc);
    await batch.commit();
  } else {
    await Promise.all([
      testRef.set(testPatch, { merge: true }),
      paperRef.set(frozenPaperDoc),
      shareRef.set(shareCodeDoc),
    ]);
  }

  let bankSummary = null;
  if (saveToBank) {
    bankSummary = await queueBankSubmissionsForTest({
      db,
      uid,
      testId,
      testDoc: { ...testDoc, ...testPatch },
      questions,
      consentAt: testPatch.bankConsentAt || nowMs,
      nowMs,
      verifyFn,
      byok: null,
    });
  }

  return {
    status: 200,
    body: {
      ok: true,
      test: formatTeacherTestSummary(testId, { ...testDoc, ...testPatch }, nowMs),
      ...(bankSummary ? { bankSummary } : {}),
    },
  };
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateTeacher(req, res, {
    allowedMethod: "POST",
    maxBodyBytes: 64 * 1024,
  });
  if (!auth.ok) return;

  const { db, uid, email, body, corsHeaders } = auth;
  const out = await runTeacherTestPublish({
    db,
    uid,
    userEmail: email,
    headers: req.headers || {},
    body: body || {},
  });
  return sendJson(res, out.status, out.body, corsHeaders);
}

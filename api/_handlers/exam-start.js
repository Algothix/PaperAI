import crypto from "node:crypto";
import { authenticateRequest, sendJson } from "../_lib/auth.js";
import { getExamDurationSec } from "../../js/exam-config.js";
import {
  EXAM_MODES,
  EXAM_MODE_DEFAULT,
  EXAM_GRACE_SEC,
  SESSION_TAKEOVER_SILENCE_MS,
} from "../../js/config.js";
import {
  stripSecretsFromValue,
  shufflePaperForStudent,
  buildWatermarkMeta,
} from "../_lib/exam-engine.js";
import { finalizeExamSession } from "../_lib/exam-finalize.js";
import { runWithIdempotency } from "../_lib/idempotency.js";

const ALLOWED_MODES = new Set([EXAM_MODES.STRICT, EXAM_MODES.SIMULATOR]);

function buildResumeResponse(examSess, nowMs, { deviceId, watermark }) {
  const remainingMs = Math.max(0, Number(examSess.deadline || 0) - nowMs);
  return stripSecretsFromValue({
    ok: true,
    resumed: true,
    sessionId: examSess.sessionId,
    mode: examSess.mode,
    exam: examSess.exam,
    paper: examSess.paper || null,
    group: examSess.group || null,
    classStd: examSess.classStd || "",
    difficulty: examSess.difficulty || "",
    durationSec: examSess.totalDurationSec,
    extraSec: examSess.extraSec || 0,
    startAt: examSess.startAt,
    deadline: examSess.deadline,
    remainingMs,
    serverNow: nowMs,
    deviceId,
    questions: examSess.questions || [],
    sectionOrder: examSess.sectionOrder || [],
    answers: examSess.answers || {},
    markedForReview: examSess.markedForReview || {},
    perQuestionTimeSec: examSess.perQuestionTimeSec || {},
    currentQuestion: Number(examSess.currentQuestion) || 0,
    violations: {
      total: Number(examSess.violations?.total) || 0,
      tabSwitch: Number(examSess.violations?.tabSwitch) || 0,
      fullscreenExit: Number(examSess.violations?.fullscreenExit) || 0,
      blur: Number(examSess.violations?.blur) || 0,
      pasteAttempt: Number(examSess.violations?.pasteAttempt) || 0,
      shortcut: Number(examSess.violations?.shortcut) || 0,
    },
    watermark,
  });
}

/**
 * Load verified/generated questions strictly on the server from sessions/{sessionId}.
 * Bank questions + all verified/generated batches stored under sessions/{sessionId}/batches.
 */
async function assembleServerPaperQuestions(db, sessionRef, sessionDoc) {
  const bankQuestions = Array.isArray(sessionDoc.bankQuestions) ? sessionDoc.bankQuestions : [];
  const batchesSnap = await sessionRef.collection("batches").limit(20).get();
  const batchDocs = (batchesSnap?.docs || [])
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (Number(a.batchIndex ?? a.id) || 0) - (Number(b.batchIndex ?? b.id) || 0));

  const generatedQs = [];
  for (const b of batchDocs) {
    const list =
      Array.isArray(b.verifiedQuestions) && b.verifiedQuestions.length > 0
        ? b.verifiedQuestions
        : Array.isArray(b.questions)
        ? b.questions
        : [];
    for (const q of list) {
      generatedQs.push(q);
    }
  }

  const combined = [...bankQuestions, ...generatedQs];
  const seen = new Set();
  const deduped = [];
  for (const q of combined) {
    if (!q || typeof q !== "object") continue;
    const key =
      (q.bankId && `b:${q.bankId}`) ||
      (q.id && `i:${q.id}`) ||
      `s:${String(q.question || q.stem || "").trim().toLowerCase().replace(/\s+/g, " ")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(q);
  }
  const targetCap = Number(sessionDoc?.numQuestions);
  if (Number.isInteger(targetCap) && targetCap > 0 && deduped.length > targetCap) {
    return deduped.slice(0, targetCap);
  }
  return deduped;
}

export async function runExamStart(
  { db, uid, email = "", displayName = "", body = {}, headers = {}, now = Date.now() },
  {
    finalizeFn = finalizeExamSession,
    seedGenerator = () => crypto.randomBytes(16).toString("hex"),
  } = {}
) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const sessionId = String(body.sessionId || "").trim();
  if (!sessionId || !/^[A-Za-z0-9_.:-]{1,128}$/.test(sessionId) || sessionId.includes("..")) {
    return { status: 400, body: { error: "Valid sessionId is required." } };
  }

  const requestedMode = String(body.mode || EXAM_MODE_DEFAULT).trim().toLowerCase();
  if (!ALLOWED_MODES.has(requestedMode)) {
    return {
      status: 400,
      body: { error: "Invalid exam mode. Supported modes: strict, simulator." },
    };
  }

  return runWithIdempotency({
    db,
    collectionName: "idempotencyKeys",
    uid,
    route: "exam-start",
    headers,
    body,
    payloadForHash: { sessionId, mode: requestedMode },
    nowMs: now,
    onReplayFn: async ({ body: cachedBody }) => {
      const snap = await db.collection("examSessions").doc(sessionId).get().catch(() => null);
      if (!snap || !snap.exists) return cachedBody;
      const es = snap.data() || {};
      return stripSecretsFromValue({
        ...cachedBody,
        questions: es.questions || [],
        sectionOrder: es.sectionOrder || [],
      });
    },
    executeFn: async () => {

  const deviceId = String(body.deviceId || "").trim().slice(0, 64) || crypto.randomUUID();
  const examSessRef = db.collection("examSessions").doc(sessionId);
  const keyRef = db.collection("examKeys").doc(sessionId);
  const activeExamRef = db.collection("users").doc(uid).collection("meta").doc("activeExam");

  const [existingExamSnap, activeExamSnap] = await Promise.all([
    examSessRef.get(),
    activeExamRef.get(),
  ]);

  const activeExam = activeExamSnap.exists ? activeExamSnap.data() || {} : null;

  // Case A: Resuming an existing examSession (one attempt per paper)
  if (existingExamSnap.exists) {
    const examSess = existingExamSnap.data() || {};
    if (examSess.uid !== uid) {
      return { status: 403, body: { error: "You do not have access to this exam session." } };
    }

    if (examSess.status === "submitted" || examSess.status === "auto_submitted") {
      return {
        status: 409,
        body: {
          code: "ATTEMPT_ALREADY_SUBMITTED",
          error: "One attempt per paper is allowed. This session has already been submitted.",
          result: examSess.resultPayload || null,
        },
      };
    }

    const graceDeadline = Number(examSess.deadline || 0) + EXAM_GRACE_SEC * 1000;
    if (now > graceDeadline) {
      const finalized = await finalizeFn({
        db,
        sessionId,
        uid,
        displayName,
        autoSubmitted: true,
        autoReason: "time_expired",
        nowMs: now,
      });
      return {
        status: 409,
        body: {
          code: "SESSION_EXPIRED_FINALIZED",
          error: "Exam time expired and the attempt has been auto-submitted with your last saved answers.",
          finalized: finalized.body,
        },
      };
    }

    // Check active tab/device ownership
    const sameActive =
      activeExam &&
      activeExam.status === "active" &&
      activeExam.sessionId === sessionId;
    if (sameActive && activeExam.deviceId && activeExam.deviceId !== deviceId) {
      const silentMs = Math.max(0, now - (Number(activeExam.lastHeartbeatAt) || 0));
      if (silentMs < SESSION_TAKEOVER_SILENCE_MS) {
        const waitSec = Math.ceil((SESSION_TAKEOVER_SILENCE_MS - silentMs) / 1000);
        return {
          status: 409,
          body: {
            code: "SESSION_ACTIVE_ELSEWHERE",
            error: `This exam is currently active in another tab or device. Wait ${waitSec}s of inactivity or return to the original tab.`,
            waitSec,
          },
        };
      }
    }

    await activeExamRef.set(
      {
        sessionId,
        deviceId,
        status: "active",
        lastHeartbeatAt: now,
        takeoverAt: sameActive && activeExam.deviceId !== deviceId ? now : activeExam?.takeoverAt || null,
      },
      { merge: true }
    );

    const watermark = examSess.watermark || buildWatermarkMeta(displayName, email, sessionId);
    return {
      status: 200,
      body: buildResumeResponse({ ...examSess, sessionId }, now, { deviceId, watermark }),
    };
  }

  // Case B: Enforce One Active Session per student before starting a NEW exam paper
  if (activeExam && activeExam.status === "active" && activeExam.sessionId && activeExam.sessionId !== sessionId) {
    const otherRef = db.collection("examSessions").doc(activeExam.sessionId);
    const otherSnap = await otherRef.get().catch(() => null);
    if (otherSnap && otherSnap.exists) {
      const otherData = otherSnap.data() || {};
      if (otherData.status === "active" || otherData.status === "submitting") {
        const otherGraceEnd = Number(otherData.deadline || 0) + EXAM_GRACE_SEC * 1000;
        if (now <= otherGraceEnd) {
          return {
            status: 409,
            body: {
              code: "ACTIVE_EXAM_EXISTS",
              activeSessionId: activeExam.sessionId,
              error: "You already have an active exam in progress. Finish or submit it before starting a new paper.",
            },
          };
        }
        // Stale past deadline+grace: auto-finalize old session cleanly before launching the new one
        await finalizeFn({
          db,
          sessionId: activeExam.sessionId,
          uid,
          displayName,
          autoSubmitted: true,
          autoReason: "stale_session_auto_submitted",
          nowMs: now,
        });
      }
    }
  }

  // Load source generation session & enforce single attempt per source paper
  const genSessionRef = db.collection("sessions").doc(sessionId);
  const genSnap = await genSessionRef.get();
  if (!genSnap.exists) {
    return { status: 404, body: { error: "Generated test session not found." } };
  }
  const genDoc = genSnap.data() || {};
  if (genDoc.uid !== uid) {
    return { status: 403, body: { error: "You do not have access to this generated test session." } };
  }
  if (genDoc.examStarted === true) {
    return {
      status: 409,
      body: {
        code: "PAPER_ALREADY_STARTED",
        error: "One attempt per paper is allowed. Refreshing can only resume the started session.",
      },
    };
  }

  const rawQuestions = await assembleServerPaperQuestions(db, genSessionRef, genDoc);
  if (rawQuestions.length === 0) {
    return {
      status: 400,
      body: { error: "No questions available in this session yet. Complete generation first." },
    };
  }

  const config = genDoc.config || {};
  const examKey = String(config.exam || "jee").toLowerCase();
  const baseDurationSec =
    Number(body.durationSec) > 0 && requestedMode === EXAM_MODES.STRICT
      ? Math.max(60, Math.min(4 * 3600, Math.round(Number(body.durationSec))))
      : getExamDurationSec(examKey, rawQuestions.length);

  const accSnap = await db
    .collection("users")
    .doc(uid)
    .collection("meta")
    .doc("accommodations")
    .get()
    .catch(() => null);
  const acc = accSnap && accSnap.exists ? accSnap.data() || {} : {};
  const extraFromPercent = Math.round(baseDurationSec * (Math.max(0, Math.min(200, Number(acc.extraTimePercent) || 0)) / 100));
  const extraFromMinutes = Math.max(0, Math.min(180, Number(acc.extraMinutes) || 0)) * 60;
  const extraSec = extraFromPercent + extraFromMinutes;
  const totalDurationSec = baseDurationSec + extraSec;

  const seedStr = seedGenerator();
  const { publicQuestions, keyEntries, sectionOrder } = shufflePaperForStudent({
    questions: rawQuestions,
    seedStr,
    examKey,
  });

  const startAt = now;
  const deadline = startAt + totalDurationSec * 1000;
  const watermark = buildWatermarkMeta(displayName, email, sessionId);

  const examSessionDoc = {
    sessionId,
    uid,
    exam: examKey,
    paper: config.paper || null,
    group: config.group || null,
    classStd: config.classStd || "",
    difficulty: config.difficulty || "",
    generationMode: config.mode || "normal",
    keyMode: genDoc.keyMode === "byok" ? "byok" : "shared",
    model: genDoc.model || null,
    mode: requestedMode,
    seed: seedStr,
    sectionOrder,
    questions: publicQuestions,
    totalQuestions: publicQuestions.length,
    startAt,
    deadline,
    totalDurationSec,
    baseDurationSec,
    extraSec,
    status: "active",
    answers: {},
    markedForReview: {},
    perQuestionTimeSec: {},
    currentQuestion: 0,
    violations: {
      total: 0,
      tabSwitch: 0,
      fullscreenExit: 0,
      blur: 0,
      pasteAttempt: 0,
      shortcut: 0,
      history: [],
    },
    heartbeatCount: 1,
    lastSyncAt: startAt,
    watermark,
  };

  // Atomically claim meta/activeExam and persist examSessions + examKeys
  try {
    const writes = [
      examSessRef.set(examSessionDoc),
      keyRef.set({
        sessionId,
        uid,
        exam: examKey,
        seed: seedStr,
        keys: keyEntries,
        createdAt: startAt,
      }),
      activeExamRef.set({
        sessionId,
        deviceId,
        status: "active",
        startedAt: startAt,
        deadline,
        lastHeartbeatAt: startAt,
      }),
      genSessionRef.set({ examStarted: true, examStartedAt: startAt }, { merge: true }),
    ];
    await Promise.all(writes);
  } catch (err) {
    console.error("exam-start write failed:", err?.message || err);
    return { status: 500, body: { error: "Could not start strict exam session." } };
  }

  return {
    status: 200,
    body: stripSecretsFromValue({
      ok: true,
      resumed: false,
      sessionId,
      mode: requestedMode,
      exam: examKey,
      paper: config.paper || null,
      group: config.group || null,
      classStd: config.classStd || "",
      difficulty: config.difficulty || "",
      durationSec: totalDurationSec,
      baseDurationSec,
      extraSec,
      startAt,
      deadline,
      remainingMs: totalDurationSec * 1000,
      serverNow: startAt,
      deviceId,
      sectionOrder,
      questions: publicQuestions,
      answers: {},
      markedForReview: {},
      perQuestionTimeSec: {},
      currentQuestion: 0,
      violations: {
        total: 0,
        tabSwitch: 0,
        fullscreenExit: 0,
        blur: 0,
        pasteAttempt: 0,
        shortcut: 0,
      },
      watermark,
    }),
  };
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST" });
  if (!auth.ok) return;

  const { uid, email, name, db, body, corsHeaders } = auth;
  const out = await runExamStart({ db, uid, email, displayName: name || "", body: body || {}, headers: req.headers || {} });
  return sendJson(res, out.status, out.body, corsHeaders);
}

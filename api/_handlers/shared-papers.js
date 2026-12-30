import crypto from "node:crypto";
import { authenticateRequest, sendJson } from "../_lib/auth.js";
import { isValidFirestoreDocId, getQueryParams } from "../_lib/http.js";
import { consumeUidRateLimit } from "../_lib/quotas.js";
import { hashQuestion } from "../_lib/bank.js";
import { stripSecretsFromValue } from "../_lib/exam-engine.js";
import { resolveBankKey, resolvePaperPart, getMarksScheme } from "../_lib/exam-patterns.js";
import { getExamDurationSec } from "../../js/exam-config.js";

const SHARE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SHARE_ID_RE = /^[A-Za-z0-9_-]{8,16}$/;
const SHARE_CREATE_LIMIT = 15;
const SHARE_CREATE_WINDOW_MS = 60 * 60 * 1000;

export function generateShareSlug() {
  return crypto.randomBytes(8).toString("base64url").replace(/[^A-Za-z0-9]/g, "A").slice(0, 10);
}

/**
 * Resolve stored questions from an owned generation session (`sessions/{id}` + batches).
 * Never trusts client-supplied questions or answer keys.
 */
async function loadOwnedSessionPaper(db, uid, sessionId) {
  const sessRef = db.collection("sessions").doc(sessionId);
  const sessSnap = await sessRef.get();
  if (!sessSnap.exists) {
    // Allow sharing an already-started examSession owned by caller
    const exSnap = await db.collection("examSessions").doc(sessionId).get().catch(() => null);
    if (!exSnap?.exists) return { errorStatus: 404, error: "Source test session not found." };
    const exData = exSnap.data() || {};
    if (exData.uid !== uid) return { errorStatus: 403, error: "You do not own this test session." };
    const keySnap = await db.collection("examKeys").doc(sessionId).get().catch(() => null);
    const keys = Array.isArray(keySnap?.data()?.keys) ? keySnap.data().keys : [];
    const pubQs = Array.isArray(exData.questions) ? exData.questions : [];
    const assembled = pubQs.map((q, i) => ({
      ...q,
      correctAnswer: keys[i]?.correctAnswer ?? "",
      explanation: keys[i]?.explanation ?? "",
    }));
    if (assembled.length === 0) return { errorStatus: 400, error: "No questions available to share." };
    return {
      exam: String(exData.exam || "jee").toLowerCase(),
      paper: exData.paper || null,
      classStd: exData.classStd || "",
      group: exData.group || null,
      difficulty: exData.difficulty || "Moderate",
      mode: exData.mode || "strict",
      durationSec: Number(exData.baseDurationSec || exData.totalDurationSec) || getExamDurationSec(exData.exam || "jee", assembled.length),
      questions: assembled,
    };
  }

  const sessData = sessSnap.data() || {};
  if (sessData.uid !== uid) return { errorStatus: 403, error: "You do not own this test session." };

  const bankQs = Array.isArray(sessData.bankQuestions) ? sessData.bankQuestions : [];
  const batchesSnap = await sessRef.collection("batches").limit(20).get().catch(() => ({ docs: [] }));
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
    for (const q of list) generatedQs.push(q);
  }

  const questions = [...bankQs, ...generatedQs];
  if (questions.length === 0) {
    return { errorStatus: 400, error: "No generated questions available to share yet." };
  }

  const cfg = sessData.config || {};
  const exam = String(cfg.exam || "jee").toLowerCase();
  return {
    exam,
    paper: cfg.paper || null,
    classStd: cfg.classStd || "",
    group: cfg.group || null,
    difficulty: cfg.difficulty || "Moderate",
    mode: "strict",
    durationSec: getExamDurationSec(exam, questions.length),
    questions,
  };
}

async function resolveSharedPaperQuestions(db, shareId, shareDoc) {
  const qIds = Array.isArray(shareDoc.questionIds) ? shareDoc.questionIds : [];
  const byId = new Map();

  if (qIds.length > 0) {
    const refs = qIds.map((id) => db.collection("questionBank").doc(id));
    let snaps = [];
    try {
      snaps = typeof db.getAll === "function" ? await db.getAll(...refs) : await Promise.all(refs.map((r) => r.get()));
    } catch {
      snaps = [];
    }
    for (const snap of snaps || []) {
      if (snap?.exists) {
        byId.set(snap.id, { bankId: snap.id, ...snap.data() });
      }
    }
  }

  // Fallback to server-only content snapshot for any non-bank questions
  let fallbackById = new Map();
  if (byId.size < qIds.length || qIds.length === 0) {
    const snapDoc = await db
      .collection("sharedPapers")
      .doc(shareId)
      .collection("content")
      .doc("paper")
      .get()
      .catch(() => null);
    const snapQs = Array.isArray(snapDoc?.data()?.questions) ? snapDoc.data().questions : [];
    for (const q of snapQs) {
      const id = q.bankId || hashQuestion(q.question || "");
      if (id) fallbackById.set(id, { ...q, bankId: id });
    }
    if (qIds.length === 0 && snapQs.length > 0) {
      return snapQs;
    }
  }

  const ordered = [];
  for (const id of qIds) {
    const q = byId.get(id) || fallbackById.get(id);
    if (q) ordered.push(q);
  }
  return ordered;
}

export async function createSharedPaperWithDeps(
  { db, uid, body = {}, nowMs = Date.now() },
  { shareIdFn = generateShareSlug } = {}
) {
  if (!db || !uid) return { status: 500, body: { error: "Service unavailable." } };
  const sessionId = String(body.sessionId || "").trim();
  if (!isValidFirestoreDocId(sessionId)) {
    return { status: 400, body: { error: "Valid sessionId is required to share a paper." } };
  }

  const rl = await consumeUidRateLimit(db, uid, {
    scope: "share_paper",
    limit: SHARE_CREATE_LIMIT,
    windowMs: SHARE_CREATE_WINDOW_MS,
    nowMs,
  });
  if (!rl.allowed) {
    return {
      status: 429,
      body: { error: "Hourly share-link limit reached. Try again later.", retryAfterSec: rl.retryAfterSec },
    };
  }

  const loaded = await loadOwnedSessionPaper(db, uid, sessionId);
  if (loaded.error) {
    return { status: loaded.errorStatus || 400, body: { error: loaded.error } };
  }

  const questionIds = [];
  const snapshotQuestions = [];
  for (const q of loaded.questions) {
    const qId = String(q.bankId || "").trim() || hashQuestion(q.question || "");
    if (!qId) continue;
    questionIds.push(qId);
    snapshotQuestions.push({
      bankId: qId,
      subject: q.subject || "",
      topic: q.topic || "",
      type: q.type || "MCQ_SINGLE",
      question: q.question || "",
      options: Array.isArray(q.options) ? q.options : [],
      correctAnswer: q.correctAnswer ?? "",
      explanation: q.explanation || "",
      difficulty: q.difficulty || loaded.difficulty || "Moderate",
      verified: Boolean(q.verified),
    });
  }

  if (questionIds.length === 0) {
    return { status: 400, body: { error: "No valid questions found in this session." } };
  }

  const shareId = shareIdFn();
  const durationSec = Math.max(60, Math.min(4 * 3600, Number(loaded.durationSec) || getExamDurationSec(loaded.exam, questionIds.length)));
  const durationMin = Math.max(1, Math.round(durationSec / 60));
  const expiresAt = nowMs + SHARE_TTL_MS;

  const resolvedBankKey = resolveBankKey({ exam: loaded.exam, paper: loaded.paper });
  const docData = {
    shareId,
    createdBy: uid,
    exam: loaded.exam,
    paper: loaded.paper,
    bankKey: resolvedBankKey,
    ...(resolvedBankKey === "jee_advanced" ? { paperPart: resolvePaperPart(loaded) } : {}),
    marksSchemeVersion: getMarksScheme(resolvedBankKey),
    classStd: loaded.classStd,
    group: loaded.group,
    difficulty: loaded.difficulty,
    mode: loaded.mode === "simulator" ? "simulator" : "strict",
    durationMin,
    durationSec,
    questionCount: questionIds.length,
    questionIds,
    createdAt: nowMs,
    expiresAt,
  };

  const shareRef = db.collection("sharedPapers").doc(shareId);
  await Promise.all([
    shareRef.set(docData),
    shareRef.collection("content").doc("paper").set({
      shareId,
      createdBy: uid,
      questions: snapshotQuestions,
      createdAt: nowMs,
      expiresAt,
    }),
  ]);

  return {
    status: 200,
    body: {
      ok: true,
      shareId,
      exam: docData.exam,
      questionCount: docData.questionCount,
      durationMin,
      expiresAt,
    },
  };
}

export async function getSharedPaperWithDeps({ db, uid, shareId, nowMs = Date.now() } = {}) {
  if (!db || !uid) return { status: 500, body: { error: "Service unavailable." } };
  const cleanId = String(shareId || "").trim();
  if (!SHARE_ID_RE.test(cleanId)) {
    return { status: 400, body: { error: "Invalid shared paper link." } };
  }

  const snap = await db.collection("sharedPapers").doc(cleanId).get();
  if (!snap.exists) {
    return { status: 404, body: { error: "Shared paper not found or removed." } };
  }
  const shareDoc = snap.data() || {};
  if (Number(shareDoc.expiresAt) && nowMs > Number(shareDoc.expiresAt)) {
    return { status: 410, body: { error: "This shared paper link has expired." } };
  }

  const resolved = await resolveSharedPaperQuestions(db, cleanId, shareDoc);
  if (resolved.length === 0) {
    return { status: 404, body: { error: "Questions for this shared paper are no longer available." } };
  }

  const mode = shareDoc.mode === "simulator" ? "simulator" : "strict";
  const publicQuestions = stripSecretsFromValue(resolved);

  return {
    status: 200,
    body: {
      ok: true,
      shareId: cleanId,
      exam: shareDoc.exam || "jee",
      paper: shareDoc.paper || null,
      classStd: shareDoc.classStd || "",
      group: shareDoc.group || null,
      difficulty: shareDoc.difficulty || "Moderate",
      mode,
      durationMin: Number(shareDoc.durationMin) || Math.max(1, Math.round(getExamDurationSec(shareDoc.exam || "jee", resolved.length) / 60)),
      durationSec: Number(shareDoc.durationSec) || getExamDurationSec(shareDoc.exam || "jee", resolved.length),
      questionCount: resolved.length,
      questions: publicQuestions,
    },
  };
}

/**
 * Create an independent per-student session (`sessions/{newId}`) pointing to the shared paper's
 * server-side questions so exam-start and exam-submit run unchanged with 0 live LLM calls.
 */
export async function startSharedPaperSessionWithDeps({ db, uid, shareId, nowMs = Date.now() } = {}) {
  if (!db || !uid) return { status: 500, body: { error: "Service unavailable." } };
  const cleanId = String(shareId || "").trim();
  if (!SHARE_ID_RE.test(cleanId)) {
    return { status: 400, body: { error: "Invalid shared paper link." } };
  }

  const snap = await db.collection("sharedPapers").doc(cleanId).get();
  if (!snap.exists) {
    return { status: 404, body: { error: "Shared paper not found or removed." } };
  }
  const shareDoc = snap.data() || {};
  if (Number(shareDoc.expiresAt) && nowMs > Number(shareDoc.expiresAt)) {
    return { status: 410, body: { error: "This shared paper link has expired." } };
  }

  const resolved = await resolveSharedPaperQuestions(db, cleanId, shareDoc);
  if (resolved.length === 0) {
    return { status: 404, body: { error: "Questions for this shared paper are no longer available." } };
  }

  const sessionId = crypto.randomUUID();
  const exam = String(shareDoc.exam || "jee").toLowerCase();
  const resolvedBankKey = resolveBankKey({ exam, paper: shareDoc.paper, bankKey: shareDoc.bankKey });
  const durationSec = Number(shareDoc.durationSec) || getExamDurationSec(exam, resolved.length);

  await db.collection("sessions").doc(sessionId).set({
    uid,
    createdAt: nowMs,
    completedAt: nowMs,
    status: "ready",
    blindMode: true,
    keyMode: "shared",
    sharedFrom: cleanId,
    config: {
      exam,
      paper: shareDoc.paper || null,
      bankKey: resolvedBankKey,
      ...(resolvedBankKey === "jee_advanced" ? { paperPart: resolvePaperPart(shareDoc) } : {}),
      marksScheme: shareDoc.marksSchemeVersion || getMarksScheme(resolvedBankKey),
      classStd: shareDoc.classStd || "",
      group: shareDoc.group || null,
      difficulty: shareDoc.difficulty || "Moderate",
      numQuestions: resolved.length,
      mode: "shared",
      subjects: {},
    },
    plan: {
      totalQuestions: resolved.length,
      bankCount: resolved.length,
      generateCount: 0,
      totalBatches: 0,
      batches: [],
    },
    bankQuestions: resolved,
    bankIds: resolved.map((q) => q.bankId).filter(Boolean),
  });

  return {
    status: 200,
    body: {
      ok: true,
      shareId: cleanId,
      sessionId,
      exam,
      mode: shareDoc.mode === "simulator" ? "simulator" : "strict",
      durationSec,
      questionCount: resolved.length,
    },
  };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethods: ["GET", "POST"] });
  if (!auth.ok) return;

  const { uid, db, body, method, corsHeaders } = auth;
  try {
    if (method === "GET") {
      const q = getQueryParams(req);
      const out = await getSharedPaperWithDeps({ db, uid, shareId: q.id || q.paper || "" });
      return sendJson(res, out.status, out.body, corsHeaders);
    }

    const action = String(body?.action || "create").trim().toLowerCase();
    if (action === "start") {
      const out = await startSharedPaperSessionWithDeps({ db, uid, shareId: body?.shareId || body?.id || "" });
      return sendJson(res, out.status, out.body, corsHeaders);
    }

    const out = await createSharedPaperWithDeps({ db, uid, body: body || {} });
    return sendJson(res, out.status, out.body, corsHeaders);
  } catch (err) {
    console.error("shared-papers error:", err?.message || "unknown");
    return sendJson(res, 500, { error: "Could not process shared paper request." }, corsHeaders);
  }
}

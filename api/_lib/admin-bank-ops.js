/**
 * Pure DB-injected Admin Question Bank CRUD & JSON Import Operations.
 * Zero firebase-admin imports — 100% Node-testable.
 * Matches exact schema in api/_lib/bank.js so imported/edited questions
 * work seamlessly with queryBankQuestions(), scoring, and Exam Simulator/Strict Mode.
 */
import crypto from "node:crypto";
import { getMarksScheme } from "./exam-patterns.js";

export const VALID_EXAMS = new Set(["jee", "neet", "mhtcet"]);
export const VALID_TYPES = new Set(["MCQ_SINGLE", "MCQ_MULTI", "MCQ_MULTIPLE", "NUMERICAL"]);
export const MAX_IMPORT_BATCH = 100;
export const MAX_BULK_DELETE = 100;
const MAX_LIST_SCAN = 600;

function resolveAdminBankKey(rawExam, rawPaper, rawBankKey) {
  const bk = String(rawBankKey || "").trim().toLowerCase();
  if (bk === "jee_main") return { exam: "jee", paper: "main", bankKey: "jee_main" };
  if (bk === "jee_advanced") return { exam: "jee", paper: "advanced", bankKey: "jee_advanced" };
  if (bk === "neet") return { exam: "neet", paper: null, bankKey: "neet" };
  if (bk === "mhtcet") return { exam: "mhtcet", paper: null, bankKey: "mhtcet" };

  const ex = String(rawExam || "").trim().toLowerCase();
  if (ex === "jee_main") return { exam: "jee", paper: "main", bankKey: "jee_main" };
  if (ex === "jee_advanced" || ex === "jee_adv") return { exam: "jee", paper: "advanced", bankKey: "jee_advanced" };
  if (ex === "jee") {
    const p = String(rawPaper || "").trim().toLowerCase();
    const isAdv = p === "advanced" || p === "adv";
    return { exam: "jee", paper: isAdv ? "advanced" : "main", bankKey: isAdv ? "jee_advanced" : "jee_main" };
  }
  if (ex === "neet") return { exam: "neet", paper: null, bankKey: "neet" };
  if (ex === "mhtcet") return { exam: "mhtcet", paper: null, bankKey: "mhtcet" };
  return { exam: ex, paper: null, bankKey: ex };
}

function getRowDisplayBankKey(q = {}) {
  const bk = String(q.bankKey || "").trim().toLowerCase();
  if (bk === "jee_main" || bk === "jee_advanced" || bk === "neet" || bk === "mhtcet") return bk;
  const ex = String(q.exam || "").trim().toLowerCase();
  if (ex === "jee") {
    const p = String(q.paper || "").trim().toLowerCase();
    if (p === "advanced") return "jee_advanced";
    if (p === "main") return "jee_main";
    return "jee_legacy";
  }
  return ex || "unknown";
}

export function normalizeQuestionTextLocal(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^\p{L}\p{N}\s$+\-*/=^_.()]/gu, "")
    .trim();
}

export function hashQuestionLocal(text) {
  return crypto
    .createHash("sha1")
    .update(normalizeQuestionTextLocal(text), "utf8")
    .digest("hex");
}

export function buildChapterKeyLocal(exam, classStd, subject, topic) {
  const norm = (v) =>
    String(v || "")
      .trim()
      .toLowerCase()
      .replace(/class\s*/i, "")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
  return `${norm(exam)}:${norm(classStd) || "both"}:${norm(subject)}:${norm(topic)}`;
}

function normalizeOptions(rawOpts) {
  if (Array.isArray(rawOpts)) {
    return rawOpts
      .map((o) => String(o ?? "").trim())
      .filter((o) => o.length > 0)
      .slice(0, 6);
  }
  if (rawOpts && typeof rawOpts === "object") {
    return ["A", "B", "C", "D", "E", "F"]
      .map((k) => rawOpts[k] ?? rawOpts[k.toLowerCase()])
      .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
      .map((v) => String(v).trim());
  }
  return [];
}

/**
 * Validate and normalize a single question payload for add, edit, or JSON import.
 */
export function normalizeBankQuestionInput(raw = {}, defaults = {}, nowMs = Date.now()) {
  const errors = [];
  const resolved = resolveAdminBankKey(
    raw.exam || defaults.exam,
    raw.paper || defaults.paper,
    raw.bankKey || defaults.bankKey
  );
  const { exam, paper, bankKey } = resolved;
  if (!VALID_EXAMS.has(exam)) {
    errors.push(`Invalid exam "${exam || "(empty)"}" (expected jee_main, jee_advanced, jee, neet, or mhtcet).`);
  }

  const classVal = String(raw.class ?? raw.classStd ?? defaults.classStd ?? "both").trim() || "both";
  const subject = String(raw.subject || defaults.subject || "").trim().slice(0, 60);
  if (subject.length < 2) errors.push("Subject is required.");

  const topic = String(raw.topic ?? raw.chapter ?? defaults.topic ?? "").trim().slice(0, 120);
  if (topic.length < 2) errors.push("Topic / chapter is required.");

  const difficulty = String(raw.difficulty || defaults.difficulty || "Moderate").trim().slice(0, 40) || "Moderate";
  const rawType = String(raw.type || defaults.type || "MCQ_SINGLE").trim().toUpperCase();
  let type = VALID_TYPES.has(rawType) ? rawType : "MCQ_SINGLE";
  if (type === "MCQ_MULTI") type = "MCQ_MULTIPLE";
  if (bankKey === "jee_main" && type === "MCQ_MULTIPLE") {
    errors.push("MCQ_MULTIPLE is only allowed in JEE Advanced, not JEE Main.");
  }

  const question = String(raw.question ?? "").trim();
  if (question.length < 5) errors.push("Question text must be at least 5 characters.");
  if (question.length > 10000) errors.push("Question text exceeds 10,000 characters.");

  const options = type === "NUMERICAL" ? [] : normalizeOptions(raw.options);
  if (type !== "NUMERICAL" && options.length < 4) {
    errors.push(`${type} requires at least 4 non-empty options.`);
  }

  const rawAnswer = raw.correctAnswer ?? raw.answer ?? "";
  const correctAnswer = Array.isArray(rawAnswer)
    ? rawAnswer.map((x) => String(x).trim()).filter(Boolean).join(",")
    : String(rawAnswer).trim();
  if (!correctAnswer) errors.push("correctAnswer is required.");

  const explanation = String(raw.explanation ?? "").trim().slice(0, 8000);
  const verified =
    raw.verified !== undefined
      ? Boolean(raw.verified)
      : defaults.verified !== undefined
      ? Boolean(defaults.verified)
      : true;

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const isJeeSplit = bankKey === "jee_main" || bankKey === "jee_advanced";
  const chapterKey = buildChapterKeyLocal(isJeeSplit ? bankKey : exam, classVal, subject, topic);
  return {
    ok: true,
    doc: {
      exam,
      ...(isJeeSplit ? { bankKey, paper, marksScheme: getMarksScheme(bankKey) } : { bankKey }),
      class: classVal,
      subject,
      topic,
      chapterKey,
      difficulty,
      type,
      question,
      options,
      correctAnswer,
      explanation,
      verified,
      ...(verified ? { verifiedAt: Number(raw.verifiedAt) || nowMs } : { verifiedAt: null }),
    },
  };
}

export function isValidBankDocId(id) {
  const s = String(id || "").trim();
  return Boolean(s && s.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(s) && !s.includes(".."));
}

/**
 * List & filter full questionBank documents for the Admin Question Manager (paginated).
 */
export async function listBankQuestionsAdmin(db, body = {}) {
  const examFilter = String(body.exam || "all").toLowerCase();
  const subjFilter = String(body.subject || "all").trim().toLowerCase();
  const statusFilter = String(body.status || "all").toLowerCase();
  const search = String(body.search || "").trim().toLowerCase();
  const page = Math.max(1, Number(body.page) || 1);
  const pageSize = Math.max(5, Math.min(50, Number(body.pageSize) || 20));

  const snap = await db.collection("questionBank").limit(MAX_LIST_SCAN).get();
  const rows = (snap?.docs || []).map((d) => {
    const q = d.data() || {};
    return {
      id: d.id,
      exam: String(q.exam || ""),
      paper: q.paper ? String(q.paper) : null,
      bankKey: getRowDisplayBankKey(q),
      class: String(q.class || q.classStd || ""),
      subject: String(q.subject || ""),
      topic: String(q.topic || ""),
      chapterKey: String(q.chapterKey || ""),
      difficulty: String(q.difficulty || ""),
      type: String(q.type || "MCQ_SINGLE"),
      question: String(q.question || ""),
      options: Array.isArray(q.options) ? q.options : [],
      correctAnswer: q.correctAnswer ?? "",
      explanation: String(q.explanation || ""),
      verified: q.verified === true,
      stats: q.stats || { served: 0, attempted: 0, correct: 0, avgTimeSec: 0 },
      createdAt: Number(q.createdAt) || 0,
      updatedAt: Number(q.updatedAt) || 0,
      verifiedAt: Number(q.verifiedAt) || 0,
      source: String(q.source || ""),
    };
  });

  const hasIssue = (r) =>
    !r.question ||
    r.question.length < 5 ||
    !r.topic ||
    !r.subject ||
    !r.difficulty ||
    String(r.correctAnswer).trim() === "" ||
    (String(r.type).toUpperCase().includes("MCQ") && r.options.length < 4);

  const filtered = rows
    .filter((r) => {
      if (examFilter !== "all") {
        if (examFilter === "jee") {
          if (r.exam.toLowerCase() !== "jee") return false;
        } else if (r.bankKey !== examFilter) {
          return false;
        }
      }
      if (subjFilter !== "all" && r.subject.toLowerCase() !== subjFilter) return false;
      if (statusFilter === "verified" && !r.verified) return false;
      if (statusFilter === "pending" && r.verified) return false;
      if (statusFilter === "issues" && !hasIssue(r)) return false;
      if (
        search &&
        !`${r.id} ${r.question} ${r.topic} ${r.subject} ${r.exam} ${r.bankKey}`.toLowerCase().includes(search)
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));

  const start = (page - 1) * pageSize;
  return {
    ok: true,
    totalScanned: rows.length,
    totalCount: filtered.length,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(filtered.length / pageSize)),
    items: filtered.slice(start, start + pageSize),
    truncated: rows.length >= MAX_LIST_SCAN,
  };
}

export async function getBankQuestionAdmin(db, docId) {
  const safeId = String(docId || "").trim();
  if (!isValidBankDocId(safeId)) {
    return { statusCode: 400, body: { error: "Valid question id is required." } };
  }
  const snap = await db.collection("questionBank").doc(safeId).get();
  if (!snap.exists) return { statusCode: 404, body: { error: "Question not found." } };
  return { statusCode: 200, body: { ok: true, item: { id: snap.id, ...(snap.data() || {}) } } };
}

export async function createBankQuestionAdmin(db, payload = {}, { nowMs = Date.now(), adminEmail = "" } = {}) {
  const norm = normalizeBankQuestionInput(payload, {}, nowMs);
  if (!norm.ok) {
    return { statusCode: 400, body: { error: norm.errors.join(" ") } };
  }
  const docId = hashQuestionLocal(norm.doc.question);
  const ref = db.collection("questionBank").doc(docId);
  const existing = await ref.get();
  if (existing.exists) {
    const existingBk = getRowDisplayBankKey(existing.data() || {});
    if (
      (norm.doc.bankKey === "jee_main" || norm.doc.bankKey === "jee_advanced") &&
      (existingBk === "jee_main" || existingBk === "jee_advanced") &&
      existingBk !== norm.doc.bankKey
    ) {
      return {
        statusCode: 409,
        body: {
          error: `Cross-bank conflict: this question already belongs to ${existingBk}. JEE Main and JEE Advanced banks are strictly isolated.`,
          existingId: docId,
        },
      };
    }
  }
  if (existing.exists && payload.overwrite !== true) {
    return {
      statusCode: 409,
      body: {
        error: "A question with the exact same normalized text already exists in the question bank.",
        existingId: docId,
      },
    };
  }
  const prev = existing.exists ? existing.data() || {} : {};
  const record = {
    ...norm.doc,
    rand: Number.isFinite(Number(prev.rand)) ? Number(prev.rand) : Math.random(),
    stats: prev.stats || { served: 0, attempted: 0, correct: 0, avgTimeSec: 0 },
    createdAt: Number(prev.createdAt) || nowMs,
    updatedAt: nowMs,
    updatedBy: String(adminEmail || "admin").slice(0, 120),
    source: prev.source || "admin_manual",
  };
  await ref.set(record, { merge: true });
  return { statusCode: 200, body: { ok: true, id: docId, item: { id: docId, ...record }, overwritten: existing.exists } };
}

export async function updateBankQuestionAdmin(db, docId, payload = {}, { nowMs = Date.now(), adminEmail = "" } = {}) {
  const safeId = String(docId || "").trim();
  if (!isValidBankDocId(safeId)) {
    return { statusCode: 400, body: { error: "Valid question id is required." } };
  }
  const ref = db.collection("questionBank").doc(safeId);
  const snap = await ref.get();
  if (!snap.exists) return { statusCode: 404, body: { error: "Question not found." } };
  const prev = snap.data() || {};

  // Fast status-only toggle support
  if (payload.verifiedOnly === true && typeof payload.verified === "boolean") {
    const patch = {
      verified: payload.verified,
      verifiedAt: payload.verified ? nowMs : null,
      updatedAt: nowMs,
      updatedBy: String(adminEmail || "admin").slice(0, 120),
    };
    await ref.set(patch, { merge: true });
    return { statusCode: 200, body: { ok: true, id: safeId, item: { id: safeId, ...prev, ...patch } } };
  }

  const mergedInput = { ...prev, ...payload };
  const norm = normalizeBankQuestionInput(mergedInput, {}, nowMs);
  if (!norm.ok) {
    return { statusCode: 400, body: { error: norm.errors.join(" ") } };
  }
  const record = {
    ...norm.doc,
    rand: Number.isFinite(Number(prev.rand)) ? Number(prev.rand) : Math.random(),
    stats: prev.stats || { served: 0, attempted: 0, correct: 0, avgTimeSec: 0 },
    createdAt: Number(prev.createdAt) || nowMs,
    updatedAt: nowMs,
    updatedBy: String(adminEmail || "admin").slice(0, 120),
  };
  await ref.set(record, { merge: true });
  return { statusCode: 200, body: { ok: true, id: safeId, item: { id: safeId, ...record } } };
}

export async function deleteBankQuestionsAdmin(db, ids = []) {
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || "").trim()).filter(isValidBankDocId))].slice(0, MAX_BULK_DELETE);
  if (cleanIds.length === 0) {
    return { statusCode: 400, body: { error: "Provide at least one valid question id to delete." } };
  }
  if (typeof db.batch === "function") {
    const batch = db.batch();
    for (const id of cleanIds) {
      batch.delete(db.collection("questionBank").doc(id));
    }
    await batch.commit();
  } else {
    await Promise.all(cleanIds.map((id) => db.collection("questionBank").doc(id).delete()));
  }
  return { statusCode: 200, body: { ok: true, deletedCount: cleanIds.length, deletedIds: cleanIds } };
}

export async function bulkVerifyBankQuestionsAdmin(db, ids = [], verified = true, { nowMs = Date.now(), adminEmail = "" } = {}) {
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || "").trim()).filter(isValidBankDocId))].slice(0, MAX_BULK_DELETE);
  if (cleanIds.length === 0) {
    return { statusCode: 400, body: { error: "Provide at least one valid question id." } };
  }
  const patch = {
    verified: Boolean(verified),
    verifiedAt: verified ? nowMs : null,
    updatedAt: nowMs,
    updatedBy: String(adminEmail || "admin").slice(0, 120),
  };
  if (typeof db.batch === "function") {
    const batch = db.batch();
    for (const id of cleanIds) {
      batch.set(db.collection("questionBank").doc(id), patch, { merge: true });
    }
    await batch.commit();
  } else {
    await Promise.all(cleanIds.map((id) => db.collection("questionBank").doc(id).set(patch, { merge: true })));
  }
  return { statusCode: 200, body: { ok: true, updatedCount: cleanIds.length, verified: Boolean(verified) } };
}

/**
 * Import a validated batch (up to MAX_IMPORT_BATCH=100) of questions from JSON.
 * Deduplicates by SHA-1 hash of normalized question text; respects overwriteDuplicates.
 */
export async function importBankQuestionsAdmin(
  db,
  questions = [],
  { defaults = {}, overwriteDuplicates = false, nowMs = Date.now(), adminEmail = "" } = {}
) {
  if (!Array.isArray(questions) || questions.length === 0) {
    return { statusCode: 400, body: { error: "No questions array provided." } };
  }
  if (questions.length > MAX_IMPORT_BATCH) {
    return {
      statusCode: 400,
      body: { error: `Import batch exceeds limit of ${MAX_IMPORT_BATCH} questions per request.` },
    };
  }

  const validEntries = [];
  const invalidErrors = [];
  const seenHashes = new Set();
  let duplicateInBatch = 0;

  questions.forEach((raw, idx) => {
    const res = normalizeBankQuestionInput(raw || {}, defaults, nowMs);
    if (!res.ok) {
      invalidErrors.push({ index: idx, errors: res.errors });
      return;
    }
    const id = hashQuestionLocal(res.doc.question);
    if (seenHashes.has(id)) {
      duplicateInBatch += 1;
      return;
    }
    seenHashes.add(id);
    validEntries.push({ id, doc: res.doc });
  });

  if (validEntries.length === 0) {
    return {
      statusCode: 400,
      body: {
        error: "Zero valid questions in this import batch.",
        invalidCount: invalidErrors.length,
        invalidErrors: invalidErrors.slice(0, 20),
      },
    };
  }

  // Check which hashes already exist in Firestore
  const refs = validEntries.map((e) => db.collection("questionBank").doc(e.id));
  let existingSnaps = [];
  if (typeof db.getAll === "function") {
    existingSnaps = await db.getAll(...refs);
  } else {
    existingSnaps = await Promise.all(refs.map((r) => r.get()));
  }
  const existingById = new Map();
  existingSnaps.forEach((snap) => {
    if (snap && snap.exists) existingById.set(snap.id, snap.data() || {});
  });

  const batch = typeof db.batch === "function" ? db.batch() : null;
  let inserted = 0;
  let updated = 0;
  let skippedExisting = 0;
  const writes = [];

  for (const entry of validEntries) {
    const exists = existingById.has(entry.id);
    if (exists && !overwriteDuplicates) {
      skippedExisting += 1;
      continue;
    }
    const prev = existingById.get(entry.id) || {};
    const record = {
      ...entry.doc,
      rand: Number.isFinite(Number(prev.rand)) ? Number(prev.rand) : Math.random(),
      stats: prev.stats || { served: 0, attempted: 0, correct: 0, avgTimeSec: 0 },
      createdAt: Number(prev.createdAt) || nowMs,
      updatedAt: nowMs,
      updatedBy: String(adminEmail || "admin").slice(0, 120),
      source: exists ? prev.source || "admin_import" : "admin_import",
    };
    const ref = db.collection("questionBank").doc(entry.id);
    if (batch) batch.set(ref, record, { merge: true });
    else writes.push(ref.set(record, { merge: true }));

    if (exists) updated += 1;
    else inserted += 1;
  }

  if (batch && (inserted > 0 || updated > 0)) await batch.commit();
  else if (writes.length > 0) await Promise.all(writes);

  return {
    statusCode: 200,
    body: {
      ok: true,
      totalReceived: questions.length,
      inserted,
      updated,
      skippedExisting,
      duplicateInBatch,
      invalidCount: invalidErrors.length,
      invalidErrors: invalidErrors.slice(0, 20),
    },
  };
}

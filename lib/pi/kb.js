/**
 * Firestore Knowledge Base (KB) queries & batch CRUD helpers for the Paper AI Pi engine.
 * Collections:
 *   exams, subjects, chapters, concepts, questions, question_variants,
 *   sources, review_tasks, syllabus_versions, model_evaluations
 * Guarantees <= 400 writes per Firestore batch commit and Spark-safe queries.
 */

import { createHash } from "node:crypto";
import { normalizeQuestionDoc } from "./schemas.js";
import { normalizeExamId, normalizeSubjectId } from "../shared/syllabus.js";

export const KB_COLLECTIONS = Object.freeze({
  EXAMS: "exams",
  SUBJECTS: "subjects",
  CHAPTERS: "chapters",
  CONCEPTS: "concepts",
  QUESTIONS: "questions",
  QUESTION_VARIANTS: "question_variants",
  SOURCES: "sources",
  REVIEW_TASKS: "review_tasks",
  SYLLABUS_VERSIONS: "syllabus_versions",
  MODEL_EVALUATIONS: "model_evaluations",
});

export const MAX_BATCH_WRITES = 400;

const VALID_TAXONOMY_KINDS = new Set([
  "exams",
  "subjects",
  "chapters",
  "concepts",
  "sources",
  "syllabus_versions",
]);

const SEARCH_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "what", "which", "when", "where", "who", "how", "find", "calculate", "value",
  "given", "two", "one", "into", "onto", "than", "then", "its", "their", "each",
  "has", "have", "had", "not", "can", "will", "all", "any", "per", "such", "use",
]);

export function generateQuestionId(question = {}) {
  const canonical = [
    String(question.stem ?? question.question ?? "").trim().toLowerCase().replace(/\s+/g, " "),
    String(question.questionType || question.type || "MCQ_SINGLE").toUpperCase(),
    (Array.isArray(question.examIds) ? question.examIds : []).slice().sort().join(","),
  ].join("|");
  return `q_${createHash("sha256").update(canonical).digest("hex").slice(0, 24)}`;
}

function tokenizeSearch(text = "") {
  const raw = String(text || "").toLowerCase();
  if (!raw) return [];
  const seen = new Set();
  for (const tok of raw.split(/[^a-z0-9_]+/)) {
    const t = tok.trim();
    if (t.length >= 2 && !SEARCH_STOPWORDS.has(t)) {
      seen.add(t);
    }
  }
  return [...seen];
}

function computeSearchTokens(doc = {}) {
  if (Array.isArray(doc.searchTokens) && doc.searchTokens.length > 0) {
    return [...new Set(doc.searchTokens.map((t) => String(t).toLowerCase().trim()).filter(Boolean))].slice(0, 40);
  }
  const parts = [
    doc.id || "",
    ...(Array.isArray(doc.examIds) ? doc.examIds : []),
    doc.subjectId || "",
    doc.chapterId || "",
    ...(Array.isArray(doc.conceptIds) ? doc.conceptIds : []),
    ...(Array.isArray(doc.tags) ? doc.tags : []),
    doc.source?.name || "",
    doc.stem || doc.question || "",
  ];
  const seen = new Set();
  for (const part of parts) {
    for (const tok of tokenizeSearch(part)) {
      seen.add(tok);
      if (seen.size >= 40) return [...seen];
    }
  }
  return [...seen];
}

function computeAccuracyRate(doc = {}) {
  if (typeof doc.accuracyRate === "number" && Number.isFinite(doc.accuracyRate)) {
    return doc.accuracyRate;
  }
  const attempted = Number(doc.stats?.attempted) || 0;
  if (attempted > 0) {
    const correct = Number(doc.stats?.correct) || 0;
    return Number(((correct / attempted) * 100).toFixed(2));
  }
  return null;
}

function extractExactIdLookup(searchStr) {
  const s = String(searchStr || "").trim();
  if (!s) return null;
  if (/^id:/i.test(s)) {
    const id = s.slice(3).trim();
    return id && !/\s/.test(id) ? id : null;
  }
  if (/^(?:q|var|qbp)_[A-Za-z0-9_-]{3,120}$/i.test(s)) {
    return s;
  }
  return null;
}

async function commitInChunks(db, ops = [], chunkSize = MAX_BATCH_WRITES) {
  const safeChunk = Math.max(1, Math.min(MAX_BATCH_WRITES, chunkSize));
  let totalCommitted = 0;

  for (let i = 0; i < ops.length; i += safeChunk) {
    const slice = ops.slice(i, i + safeChunk);
    if (typeof db.batch === "function") {
      const batch = db.batch();
      for (const op of slice) {
        if (op.type === "set") batch.set(op.ref, op.data, op.options || { merge: true });
        else if (op.type === "update") batch.update(op.ref, op.data);
        else if (op.type === "delete") batch.delete(op.ref);
      }
      await batch.commit();
    } else {
      for (const op of slice) {
        if (op.type === "set") await op.ref.set(op.data, op.options || { merge: true });
        else if (op.type === "update") await op.ref.update(op.data);
        else if (op.type === "delete") await op.ref.delete();
      }
    }
    totalCommitted += slice.length;
  }

  return totalCommitted;
}

function docSnapToObj(snap, extra = null) {
  if (!snap) return null;
  const data = typeof snap.data === "function" ? snap.data() || {} : snap;
  return {
    ...(extra || {}),
    ...data,
    id: snap.id || data.id,
  };
}

function matchesFacets(doc, filters = {}, opts = {}) {
  if (!doc) return false;
  if (filters.publicationStatus && doc.publicationStatus !== filters.publicationStatus) return false;
  if (!opts.skipBankTypeCheck && filters.bankType && filters.bankType !== "all" && doc.bankType !== filters.bankType) {
    return false;
  }
  if (filters.examId) {
    const ex = normalizeExamId(filters.examId) || filters.examId;
    if (!Array.isArray(doc.examIds) || !doc.examIds.includes(ex)) return false;
  }
  if (filters.subjectId) {
    const subj = normalizeSubjectId(filters.subjectId) || filters.subjectId;
    if (doc.subjectId !== subj) return false;
  }
  if (filters.chapterId && doc.chapterId !== filters.chapterId) return false;
  if (filters.chapterIds && Array.isArray(filters.chapterIds) && filters.chapterIds.length > 0) {
    if (!filters.chapterIds.includes(doc.chapterId)) return false;
  }
  if (filters.conceptId) {
    if (!Array.isArray(doc.conceptIds) || !doc.conceptIds.includes(filters.conceptId)) return false;
  }
  if (filters.conceptIds && Array.isArray(filters.conceptIds) && filters.conceptIds.length > 0) {
    const cSet = new Set(filters.conceptIds);
    if (!Array.isArray(doc.conceptIds) || !doc.conceptIds.some((c) => cSet.has(c))) return false;
  }
  if (filters.difficulty && filters.difficulty !== "mixed" && doc.difficulty !== filters.difficulty) return false;
  if (filters.questionType && doc.questionType !== filters.questionType) return false;
  if (filters.isPyq !== undefined && Boolean(doc.isPyq) !== Boolean(filters.isPyq)) return false;
  if (filters.requireRedistribution && doc.rights?.redistributionAllowed !== true) return false;

  if (filters.search) {
    const needle = String(filters.search).trim().toLowerCase();
    const hay = [
      doc.id || "",
      doc.stem || "",
      doc.chapterId || "",
      ...(doc.tags || []),
      ...(doc.conceptIds || []),
      doc.source?.name || "",
    ]
      .join(" ")
      .toLowerCase();

    if (!hay.includes(needle)) {
      const searchTokens = tokenizeSearch(needle);
      const docTokenSet = new Set(computeSearchTokens(doc));
      const allTokensMatched =
        searchTokens.length > 0 && searchTokens.every((t) => docTokenSet.has(t) || hay.includes(t));
      if (!allTokensMatched) return false;
    }
  }

  if (filters.excludeIds) {
    const exSet = filters.excludeIds instanceof Set ? filters.excludeIds : new Set(filters.excludeIds.map(String));
    if (exSet.size > 0 && exSet.has(doc.id)) return false;
  }
  return true;
}

function sortQuestionDocs(docs = [], sort = "newest") {
  const list = [...docs];
  if (sort === "lowest_accuracy") {
    return list
      .filter((d) => computeAccuracyRate(d) !== null)
      .sort((a, b) => (computeAccuracyRate(a) ?? 101) - (computeAccuracyRate(b) ?? 101));
  }
  if (sort === "most_attempted") {
    return list.sort((a, b) => (Number(b.stats?.attempted) || 0) - (Number(a.stats?.attempted) || 0));
  }
  return list.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
}

async function queryAdminCollection(db, colName, filters = {}, { limit = 50, offset = 0, cursor = null, sort = "newest" } = {}) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const colRef = db.collection(colName);
  const searchTokens = filters.search ? tokenizeSearch(filters.search) : [];

  const buildBaseQuery = () => {
    let q = colRef;
    if (typeof q.where !== "function") return q;

    if (filters.publicationStatus) {
      q = q.where("publicationStatus", "==", filters.publicationStatus);
    }
    // At most ONE array-contains per Firestore query
    if (filters.examId) {
      const ex = normalizeExamId(filters.examId) || filters.examId;
      q = q.where("examIds", "array-contains", ex);
    } else if (searchTokens.length > 0) {
      q = q.where("searchTokens", "array-contains", searchTokens[0]);
    }
    if (filters.subjectId) {
      const subj = normalizeSubjectId(filters.subjectId) || filters.subjectId;
      q = q.where("subjectId", "==", subj);
    }
    if (filters.difficulty && filters.difficulty !== "mixed") {
      q = q.where("difficulty", "==", filters.difficulty);
    }
    return q;
  };

  let cursorSnap = null;
  if (cursor) {
    if (typeof cursor === "string" && typeof colRef.doc === "function") {
      try {
        const snap = await colRef.doc(String(cursor)).get();
        if (snap?.exists) cursorSnap = snap;
      } catch {
        cursorSnap = null;
      }
    } else if (typeof cursor === "object") {
      cursorSnap = cursor;
    }
  }

  let snap = null;
  let usedDbSort = false;
  let usedDbCursor = false;

  const hasExtraJsFilter = Boolean(
    filters.chapterId ||
      (Array.isArray(filters.chapterIds) && filters.chapterIds.length > 0) ||
      filters.conceptId ||
      (Array.isArray(filters.conceptIds) && filters.conceptIds.length > 0) ||
      filters.questionType ||
      filters.isPyq !== undefined ||
      (filters.examId && filters.search) ||
      searchTokens.length > 1 ||
      (filters.bankType && filters.bankType !== "all" && colName === KB_COLLECTIONS.QUESTIONS)
  );
  const fetchLimit = hasExtraJsFilter ? Math.min(400, Math.max(safeLimit * 4, 120)) : safeLimit + 1;

  try {
    let q = buildBaseQuery();
    if (typeof q.orderBy === "function") {
      if (sort === "lowest_accuracy" && typeof q.where === "function") {
        q = q.where("accuracyRate", ">=", 0).orderBy("accuracyRate", "asc");
      } else if (sort === "most_attempted") {
        q = q.orderBy("stats.attempted", "desc");
      } else {
        q = q.orderBy("createdAt", "desc");
      }
      usedDbSort = true;
    }
    if (cursorSnap && typeof q.startAfter === "function") {
      q = q.startAfter(cursorSnap);
      usedDbCursor = true;
    }
    if (!safeOffset && typeof q.limit === "function") {
      q = q.limit(fetchLimit);
    }
    snap = await q.get();
  } catch {
    // Graceful fallback when mock DB or dev Firestore lacks composite index
    usedDbSort = false;
    usedDbCursor = false;
    let fallbackQ = buildBaseQuery();
    if (typeof fallbackQ.limit === "function") {
      fallbackQ = fallbackQ.limit(fetchLimit);
    }
    snap = await fallbackQ.get();
  }

  const rawDocs = (snap?.docs || []).map((d) => docSnapToObj(d));
  const skipBankTypeCheck = colName === KB_COLLECTIONS.QUESTION_VARIANTS && filters.bankType === "variant";
  let filtered = rawDocs.filter((d) => matchesFacets(d, filters, { skipBankTypeCheck }));

  if (!usedDbSort || hasExtraJsFilter) {
    filtered = sortQuestionDocs(filtered, sort);
  } else if (sort === "lowest_accuracy") {
    filtered = filtered.filter((d) => computeAccuracyRate(d) !== null);
  }

  if (cursor && !usedDbCursor) {
    const cursorId = typeof cursor === "string" ? cursor : cursor?.id;
    if (cursorId) {
      const idx = filtered.findIndex((d) => d.id === cursorId);
      if (idx !== -1) filtered = filtered.slice(idx + 1);
    }
  }

  const sliceStart = usedDbCursor ? 0 : safeOffset;
  const items = filtered.slice(sliceStart, sliceStart + safeLimit);
  const hasMore = sliceStart + safeLimit < filtered.length || (usedDbCursor && rawDocs.length >= fetchLimit);

  return {
    items,
    total: filtered.length,
    hasMore,
  };
}

export async function listQuestionsAdmin(db, filters = {}, opts = {}) {
  const safeLimit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
  const safeOffset = Math.max(0, Number(opts.offset) || 0);
  const sort = opts.sort || filters.sort || "newest";
  const cursor = opts.cursor ?? filters.cursor ?? null;

  const targetMode =
    filters.collection === KB_COLLECTIONS.QUESTION_VARIANTS ||
    filters.bankType === "variant" ||
    filters.bank === "variant"
      ? KB_COLLECTIONS.QUESTION_VARIANTS
      : filters.collection === "all" || filters.bankType === "all"
      ? "all"
      : KB_COLLECTIONS.QUESTIONS;

  const targetCols =
    targetMode === "all"
      ? [KB_COLLECTIONS.QUESTIONS, KB_COLLECTIONS.QUESTION_VARIANTS]
      : [targetMode];

  // Fast ID lookup before running collection query
  const exactId = extractExactIdLookup(filters.search);
  if (exactId) {
    const foundDocs = [];
    for (const colName of targetCols) {
      try {
        const snap = await db.collection(colName).doc(exactId).get();
        if (snap?.exists) {
          const obj = docSnapToObj(snap);
          const skipBankTypeCheck = colName === KB_COLLECTIONS.QUESTION_VARIANTS && filters.bankType === "variant";
          if (matchesFacets(obj, { ...filters, search: undefined }, { skipBankTypeCheck })) {
            foundDocs.push(obj);
          }
        }
      } catch {
        // Ignore lookup error and continue
      }
    }
    if (foundDocs.length > 0 || /^id:/i.test(String(filters.search || "").trim())) {
      return {
        items: foundDocs.slice(0, safeLimit),
        total: foundDocs.length,
        limit: safeLimit,
        offset: 0,
        hasMore: false,
        nextCursor: null,
      };
    }
  }

  if (targetCols.length === 1) {
    const res = await queryAdminCollection(db, targetCols[0], filters, {
      limit: safeLimit,
      offset: safeOffset,
      cursor,
      sort,
    });
    return {
      items: res.items,
      total: res.total,
      limit: safeLimit,
      offset: safeOffset,
      hasMore: res.hasMore,
      nextCursor: res.hasMore && res.items.length > 0 ? res.items[res.items.length - 1].id : null,
    };
  }

  // Bounded merge across questions + question_variants
  const perColLimit = Math.min(200, safeLimit + safeOffset + 1);
  const [qRes, vRes] = await Promise.all([
    queryAdminCollection(db, KB_COLLECTIONS.QUESTIONS, { ...filters, bankType: "all" }, { limit: perColLimit, offset: 0, sort }),
    queryAdminCollection(db, KB_COLLECTIONS.QUESTION_VARIANTS, { ...filters, bankType: "all" }, { limit: perColLimit, offset: 0, sort }),
  ]);

  const seen = new Set();
  const merged = [];
  for (const item of [...qRes.items, ...vRes.items]) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  const sorted = sortQuestionDocs(merged, sort);
  const items = sorted.slice(safeOffset, safeOffset + safeLimit);
  const hasMore = safeOffset + safeLimit < sorted.length || qRes.hasMore || vRes.hasMore;

  return {
    items,
    total: sorted.length,
    limit: safeLimit,
    offset: safeOffset,
    hasMore,
    nextCursor: hasMore && items.length > 0 ? items[items.length - 1].id : null,
  };
}

async function runCountQuery(query) {
  const snap = await query.count().get();
  const data = typeof snap?.data === "function" ? snap.data() : snap;
  return Number(data?.count) || 0;
}

export async function getKbKpiCounts(db) {
  const qCol = db.collection(KB_COLLECTIONS.QUESTIONS);
  const vCol = db.collection(KB_COLLECTIONS.QUESTION_VARIANTS);
  const rCol = db.collection(KB_COLLECTIONS.REVIEW_TASKS);

  if (typeof qCol.count === "function") {
    const statuses = ["draft", "pending_review", "approved", "rejected", "archived"];
    const exams = ["jee_main", "jee_advanced", "neet_ug", "mht_cet"];
    const subjects = ["physics", "chemistry", "maths", "botany", "zoology", "biology"];

    const [
      totalQuestions,
      totalVariants,
      pyqCount,
      openReviewTasks,
      statusCounts,
      examCounts,
      subjectCounts,
    ] = await Promise.all([
      runCountQuery(qCol).catch(() => 0),
      typeof vCol.count === "function" ? runCountQuery(vCol).catch(() => 0) : Promise.resolve(0),
      typeof qCol.where === "function" ? runCountQuery(qCol.where("isPyq", "==", true)).catch(() => 0) : Promise.resolve(0),
      typeof rCol.count === "function" && typeof rCol.where === "function"
        ? runCountQuery(rCol.where("status", "==", "open")).catch(() => 0)
        : Promise.resolve(0),
      Promise.all(
        statuses.map(async (st) => [
          st,
          typeof qCol.where === "function" ? await runCountQuery(qCol.where("publicationStatus", "==", st)).catch(() => 0) : 0,
        ])
      ),
      Promise.all(
        exams.map(async (ex) => [
          ex,
          typeof qCol.where === "function" ? await runCountQuery(qCol.where("examIds", "array-contains", ex)).catch(() => 0) : 0,
        ])
      ),
      Promise.all(
        subjects.map(async (subj) => [
          subj,
          typeof qCol.where === "function" ? await runCountQuery(qCol.where("subjectId", "==", subj)).catch(() => 0) : 0,
        ])
      ),
    ]);

    return {
      totalQuestions,
      totalVariants,
      pyqCount,
      openReviewTasks,
      byStatus: Object.fromEntries(statusCounts),
      byExam: Object.fromEntries(examCounts.filter(([, c]) => c > 0)),
      bySubject: Object.fromEntries(subjectCounts.filter(([, c]) => c > 0)),
    };
  }

  // Fallback for in-memory mock DBs without .count()
  const [qSnap, vSnap] = await Promise.all([
    qCol.get(),
    vCol.get().catch(() => ({ docs: [] })),
  ]);
  const docs = (qSnap?.docs || []).map((d) => docSnapToObj(d));
  const variantDocs = (vSnap?.docs || []).map((d) => docSnapToObj(d));

  const byStatus = { draft: 0, pending_review: 0, approved: 0, rejected: 0, archived: 0 };
  const byExam = {};
  const bySubject = {};
  let pyqCount = 0;

  for (const d of docs) {
    const st = d.publicationStatus || "draft";
    byStatus[st] = (byStatus[st] || 0) + 1;
    if (d.isPyq) pyqCount += 1;
    for (const ex of d.examIds || []) {
      byExam[ex] = (byExam[ex] || 0) + 1;
    }
    if (d.subjectId) {
      bySubject[d.subjectId] = (bySubject[d.subjectId] || 0) + 1;
    }
  }

  let openReviewTasks = 0;
  try {
    const rq = typeof rCol.where === "function" ? rCol.where("status", "==", "open") : rCol;
    const rSnap = await rq.get();
    openReviewTasks = (rSnap?.docs || []).filter((d) => (d.data?.()?.status || "open") === "open").length;
  } catch {
    openReviewTasks = 0;
  }

  return {
    totalQuestions: docs.length,
    totalVariants: variantDocs.length,
    pyqCount,
    openReviewTasks,
    byStatus,
    byExam,
    bySubject,
  };
}

export async function retrieveBankQuestions(db, filters = {}) {
  const count = Math.max(1, Math.min(180, Number(filters.count) || 10));
  const excludeIds = new Set((filters.excludeIds || []).map((id) => String(id)));
  const canonicalExam = filters.examId ? normalizeExamId(filters.examId) || filters.examId : "";
  const poolCap = Math.max(count * 4, 150);

  // 1. Query verified master questions
  let masterQuery = db.collection(KB_COLLECTIONS.QUESTIONS);
  if (typeof masterQuery.where === "function") {
    masterQuery = masterQuery.where("publicationStatus", "==", "approved");
    if (canonicalExam) {
      masterQuery = masterQuery.where("examIds", "array-contains", canonicalExam);
    }
  }
  if (typeof masterQuery.limit === "function") {
    masterQuery = masterQuery.limit(poolCap);
  }

  // 2. Query approved & redistributable question_variants
  const buildVariantQuery = (withRightsFilter = true) => {
    let vq = db.collection(KB_COLLECTIONS.QUESTION_VARIANTS);
    if (typeof vq.where === "function") {
      vq = vq.where("publicationStatus", "==", "approved");
      if (withRightsFilter) {
        vq = vq.where("rights.redistributionAllowed", "==", true);
      }
      if (canonicalExam) {
        vq = vq.where("examIds", "array-contains", canonicalExam);
      }
    }
    if (typeof vq.limit === "function") {
      vq = vq.limit(poolCap);
    }
    return vq;
  };

  const [masterSnap, variantSnap] = await Promise.all([
    masterQuery.get().catch(() => ({ docs: [] })),
    buildVariantQuery(true)
      .get()
      .catch(async () => buildVariantQuery(false).get().catch(() => ({ docs: [] }))),
  ]);

  const masterDocs = (masterSnap?.docs || []).map((d) => docSnapToObj(d));
  const variantDocs = (variantSnap?.docs || []).map((d) => docSnapToObj(d));

  const seenIds = new Set();
  const candidates = [];

  for (const d of masterDocs) {
    if (!d?.id || seenIds.has(d.id)) continue;
    if (
      matchesFacets(d, {
        ...filters,
        publicationStatus: "approved",
        excludeIds,
      })
    ) {
      seenIds.add(d.id);
      candidates.push(d);
    }
  }

  for (const d of variantDocs) {
    if (!d?.id || seenIds.has(d.id)) continue;
    if (d.promotedToMasterId && seenIds.has(d.promotedToMasterId)) continue;
    if (
      matchesFacets(d, {
        ...filters,
        publicationStatus: "approved",
        requireRedistribution: true,
        excludeIds,
      })
    ) {
      seenIds.add(d.id);
      candidates.push(d);
    }
  }

  // Shuffle lightly for variety while preserving candidate pool
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }

  return candidates.slice(0, count);
}

export async function getQuestionById(db, id, collection = KB_COLLECTIONS.QUESTIONS) {
  const snap = await db.collection(collection).doc(String(id)).get();
  if (!snap?.exists) return null;
  return docSnapToObj(snap);
}

export async function createQuestion(db, rawQuestion, { actorUid = "", collection = KB_COLLECTIONS.QUESTIONS } = {}) {
  const nowIso = new Date().toISOString();
  const normalized = normalizeQuestionDoc(rawQuestion, { createdBy: actorUid, updatedBy: actorUid });
  const id = normalized.id || generateQuestionId(normalized);
  const payload = {
    ...normalized,
    id,
    promotedToMasterId: normalized.promotedToMasterId ?? null,
    accuracyRate: computeAccuracyRate(normalized),
    searchTokens: computeSearchTokens({ ...normalized, id }),
    createdBy: normalized.createdBy || actorUid,
    updatedBy: actorUid || normalized.updatedBy,
    createdAt: normalized.createdAt || nowIso,
    updatedAt: nowIso,
  };
  await db.collection(collection).doc(id).set(payload, { merge: true });
  return payload;
}

export async function updateQuestion(db, id, patch = {}, { actorUid = "", collection = KB_COLLECTIONS.QUESTIONS } = {}) {
  const ref = db.collection(collection).doc(String(id));
  const snap = await ref.get();
  if (!snap?.exists) return null;
  const existing = docSnapToObj(snap);
  const nowIso = new Date().toISOString();
  const merged = {
    ...existing,
    ...patch,
    id: String(id),
    updatedBy: actorUid || existing.updatedBy || "",
    updatedAt: nowIso,
  };
  // Recompute searchTokens & accuracyRate when relevant fields change or are missing
  merged.searchTokens = computeSearchTokens({ ...merged, searchTokens: undefined });
  merged.accuracyRate = computeAccuracyRate(merged);

  await ref.set(merged, { merge: true });
  return merged;
}

export async function archiveQuestion(db, id, { actorUid = "", notes = "" } = {}) {
  return updateQuestion(
    db,
    id,
    {
      publicationStatus: "archived",
      ...(notes ? { adminNotes: notes } : {}),
    },
    { actorUid }
  );
}

export async function hardDeleteQuestion(db, id, { collection = KB_COLLECTIONS.QUESTIONS } = {}) {
  const ref = db.collection(collection).doc(String(id));
  const snap = await ref.get();
  if (!snap?.exists) return false;
  await ref.delete();
  return true;
}

export async function promoteQuestionToBank(db, id, opts = {}) {
  const actorUid = opts.actorUid || "";
  const bankType = opts.bankType || "official_bank";
  const nowIso = new Date().toISOString();
  const docId = String(id).trim();
  if (!docId) return null;

  // 1. Check question_variants/{id} first
  const variantRef = db.collection(KB_COLLECTIONS.QUESTION_VARIANTS).doc(docId);
  const variantSnap = await variantRef.get();

  if (variantSnap?.exists) {
    const variant = docSnapToObj(variantSnap);

    // Idempotency: if promotedToMasterId already exists in questions, return it WITHOUT overwriting master
    if (variant.promotedToMasterId) {
      const existingMasterSnap = await db.collection(KB_COLLECTIONS.QUESTIONS).doc(String(variant.promotedToMasterId)).get();
      if (existingMasterSnap?.exists) {
        return {
          ok: true,
          id: variant.promotedToMasterId,
          masterId: variant.promotedToMasterId,
          alreadyPromoted: true,
          question: docSnapToObj(existingMasterSnap),
        };
      }
    }

    // Determine collision-free master ID (never overwrite an existing master doc)
    let masterId = docId.startsWith("q_master_")
      ? docId
      : `q_master_${docId.replace(/^(?:var_|q_)/, "")}`;

    const candidateSnap = await db.collection(KB_COLLECTIONS.QUESTIONS).doc(masterId).get();
    if (candidateSnap?.exists) {
      const existingMaster = docSnapToObj(candidateSnap);
      if (existingMaster.promotedFromVariantId === docId) {
        await variantRef.set(
          {
            promotedToMasterId: masterId,
            publicationStatus: "approved",
            updatedBy: actorUid || variant.updatedBy || "",
            updatedAt: nowIso,
          },
          { merge: true }
        );
        return {
          ok: true,
          id: masterId,
          masterId,
          alreadyPromoted: true,
          question: existingMaster,
        };
      }
      masterId = `q_master_${createHash("sha256")
        .update(`${docId}:${variant.stem || ""}:${nowIso}:${Math.random()}`)
        .digest("hex")
        .slice(0, 16)}`;
    }

    const masterPayload = {
      ...variant,
      id: masterId,
      bankType,
      publicationStatus: "approved",
      parentQuestionId: variant.parentQuestionId || docId,
      promotedFromVariantId: docId,
      promotedToMasterId: null,
      rights: {
        ...(variant.rights || {}),
        redistributionAllowed: variant.rights?.redistributionAllowed !== false,
      },
      accuracyRate: computeAccuracyRate(variant),
      searchTokens: computeSearchTokens({ ...variant, id: masterId }),
      createdBy: variant.createdBy || actorUid,
      updatedBy: actorUid || variant.updatedBy || "",
      createdAt: variant.createdAt || nowIso,
      updatedAt: nowIso,
    };

    await db.collection(KB_COLLECTIONS.QUESTIONS).doc(masterId).set(masterPayload);
    await variantRef.set(
      {
        promotedToMasterId: masterId,
        publicationStatus: "approved",
        updatedBy: actorUid || variant.updatedBy || "",
        updatedAt: nowIso,
      },
      { merge: true }
    );

    return {
      ok: true,
      id: masterId,
      masterId,
      alreadyPromoted: false,
      question: masterPayload,
    };
  }

  // 2. Fallback: check if already in master questions/{id}
  const masterRef = db.collection(KB_COLLECTIONS.QUESTIONS).doc(docId);
  const masterSnap = await masterRef.get();
  if (!masterSnap?.exists) return null;

  const masterDoc = docSnapToObj(masterSnap);
  if (masterDoc.publicationStatus === "approved" && (!opts.bankType || masterDoc.bankType === bankType)) {
    return {
      ok: true,
      id: docId,
      masterId: docId,
      alreadyPromoted: true,
      question: masterDoc,
    };
  }

  const updated = await updateQuestion(
    db,
    docId,
    {
      bankType,
      publicationStatus: "approved",
    },
    { actorUid, collection: KB_COLLECTIONS.QUESTIONS }
  );

  return {
    ok: true,
    id: docId,
    masterId: docId,
    alreadyPromoted: masterDoc.publicationStatus === "approved",
    question: updated,
  };
}

export async function bulkUpdateQuestions(db, action, ids = [], opts = {}) {
  const uniqueIds = [...new Set(ids.map((x) => String(x).trim()).filter(Boolean))];
  const nowIso = new Date().toISOString();
  const actorUid = opts.actorUid || "";

  if (action === "promote") {
    const bankType = opts.bankType && opts.bankType !== "variant" ? opts.bankType : "official_bank";
    const promotedIds = [];
    const alreadyPromotedIds = [];
    const CHUNK = 20;
    for (let i = 0; i < uniqueIds.length; i += CHUNK) {
      const slice = uniqueIds.slice(i, i + CHUNK);
      const outcomes = await Promise.all(
        slice.map((id) => promoteQuestionToBank(db, id, { actorUid, bankType }))
      );
      for (const out of outcomes) {
        if (!out) continue;
        const resolvedId = out.masterId || out.id;
        promotedIds.push(resolvedId);
        if (out.alreadyPromoted) alreadyPromotedIds.push(resolvedId);
      }
    }
    return {
      action,
      requested: uniqueIds.length,
      committed: promotedIds.length,
      promotedIds,
      alreadyPromotedIds,
    };
  }

  const targetCollection =
    opts.collection === KB_COLLECTIONS.QUESTION_VARIANTS || opts.bankType === "variant"
      ? KB_COLLECTIONS.QUESTION_VARIANTS
      : KB_COLLECTIONS.QUESTIONS;
  const ops = [];

  for (const id of uniqueIds) {
    const ref = db.collection(targetCollection).doc(id);
    if (action === "delete" && opts.hard) {
      ops.push({ type: "delete", ref });
      continue;
    }

    const patch = { updatedAt: nowIso, updatedBy: actorUid };
    if (action === "approve") patch.publicationStatus = "approved";
    else if (action === "reject") patch.publicationStatus = "rejected";
    else if (action === "archive" || action === "delete") patch.publicationStatus = "archived";
    else if (action === "assign_status" && opts.publicationStatus) {
      patch.publicationStatus = opts.publicationStatus;
    } else if (action === "tag" && Array.isArray(opts.tags)) {
      patch.tags = [...new Set(opts.tags.map((t) => String(t).trim()).filter(Boolean))];
    }
    if (opts.adminNotes) patch.adminNotes = String(opts.adminNotes);

    ops.push({ type: "set", ref, data: patch, options: { merge: true } });
  }

  const committed = await commitInChunks(db, ops, MAX_BATCH_WRITES);
  return { action, requested: uniqueIds.length, committed };
}

export async function batchImportQuestions(db, records = [], opts = {}) {
  const nowIso = new Date().toISOString();
  const targetCollection =
    opts.target === KB_COLLECTIONS.QUESTIONS || opts.target === "questions"
      ? KB_COLLECTIONS.QUESTIONS
      : KB_COLLECTIONS.QUESTION_VARIANTS;

  const ops = [];
  const items = [];
  const skipped = [];
  const rejectedRights = [];
  const seenIds = new Set();

  for (let i = 0; i < records.length; i++) {
    const raw = records[i];
    const normalized = normalizeQuestionDoc(raw, {
      examId: opts.defaultExamId || "jee_main",
      bankType: opts.defaultBankType || "qbp_import",
      publicationStatus: opts.defaultStatus || "pending_review",
      sourceName: opts.sourceName || "import",
      createdBy: opts.actorUid || "import",
      updatedBy: opts.actorUid || "import",
    });

    const deterministicId = normalized.id || generateQuestionId(normalized);

    if (targetCollection === KB_COLLECTIONS.QUESTIONS && normalized.rights?.redistributionAllowed !== true) {
      const rejection = {
        index: i,
        id: deterministicId,
        reason: "rights.redistributionAllowed must be true before importing into questions",
      };
      skipped.push(rejection);
      rejectedRights.push(rejection);
      continue;
    }

    if (seenIds.has(deterministicId)) {
      skipped.push({ index: i, id: deterministicId, reason: "duplicate_in_batch" });
      continue;
    }
    seenIds.add(deterministicId);

    const payload = {
      ...normalized,
      id: deterministicId,
      promotedToMasterId: normalized.promotedToMasterId ?? null,
      accuracyRate: computeAccuracyRate(normalized),
      searchTokens: computeSearchTokens({ ...normalized, id: deterministicId }),
      updatedAt: nowIso,
    };

    items.push(payload);
    if (!opts.dryRun && db) {
      ops.push({
        type: "set",
        ref: db.collection(targetCollection).doc(deterministicId),
        data: payload,
        options: { merge: true },
      });
    }
  }

  const committed = opts.dryRun || !db ? 0 : await commitInChunks(db, ops, MAX_BATCH_WRITES);
  return {
    dryRun: Boolean(opts.dryRun),
    target: targetCollection,
    count: items.length,
    committed,
    skipped,
    rejectedRights,
    items,
  };
}

export async function exportQuestions(db, filters = {}, { limit = 5000 } = {}) {
  const res = await listQuestionsAdmin(db, filters, { limit, offset: 0 });
  return res.items;
}

export async function listTaxonomy(db, kind, filters = {}) {
  if (!VALID_TAXONOMY_KINDS.has(kind)) throw new Error(`Unsupported taxonomy kind: ${kind}`);
  let q = db.collection(kind);
  if (filters.examId && typeof q.where === "function") {
    q = q.where("examId", "==", filters.examId);
  }
  const snap = await q.get();
  return (snap?.docs || []).map((d) => docSnapToObj(d));
}

export async function upsertTaxonomyItem(db, kind, id, data = {}) {
  if (!VALID_TAXONOMY_KINDS.has(kind)) throw new Error(`Unsupported taxonomy kind: ${kind}`);
  const nowIso = new Date().toISOString();
  const payload = { ...data, id: String(id), updatedAt: nowIso };
  await db.collection(kind).doc(String(id)).set(payload, { merge: true });
  return payload;
}

export async function deleteTaxonomyItem(db, kind, id) {
  if (!VALID_TAXONOMY_KINDS.has(kind)) throw new Error(`Unsupported taxonomy kind: ${kind}`);
  const ref = db.collection(kind).doc(String(id));
  const snap = await ref.get();
  if (!snap?.exists) return false;
  await ref.delete();
  return true;
}

export async function listReviewTasks(db, { status = "", limit = 100 } = {}) {
  let q = db.collection(KB_COLLECTIONS.REVIEW_TASKS);
  if (status && typeof q.where === "function") {
    q = q.where("status", "==", status);
  }
  const snap = await q.get();
  return (snap?.docs || [])
    .map((d) => docSnapToObj(d))
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
    .slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
}

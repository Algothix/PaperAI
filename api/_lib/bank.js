import crypto from "node:crypto";
import admin from "firebase-admin";
import {
  resolveBankKey,
  getMarksScheme,
  buildScopedChapterKey,
} from "./exam-patterns.js";

const MAX_SEEN_IDS = 500;

/**
 * Normalize question text for deterministic SHA-1 deduplication.
 */
export function normalizeQuestionText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^\p{L}\p{N}\s$+\-*/=^_.()]/gu, "")
    .trim();
}

/**
 * Compute SHA-1 hex hash of normalized question text (questionBank document ID).
 */
export function hashQuestion(text) {
  const normalized = normalizeQuestionText(text);
  return crypto.createHash("sha1").update(normalized, "utf8").digest("hex");
}

/**
 * Read recently seen bank IDs for a user (1 Firestore read, capped at 500).
 */
export async function readSeenIds(db, uid) {
  if (!db || !uid) return [];
  try {
    const snap = await db.collection("users").doc(uid).collection("meta").doc("seen").get();
    if (!snap.exists) return [];
    const ids = snap.data()?.ids;
    return Array.isArray(ids) ? ids.slice(-MAX_SEEN_IDS) : [];
  } catch (err) {
    console.warn("Could not read seen IDs:", err?.message || err);
    return [];
  }
}

/**
 * Append newly served bank IDs to users/{uid}/meta/seen (capped at 500).
 */
export async function appendSeenIds(db, uid, newIds = []) {
  if (!db || !uid || !Array.isArray(newIds) || newIds.length === 0) return;
  try {
    const seenRef = db.collection("users").doc(uid).collection("meta").doc("seen");
    const existing = await readSeenIds(db, uid);
    const merged = [...new Set([...existing, ...newIds])].slice(-MAX_SEEN_IDS);
    await seenRef.set({ ids: merged, updatedAt: Date.now() }, { merge: true });
  } catch (err) {
    console.warn("Could not update seen IDs:", err?.message || err);
  }
}

/**
 * Build a deterministic normalized chapter key for indexed questionBank lookups:
 * e.g. "jee_main:12:physics:electrostatics" or "jee_advanced:12:physics:electrostatics"
 * Keeps neet and mhtcet keys cleanly scoped as "neet:..." and "mhtcet:...".
 */
export function buildChapterKey(examOrCfg, classStd, subject, topic, paper = null) {
  if (examOrCfg && typeof examOrCfg === "object") {
    return buildScopedChapterKey(examOrCfg, classStd, subject, topic);
  }
  const bk = resolveBankKey({ exam: examOrCfg, paper });
  return buildScopedChapterKey(bk, classStd, subject, topic);
}

/**
 * Query verified questions from questionBank strictly isolated by bankKey for JEE
 * (`jee_main` vs `jee_advanced`). Legacy untagged `exam: "jee"` docs lacking `bankKey`
 * are strictly excluded from `jee_advanced` and `jee_main` fallback queries.
 * Leaves `neet` and `mhtcet` behavior completely unchanged.
 */
export async function queryBankQuestions(
  db,
  { exam, paper = null, bankKey = null, classStd, subjects = [], topics = [], difficulty, limit = 10, excludeIds = [], subjectTotals = null }
) {
  if (!db || !limit || limit <= 0) return [];

  const resolvedBankKey = resolveBankKey({ exam, paper, bankKey });
  const isJeeSplit = resolvedBankKey === "jee_main" || resolvedBankKey === "jee_advanced";

  const excludeSet = new Set(excludeIds);
  const subjectSet = new Set(subjects);
  const topicSet = new Set(topics);
  const perSubjectUsed = {};
  const filtered = [];
  const seenInBatch = new Set();

  const acceptCandidate = (item) => {
    if (!item || excludeSet.has(item.bankId) || seenInBatch.has(item.bankId)) return false;
    // Strict JEE Main vs JEE Advanced isolation (reject untagged legacy docs or opposite bank)
    if (isJeeSplit) {
      const itemBk = item.bankKey
        ? String(item.bankKey).toLowerCase()
        : item.paper === "advanced"
        ? "jee_advanced"
        : item.paper === "main"
        ? "jee_main"
        : null;
      if (itemBk !== resolvedBankKey) return false;
      // Never serve MCQ_MULTIPLE into JEE Main
      if (resolvedBankKey === "jee_main" && String(item.type || "").toUpperCase() === "MCQ_MULTIPLE") {
        return false;
      }
    }
    if (subjectSet.size > 0 && !subjectSet.has(item.subject)) return false;
    if (topicSet.size > 0 && !topicSet.has(item.topic)) return false;
    if (
      classStd &&
      classStd !== "both" &&
      classStd !== "Both (11th & 12th)" &&
      item.class &&
      item.class !== "both" &&
      item.class !== "Both (11th & 12th)" &&
      item.class !== classStd
    ) {
      return false;
    }
    if (difficulty && item.difficulty && item.difficulty.toLowerCase().includes("hard") && difficulty.toLowerCase() === "easy") {
      return false;
    }
    if (subjectTotals && subjectTotals[item.subject] != null) {
      const used = perSubjectUsed[item.subject] || 0;
      if (used >= subjectTotals[item.subject]) return false;
      perSubjectUsed[item.subject] = used + 1;
    }
    seenInBatch.add(item.bankId);
    filtered.push({
      bankId: item.bankId,
      ...(isJeeSplit ? { bankKey: resolvedBankKey, paper: resolvedBankKey === "jee_advanced" ? "advanced" : "main" } : {}),
      subject: item.subject,
      topic: item.topic,
      type: item.type || "MCQ_SINGLE",
      question: item.question,
      options: item.options || [],
      correctAnswer: item.correctAnswer,
      explanation: item.explanation || "",
      difficulty: item.difficulty || "Moderate",
      verified: true,
      fromBank: true,
    });
    return true;
  };

  // 1. Targeted chapter-indexed queries when subjects & topics are specified
  const targetClasses =
    !classStd || classStd === "both" || classStd === "Both (11th & 12th)"
      ? exam === "jee"
        ? ["11", "12", "both"]
        : ["Class 11th", "Class 12th", "both"]
      : [classStd, "both"];

  if (subjects.length > 0 && topics.length > 0 && topics.length <= 12) {
    const chapterKeys = [];
    for (const subj of subjects) {
      for (const topic of topics) {
        for (const cls of targetClasses) {
          chapterKeys.push(buildChapterKey({ exam, paper, bankKey: resolvedBankKey }, cls, subj, topic));
        }
      }
    }
    const perKeyLimit = Math.min(20, Math.max(4, Math.ceil(limit / Math.max(1, subjects.length)) * 2));
    const uniqueKeys = [...new Set(chapterKeys)].slice(0, 18);
    try {
      const pivot = Math.random();
      const snaps = await Promise.all(
        uniqueKeys.map(async (ck) => {
          const runCk = async (op) => {
            let q = db
              .collection("questionBank")
              .where("chapterKey", "==", ck)
              .where("verified", "==", true);
            if (isJeeSplit) {
              q = q.where("bankKey", "==", resolvedBankKey);
            }
            q = q.where("rand", op, pivot).orderBy("rand").limit(perKeyLimit);
            const snap = await q.get();
            return snap.docs.map((d) => ({ bankId: d.id, ...d.data(), verified: true, fromBank: true }));
          };
          let rows = await runCk(">=");
          if (rows.length < perKeyLimit) rows = rows.concat(await runCk("<"));
          return rows;
        })
      );
      for (const rows of snaps) {
        for (const item of rows) {
          acceptCandidate(item);
          if (filtered.length >= limit) return filtered;
        }
      }
    } catch (err) {
      console.warn("questionBank chapterKey index fallback (deploy firestore.indexes.json):", err?.message || err);
    }
  }

  if (filtered.length >= limit) return filtered;

  // 2. Fallback window: strictly bankKey-scoped for JEE; existing (exam, verified, rand) for NEET/MHT-CET
  const pivot = Math.random();
  const fetchLimit = Math.min(45, Math.max(limit * 3, 18));

  const runWindow = async (operator) => {
    const q = db
      .collection("questionBank")
      .where(isJeeSplit ? "bankKey" : "exam", "==", isJeeSplit ? resolvedBankKey : exam)
      .where("verified", "==", true)
      .where("rand", operator, pivot)
      .orderBy("rand")
      .limit(fetchLimit);

    const snap = await q.get();
    return snap.docs.map((d) => ({ bankId: d.id, ...d.data(), verified: true, fromBank: true }));
  };

  let candidates = [];
  try {
    candidates = await runWindow(">=");
    if (candidates.length < limit) {
      const wrap = await runWindow("<");
      candidates = candidates.concat(wrap);
    }
  } catch (err) {
    console.warn("questionBank query fallback (check composite indexes):", err?.message || err);
    return filtered;
  }

  for (const item of candidates) {
    acceptCandidate(item);
    if (filtered.length >= limit) break;
  }

  return filtered;
}

/**
 * Write verified questions into questionBank/{hash}, deduplicated by SHA-1 hash.
 * Stores explicit `bankKey`, `paper`, `marksScheme`, and bankKey-scoped `chapterKey`.
 * Cross-bank guard: refuses to overwrite a doc owned by the opposite JEE bank (`jee_main` vs `jee_advanced`).
 */
export async function saveVerifiedQuestions(db, questions, meta = {}) {
  if (!db || !Array.isArray(questions) || questions.length === 0) return [];

  const now = Date.now();
  const defaultBankKey = resolveBankKey(meta);
  const refs = questions.map((q) => db.collection("questionBank").doc(hashQuestion(q.question)));

  let existingById = new Map();
  try {
    const snaps = typeof db.getAll === "function" ? await db.getAll(...refs) : await Promise.all(refs.map((r) => r.get()));
    for (const s of snaps || []) {
      if (s?.exists) existingById.set(s.id, s.data() || {});
    }
  } catch {
    existingById = new Map();
  }

  const batch = db.batch();
  const savedIds = [];

  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    const hash = hashQuestion(q.question);
    const ref = refs[i];
    const examVal = meta.exam || q.exam || "";
    const paperVal =
      examVal === "jee"
        ? meta.paper === "advanced" || q.paper === "advanced" || q.bankKey === "jee_advanced"
          ? "advanced"
          : "main"
        : null;
    const bankKey = resolveBankKey({ exam: examVal, paper: paperVal, bankKey: q.bankKey || meta.bankKey || defaultBankKey });
    const isJeeSplit = bankKey === "jee_main" || bankKey === "jee_advanced";

    // Cross-bank duplicate guard: never mix JEE Main and JEE Advanced docs under the same SHA-1 hash
    if (isJeeSplit && existingById.has(hash)) {
      const existing = existingById.get(hash) || {};
      const existingBk = existing.bankKey
        ? String(existing.bankKey).toLowerCase()
        : existing.paper === "advanced"
        ? "jee_advanced"
        : existing.paper === "main"
        ? "jee_main"
        : null;
      if (existingBk && existingBk !== bankKey) {
        console.warn(`[bank] Cross-bank duplicate skipped: ${hash} already belongs to ${existingBk}, refusing ${bankKey}.`);
        continue;
      }
    }

    const classVal = meta.classStd || q.class || "";
    const subjectVal = q.subject || "";
    const topicVal = q.topic || "";
    const docFields = {
      exam: examVal,
      ...(isJeeSplit ? { bankKey, paper: paperVal, marksScheme: getMarksScheme(bankKey) } : {}),
      class: classVal,
      subject: subjectVal,
      topic: topicVal,
      chapterKey: buildChapterKey({ exam: examVal, paper: paperVal, bankKey }, classVal, subjectVal, topicVal),
      difficulty: q.difficulty || meta.difficulty || "Moderate",
      type: q.type || "MCQ_SINGLE",
      question: q.question,
      options: q.options || [],
      correctAnswer: q.correctAnswer,
      explanation: q.explanation || "",
      verified: true,
      verifiedAt: now,
      rand: Math.random(),
      stats: {
        served: 0,
        attempted: 0,
        correct: 0,
        avgTimeSec: 0,
      },
      createdAt: now,
    };

    batch.set(ref, docFields, { merge: true });
    savedIds.push(hash);
  }

  if (savedIds.length > 0) {
    await batch.commit();
  }
  return savedIds;
}

/**
 * Increment stats.served best-effort on bank questions pulled into a session.
 */
export async function markBankQuestionsServed(db, bankIds = []) {
  if (!db || !Array.isArray(bankIds) || bankIds.length === 0) return;
  try {
    const batch = db.batch();
    const inc = admin.firestore.FieldValue.increment(1);
    for (const id of bankIds) {
      if (!id) continue;
      batch.set(
        db.collection("questionBank").doc(id),
        { stats: { served: inc } },
        { merge: true }
      );
    }
    await batch.commit();
  } catch (err) {
    console.warn("Could not increment served counts:", err?.message || err);
  }
}

/**
 * Record cumulative answer-verification pass/reject totals for admin observability (1 write).
 */
export async function recordVerificationStats(db, { checked = 0, accepted = 0, rejected = 0 }) {
  if (!db || checked <= 0) return;
  try {
    await db
      .collection("stats")
      .doc("verification")
      .set(
        {
          totalChecked: admin.firestore.FieldValue.increment(checked),
          accepted: admin.firestore.FieldValue.increment(accepted),
          rejected: admin.firestore.FieldValue.increment(rejected),
          updatedAt: Date.now(),
        },
        { merge: true }
      );
  } catch (err) {
    console.warn("Could not record verification stats:", err?.message || err);
  }
}

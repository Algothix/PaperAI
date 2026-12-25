import crypto from "node:crypto";
import admin from "firebase-admin";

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
 * Query verified questions from questionBank using cheap random sampling (rand >= pivot).
 * Never performs a full-collection scan. Falls back cleanly to [] if composite index is not yet built.
 */
export async function queryBankQuestions(
  db,
  { exam, classStd, subjects = [], topics = [], difficulty, limit = 10, excludeIds = [], subjectTotals = null }
) {
  if (!db || !limit || limit <= 0) return [];

  const excludeSet = new Set(excludeIds);
  const pivot = Math.random();
  const fetchLimit = Math.min(45, Math.max(limit * 3, 18));

  const runWindow = async (operator) => {
    const q = db
      .collection("questionBank")
      .where("exam", "==", exam)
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
    console.warn("questionBank query fallback (check composite index exam+verified+rand):", err?.message || err);
    return [];
  }

  const subjectSet = new Set(subjects);
  const topicSet = new Set(topics);
  const perSubjectUsed = {};

  const filtered = [];
  const seenInBatch = new Set();

  for (const item of candidates) {
    if (excludeSet.has(item.bankId) || seenInBatch.has(item.bankId)) continue;
    if (subjectSet.size > 0 && !subjectSet.has(item.subject)) continue;
    if (topicSet.size > 0 && !topicSet.has(item.topic)) continue;
    if (
      classStd &&
      classStd !== "both" &&
      classStd !== "Both (11th & 12th)" &&
      item.class &&
      item.class !== "both" &&
      item.class !== "Both (11th & 12th)" &&
      item.class !== classStd
    ) {
      continue;
    }
    if (difficulty && item.difficulty && item.difficulty.toLowerCase().includes("hard") && difficulty.toLowerCase() === "easy") {
      continue;
    }

    if (subjectTotals && subjectTotals[item.subject] != null) {
      const used = perSubjectUsed[item.subject] || 0;
      if (used >= subjectTotals[item.subject]) continue;
      perSubjectUsed[item.subject] = used + 1;
    }

    seenInBatch.add(item.bankId);
    filtered.push({
      bankId: item.bankId,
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
    if (filtered.length >= limit) break;
  }

  return filtered;
}

/**
 * Write verified questions into questionBank/{hash}, deduplicated by SHA-1 hash.
 * Uses Firestore batched writes to keep write operations minimal.
 */
export async function saveVerifiedQuestions(db, questions, meta = {}) {
  if (!db || !Array.isArray(questions) || questions.length === 0) return [];

  const now = Date.now();
  const batch = db.batch();
  const savedIds = [];

  for (const q of questions) {
    const hash = hashQuestion(q.question);
    const ref = db.collection("questionBank").doc(hash);
    batch.set(
      ref,
      {
        exam: meta.exam || q.exam || "",
        class: meta.classStd || q.class || "",
        subject: q.subject || "",
        topic: q.topic || "",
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
      },
      { merge: true }
    );
    savedIds.push(hash);
  }

  await batch.commit();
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

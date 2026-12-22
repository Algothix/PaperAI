import crypto from "node:crypto";
import {
  TEACHER_COLLECTIONS,
  TEACHER_TEST_STATUSES,
  TEACHER_MAX_ACTIVE_TESTS,
} from "./teacher-config.js";

export const SAFE_TEST_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

/**
 * Compute authoritative resultsReleaseAt timestamp (UTC ms):
 * - closesAt when hardStop is enabled
 * - closesAt + durationSec * 1000 otherwise (last moment any attempt could still run)
 */
export function computeResultsReleaseAt({ closesAt, durationSec = 3600, hardStop = false } = {}) {
  const closeMs = Number(closesAt) || 0;
  if (!closeMs) return 0;
  if (hardStop) return closeMs;
  const durMs = Math.max(60, Number(durationSec) || 3600) * 1000;
  return closeMs + durMs;
}

/**
 * Derive authoritative lifecycle status from stored status + window timestamps at server `nowMs`.
 */
export function resolveEffectiveTestStatus(testDoc = {}, nowMs = Date.now()) {
  const stored = String(testDoc?.status || TEACHER_TEST_STATUSES.DRAFT).toLowerCase();
  if (stored === TEACHER_TEST_STATUSES.DRAFT || stored === TEACHER_TEST_STATUSES.ARCHIVED) {
    return stored;
  }
  if (stored === TEACHER_TEST_STATUSES.CLOSED) {
    return TEACHER_TEST_STATUSES.CLOSED;
  }
  const opensAt = Number(testDoc?.window?.opensAt) || 0;
  const closesAt = Number(testDoc?.window?.closesAt) || 0;
  if (closesAt > 0 && nowMs > closesAt) {
    return TEACHER_TEST_STATUSES.CLOSED;
  }
  if (opensAt > 0 && nowMs < opensAt) {
    return TEACHER_TEST_STATUSES.SCHEDULED;
  }
  if (opensAt > 0 && closesAt > 0 && nowMs >= opensAt && nowMs <= closesAt) {
    return TEACHER_TEST_STATUSES.LIVE;
  }
  return stored;
}

/**
 * Count non-archived tests owned by a teacher (used to enforce TEACHER_MAX_ACTIVE_TESTS).
 */
export async function countTeacherOwnedTests(db, uid) {
  const snap = await db
    .collection(TEACHER_COLLECTIONS.TESTS)
    .where("ownerUid", "==", uid)
    .limit(TEACHER_MAX_ACTIVE_TESTS + 20)
    .get();
  let active = 0;
  for (const d of snap?.docs || []) {
    const data = d.data() || {};
    if (data.status !== TEACHER_TEST_STATUSES.ARCHIVED) {
      active += 1;
    }
  }
  return active;
}

/**
 * Build a sanitized summary view of a teacherTest document for dashboard/tests list UI.
 */
export function formatTeacherTestSummary(id, docData = {}, nowMs = Date.now()) {
  const effectiveStatus = resolveEffectiveTestStatus(docData, nowMs);
  const counts = docData.counts || {};
  const attemptsCount = Math.max(0, Number(counts.submitted ?? counts.attempts) || 0);
  const scoreSumPct = Number(counts.scorePctSum) || 0;
  const avgScorePct = attemptsCount > 0 ? Number((scoreSumPct / attemptsCount).toFixed(1)) : null;

  return {
    id,
    title: docData.title || "Untitled Test",
    exam: docData.exam || "jee",
    paper: docData.paper || null,
    group: docData.group || null,
    classLevel: docData.classLevel || "12",
    topicsCount: Number(docData.topicsCount) || 0,
    questionCount: Number(docData.questionCount) || 0,
    maxMarks: Number(docData.maxMarks) || 0,
    method: docData.method || "manual",
    status: effectiveStatus,
    storedStatus: docData.status || TEACHER_TEST_STATUSES.DRAFT,
    shareCode: docData.shareCode || "",
    linkEnabled: docData.linkEnabled !== false,
    accessMode: docData.accessMode || "open",
    hasPin: Boolean(docData.pinConfig?.hasPin),
    pinDeadlineAt: docData.pinConfig?.deadlineAt || null,
    durationSec: Number(docData.settings?.durationSec) || 3600,
    window: docData.window || null,
    resultsReleaseAt: docData.window?.resultsReleaseAt || null,
    counts: {
      started: Math.max(0, Number(counts.started) || 0),
      submitted: attemptsCount,
      avgScorePct,
    },
    saveToBank: Boolean(docData.saveToBank),
    version: Math.max(1, Number(docData.version) || 1),
    createdAt: docData.createdAt || null,
    updatedAt: docData.updatedAt || null,
    publishedAt: docData.publishedAt || null,
  };
}

export async function deleteCollectionDocsByQuery(colRef, field, val, maxBatch = 200) {
  if (!colRef) return 0;
  const snap = await colRef.where(field, "==", val).limit(maxBatch).get().catch(() => null);
  if (!snap || snap.empty) return 0;
  let deleted = 0;
  for (const d of snap.docs) {
    await colRef.doc(d.id).delete().catch(() => {});
    deleted += 1;
  }
  return deleted;
}

export async function deleteSubcollectionDocs(docRef, subName, maxBatch = 350) {
  if (!docRef) return 0;
  const subRef = docRef.collection(subName);
  const snap = await subRef.limit(maxBatch).get().catch(() => null);
  if (!snap || snap.empty) return 0;
  let deleted = 0;
  for (const d of snap.docs) {
    await subRef.doc(d.id).delete().catch(() => {});
    deleted += 1;
  }
  return deleted;
}

export function generateTestId() {
  return `tt_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
}

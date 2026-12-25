import { authenticateRequest, hasRecentAuthTime, isAdminIdentity, sendJson } from "../_lib/auth.js";
import { isValidFirestoreDocId } from "../_lib/http.js";
import {
  VALID_FEEDBACK_STATUSES,
  applyRatingStatsDelta,
  calculateAverageRating,
} from "../../js/feedback-validation.js";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 20;
const MAX_SCAN_DOCS = 200;

function parseFilters(query = {}) {
  const ratingNum = Number(query.rating);
  const rating = Number.isInteger(ratingNum) && ratingNum >= 1 && ratingNum <= 5 ? ratingNum : null;
  const category = query.category && query.category !== "all" ? String(query.category).trim() : null;
  const exam = query.exam && query.exam !== "all" ? String(query.exam).trim() : null;
  const status = query.status && query.status !== "all" ? String(query.status).trim() : null;
  const allowPublic =
    query.allowPublic === "true" ? true : query.allowPublic === "false" ? false : null;
  const dateFrom = query.dateFrom ? Number(query.dateFrom) : null;
  const dateTo = query.dateTo ? Number(query.dateTo) : null;
  const search = query.search ? String(query.search).trim().toLowerCase() : "";
  const cursor = query.cursor ? Number(query.cursor) : null;
  const rawLimit = Number(query.limit);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(MAX_PAGE_SIZE, rawLimit) : DEFAULT_PAGE_SIZE;

  return { rating, category, exam, status, allowPublic, dateFrom, dateTo, search, cursor, limit };
}

function matchesFilters(docData, filters) {
  if (filters.rating !== null && Number(docData.rating) !== filters.rating) return false;
  if (filters.category && docData.category !== filters.category) return false;
  if (filters.exam && docData.exam !== filters.exam) return false;
  if (filters.status && docData.status !== filters.status) return false;
  if (filters.allowPublic !== null && Boolean(docData.allowPublic) !== filters.allowPublic) return false;
  const createdAt = Number(docData.createdAt) || 0;
  if (Number.isFinite(filters.dateFrom) && filters.dateFrom !== null && createdAt < filters.dateFrom) {
    return false;
  }
  if (Number.isFinite(filters.dateTo) && filters.dateTo !== null && createdAt > filters.dateTo) {
    return false;
  }
  if (filters.search) {
    const hay = `${docData.displayName || ""} ${docData.message || ""} ${docData.category || ""} ${docData.exam || ""}`.toLowerCase();
    if (!hay.includes(filters.search)) return false;
  }
  return true;
}

function projectAdminFeedback(docId, data = {}) {
  return {
    id: String(docId || data.id || ""),
    displayName: String(data.displayName || "Student"),
    rating: Number(data.rating) || 0,
    category: String(data.category || "other"),
    exam: String(data.exam || "none"),
    message: String(data.message || ""),
    allowPublic: Boolean(data.allowPublic),
    allowContact: Boolean(data.allowContact),
    contactEmail: data.allowContact && data.contactEmail ? String(data.contactEmail) : null,
    status: String(data.status || "new"),
    featuredTestimonialId: data.featuredTestimonialId || null,
    page: String(data.page || ""),
    appVersion: String(data.appVersion || ""),
    createdAt: Number(data.createdAt) || 0,
    updatedAt: Number(data.updatedAt) || Number(data.createdAt) || 0,
  };
}

export async function handleAdminFeedbackWithDeps(db, method, { query = {}, body = {}, nowMs = Date.now() } = {}) {
  if (!db) return { statusCode: 500, body: { error: "Database unavailable." } };

  if (method === "GET") {
    const filters = parseFilters(query);
    const hasFilter =
      filters.rating !== null ||
      Boolean(filters.category) ||
      Boolean(filters.exam) ||
      Boolean(filters.status) ||
      filters.allowPublic !== null ||
      (Number.isFinite(filters.dateFrom) && filters.dateFrom !== null) ||
      (Number.isFinite(filters.dateTo) && filters.dateTo !== null) ||
      Boolean(filters.search);

    const fetchLimit = hasFilter ? MAX_SCAN_DOCS : filters.limit + 1;
    let q = db.collection("feedback").orderBy("createdAt", "desc");
    if (Number.isFinite(filters.cursor) && filters.cursor !== null) {
      q = q.startAfter(filters.cursor);
    }

    const [snap, statsSnap, unreadSnap, publicSnap] = await Promise.all([
      q.limit(fetchLimit).get(),
      db.collection("stats").doc("feedback").get(),
      db.collection("feedback").where("status", "==", "new").get().catch(() => null),
      db.collection("feedback").where("allowPublic", "==", true).get().catch(() => null),
    ]);

    const matched = [];
    const docs = snap?.docs || [];
    let lastScannedCreatedAt = null;
    let reachedEnd = docs.length < fetchLimit;

    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i];
      const data = doc.data() || {};
      lastScannedCreatedAt = Number(data.createdAt) || 0;
      if (matchesFilters(data, filters)) {
        matched.push(projectAdminFeedback(doc.id, data));
        if (matched.length === filters.limit) {
          if (i < docs.length - 1) {
            reachedEnd = false;
          }
          break;
        }
      }
    }

    const nextCursor = !reachedEnd && lastScannedCreatedAt !== null ? lastScannedCreatedAt : null;

    const statsData = statsSnap?.exists ? statsSnap.data() || {} : {};
    const byRatingRaw = statsData.byRating || {};
    const summary = {
      count: Math.max(0, Number(statsData.count) || 0),
      average: calculateAverageRating(statsData),
      byRating: {
        1: Math.max(0, Number(byRatingRaw[1] ?? byRatingRaw["1"]) || 0),
        2: Math.max(0, Number(byRatingRaw[2] ?? byRatingRaw["2"]) || 0),
        3: Math.max(0, Number(byRatingRaw[3] ?? byRatingRaw["3"]) || 0),
        4: Math.max(0, Number(byRatingRaw[4] ?? byRatingRaw["4"]) || 0),
        5: Math.max(0, Number(byRatingRaw[5] ?? byRatingRaw["5"]) || 0),
      },
      unreadCount: unreadSnap ? unreadSnap.size || 0 : 0,
      publicConsentCount: publicSnap ? publicSnap.size || 0 : 0,
    };

    return {
      statusCode: 200,
      body: {
        ok: true,
        items: matched,
        nextCursor,
        summary,
      },
    };
  }

  if (method === "PATCH") {
    const id = String(body?.id || "").trim();
    const status = String(body?.status || "").trim();
    if (!isValidFirestoreDocId(id)) return { statusCode: 400, body: { error: "Valid Feedback ID is required." } };
    if (!VALID_FEEDBACK_STATUSES.includes(status)) {
      return { statusCode: 400, body: { error: "Invalid feedback status." } };
    }

    const ref = db.collection("feedback").doc(id);
    const snap = await ref.get();
    if (!snap.exists) return { statusCode: 404, body: { error: "Feedback entry not found." } };

    await ref.update({ status, updatedAt: nowMs });
    return { statusCode: 200, body: { ok: true, id, status, updatedAt: nowMs } };
  }

  if (method === "DELETE") {
    const id = String(query?.id || body?.id || "").trim();
    if (!isValidFirestoreDocId(id)) return { statusCode: 400, body: { error: "Valid Feedback ID is required." } };

    const feedbackRef = db.collection("feedback").doc(id);
    const statsRef = db.collection("stats").doc("feedback");

    const deleted = await db.runTransaction(async (tx) => {
      const [feedbackSnap, statsSnap] = await Promise.all([tx.get(feedbackRef), tx.get(statsRef)]);
      if (!feedbackSnap.exists) return { found: false };
      const existing = feedbackSnap.data() || {};
      const prevStats = statsSnap.exists ? statsSnap.data() || {} : {};
      const nextStats = applyRatingStatsDelta(prevStats, {
        rating: existing.rating,
        delta: -1,
        nowMs,
      });

      tx.delete(feedbackRef);
      tx.set(statsRef, nextStats);
      return { found: true, stats: nextStats };
    });

    if (!deleted.found) {
      return { statusCode: 404, body: { error: "Feedback entry not found." } };
    }

    return { statusCode: 200, body: { ok: true, id, deleted: true, summary: deleted.stats } };
  }

  return { statusCode: 405, body: { error: "Method not allowed." } };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, {
    allowedMethods: ["GET", "PATCH", "DELETE", "OPTIONS"],
    maxBodyBytes: 16384,
    checkRevoked: true,
  });
  if (!auth.ok) return;

  const { db, method, query, body, token, corsHeaders } = auth;
  if (!isAdminIdentity(auth)) {
    return sendJson(res, 403, { error: "Admin access required." }, corsHeaders);
  }
  if ((method === "PATCH" || method === "DELETE") && !hasRecentAuthTime(token, 1800)) {
    return sendJson(
      res,
      401,
      { error: "Recent sign-in required to modify or delete feedback.", code: "auth/requires-recent-login" },
      corsHeaders
    );
  }

  try {
    const result = await handleAdminFeedbackWithDeps(db, method, {
      query: query || {},
      body: body || {},
    });
    return sendJson(res, result.statusCode, result.body, corsHeaders);
  } catch (err) {
    console.error("admin-feedback error:", err?.message || "unknown");
    return sendJson(res, 500, { error: err?.message || "Failed to process feedback request." }, corsHeaders);
  }
}

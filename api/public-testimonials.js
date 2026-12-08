import { getFirebaseAdmin } from "./_lib/auth.js";
import { checkMethodAndCors, sendJson } from "./_lib/http.js";
import { calculateAverageRating, normalizeExamTag, formatStudentDisplayName } from "../js/feedback-validation.js";

const MAX_PUBLIC_TESTIMONIALS = 12;

function emptyPublicPayload() {
  return {
    ok: true,
    testimonials: [],
    summary: {
      count: 0,
      average: 0,
      byRating: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
    },
  };
}

export function sanitizePublicTestimonial(docId, data = {}) {
  const ratingNum = Number(data.rating);
  const rating = Number.isInteger(ratingNum) && ratingNum >= 1 && ratingNum <= 5 ? ratingNum : 5;
  return {
    id: String(docId || data.id || ""),
    name: formatStudentDisplayName(data.name || "Student"),
    role: String(data.role || "Aspirant").slice(0, 48),
    exam: normalizeExamTag(data.exam || "all"),
    achievement: String(data.achievement || "").slice(0, 80),
    message: String(data.message || "").slice(0, 400),
    rating,
  };
}

export async function getPublicTestimonialsWithDeps(db) {
  if (!db) return emptyPublicPayload();
  try {
    const [testimonialsSnap, statsSnap] = await Promise.all([
      db
        .collection("testimonials")
        .where("visible", "==", true)
        .orderBy("order", "asc")
        .limit(MAX_PUBLIC_TESTIMONIALS)
        .get(),
      db.collection("stats").doc("feedback").get(),
    ]);

    const testimonials = [];
    if (testimonialsSnap && !testimonialsSnap.empty) {
      for (const doc of testimonialsSnap.docs) {
        const data = doc.data() || {};
        if (data.visible !== true) continue;
        testimonials.push(sanitizePublicTestimonial(doc.id, data));
      }
    }

    const statsData = statsSnap?.exists ? statsSnap.data() || {} : {};
    const count = Math.max(0, Number(statsData.count) || 0);
    const average = calculateAverageRating(statsData);
    const byRatingRaw = statsData.byRating || {};
    const byRating = {
      1: Math.max(0, Number(byRatingRaw[1] ?? byRatingRaw["1"]) || 0),
      2: Math.max(0, Number(byRatingRaw[2] ?? byRatingRaw["2"]) || 0),
      3: Math.max(0, Number(byRatingRaw[3] ?? byRatingRaw["3"]) || 0),
      4: Math.max(0, Number(byRatingRaw[4] ?? byRatingRaw["4"]) || 0),
      5: Math.max(0, Number(byRatingRaw[5] ?? byRatingRaw["5"]) || 0),
    };

    return {
      ok: true,
      testimonials,
      summary: {
        count,
        average,
        byRating,
      },
    };
  } catch {
    return emptyPublicPayload();
  }
}

export default async function handler(req, res) {
  const pre = checkMethodAndCors(req, res, {
    allowedMethods: ["GET", "OPTIONS"],
    cacheControl: "public, s-maxage=600, stale-while-revalidate=60",
  });
  if (!pre.ok) return;

  let db = null;
  try {
    db = getFirebaseAdmin().db;
  } catch {
    return sendJson(res, 200, emptyPublicPayload(), pre.corsHeaders);
  }

  const payload = await getPublicTestimonialsWithDeps(db);
  return sendJson(res, 200, payload, pre.corsHeaders);
}

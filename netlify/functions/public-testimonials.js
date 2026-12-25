import { getFirebaseAdmin, getCorsHeaders, jsonResponse } from "./_lib/auth.js";
import { calculateAverageRating, normalizeExamTag, formatStudentDisplayName } from "../../js/feedback-validation.js";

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

export const handler = async (event) => {
  const { headers: corsHeaders } = getCorsHeaders(event, {
    allowMethods: ["GET", "OPTIONS"],
    cacheControl: "public, max-age=600, s-maxage=600",
  });

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: corsHeaders, body: "" };
  }

  if (event.httpMethod !== "GET") {
    return jsonResponse(405, { error: "Method not allowed." }, corsHeaders);
  }

  let db = null;
  try {
    db = getFirebaseAdmin().firestore();
  } catch {
    return jsonResponse(200, emptyPublicPayload(), corsHeaders);
  }

  const payload = await getPublicTestimonialsWithDeps(db);
  return jsonResponse(200, payload, corsHeaders);
};

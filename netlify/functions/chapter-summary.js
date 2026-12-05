import { authenticateRequest, jsonResponse } from "./_lib/auth.js";
import { callGemini } from "./_lib/gemini.js";
import { consumeUserDailyFeatureQuota, consumeGlobalGeminiBudget } from "./_lib/quotas.js";

const DAILY_SUMMARY_LIMIT = 5;

export function slugifySummaryPart(str = "") {
  return String(str || "general")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64) || "general";
}

const SUMMARY_SCHEMA = {
  type: "OBJECT",
  properties: {
    bullets: {
      type: "ARRAY",
      items: { type: "STRING" },
    },
  },
  required: ["bullets"],
};

export async function getOrGenerateChapterSummaryWithDeps({
  db,
  uid,
  exam,
  subject,
  chapter,
  nowMs = Date.now(),
  callGeminiFn = callGemini,
} = {}) {
  const safeExam = String(exam || "").toLowerCase().trim();
  const safeSubj = String(subject || "").trim().slice(0, 50);
  const safeChap = String(chapter || "").trim().slice(0, 120);

  if (!["jee", "neet", "mhtcet"].includes(safeExam) || !safeSubj || !safeChap) {
    return { status: 400, body: { error: "Valid exam, subject, and chapter are required." } };
  }

  const key = `${safeExam}_${slugifySummaryPart(safeSubj)}_${slugifySummaryPart(safeChap)}`;
  const summaryRef = db.collection("topicSummaries").doc(key);

  // 1. Check Firestore server-only cache first (costs zero user daily quota)
  try {
    const cachedSnap = await summaryRef.get();
    if (cachedSnap.exists) {
      const data = cachedSnap.data() || {};
      if (Array.isArray(data.bullets) && data.bullets.length > 0) {
        return {
          status: 200,
          body: { ok: true, key, bullets: data.bullets.slice(0, 5), cached: true },
        };
      }
    }
  } catch {}

  // 2. Enforce 5 new summary generations per user per IST day in server-only private doc + check global circuit breaker
  const quota = await consumeUserDailyFeatureQuota(db, uid, "chapterSummary", DAILY_SUMMARY_LIMIT, nowMs);
  if (!quota.allowed) {
    return {
      status: 200,
      body: { ok: true, key, bullets: [], skippedReason: "daily_limit" },
    };
  }
  const budget = await consumeGlobalGeminiBudget(db, { units: 1, nowMs });
  if (!budget.allowed) {
    return {
      status: 200,
      body: { ok: true, key, bullets: [], skippedReason: "daily_limit" },
    };
  }

  // 3. Best-effort original AI summary (8-9s timeout budget)
  try {
    const examTitle = safeExam === "neet" ? "NEET UG" : safeExam === "mhtcet" ? "MHT-CET" : "JEE";
    const prompt = `Write 3 to 5 concise original bullet points summarizing the core exam concepts, key formulas (using standard LaTeX $...$), and common pitfalls for ${examTitle} ${safeSubj} chapter "${safeChap}". Do not quote copyrighted textbook passages verbatim. Keep each bullet under 28 words.`;

    const res = await callGeminiFn(prompt, SUMMARY_SCHEMA, {
      temperature: 0.4,
      maxRetries: 1,
      timeoutMs: 9000,
      systemInstruction:
        "You are an Indian competitive exam tutor creating ultra-concise original revision bullets with standard $...$ LaTeX.",
    });

    const bullets = Array.isArray(res?.bullets)
      ? res.bullets.map((b) => String(b || "").trim()).filter(Boolean).slice(0, 5)
      : [];

    if (bullets.length > 0) {
      await summaryRef.set({
        exam: safeExam,
        subject: safeSubj,
        chapter: safeChap,
        bullets,
        createdAt: nowMs,
      });
    }

    return {
      status: 200,
      body: { ok: true, key, bullets, cached: false },
    };
  } catch {
    // Export must never fail if chapter summary generation times out or errors
    return {
      status: 200,
      body: { ok: true, key, bullets: [], skippedReason: "generation_unavailable" },
    };
  }
}

export const handler = async (event) => {
  const auth = await authenticateRequest(event, { allowedMethod: "POST" });
  if (!auth.ok) return auth.response;

  const { uid, db, corsHeaders } = auth;
  let body = {};
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return jsonResponse(400, { error: "Invalid JSON request body." }, corsHeaders);
  }

  const res = await getOrGenerateChapterSummaryWithDeps({
    db,
    uid,
    exam: body.exam,
    subject: body.subject,
    chapter: body.chapter,
  });
  return jsonResponse(res.status, res.body, corsHeaders);
};

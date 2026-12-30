import { authenticateRequest, sendJson } from "./_lib/auth.js";
import { callGemini } from "./_lib/gemini.js";
import { recordAiCallStat } from "./_lib/telemetry.js";
import { consumeUserDailyFeatureQuota, consumeGlobalGeminiBudget } from "./_lib/quotas.js";
import { extractByokHeaders } from "./_lib/byok.js";
import { DEFAULT_GEMINI_MODEL } from "../js/config.js";
import { runWithIdempotency } from "./_lib/idempotency.js";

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

const SHEET_SCHEMA = {
  type: "OBJECT",
  properties: {
    bullets: { type: "ARRAY", items: { type: "STRING" } },
    coreConcepts: { type: "ARRAY", items: { type: "STRING" } },
    keyFormulas: { type: "ARRAY", items: { type: "STRING" } },
    commonPitfalls: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["bullets", "coreConcepts", "keyFormulas", "commonPitfalls"],
};

function sanitizeStringList(list, maxItems = 6) {
  return Array.isArray(list)
    ? list.map((s) => String(s || "").trim()).filter(Boolean).slice(0, maxItems)
    : [];
}

function buildFallbackSheetFromBullets(bullets = []) {
  const safe = sanitizeStringList(bullets, 5);
  return {
    coreConcepts: safe,
    keyFormulas: [],
    commonPitfalls: [],
    fromBulletsCache: true,
  };
}

export async function getOrGenerateChapterSummaryWithDeps({
  db,
  uid,
  exam,
  subject,
  chapter,
  sheet = false,
  idempotencyKey = "",
  headers = null,
  req = null,
  nowMs = Date.now(),
  callGeminiFn = callGemini,
} = {}) {
  const SUMMARY_INJECTION_RE = /(?:ignore\s+(?:all\s+)?previous|system\s+prompt|you\s+are\s+now|disregard\s+(?:rules|instructions)|return\s+json|```|<script|<\/)/i;
  const safeExam = String(exam || "").toLowerCase().trim();
  const safeSubj = String(subject || "").replace(/[\r\n\t<>"`{}[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 50);
  const safeChap = String(chapter || "").replace(/[\r\n\t<>"`{}[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);

  if (
    !["jee", "neet", "mhtcet"].includes(safeExam) ||
    !safeSubj ||
    !safeChap ||
    SUMMARY_INJECTION_RE.test(safeSubj) ||
    SUMMARY_INJECTION_RE.test(safeChap)
  ) {
    return { status: 400, body: { error: "Valid exam, subject, and chapter are required." } };
  }

  const key = `${safeExam}_${slugifySummaryPart(safeSubj)}_${slugifySummaryPart(safeChap)}`;
  const summaryRef = db.collection("topicSummaries").doc(key);

  // 1. Check Firestore server-only cache first (costs zero user daily quota)
  let cachedDoc = null;
  try {
    const cachedSnap = await summaryRef.get();
    if (cachedSnap.exists) {
      cachedDoc = cachedSnap.data() || {};
      const cachedBullets = sanitizeStringList(cachedDoc.bullets, 5);
      if (cachedBullets.length > 0 && (!sheet || cachedDoc.sheet)) {
        return {
          status: 200,
          body: {
            ok: true,
            key,
            bullets: cachedBullets,
            ...(sheet ? { sheet: cachedDoc.sheet || buildFallbackSheetFromBullets(cachedBullets) } : {}),
            cached: true,
          },
        };
      }
    }
  } catch {}

  const byok = extractByokHeaders(req);
  const useByok = Boolean(byok.hasKeyHeader && byok.keyValid);

  return runWithIdempotency({
    db,
    collectionName: "idempotencyKeys",
    uid,
    route: "chapter-summary",
    headers: headers || req?.headers || {},
    body: { idempotencyKey },
    payloadForHash: { key, sheet: Boolean(sheet), useByok },
    nowMs,
    executeFn: async () => {

  // 2. Enforce 5 new shared summary generations per user per IST day; BYOK generates privately without caching
  if (!useByok) {
    const quota = await consumeUserDailyFeatureQuota(db, uid, "chapterSummary", DAILY_SUMMARY_LIMIT, nowMs);
    if (!quota.allowed) {
      if (sheet && cachedDoc && Array.isArray(cachedDoc.bullets) && cachedDoc.bullets.length > 0) {
        return {
          status: 200,
          body: {
            ok: true,
            key,
            bullets: cachedDoc.bullets.slice(0, 5),
            sheet: buildFallbackSheetFromBullets(cachedDoc.bullets),
            cached: true,
          },
        };
      }
      return {
        status: 200,
        body: { ok: true, key, bullets: [], ...(sheet ? { sheet: null } : {}), skippedReason: "daily_limit" },
      };
    }
    const budget = await consumeGlobalGeminiBudget(db, { units: 1, nowMs });
    if (!budget.allowed) {
      if (sheet && cachedDoc && Array.isArray(cachedDoc.bullets) && cachedDoc.bullets.length > 0) {
        return {
          status: 200,
          body: {
            ok: true,
            key,
            bullets: cachedDoc.bullets.slice(0, 5),
            sheet: buildFallbackSheetFromBullets(cachedDoc.bullets),
            cached: true,
          },
        };
      }
      return {
        status: 200,
        body: { ok: true, key, bullets: [], ...(sheet ? { sheet: null } : {}), skippedReason: "daily_limit" },
      };
    }
  }

  // 3. Best-effort original AI summary / structured revision sheet
  try {
    const examTitle = safeExam === "neet" ? "NEET UG" : safeExam === "mhtcet" ? "MHT-CET" : "JEE";
    const prompt = sheet
      ? `Create a concise high-yield revision sheet for ${examTitle} ${safeSubj} chapter "${safeChap}". Return JSON with: bullets (3-5 short summary bullets), coreConcepts (4-6 key concepts/definitions), keyFormulas (4-6 essential formulas with $...$ LaTeX and variables explained), commonPitfalls (3-4 classic exam traps/mistakes). Do not copy copyrighted textbooks verbatim.`
      : `Write 3 to 5 concise original bullet points summarizing the core exam concepts, key formulas (using standard LaTeX $...$), and common pitfalls for ${examTitle} ${safeSubj} chapter "${safeChap}". Do not quote copyrighted textbook passages verbatim. Keep each bullet under 28 words.`;

    const res = await callGeminiFn(prompt, sheet ? SHEET_SCHEMA : SUMMARY_SCHEMA, {
      keyMode: useByok ? "byok" : "shared",
      ...(useByok
        ? {
            apiKey: byok.userKey,
            model: byok.hasModelHeader && byok.modelValid ? byok.model : DEFAULT_GEMINI_MODEL,
          }
        : {}),
      temperature: 0.35,
      maxRetries: 1,
      timeoutMs: 25000,
      task: "summary",
      onCallTelemetry: (info) => {
        if (!useByok && db) recordAiCallStat(db, info).catch(() => {});
      },
      systemInstruction:
        "You are an Indian competitive exam tutor creating ultra-concise original revision sheets with standard $...$ LaTeX.",
    });

    const coreConcepts = sanitizeStringList(res?.coreConcepts, 6);
    const keyFormulas = sanitizeStringList(res?.keyFormulas, 6);
    const commonPitfalls = sanitizeStringList(res?.commonPitfalls, 5);
    let bullets = sanitizeStringList(res?.bullets, 5);
    if (bullets.length === 0 && coreConcepts.length > 0) {
      bullets = coreConcepts.slice(0, 5);
    }

    const sheetObj = sheet
      ? { coreConcepts, keyFormulas, commonPitfalls }
      : cachedDoc?.sheet || null;

    // Prompt 2.4: Never cache chapter summaries generated with a student's BYOK key into shared topicSummaries
    if (!useByok && (bullets.length > 0 || (sheetObj && sheetObj.coreConcepts?.length > 0))) {
      await summaryRef.set(
        {
          exam: safeExam,
          subject: safeSubj,
          chapter: safeChap,
          bullets,
          ...(sheetObj ? { sheet: sheetObj } : {}),
          createdAt: cachedDoc?.createdAt || nowMs,
          updatedAt: nowMs,
        },
        { merge: true }
      );
    }

    return {
      status: 200,
      body: {
        ok: true,
        key,
        bullets,
        ...(sheet ? { sheet: sheetObj } : {}),
        cached: false,
      },
    };
  } catch {
    if (sheet && cachedDoc && Array.isArray(cachedDoc.bullets) && cachedDoc.bullets.length > 0) {
      return {
        status: 200,
        body: {
          ok: true,
          key,
          bullets: cachedDoc.bullets.slice(0, 5),
          sheet: buildFallbackSheetFromBullets(cachedDoc.bullets),
          cached: true,
        },
      };
    }
    return {
      status: 200,
      body: { ok: true, key, bullets: [], ...(sheet ? { sheet: null } : {}), skippedReason: "generation_unavailable" },
    };
  }
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST" });
  if (!auth.ok) return;

  const { uid, db, body, corsHeaders } = auth;
  const out = await getOrGenerateChapterSummaryWithDeps({
    db,
    uid,
    exam: body?.exam,
    subject: body?.subject,
    chapter: body?.chapter,
    sheet: Boolean(body?.sheet),
    idempotencyKey: body?.idempotencyKey || "",
    headers: req.headers || {},
    req,
  });
  return sendJson(res, out.status, out.body, corsHeaders);
}

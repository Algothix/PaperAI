import { authenticateRequest, jsonResponse } from "./_lib/auth.js";
import { stripSecretsFromValue } from "./_lib/exam-engine.js";
import {
  TOP_Q_MIN_ATTEMPTS,
  TOP_Q_SET_SIZE,
  TOP_Q_XP_PER_CORRECT,
  TOP_Q_DAILY_XP_CAP,
} from "../../js/config.js";
import { getChapterWeightageLevel } from "../../js/syllabus.js";
import { DEFAULT_TIMEZONE, normalizeTimeZone, getLocalDateParts } from "../../js/gamification-config.js";

const VALID_EXAMS = new Set(["jee", "neet", "mhtcet"]);

export async function runTopQuestionsQuery({ db, uid, params = {}, nowMs = Date.now() } = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const exam = String(params.exam || "jee").toLowerCase().trim();
  if (!VALID_EXAMS.has(exam)) {
    return { status: 400, body: { error: "Invalid exam. Supported: jee, neet, mhtcet." } };
  }

  const subject = String(params.subject || "").trim();
  const topic = String(params.topic || "").trim();
  const difficulty = String(params.difficulty || "").trim();
  const hideSolved = params.hideSolved === true || params.hideSolved === "true" || params.hideSolved === "1";
  const reqLimit = Math.max(1, Math.min(20, Number(params.limit) || TOP_Q_SET_SIZE));

  let candidatesSnap = null;
  let indexMissing = false;
  try {
    let q = db
      .collection("questionBank")
      .where("eligible", "==", true)
      .where("exam", "==", exam);
    if (subject && subject !== "all") {
      q = q.where("subject", "==", subject);
    }
    candidatesSnap = await q.orderBy("missScore", "desc").limit(50).get();
  } catch (err) {
    const msg = String(err?.message || err || "");
    if (msg.includes("index") || msg.includes("FAILED_PRECONDITION")) {
      indexMissing = true;
    } else {
      console.warn("top-questions query failed:", msg);
    }
    candidatesSnap = null;
  }

  const userRef = db.collection("users").doc(uid);
  const [topqSnap, gamSnap] = await Promise.all([
    userRef.collection("topq").limit(200).get().catch(() => null),
    userRef.collection("profile").doc("gamification").get().catch(() => null),
  ]);

  const userTopqById = new Map();
  if (topqSnap && !topqSnap.empty) {
    topqSnap.docs.forEach((d) => {
      userTopqById.set(d.id, d.data() || {});
    });
  }

  const gamData = gamSnap && gamSnap.exists ? gamSnap.data() || {} : {};
  const tz = normalizeTimeZone(gamData.tz || params.tz || DEFAULT_TIMEZONE);
  const todayKey = getLocalDateParts(nowMs, tz).dateKey;
  const dailyXpUsed = gamData.topqXpDate === todayKey ? Math.max(0, Number(gamData.topqXpToday) || 0) : 0;

  const docs = candidatesSnap?.docs || [];
  const filtered = [];

  for (const d of docs) {
    const row = d.data() || {};
    const stats = row.stats || {};
    const attempted = Math.max(0, Number(stats.attempted) || 0);
    if (attempted < TOP_Q_MIN_ATTEMPTS) continue;
    if (topic && topic !== "all" && String(row.topic || "").toLowerCase() !== topic.toLowerCase()) continue;
    if (
      difficulty &&
      difficulty !== "all" &&
      String(row.difficulty || "").toLowerCase() !== difficulty.toLowerCase()
    ) {
      continue;
    }

    const userAttempt = userTopqById.get(d.id) || null;
    const solved = Boolean(userAttempt?.solved);
    if (hideSolved && solved) continue;

    const correct = Math.max(0, Number(stats.correct) || 0);
    const skipped = Math.max(0, Number(stats.skipped) || 0);
    const served = Math.max(attempted + skipped, Number(stats.served) || 0, 1);
    const wrongPct = attempted > 0 ? Math.round(((attempted - correct) / attempted) * 100) : 0;
    const skipPct = Math.round((skipped / served) * 100);

    filtered.push({
      bankId: d.id,
      exam: row.exam || exam,
      subject: row.subject || "",
      topic: row.topic || "",
      type: row.type || "MCQ_SINGLE",
      difficulty: row.difficulty || "Moderate",
      question: row.question || "",
      options: Array.isArray(row.options) ? row.options : [],
      verified: Boolean(row.verified),
      missScore: Number(row.missScore) || 0,
      chapterWeightage: row.chapterWeightage || getChapterWeightageLevel(exam, row.subject, row.topic),
      communityStats: {
        attempted,
        wrongPct,
        skipPct,
        avgTimeSec: Number(stats.avgTimeSec) || 0,
      },
      userStatus: {
        attemptedBefore: Boolean(userAttempt),
        solved,
        lastResult: userAttempt?.result || null,
        xpClaimed: Boolean(userAttempt?.xpAwardedEver),
      },
    });
  }

  const sliced = stripSecretsFromValue(filtered.slice(0, reqLimit));

  return {
    status: 200,
    body: {
      ok: true,
      exam,
      questions: sliced,
      totalMatching: filtered.length,
      dailyXpUsed,
      dailyXpCap: TOP_Q_DAILY_XP_CAP,
      xpPerCorrect: TOP_Q_XP_PER_CORRECT,
      minAttemptsThreshold: TOP_Q_MIN_ATTEMPTS,
      ...(indexMissing ? { indexPending: true } : {}),
    },
  };
}

export const handler = async (event) => {
  const auth = await authenticateRequest(event, { allowedMethods: ["GET", "POST"] });
  if (!auth.ok) return auth.response;

  const { uid, db, corsHeaders } = auth;
  let params = {};
  if (event.httpMethod === "GET") {
    params = event.queryStringParameters || {};
  } else {
    try {
      params = JSON.parse(event.body || "{}");
    } catch {
      return jsonResponse(400, { error: "Invalid JSON request body." }, corsHeaders);
    }
  }

  const res = await runTopQuestionsQuery({ db, uid, params });
  return jsonResponse(res.status, res.body, corsHeaders);
};

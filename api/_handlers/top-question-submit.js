import { authenticateRequest, sendJson } from "../_lib/auth.js";
import { isValidFirestoreDocId } from "../_lib/http.js";
import { scoreQuestion } from "../../js/scoring.js";
import { TOP_Q_XP_PER_CORRECT, TOP_Q_DAILY_XP_CAP } from "../../js/config.js";
import {
  DEFAULT_TIMEZONE,
  normalizeTimeZone,
  getLocalDateParts,
  getLocalWeekKey,
  getLevelInfo,
} from "../../js/gamification-config.js";
import { updateBankStatsBatch } from "../_lib/exam-finalize.js";
import { inferAutoMistakeTag } from "../../js/srs.js";
import { runWithIdempotency } from "../_lib/idempotency.js";

const VALID_EXAMS = new Set(["jee", "neet", "mhtcet"]);

export async function runTopQuestionSubmit({ db, uid, body = {}, headers = {}, nowMs = Date.now() } = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const bankId = String(body.bankId || "").trim();
  if (!isValidFirestoreDocId(bankId) || bankId.length > 80) {
    return { status: 400, body: { error: "Valid bankId is required." } };
  }

  const given = body.given !== undefined && body.given !== null ? String(body.given).trim().slice(0, 64) : "";
  if (!given) {
    return { status: 400, body: { error: "Please select or enter an answer before submitting." } };
  }

  return runWithIdempotency({
    db,
    collectionName: "idempotencyKeys",
    uid,
    route: "top-question-submit",
    headers,
    body,
    payloadForHash: { bankId, given, exam: body.exam || "", paper: body.paper || "", group: body.group || "" },
    nowMs,
    onReplayFn: async ({ body: cachedBody }) => {
      const snap = await db.collection("questionBank").doc(bankId).get().catch(() => null);
      const q = snap?.exists ? snap.data() || {} : {};
      return {
        ...cachedBody,
        correctAnswer: q.correctAnswer ?? "",
        explanation: q.explanation || "",
      };
    },
    executeFn: async () => {
      const bankRef = db.collection("questionBank").doc(bankId);
      const bankSnap = await bankRef.get();
      if (!bankSnap.exists) {
        return { status: 404, body: { error: "Question not found in question bank." } };
      }

      const qDoc = bankSnap.data() || {};
      const resolvedExam = String(qDoc.exam || body.exam || "jee").toLowerCase();
      if (!VALID_EXAMS.has(resolvedExam)) {
        return { status: 400, body: { error: "Invalid exam on question." } };
      }

  const timeSec = Math.max(0, Math.min(3600, Math.round(Number(body.timeSec) || 0)));
  const outcome = scoreQuestion(resolvedExam, qDoc, given, {
    paper: body.paper || (qDoc.type === "MCQ_MULTIPLE" ? "advanced" : "main"),
    group: body.group || "PCM",
  });

  const userRef = db.collection("users").doc(uid);
  const topqRef = userRef.collection("topq").doc(bankId);
  const gamRef = userRef.collection("profile").doc("gamification");

  let txResult = null;
  if (typeof db.runTransaction === "function") {
    txResult = await db.runTransaction(async (tx) => {
      const [topqSnap, gamSnap] = await Promise.all([tx.get(topqRef), tx.get(gamRef)]);
      const prevTopq = topqSnap.exists ? topqSnap.data() || {} : {};
      const prevGam = gamSnap.exists ? gamSnap.data() || {} : {};

      const resolvedTz = normalizeTimeZone(body.tz || prevGam.tz || DEFAULT_TIMEZONE);
      const todayKey = getLocalDateParts(nowMs, resolvedTz).dateKey;
      const weekId = getLocalWeekKey(nowMs, resolvedTz);

      const usedToday = prevGam.topqXpDate === todayKey ? Math.max(0, Number(prevGam.topqXpToday) || 0) : 0;
      const xpAlreadyEarnedForQuestion = Boolean(prevTopq.xpAwardedEver);

      let xpAwarded = 0;
      if (outcome.result === "correct" && !xpAlreadyEarnedForQuestion && usedToday < TOP_Q_DAILY_XP_CAP) {
        xpAwarded = Math.min(TOP_Q_XP_PER_CORRECT, TOP_Q_DAILY_XP_CAP - usedToday);
      }

      const nextTopqToday = usedToday + xpAwarded;
      const prevXpWeek = prevGam.weekId === weekId ? Number(prevGam.xpWeek) || 0 : 0;
      const nextXpTotal = (Number(prevGam.xpTotal) || 0) + xpAwarded;
      const nextXpWeek = prevXpWeek + xpAwarded;
      const levelInfo = getLevelInfo(nextXpTotal);

      tx.set(
        topqRef,
        {
          bankId,
          exam: resolvedExam,
          subject: qDoc.subject || "",
          topic: qDoc.topic || "",
          result: outcome.result,
          given,
          solved: outcome.result === "correct" || Boolean(prevTopq.solved),
          xpAwardedEver: xpAlreadyEarnedForQuestion || xpAwarded > 0,
          attemptsCount: (Number(prevTopq.attemptsCount) || 0) + 1,
          lastAttemptedAt: nowMs,
        },
        { merge: true }
      );

      tx.set(
        gamRef,
        {
          xpTotal: nextXpTotal,
          xpWeek: nextXpWeek,
          weekId,
          level: levelInfo.level,
          levelTitle: levelInfo.levelTitle,
          currentLevelXp: levelInfo.currentLevelXp,
          nextLevelXp: levelInfo.nextLevelXp,
          tz: resolvedTz,
          topqXpDate: todayKey,
          topqXpToday: nextTopqToday,
          updatedAt: nowMs,
        },
        { merge: true }
      );

      return { xpAwarded, topqXpToday: nextTopqToday, xpTotal: nextXpTotal };
    });
  } else {
    const [topqSnap, gamSnap] = await Promise.all([topqRef.get(), gamRef.get()]);
    const prevTopq = topqSnap.exists ? topqSnap.data() || {} : {};
    const prevGam = gamSnap.exists ? gamSnap.data() || {} : {};
    const resolvedTz = normalizeTimeZone(body.tz || prevGam.tz || DEFAULT_TIMEZONE);
    const todayKey = getLocalDateParts(nowMs, resolvedTz).dateKey;
    const usedToday = prevGam.topqXpDate === todayKey ? Math.max(0, Number(prevGam.topqXpToday) || 0) : 0;
    const xpAwarded =
      outcome.result === "correct" && !prevTopq.xpAwardedEver && usedToday < TOP_Q_DAILY_XP_CAP
        ? Math.min(TOP_Q_XP_PER_CORRECT, TOP_Q_DAILY_XP_CAP - usedToday)
        : 0;
    await Promise.all([
      topqRef.set(
        {
          bankId,
          exam: resolvedExam,
          subject: qDoc.subject || "",
          topic: qDoc.topic || "",
          result: outcome.result,
          given,
          solved: outcome.result === "correct" || Boolean(prevTopq.solved),
          xpAwardedEver: Boolean(prevTopq.xpAwardedEver) || xpAwarded > 0,
          attemptsCount: (Number(prevTopq.attemptsCount) || 0) + 1,
          lastAttemptedAt: nowMs,
        },
        { merge: true }
      ),
      gamRef.set(
        {
          xpTotal: (Number(prevGam.xpTotal) || 0) + xpAwarded,
          topqXpDate: todayKey,
          topqXpToday: usedToday + xpAwarded,
          updatedAt: nowMs,
        },
        { merge: true }
      ),
    ]);
    txResult = {
      xpAwarded,
      topqXpToday: usedToday + xpAwarded,
      xpTotal: (Number(prevGam.xpTotal) || 0) + xpAwarded,
    };
  }

  // Update bank question stats & optionally log to Mistake Notebook when wrong
  const sideWrites = [
    updateBankStatsBatch(db, resolvedExam, [
      {
        bankId,
        subject: qDoc.subject || "",
        topic: qDoc.topic || "",
        result: outcome.result,
        timeSec,
      },
    ]).catch(() => {}),
  ];

  if (outcome.result === "wrong") {
    const mistakeRef = userRef.collection("mistakes").doc(bankId);
    sideWrites.push(
      mistakeRef
        .get()
        .catch(() => null)
        .then((mSnap) => {
          const prevM = mSnap && mSnap.exists ? mSnap.data() || {} : {};
          const keepUserTag = prevM.tagSource === "user" && prevM.tag;
          const autoTag = inferAutoMistakeTag({
            type: qDoc.type || "MCQ_SINGLE",
            given,
            correctAnswer: qDoc.correctAnswer ?? "",
            timeSec,
            benchmarkSecPerQ: 60,
          });
          return mistakeRef.set(
            {
              bankId,
              exam: resolvedExam,
              subject: qDoc.subject || "",
              topic: qDoc.topic || "",
              type: qDoc.type || "MCQ_SINGLE",
              difficulty: qDoc.difficulty || "Moderate",
              question: String(qDoc.question || "").slice(0, 8000),
              options: Array.isArray(qDoc.options) ? qDoc.options : [],
              correctAnswer: qDoc.correctAnswer ?? "",
              explanation: qDoc.explanation || "",
              lastGiven: given,
              lastWrongAnswer: given,
              wrongCount: (Number(prevM.wrongCount) || 0) + 1,
              resolved: false,
              box: 0,
              nextReviewAt: nowMs,
              lastWrongAt: nowMs,
              updatedAt: nowMs,
              tag: keepUserTag ? prevM.tag : autoTag,
              tagSource: keepUserTag ? "user" : "auto",
            },
            { merge: true }
          );
        })
        .catch((err) => {
          console.warn("top-question mistake log failed:", err?.message || err);
        })
    );
  }
  await Promise.all(sideWrites);

  return {
    status: 200,
    body: {
      ok: true,
      bankId,
      exam: resolvedExam,
      result: outcome.result,
      marks: outcome.marks,
      maxMarks: outcome.maxMarks,
      correctAnswer: qDoc.correctAnswer ?? "",
      explanation: qDoc.explanation || "",
      xpAwarded: txResult.xpAwarded,
      topqXpToday: txResult.topqXpToday,
      topqXpCap: TOP_Q_DAILY_XP_CAP,
      xpTotal: txResult.xpTotal,
    },
  };
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST" });
  if (!auth.ok) return;

  const { uid, db, body, corsHeaders } = auth;
  const out = await runTopQuestionSubmit({ db, uid, body: body || {}, headers: req.headers || {} });
  return sendJson(res, out.status, out.body, corsHeaders);
}

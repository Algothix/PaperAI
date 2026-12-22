import { readJsonBody, sendJson } from "../../../api/_lib/http.js";
import { verifyUser } from "../auth.js";
import { mapMasteryState } from "../bkt.js";
import { normalizeExamId } from "../../shared/syllabus.js";

function sanitizeProfilePatch(body = {}) {
  const allowed = {};
  if (typeof body.targetExam === "string" || typeof body.examId === "string") {
    const eid = normalizeExamId(body.targetExam || body.examId);
    if (eid) allowed.targetExam = eid;
  }
  if (Array.isArray(body.goals)) {
    allowed.goals = body.goals
      .map((g) => normalizeExamId(String(g || "")) || String(g || "").trim())
      .filter(Boolean)
      .slice(0, 6);
  }
  if (body.classLevel !== undefined && ["11", "12", "repeater", "both"].includes(String(body.classLevel))) {
    allowed.classLevel = String(body.classLevel);
  }
  if (body.targetYear !== undefined) {
    const y = Number(body.targetYear);
    if (body.targetYear === null || (Number.isInteger(y) && y >= 2024 && y <= 2035)) {
      allowed.targetYear = body.targetYear === null ? null : y;
    }
  }
  if (body.dailyGoalMinutes !== undefined) {
    const m = Number(body.dailyGoalMinutes);
    if (Number.isFinite(m) && m >= 5 && m <= 600) allowed.dailyGoalMinutes = Math.round(m);
  }
  if (body.preferredMode !== undefined) {
    const mode = String(body.preferredMode).toLowerCase();
    if (["user_directed", "adaptive", "hybrid", "revision", "mistake_focused", "exam_simulation"].includes(mode)) {
      allowed.preferredMode = mode;
    }
  }
  if (typeof body.displayName === "string") {
    const clean = body.displayName.trim().slice(0, 80);
    if (clean) allowed.displayName = clean;
  }
  return allowed;
}

export async function handleStudentProfile(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const userRef = auth.db.collection("users").doc(auth.uid);
  const prefsRef = userRef.collection("profile").doc("preferences");

  if (ctx.method === "GET") {
    const [userSnap, prefsSnap] = await Promise.all([userRef.get(), prefsRef.get()]);
    const userData = userSnap?.exists ? userSnap.data() || {} : {};
    const prefsData = prefsSnap?.exists ? prefsSnap.data() || {} : {};
    return sendJson(
      res,
      200,
      {
        ok: true,
        profile: {
          uid: auth.uid,
          email: auth.email || "",
          displayName: userData.displayName || auth.name || "",
          stats: userData.stats || null,
          xp: Number(userData.xp) || 0,
          streak: Number(userData.streak) || 0,
          longestStreak: Number(userData.longestStreak) || 0,
          preferences: prefsData,
          piProfile: userData.piProfile || {},
        },
      },
      ctx.corsHeaders
    );
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  const patch = sanitizeProfilePatch(parsed.body || {});
  if (Object.keys(patch).length === 0) {
    return sendJson(res, 400, { error: "No valid profile fields provided." }, ctx.corsHeaders);
  }

  const updatedAt = Date.now();
  await userRef.set(
    {
      piProfile: {
        ...patch,
        updatedAt,
      },
      ...(patch.displayName ? { displayName: patch.displayName } : {}),
    },
    { merge: true }
  );

  return sendJson(res, 200, { ok: true, updated: { ...patch, updatedAt } }, ctx.corsHeaders);
}

export async function handleStudentAttempts(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const limitRaw = Number(ctx.query?.limit);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.round(limitRaw))) : 25;
  const examFilter = ctx.query?.examId || ctx.query?.exam ? normalizeExamId(ctx.query.examId || ctx.query.exam) : "";

  const colRef = auth.db.collection("users").doc(auth.uid).collection("attempts");
  const snap = await colRef.limit(Math.max(limit * 2, 50)).get();
  let attempts = (snap?.docs || []).map((doc) => ({ id: doc.id, ...doc.data() }));

  if (examFilter) {
    attempts = attempts.filter((a) => {
      const e = normalizeExamId(a.examId || a.exam || "");
      return e === examFilter;
    });
  }

  attempts.sort((a, b) => {
    const ta = Date.parse(a.attemptedAt || a.submittedAt || a.createdAt || "") || Number(a.timestamp || 0);
    const tb = Date.parse(b.attemptedAt || b.submittedAt || b.createdAt || "") || Number(b.timestamp || 0);
    return tb - ta;
  });

  const page = attempts.slice(0, limit);
  return sendJson(
    res,
    200,
    {
      ok: true,
      attempts: page,
      total: attempts.length,
    },
    ctx.corsHeaders
  );
}

export async function handleStudentMastery(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const subjectFilter = String(ctx.query?.subjectId || ctx.query?.subject || "").trim().toLowerCase();
  const chapterFilter = String(ctx.query?.chapterId || ctx.query?.chapter || "").trim().toLowerCase();

  const snap = await auth.db.collection("users").doc(auth.uid).collection("mastery").get();
  let items = (snap?.docs || []).map((doc) => {
    const data = doc.data() || {};
    const pKnown = Number(data.pKnown ?? data.mastery ?? 0);
    const attempts = Number(data.attempts ?? data.totalAttempts ?? 0);
    const state = data.state || mapMasteryState(pKnown, attempts);
    return {
      conceptId: doc.id,
      ...data,
      pKnown,
      attempts,
      state,
    };
  });

  if (subjectFilter) {
    items = items.filter((m) => String(m.subjectId || "").toLowerCase() === subjectFilter);
  }
  if (chapterFilter) {
    items = items.filter((m) => String(m.chapterId || "").toLowerCase() === chapterFilter);
  }

  const summary = {
    untouched: 0,
    weak: 0,
    improving: 0,
    strong: 0,
    mastered: 0,
    total: items.length,
  };
  for (const item of items) {
    if (Object.hasOwn(summary, item.state)) summary[item.state] += 1;
  }

  return sendJson(
    res,
    200,
    {
      ok: true,
      mastery: items,
      summary,
    },
    ctx.corsHeaders
  );
}

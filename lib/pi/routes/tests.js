import { applyHeaders, getHeader, readJsonBody, sendJson } from "../../../api/_lib/http.js";
import { verifyUser } from "../auth.js";
import { GenerationSpecSchema } from "../schemas.js";
import { retrieveBankQuestions } from "../kb.js";
import { rankCandidates } from "../nbq.js";
import { generateQuestionsWithGroq, DEFAULT_BUDGET_MS } from "../groq.js";
import { verifyQuestionBatch } from "../verify.js";
import { createPiExamSession } from "../sessions.js";
import { checkAndConsumePiQuota, refundPiQuota } from "../quota.js";
import { normalizeExamId, normalizeSubjectId } from "../../shared/syllabus.js";

function wantsSse(req, body) {
  const accept = getHeader(req, "accept").toLowerCase();
  if (accept.includes("text/event-stream")) return true;
  if (body?.stream === true) return true;
  const rawUrl = String(req?.url || "");
  if (rawUrl.includes("stream=true") || rawUrl.includes("stream=1")) return true;
  return false;
}

function initSse(res, corsHeaders) {
  applyHeaders(res, {
    ...corsHeaders,
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }
}

function writeSseEvent(res, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  if (typeof res.write === "function") {
    res.write(payload);
  } else {
    res.body = (res.body || "") + payload;
  }
}

function endSse(res) {
  if (typeof res.end === "function") {
    res.end();
  }
}

function isRateLimitError(err) {
  if (!err) return false;
  if (Number(err.status) === 429 || Number(err.statusCode) === 429) return true;
  const msg = String(err.message || err.code || "").toLowerCase();
  return msg.includes("429") || msg.includes("rate limit") || msg.includes("too many requests");
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function getDefaultBankRatio() {
  const raw = Number(process.env.PI_BANK_RATIO);
  if (Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
  return 0.7;
}

export async function handleGenerateTest(req, res, ctx) {
  const auth = await verifyUser(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 401, { error: auth.error || "Unauthorized." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const rawSpec = body.spec && typeof body.spec === "object" ? { ...body.spec, ...body } : body;
  const examId = normalizeExamId(rawSpec.examId || rawSpec.exam || "jee_main") || "jee_main";
  const subjectId = rawSpec.subjectId || rawSpec.subject ? normalizeSubjectId(rawSpec.subjectId || rawSpec.subject) : undefined;
  const countNum = Number(rawSpec.count ?? rawSpec.questionCount ?? 20);
  const examMode = ["practice", "strict", "simulator"].includes(String(rawSpec.examMode || rawSpec.mode || "strict").toLowerCase())
    ? String(rawSpec.examMode || rawSpec.mode || "strict").toLowerCase()
    : "strict";
  const learningMode = [
    "user_directed",
    "adaptive",
    "hybrid",
    "revision",
    "mistake_focused",
    "exam_simulation",
  ].includes(String(rawSpec.learningMode || rawSpec.mode || "hybrid").toLowerCase())
    ? String(rawSpec.learningMode || rawSpec.mode || "hybrid").toLowerCase()
    : "hybrid";

  const candidateSpec = {
    ...rawSpec,
    examId,
    subjectId,
    count: Number.isFinite(countNum) ? Math.max(1, Math.min(200, Math.round(countNum))) : 20,
    difficulty: ["easy", "medium", "hard", "mixed"].includes(String(rawSpec.difficulty || "mixed").toLowerCase())
      ? String(rawSpec.difficulty || "mixed").toLowerCase()
      : "mixed",
    mode: learningMode,
    examMode,
    bankRatio:
      rawSpec.bankRatio !== undefined && Number.isFinite(Number(rawSpec.bankRatio))
        ? Math.max(0, Math.min(1, Number(rawSpec.bankRatio)))
        : getDefaultBankRatio(),
  };

  const validated = GenerationSpecSchema.safeParse(candidateSpec);
  if (!validated.success) {
    return sendJson(
      res,
      400,
      {
        error: "Invalid test generation specification.",
        issues: (validated.error?.issues || []).map((i) => ({ path: i.path?.join?.(".") || "", message: i.message })),
      },
      ctx.corsHeaders
    );
  }

  const spec = validated.data;
  const totalRequested = spec.count;
  const userGroqKey = getHeader(req, "x-user-groq-key").trim();
  const hasUserGroqKey = Boolean(userGroqKey);
  if (hasUserGroqKey && spec.examMode !== "practice") {
    return sendJson(
      res,
      400,
      {
        ok: false,
        code: "BYOK_PRACTICE_ONLY",
        error: "Custom API keys (BYOK) are restricted to Practice mode. Switch to Practice mode or remove your custom API key for Strict/Simulator exams.",
      },
      ctx.corsHeaders
    );
  }
  const bankRatio = spec.bankOnly ? 1 : Number(spec.bankRatio ?? getDefaultBankRatio());
  const bankOnlyRequested = Boolean(spec.bankOnly || bankRatio >= 1);
  const targetBank = bankOnlyRequested ? totalRequested : Math.floor(totalRequested * bankRatio);
  const stream = wantsSse(req, body);

  const budgetMs = Number.isFinite(Number(process.env.PI_REQUEST_BUDGET_MS)) && Number(process.env.PI_REQUEST_BUDGET_MS) > 0
    ? Number(process.env.PI_REQUEST_BUDGET_MS)
    : DEFAULT_BUDGET_MS;
  const deadlineMs = Date.now() + budgetMs;

  const emit = (event, data) => {
    if (stream) writeSseEvent(res, event, data);
  };

  if (stream) {
    initSse(res, ctx.corsHeaders);
  }

  try {
    // Step 1: Selecting verified questions from bank
    emit("selecting", {
      step: "selecting",
      message: "Selecting verified questions from the question bank...",
      requestedTotal: totalRequested,
      targetBankCount: targetBank,
    });

    const poolCount = Math.max(totalRequested * 2, targetBank * 2, 40);
    const userDocRef = auth.db?.collection ? auth.db.collection("users").doc(auth.uid) : null;
    const [allBankPool, masterySnap, attemptsSnap] = await Promise.all([
      retrieveBankQuestions(auth.db, {
        examId,
        subjectId: spec.subjectId || undefined,
        chapterId: spec.chapterId || undefined,
        chapterIds: Array.isArray(spec.chapterIds) && spec.chapterIds.length > 0 ? spec.chapterIds : undefined,
        difficulty: spec.difficulty && spec.difficulty !== "mixed" ? spec.difficulty : undefined,
        isPyq: spec.includePyq === false ? false : undefined,
        excludeIds: Array.isArray(spec.excludeIds) ? spec.excludeIds : [],
        count: poolCount,
      }),
      userDocRef
        ? userDocRef.collection("mastery").get().catch(() => ({ docs: [] }))
        : Promise.resolve({ docs: [] }),
      userDocRef
        ? (() => {
            const attCol = userDocRef.collection("attempts");
            return (typeof attCol.limit === "function" ? attCol.limit(50) : attCol).get().catch(() => ({ docs: [] }));
          })()
        : Promise.resolve({ docs: [] }),
    ]);

    const masteryMap = {};
    for (const d of masterySnap?.docs || []) {
      masteryMap[d.id] = { conceptId: d.id, ...(typeof d.data === "function" ? d.data() || {} : {}) };
    }
    const recentAttempts = [];
    for (const d of attemptsSnap?.docs || []) {
      const att = typeof d.data === "function" ? d.data() || {} : {};
      if (Array.isArray(att.questions) && att.questions.length > 0) {
        const atIso = att.attemptedAt || att.submittedAt || att.createdAt || "";
        for (const item of att.questions) {
          if (item && item.questionId) {
            recentAttempts.push({ ...item, attemptedAt: item.attemptedAt || atIso });
          }
        }
      } else if (att.questionId) {
        recentAttempts.push({ id: d.id, ...att });
      }
    }

    const rawPool = Array.isArray(allBankPool) ? allBankPool : [];
    const bankPool = rankCandidates(rawPool, {
      mode: spec.mode,
      masteryMap,
      recentAttempts,
      recentQuestionIds: spec.excludeIds || [],
      target: {
        examId,
        subjectId: spec.subjectId,
        chapterId: spec.chapterId,
        chapterIds: spec.chapterIds,
        difficulty: spec.difficulty === "mixed" ? undefined : spec.difficulty,
      },
    }).map((entry) => entry.question);

    const selectedBank = bankPool.slice(0, targetBank).map((q) => ({
      ...q,
      origin: q.origin || "bank",
    }));

    const initialBankSelected = selectedBank.length;
    const shortfallShifted = bankOnlyRequested ? 0 : Math.max(0, targetBank - initialBankSelected);
    const targetAi = bankOnlyRequested ? 0 : Math.max(0, totalRequested - initialBankSelected);
    const aiNeeded = targetAi;

    let aiQuestions = [];
    let fallbackMode = null;
    let warning = null;
    let quotaInfo = null;

    // Step 2: Generating AI questions (with atomic quota check & refund on failure/fallback)
    if (aiNeeded > 0) {
      const quota = await checkAndConsumePiQuota(auth.db, auth.uid, {
        isByok: hasUserGroqKey,
        bankOnly: false,
      });
      quotaInfo = quota;

      if (quota && quota.allowed === false) {
        fallbackMode = "bank_only";
        warning = "AI generation quota reached; serving verified bank questions only.";
      } else {
        let quotaConsumed = Boolean(quota && !quota.skipped && quota.allowed);

        emit("generating", {
          step: "generating",
          message: `Generating ${aiNeeded} fresh question${aiNeeded === 1 ? "" : "s"} with AI...`,
          bankSelected: selectedBank.length,
          aiNeeded,
        });

        try {
          const genRes = await generateQuestionsWithGroq(
            {
              examId,
              subjectId: spec.subjectId,
              subjectIds: spec.subjectIds,
              chapterId: spec.chapterId,
              chapterIds: spec.chapterIds,
              conceptIds: spec.conceptIds,
              difficulty: spec.difficulty,
              questionTypes: spec.questionTypes,
              count: aiNeeded,
            },
            {
              budgetMs,
              deadlineMs,
              ...(hasUserGroqKey ? { apiKey: userGroqKey } : {}),
              avoidStems: selectedBank.map((q) => q.stem).filter(Boolean).slice(0, 12),
            }
          );
          const rawAi = Array.isArray(genRes?.questions) ? genRes.questions : [];

          // Step 3: Verifying AI-generated questions (persisting variants & review tasks to db)
          if (rawAi.length > 0) {
            emit("verifying", {
              step: "verifying",
              message: `Verifying ${rawAi.length} AI question${rawAi.length === 1 ? "" : "s"} (MathJS + blind check)...`,
              count: rawAi.length,
            });

            const verifyRes = await verifyQuestionBatch(rawAi, {
              db: auth.db,
              existingQuestions: selectedBank,
              ...(hasUserGroqKey ? { apiKey: userGroqKey } : {}),
            });

            const outcomes = Array.isArray(verifyRes?.outcomes) ? verifyRes.outcomes : [];
            aiQuestions = outcomes
              .filter((o) => o.status !== "FAILED")
              .map((o) => ({
                ...(o.question || {}),
                origin: "ai",
              }));

            // Bounded retry (max 1-2 extra items) within wall-clock budget if any AI items failed Stage 1/2
            const remainingAiNeeded = Math.max(0, aiNeeded - aiQuestions.length);
            const retryCap = Math.min(2, remainingAiNeeded);
            const timeRemainingMs = deadlineMs - Date.now();
            if (retryCap > 0 && timeRemainingMs > 4000) {
              try {
                const retryGen = await generateQuestionsWithGroq(
                  {
                    examId,
                    subjectId: spec.subjectId,
                    subjectIds: spec.subjectIds,
                    chapterId: spec.chapterId,
                    chapterIds: spec.chapterIds,
                    conceptIds: spec.conceptIds,
                    difficulty: spec.difficulty,
                    questionTypes: spec.questionTypes,
                    count: retryCap,
                  },
                  {
                    budgetMs: Math.max(1500, timeRemainingMs - 1500),
                    deadlineMs,
                    maxPerInvocation: retryCap,
                    ...(hasUserGroqKey ? { apiKey: userGroqKey } : {}),
                    avoidStems: [...selectedBank, ...rawAi]
                      .map((q) => q.stem)
                      .filter(Boolean)
                      .slice(0, 12),
                  }
                );
                const retryRaw = Array.isArray(retryGen?.questions) ? retryGen.questions : [];
                if (retryRaw.length > 0) {
                  const retryVerify = await verifyQuestionBatch(retryRaw, {
                    db: auth.db,
                    existingQuestions: [...selectedBank, ...aiQuestions],
                    ...(hasUserGroqKey ? { apiKey: userGroqKey } : {}),
                  });
                  const retryPassed = (retryVerify?.outcomes || [])
                    .filter((o) => o.status !== "FAILED")
                    .map((o) => ({
                      ...(o.question || {}),
                      origin: "ai",
                    }));
                  aiQuestions.push(...retryPassed);
                }
              } catch {
                // Keep already-verified AI items if bounded retry fails
              }
            }
          }

          if (aiQuestions.length === 0) {
            fallbackMode = "bank_only";
            warning = "No AI questions passed verification; served verified bank questions only.";
            if (quotaConsumed) {
              const refunded = await refundPiQuota(auth.db, auth.uid, {
                isByok: hasUserGroqKey,
                bankOnly: false,
              }).catch(() => null);
              if (refunded) {
                quotaInfo = { ...quotaInfo, used: refunded.used, remaining: refunded.remaining };
              }
              quotaConsumed = false;
            }
          }
        } catch (err) {
          fallbackMode = "bank_only";
          warning = isRateLimitError(err)
            ? "AI provider is temporarily rate-limited (429); served verified bank questions only."
            : "AI generation was unavailable; served verified bank questions only.";
          if (quotaConsumed) {
            const refunded = await refundPiQuota(auth.db, auth.uid, {
              isByok: hasUserGroqKey,
              bankOnly: false,
            }).catch(() => null);
            if (refunded) {
              quotaInfo = { ...quotaInfo, used: refunded.used, remaining: refunded.remaining };
            }
            quotaConsumed = false;
          }
        }
      }
    }

    // Top up with remaining bank questions if bank_only fallback occurred
    if (fallbackMode === "bank_only" && selectedBank.length + aiQuestions.length < totalRequested) {
      const extraNeeded = totalRequested - selectedBank.length - aiQuestions.length;
      const extras = bankPool.slice(selectedBank.length, selectedBank.length + extraNeeded).map((q) => ({
        ...q,
        origin: q.origin || "bank",
      }));
      selectedBank.push(...extras);
    }

    const combined = shuffleArray([...selectedBank, ...aiQuestions]).slice(0, totalRequested);
    const bankCount = combined.filter((q) => q.origin === "bank").length;
    const aiCount = combined.filter((q) => q.origin === "ai").length;
    const composition = {
      bankCount,
      aiCount,
      shortfallShifted,
      targetBank,
      targetAi,
      bank: bankCount,
      ai: aiCount,
      total: combined.length,
      requested: totalRequested,
      bankRatio,
    };

    const session = await createPiExamSession(auth.db, {
      uid: auth.uid,
      examId,
      examMode: spec.examMode,
      learningMode: spec.mode,
      title: spec.title || "",
      durationMin: spec.durationMin || null,
      questions: combined,
      sourceBreakdown: { bank: bankCount, ai: aiCount },
      shuffle: false, // already shuffled above
      nowMs: Date.now(),
    });

    const payload = {
      ok: true,
      sessionId: session.sessionId,
      examId: session.examId,
      examMode: session.examMode,
      mode: session.examMode,
      learningMode: session.learningMode,
      title: session.title,
      durationSec: session.durationSec,
      durationMin: Math.round(session.durationSec / 60),
      startedAt: session.startedAt,
      expiresAt: session.expiresAt,
      questions: session.questions,
      composition,
      sourceBreakdown: { bank: bankCount, ai: aiCount },
      fallbackMode,
      bankOnly: fallbackMode === "bank_only",
      warning,
      quota: quotaInfo
        ? { remaining: quotaInfo.remaining, limit: quotaInfo.limit, resetAt: quotaInfo.resetAt }
        : null,
    };

    if (stream) {
      emit("ready", payload);
      endSse(res);
      return;
    }

    return sendJson(res, 200, payload, ctx.corsHeaders);
  } catch (err) {
    const message = err?.message || "Failed to generate test.";
    if (stream) {
      emit("error", { error: message });
      endSse(res);
      return;
    }
    return sendJson(res, Number(err?.status) || 500, { ok: false, error: message }, ctx.corsHeaders);
  }
}

/**
 * Paper AI — Shared Pi Engine Client & Generator/Practice Integration Module.
 *
 * Exports:
 * - PiApiError
 * - parseSseChunk, parseSseStream
 * - normalizePiGenerationResponse, formatCompositionText
 * - piAuthFetch
 * - generateTestWithPi
 * - interpretNaturalRequest
 * - submitPiSession
 * - reportQuestion
 * - renderCompositionBadge, renderBankOnlyFallbackNotice, renderPiProgressStepper
 * - openReportQuestionModal, attachReportButtonsToCards
 * - initPiPageIntegration
 *
 * Auto-initializes when loaded directly in browser HTML pages via
 * <script type="module" src="./js/pi-client.js"></script>.
 * Zero hardcoded API keys. Strictly preserves BYOK Gemini flow.
 */

import {
  ENGINE_MODE,
  BANK_RATIO,
  API_BASE,
  ALLOW_BANK_ONLY_FALLBACK,
  PI_STEPS,
  PI_STEP_META,
  PI_REPORT_REASONS,
  isPiEngineEnabled,
  resolvePiExamId,
} from "./pi-config.js";
import { isByokActive } from "./byok.js";

const OPTION_LETTERS = ["A", "B", "C", "D"];

export class PiApiError extends Error {
  constructor(message, status = 500, data = null) {
    super(message);
    this.name = "PiApiError";
    this.status = status;
    this.data = data;
  }
}

function escapeSafe(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeStageName(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (s === "select" || s === "selecting" || s === "bank" || s === "retrieving") return "selecting";
  if (s === "generate" || s === "generating" || s === "ai") return "generating";
  if (s === "verify" || s === "verifying" || s === "checking") return "verifying";
  if (s === "ready" || s === "complete" || s === "completed" || s === "done" || s === "result") return "ready";
  return s;
}

/**
 * Parse a single SSE event block (delimited by \n\n) into `{ event, data }`.
 * Returns null for comments or empty blocks.
 */
export function parseSseChunk(rawBlock) {
  const text = String(rawBlock || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!text.trim()) return null;

  let event = "message";
  const dataLines = [];

  for (const line of text.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") event = value.trim() || "message";
    else if (field === "data") dataLines.push(value);
  }

  if (dataLines.length === 0 && event === "message") return null;
  const rawData = dataLines.join("\n").trim();
  if (rawData === "[DONE]") {
    return { event: "done", data: { done: true } };
  }

  let data = rawData;
  if (rawData) {
    try {
      data = JSON.parse(rawData);
    } catch {
      data = { message: rawData };
    }
  } else {
    data = {};
  }

  return { event, data };
}

/**
 * Read a Fetch Response formatted as `text/event-stream`.
 * Invokes `onEvent({ event, data })` for every parsed SSE event and returns
 * the final payload from `ready`/`result` event (or null if none emitted).
 */
export async function parseSseStream(response, onEvent = null) {
  let finalResult = null;
  let streamError = null;

  const handleBlock = (block) => {
    const parsed = parseSseChunk(block);
    if (!parsed) return;
    if (typeof onEvent === "function") onEvent(parsed);

    const ev = String(parsed.event || "").toLowerCase();
    const d = parsed.data && typeof parsed.data === "object" ? parsed.data : {};
    const stage = normalizeStageName(d.stage || d.step || ev);

    if (ev === "error" || d.error && !d.questions && !d.sessionId) {
      streamError = new PiApiError(
        d.error || d.message || "Generation stream encountered an error.",
        Number(d.status) || 500,
        d
      );
      return;
    }

    if (ev === "result" || ev === "ready" || stage === "ready") {
      if (d.result && typeof d.result === "object") {
        finalResult = d.result;
      } else if (d.sessionId || Array.isArray(d.questions) || d.session) {
        finalResult = d;
      }
    } else if (d.data && typeof d.data === "object" && (d.data.sessionId || Array.isArray(d.data.questions))) {
      finalResult = d.data;
    }
  };

  if (response?.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const parts = buffer.split("\n\n");
      buffer = parts.pop() || "";
      for (const part of parts) handleBlock(part);
    }

    buffer += decoder.decode().replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (buffer.trim()) handleBlock(buffer);
  } else if (typeof response?.text === "function") {
    const full = (await response.text()).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    for (const part of full.split("\n\n")) handleBlock(part);
  }

  if (streamError && !finalResult) throw streamError;
  return finalResult;
}

/**
 * Normalize backend question records (canonical Pi schema or legacy schema)
 * into the uniform display object expected by Paper AI cards.
 */
export function normalizePiQuestion(q, index = 0) {
  const raw = q && typeof q === "object" ? q : {};
  const questionText = String(raw.stem ?? raw.question ?? "").trim();
  const rawType = String(raw.questionType ?? raw.type ?? "MCQ_SINGLE").trim().toUpperCase();
  const type = ["MCQ_SINGLE", "MCQ_MULTIPLE", "NUMERICAL"].includes(rawType) ? rawType : "MCQ_SINGLE";

  const options = Array.isArray(raw.options)
    ? raw.options.map((opt) => {
        if (opt && typeof opt === "object") {
          return String(opt.text ?? opt.label ?? opt.value ?? "");
        }
        return String(opt ?? "");
      })
    : [];

  const subjectRaw = String(raw.subject ?? raw.subjectName ?? raw.subjectId ?? "Physics").trim();
  const subject = normalizeDisplaySubject(subjectRaw);
  const topic = String(raw.topic ?? raw.chapterName ?? raw.chapterId ?? "General").trim();
  const difficulty = String(raw.difficulty ?? "medium").trim();
  const bankType = String(raw.bankType ?? raw.origin ?? "").trim().toLowerCase();
  const isBank =
    bankType === "master" ||
    bankType === "bank" ||
    raw.fromBank === true ||
    raw.sourceType === "bank";
  const verificationStatus = String(
    raw.verification?.status ?? raw.verificationStatus ?? (raw.verified ? "passed" : "pending")
  ).toLowerCase();
  const verified =
    raw.verified === true ||
    verificationStatus === "passed" ||
    verificationStatus === "human_verified" ||
    verificationStatus === "approved";

  return {
    ...raw,
    index,
    id: raw.id || raw.questionId || raw.bankId || `pi_q_${index}`,
    questionId: raw.questionId || raw.id || raw.bankId || "",
    subject,
    topic,
    type,
    questionType: type,
    question: questionText,
    stem: questionText,
    options,
    difficulty,
    bankType: isBank ? "master" : raw.bankType || "variant",
    fromBank: isBank,
    verified,
    verificationStatus,
  };
}

function normalizeDisplaySubject(s) {
  const clean = String(s || "").toLowerCase();
  if (clean.includes("phys")) return "Physics";
  if (clean.includes("chem")) return "Chemistry";
  if (clean.includes("math")) return "Maths";
  if (clean.includes("bot")) return "Botany";
  if (clean.includes("zoo")) return "Zoology";
  if (clean.includes("bio")) return "Biology";
  if (!s) return "Physics";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Normalize `/api/v1/tests/generate` JSON or SSE final response.
 */
export function normalizePiGenerationResponse(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const sess = obj.session && typeof obj.session === "object" ? obj.session : obj;

  const rawQuestions = Array.isArray(obj.questions)
    ? obj.questions
    : Array.isArray(sess.questions)
    ? sess.questions
    : [];
  const questions = rawQuestions.map((q, i) => normalizePiQuestion(q, i));

  const comp = obj.composition || sess.composition || {};
  const inferredBank = questions.filter((q) => q.fromBank).length;
  const inferredAi = questions.length - inferredBank;

  const bankCount = Number.isFinite(Number(comp.bankCount ?? comp.verifiedBankCount ?? comp.bank))
    ? Number(comp.bankCount ?? comp.verifiedBankCount ?? comp.bank)
    : inferredBank;
  const aiCount = Number.isFinite(Number(comp.aiCount ?? comp.verifiedAiCount ?? comp.ai ?? comp.generated))
    ? Number(comp.aiCount ?? comp.verifiedAiCount ?? comp.ai ?? comp.generated)
    : inferredAi;
  const total = Number(comp.total) || questions.length || bankCount + aiCount;

  const fallbackRaw =
    obj.fallbackMode ?? obj.fallback ?? obj.fallbackReason ?? comp.fallbackMode ?? comp.fallback ?? comp.fallbackReason ?? "";
  const isBankOnlyFallback =
    fallbackRaw === "bank_only" ||
    obj.bankOnly === true ||
    obj.bankOnlyFallback === true ||
    obj.mode === "bank_only" ||
    comp.bankOnly === true;

  const durationSec = Number(obj.durationSec ?? sess.durationSec ?? obj.allocatedSec ?? 3600);
  const expiresAt = obj.expiresAt || sess.expiresAt || null;
  const sessionId = String(obj.sessionId || sess.sessionId || sess.id || "").trim();

  return {
    sessionId,
    examId: String(obj.examId || sess.examId || "").trim(),
    questions,
    composition: {
      bankCount: Math.max(0, bankCount),
      aiCount: Math.max(0, aiCount),
      total: Math.max(0, total),
      verifiedBankCount: Math.max(0, Number(comp.verifiedBankCount ?? bankCount)),
      verifiedAiCount: Math.max(0, Number(comp.verifiedAiCount ?? aiCount)),
      bankOnly: isBankOnlyFallback,
      fallbackReason: isBankOnlyFallback ? "bank_only" : String(fallbackRaw || ""),
    },
    durationSec,
    expiresAt,
    serverNow: Number(obj.serverNow || sess.serverNow || Date.now()),
    examMode: String(obj.examMode || sess.examMode || "strict").toLowerCase(),
    fallbackNotice: isBankOnlyFallback
      ? String(
          obj.warning ||
            obj.notice ||
            obj.message ||
            "AI generation is temporarily rate-limited. This test was assembled from verified Paper AI question bank items."
        )
      : "",
    quota: obj.quota || null,
    raw: obj,
  };
}

/**
 * Format paper composition string, e.g. "14 Verified Bank · 6 Verified AI".
 */
export function formatCompositionText(composition) {
  const c = composition && typeof composition === "object" ? composition : {};
  const bank = Math.max(0, Number(c.verifiedBankCount ?? c.bankCount ?? c.bank ?? 0));
  const ai = Math.max(0, Number(c.verifiedAiCount ?? c.aiCount ?? c.ai ?? 0));
  if (bank > 0 && ai > 0) return `${bank} Verified Bank · ${ai} Verified AI`;
  if (bank > 0) return `${bank} Verified Bank`;
  if (ai > 0) return `${ai} Verified AI`;
  return "Verified Paper";
}

async function resolveDefaultToken(forceRefresh = false) {
  const { getCurrentIdToken } = await import("./firebase-init.js");
  return getCurrentIdToken(forceRefresh);
}

/**
 * Authenticated fetch wrapper for `/api/v1/*` routes.
 * Supports dependency injection (`fetchFn`, `getTokenFn`) for clean unit tests.
 */
export async function piAuthFetch(
  path,
  {
    method = "POST",
    body = null,
    headers = {},
    accept = "application/json",
    signal = null,
    timeoutMs = 90000,
    fetchFn = null,
    getTokenFn = null,
  } = {}
) {
  const doFetch = fetchFn || (typeof fetch === "function" ? fetch : null);
  if (!doFetch) {
    throw new PiApiError("Fetch API is unavailable in this environment.", 500);
  }
  const getToken = getTokenFn || resolveDefaultToken;
  const fullUrl = /^https?:\/\//i.test(path) || path.startsWith("/api/")
    ? path
    : `${API_BASE}${path.startsWith("/") ? "" : "/"}${path}`;

  let token = "";
  try {
    token = await getToken(false);
  } catch (err) {
    throw new PiApiError(err?.message || "Please sign in with Google first.", 401);
  }

  const sendOnce = async (idToken) => {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timedOut = false;
    let timerId = null;

    const onExternalAbort = () => {
      try {
        controller?.abort();
      } catch {}
    };
    if (signal && controller) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener?.("abort", onExternalAbort, { once: true });
    }
    if (controller && Number(timeoutMs) > 0) {
      timerId = setTimeout(() => {
        timedOut = true;
        try {
          controller.abort();
        } catch {}
      }, Number(timeoutMs));
    }

    try {
      return await doFetch(fullUrl, {
        method,
        headers: {
          Accept: accept,
          ...(body != null ? { "Content-Type": "application/json" } : {}),
          Authorization: `Bearer ${idToken}`,
          ...headers,
        },
        body: body != null ? JSON.stringify(body) : undefined,
        signal: controller ? controller.signal : signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new PiApiError("Request timed out waiting for the Pi server. Please retry.", 408, {
          code: "CLIENT_TIMEOUT",
          isTimeout: true,
        });
      }
      if (signal?.aborted || err?.name === "AbortError") {
        const abortErr = new Error("Generation cancelled by user.");
        abortErr.name = "AbortError";
        abortErr.isCancelled = true;
        throw abortErr;
      }
      throw err;
    } finally {
      if (timerId) clearTimeout(timerId);
      if (signal) signal.removeEventListener?.("abort", onExternalAbort);
    }
  };

  let res = await sendOnce(token);

  if (res.status === 401) {
    try {
      const refreshed = await getToken(true);
      if (refreshed && refreshed !== token) {
        res = await sendOnce(refreshed);
      }
    } catch {
      // fall through to structured error
    }
  }

  return res;
}

async function parseErrorResponse(res) {
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  const fallbackMsg =
    res.status === 401
      ? "Your session expired. Please sign in again."
      : res.status === 403
      ? "Access denied."
      : res.status === 429
      ? "AI service is busy right now. Please wait a moment and try again."
      : res.status >= 500
      ? "The Paper AI server encountered a temporary issue. Please retry."
      : `Request failed (HTTP ${res.status}).`;
  return new PiApiError(data?.error || data?.message || fallbackMsg, res.status, data);
}

/**
 * Call `POST /api/v1/tests/generate`.
 * Supports SSE `text/event-stream` emitting `selecting` -> `generating` ->
 * `verifying` -> `ready`, with seamless JSON fallback.
 */
export async function generateTestWithPi(
  spec,
  {
    onProgress = null,
    signal = null,
    acceptSse = true,
    fetchFn = null,
    getTokenFn = null,
  } = {}
) {
  const emit = (stage, extra = {}) => {
    if (typeof onProgress !== "function") return;
    const normStage = normalizeStageName(stage) || "selecting";
    const meta = PI_STEP_META[normStage] || PI_STEP_META.selecting;
    onProgress({
      stage: normStage,
      stepIndex: meta.index,
      label: extra.label || meta.label,
      message: extra.message || meta.description,
      progressPct: Number.isFinite(Number(extra.progressPct))
        ? Number(extra.progressPct)
        : [15, 45, 75, 100][meta.index] ?? 15,
      composition: extra.composition || null,
      fallback: extra.fallback || "",
      raw: extra.raw || null,
    });
  };

  emit("selecting", { message: PI_STEP_META.selecting.description, progressPct: 12 });

  const payload = {
    ...spec,
    bankRatio: spec?.bankRatio ?? BANK_RATIO,
    allowBankOnlyFallback: spec?.allowBankOnlyFallback ?? ALLOW_BANK_ONLY_FALLBACK,
    stream: Boolean(acceptSse),
  };

  const res = await piAuthFetch(`${API_BASE}/tests/generate`, {
    method: "POST",
    body: payload,
    accept: acceptSse ? "text/event-stream, application/json" : "application/json",
    signal,
    timeoutMs: 120000,
    fetchFn,
    getTokenFn,
  });

  if (!res.ok) {
    throw await parseErrorResponse(res);
  }

  const contentType = String(res.headers?.get?.("content-type") || "").toLowerCase();
  let finalRaw = null;

  if (contentType.includes("text/event-stream")) {
    finalRaw = await parseSseStream(res, ({ event, data }) => {
      const d = data && typeof data === "object" ? data : {};
      const stage = normalizeStageName(d.stage || d.step || event);
      if (PI_STEPS.includes(stage)) {
        emit(stage, {
          message: d.message || d.statusText || PI_STEP_META[stage].description,
          progressPct: d.progressPct ?? d.progress ?? undefined,
          composition: d.composition || null,
          fallback: d.fallback || d.fallbackReason || "",
          raw: d,
        });
      }
    });
    if (!finalRaw) {
      throw new PiApiError("Generation stream ended before returning the exam paper.", 502);
    }
  } else {
    finalRaw = await res.json();
    emit("verifying", { message: PI_STEP_META.verifying.description, progressPct: 85 });
  }

  const normalized = normalizePiGenerationResponse(finalRaw);
  emit("ready", {
    message: normalized.composition.bankOnly
      ? `Ready — ${formatCompositionText(normalized.composition)} (Bank fallback)`
      : `Ready — ${formatCompositionText(normalized.composition)}`,
    progressPct: 100,
    composition: normalized.composition,
    fallback: normalized.composition.fallbackReason,
  });

  return normalized;
}

/**
 * Call `POST /api/v1/requests/interpret` to convert natural language into a GenerationSpec.
 */
export async function interpretNaturalRequest(
  promptText,
  { currentSpec = {}, signal = null, fetchFn = null, getTokenFn = null } = {}
) {
  const cleanPrompt = String(promptText || "").trim();
  if (!cleanPrompt) {
    throw new PiApiError("Please enter what you would like to practice.", 400);
  }

  const res = await piAuthFetch(`${API_BASE}/requests/interpret`, {
    method: "POST",
    body: {
      prompt: cleanPrompt,
      text: cleanPrompt,
      currentSpec,
    },
    accept: "application/json",
    signal,
    timeoutMs: 25000,
    fetchFn,
    getTokenFn,
  });

  if (!res.ok) throw await parseErrorResponse(res);
  const data = (await res.json()) || {};
  return {
    spec: data.spec || data.parsed || data.filters || {},
    recommendation: String(data.recommendation || "").trim(),
    clarificationPrompt: String(data.clarificationPrompt || data.clarification || "").trim(),
    needsClarification: Boolean(data.needsClarification),
    confidence: Number.isFinite(Number(data.confidence)) ? Number(data.confidence) : null,
    raw: data,
  };
}

/**
 * Call `POST /api/v1/sessions/:id/submit` to submit & grade a Pi exam session.
 */
export async function submitPiSession(
  sessionId,
  payload = {},
  { signal = null, fetchFn = null, getTokenFn = null } = {}
) {
  const id = String(sessionId || "").trim();
  if (!id) throw new PiApiError("Missing Pi sessionId.", 400);

  const res = await piAuthFetch(`${API_BASE}/sessions/${encodeURIComponent(id)}/submit`, {
    method: "POST",
    body: payload,
    accept: "application/json",
    signal,
    timeoutMs: 45000,
    fetchFn,
    getTokenFn,
  });

  if (!res.ok) throw await parseErrorResponse(res);
  return res.json();
}

/**
 * Call `POST /api/v1/questions/report` to flag a question for admin review.
 */
export async function reportQuestion(
  {
    questionId = "",
    sessionId = "",
    examId = "",
    reason = "wrong_answer",
    details = "",
    stemSnippet = "",
    index = null,
  } = {},
  { signal = null, fetchFn = null, getTokenFn = null } = {}
) {
  const res = await piAuthFetch(`${API_BASE}/questions/report`, {
    method: "POST",
    body: {
      questionId: String(questionId || "").trim() || undefined,
      sessionId: String(sessionId || "").trim() || undefined,
      examId: String(examId || "").trim() || undefined,
      reason: String(reason || "wrong_answer").trim(),
      details: String(details || "").trim().slice(0, 1000),
      comment: String(details || "").trim().slice(0, 1000),
      stemSnippet: String(stemSnippet || "").trim().slice(0, 300),
      index: index != null ? Number(index) : undefined,
    },
    accept: "application/json",
    signal,
    timeoutMs: 20000,
    fetchFn,
    getTokenFn,
  });

  if (!res.ok) throw await parseErrorResponse(res);
  return res.json();
}

/**
 * Render Paper Composition Badge, e.g. "14 Verified Bank · 6 Verified AI".
 */
export function renderCompositionBadge(containerEl, composition, { includeFallback = false } = {}) {
  if (!containerEl) return null;
  const text = formatCompositionText(composition);
  const badge = document.createElement("span");
  badge.className =
    "pi-composition-badge inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-wide border-2 border-ink bg-white text-ink px-2.5 py-1";

  const dot = document.createElement("span");
  dot.className = composition?.bankOnly
    ? "w-2 h-2 rounded-full bg-amber-500 shrink-0"
    : "w-2 h-2 rounded-full bg-emerald-600 shrink-0";
  dot.setAttribute("aria-hidden", "true");

  const label = document.createElement("span");
  label.textContent = text;

  badge.appendChild(dot);
  badge.appendChild(label);

  containerEl.replaceChildren(badge);

  if (includeFallback && composition?.bankOnly) {
    const notice = document.createElement("div");
    notice.className =
      "mt-2 border border-amber-500 bg-amber-500/10 px-3 py-1.5 font-mono text-[11px] text-ink";
    notice.textContent =
      "Groq rate limit fallback: assembled from verified question bank items only.";
    containerEl.appendChild(notice);
  }
  return badge;
}

/**
 * Render graceful `bank_only` fallback notice banner.
 */
export function renderBankOnlyFallbackNotice(containerEl, info = null) {
  if (!containerEl) return;
  if (!info || !info.bankOnly) {
    containerEl.replaceChildren();
    containerEl.classList.add("hidden");
    return;
  }
  containerEl.classList.remove("hidden");
  containerEl.replaceChildren();

  const box = document.createElement("div");
  box.setAttribute("role", "status");
  box.className = "border-2 border-amber-500 bg-amber-500/10 px-4 py-2.5 text-xs font-mono text-ink flex items-start gap-2";

  const icon = document.createElement("span");
  icon.textContent = "ℹ️";
  icon.setAttribute("aria-hidden", "true");

  const body = document.createElement("div");
  const title = document.createElement("strong");
  title.className = "uppercase tracking-wider block";
  title.textContent = "Verified Bank Mode (Fallback)";
  const msg = document.createElement("span");
  msg.textContent =
    info.notice ||
    "Fresh AI generation is temporarily rate-limited. Your test was filled from the verified Paper AI question bank so you can practice right away.";
  body.appendChild(title);
  body.appendChild(msg);

  box.appendChild(icon);
  box.appendChild(body);
  containerEl.appendChild(box);
}

/**
 * Render live 4-step Pi progress indicator: Selecting -> Generating -> Verifying -> Ready.
 */
export function renderPiProgressStepper(
  containerEl,
  activeStage = "selecting",
  { message = "", progressPct = null, errorText = "", onCancel = null, onRetry = null } = {}
) {
  if (!containerEl) return;
  const stage = normalizeStageName(activeStage) || "selecting";
  const activeIdx = PI_STEP_META[stage]?.index ?? 0;
  const pct =
    errorText
      ? Math.max(10, Math.min(95, Number(progressPct) || 25))
      : Math.max(5, Math.min(100, Number(progressPct ?? [15, 45, 78, 100][activeIdx])));

  containerEl.innerHTML = `
    <div role="status" aria-live="polite" class="space-y-3 w-full">
      <div class="grid grid-cols-4 gap-1.5 sm:gap-2">
        ${PI_STEPS.map((key, idx) => {
          const meta = PI_STEP_META[key];
          const done = !errorText && idx < activeIdx || (!errorText && stage === "ready");
          const current = !errorText && idx === activeIdx && stage !== "ready";
          const cls = done
            ? "border-emerald-600 bg-emerald-600 text-white"
            : current
            ? "border-ink bg-ink text-paper"
            : "border-gridline bg-paper text-pencil";
          return `
            <div class="border-2 px-2 py-1.5 text-center transition-colors ${cls}">
              <span class="font-mono text-[10px] font-bold uppercase tracking-wider block truncate">
                ${done ? "✓ " : current ? "● " : ""}${escapeSafe(meta.label)}
              </span>
            </div>`;
        }).join("")}
      </div>
      <div class="w-full h-2 bg-paper border border-ink overflow-hidden">
        <div class="h-full transition-all duration-300 ${errorText ? "bg-examred" : stage === "ready" ? "bg-emerald-600" : "bg-jeeblue"}" style="width: ${pct}%;"></div>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="font-mono text-xs ${errorText ? "text-examred font-semibold" : "text-graphite"}">
          ${escapeSafe(errorText || message || PI_STEP_META[stage]?.description || "")}
        </p>
        <div class="flex items-center gap-2 shrink-0">
          ${onCancel && !errorText && stage !== "ready"
            ? `<button type="button" data-pi-cancel class="px-2.5 py-1 border border-ink bg-white text-ink hover:bg-ink hover:text-paper font-mono text-[11px] uppercase cursor-pointer">Stop</button>`
            : ""}
          ${onRetry && errorText
            ? `<button type="button" data-pi-retry class="px-2.5 py-1 border border-examred bg-examred text-white hover:bg-white hover:text-examred font-mono text-[11px] uppercase cursor-pointer">Retry</button>`
            : ""}
        </div>
      </div>
    </div>
  `;

  if (onCancel) containerEl.querySelector("[data-pi-cancel]")?.addEventListener("click", onCancel);
  if (onRetry) containerEl.querySelector("[data-pi-retry]")?.addEventListener("click", onRetry);
}

/**
 * Accessible "Report Question" modal calling `POST /api/v1/questions/report`.
 */
export async function openReportQuestionModal(
  questionInfo = {},
  { onSubmitted = null, returnFocusTo = null } = {}
) {
  const existing = document.getElementById("piReportQuestionModal");
  if (existing) existing.remove();

  const modal = document.createElement("div");
  modal.id = "piReportQuestionModal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "piReportModalTitle");
  modal.className = "fixed inset-0 z-50 bg-ink/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto";

  const optionsHtml = PI_REPORT_REASONS.map(
    (r) => `<option value="${escapeSafe(r.value)}">${escapeSafe(r.label)}</option>`
  ).join("");

  const snippet = String(questionInfo.stemSnippet || "").slice(0, 140);

  modal.innerHTML = `
    <div class="bg-paper border-4 border-ink max-w-md w-full p-5 sm:p-6 shadow-2xl space-y-4 my-auto">
      <div class="flex items-start justify-between gap-2 border-b border-gridline pb-3">
        <div>
          <span class="font-mono text-[10px] uppercase tracking-widest text-examred font-bold">Quality Review</span>
          <h3 id="piReportModalTitle" class="font-display font-bold text-xl text-ink">Report Question</h3>
        </div>
        <button type="button" data-close aria-label="Close report dialog" class="border border-ink bg-white px-2 py-1 font-mono text-xs text-ink hover:bg-ink hover:text-paper cursor-pointer">✕</button>
      </div>
      ${snippet ? `<p class="font-body text-xs text-pencil bg-white border border-gridline p-2.5 line-clamp-3">${escapeSafe(snippet)}${snippet.length >= 140 ? "…" : ""}</p>` : ""}
      <form id="piReportForm" class="space-y-3">
        <label class="block">
          <span class="font-mono text-[11px] uppercase text-pencil block mb-1">Issue Type</span>
          <select name="reason" class="w-full border-2 border-ink bg-white px-3 py-2 font-mono text-xs text-ink">
            ${optionsHtml}
          </select>
        </label>
        <label class="block">
          <span class="font-mono text-[11px] uppercase text-pencil block mb-1">Details (Optional)</span>
          <textarea name="details" rows="3" maxlength="1000" placeholder="Briefly describe what looks wrong..." class="w-full border-2 border-ink bg-white px-3 py-2 font-body text-xs text-ink"></textarea>
        </label>
        <p data-report-error class="hidden font-mono text-xs text-examred"></p>
        <div class="flex items-center justify-end gap-2 pt-2">
          <button type="button" data-close class="px-3 py-2 border border-ink bg-white text-ink font-mono text-xs uppercase hover:bg-paper cursor-pointer">Cancel</button>
          <button type="submit" data-submit class="px-4 py-2 border-2 border-examred bg-examred text-white font-display font-bold text-xs uppercase hover:bg-white hover:text-examred cursor-pointer">Submit Report</button>
        </div>
      </form>
    </div>
  `;

  document.body.appendChild(modal);

  const closeModal = () => {
    document.removeEventListener("keydown", onEsc);
    modal.remove();
    if (returnFocusTo && typeof returnFocusTo.focus === "function") {
      try { returnFocusTo.focus(); } catch {}
    }
  };
  const onEsc = (e) => {
    if (e.key === "Escape") closeModal();
  };
  document.addEventListener("keydown", onEsc);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal();
  });
  modal.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeModal));

  const form = modal.querySelector("#piReportForm");
  const errEl = modal.querySelector("[data-report-error]");
  const submitBtn = modal.querySelector("[data-submit]");
  const selectEl = form.querySelector('select[name="reason"]');
  selectEl?.focus();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errEl.classList.add("hidden");
    submitBtn.disabled = true;
    submitBtn.textContent = "Submitting…";
    const reason = form.reason.value;
    const details = form.details.value;
    try {
      const res = await reportQuestion({
        ...questionInfo,
        reason,
        details,
      });
      closeModal();
      try {
        const { showToast } = await import("./ui.js");
        showToast("Report submitted. Our academic review queue will check this question.", "success");
      } catch {}
      if (typeof onSubmitted === "function") onSubmitted(res);
    } catch (err) {
      errEl.textContent = err?.message || "Could not submit report. Please sign in and retry.";
      errEl.classList.remove("hidden");
      submitBtn.disabled = false;
      submitBtn.textContent = "Submit Report";
    }
  });
}

/**
 * Attach "Report Question" buttons to all revealed post-submission solution cards
 * inside `paperBodyEl`. Safe to call repeatedly (idempotent).
 */
export function attachReportButtonsToCards(paperBodyEl, { sessionId = "", examId = "", questions = [] } = {}) {
  if (!paperBodyEl) return 0;
  let added = 0;

  const cards = paperBodyEl.querySelectorAll("[data-index]");
  cards.forEach((card) => {
    if (!card.id || !card.id.startsWith("qCard_")) return;
    const exp = card.querySelector(".explanation");
    if (!exp || exp.classList.contains("hidden")) return;
    if (card.querySelector(".pi-report-question-btn")) return;

    const idx = Number(card.dataset.index);
    const q = Array.isArray(questions) ? questions[idx] : null;
    const qId = card.dataset.questionId || card.dataset.bankId || q?.questionId || q?.id || "";
    const rawStem = String(q?.stem || q?.question || card.textContent || "").trim().slice(0, 220);

    const row = document.createElement("div");
    row.className = "mt-2.5 pt-2 border-t border-gridline/70 flex flex-wrap items-center justify-end gap-2 no-print";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className =
      "pi-report-question-btn inline-flex items-center gap-1 px-2.5 py-1 border border-pencil/60 bg-white text-pencil hover:border-examred hover:text-examred font-mono text-[10px] uppercase tracking-wide cursor-pointer transition-colors";
    btn.textContent = "⚑ Report Question";
    btn.addEventListener("click", () => {
      openReportQuestionModal(
        {
          questionId: qId,
          sessionId,
          examId,
          index: Number.isFinite(idx) ? idx : null,
          stemSnippet: rawStem,
        },
        {
          returnFocusTo: btn,
          onSubmitted: () => {
            btn.textContent = "✓ Reported";
            btn.disabled = true;
            btn.classList.add("opacity-60", "cursor-default");
          },
        }
      );
    });

    row.appendChild(btn);
    exp.appendChild(row);
    added += 1;
  });

  return added;
}

// ============================================================================
// PRACTICE.HTML — NATURAL-LANGUAGE PROMPT BAR
// ============================================================================

function mountPracticePromptBar() {
  if (document.getElementById("piNlPromptSection")) return;
  const host = document.getElementById("piPromptBarHost");
  const mainEl = document.querySelector("main");
  if (!host && !mainEl) return;

  const section = document.createElement("section");
  section.id = "piNlPromptSection";
  section.className = "bg-white border-2 border-ink p-4 sm:p-5 paper-card-shadow space-y-3";
  section.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <span class="font-label text-[10px] font-bold uppercase tracking-widest text-jeeblue border border-jeeblue bg-jeeblue/5 px-2 py-0.5">Optional AI Setup</span>
        <span class="font-display font-bold text-sm text-ink">Describe the test you want</span>
      </div>
      <span class="font-mono text-[10px] text-pencil">Pre-fills controls below — never overrides your edits</span>
    </div>
    <form id="piNlPromptForm" class="flex flex-col sm:flex-row gap-2">
      <input id="piNlPromptInput" type="text" maxlength="300"
        placeholder='e.g. "20 hard JEE Main Electrostatics and Calculus questions"'
        class="flex-1 border-2 border-ink bg-paper px-3 py-2.5 font-body text-sm text-ink focus:outline-none focus:border-jeeblue" />
      <button id="piNlPromptBtn" type="submit"
        class="px-4 py-2.5 border-2 border-ink bg-ink text-paper hover:bg-jeeblue hover:border-jeeblue font-display font-bold text-xs uppercase tracking-wider shrink-0 cursor-pointer transition-colors">
        Pre-fill Setup
      </button>
    </form>
    <div id="piNlFeedback" class="hidden space-y-2"></div>
  `;

  if (host) {
    host.classList.remove("hidden");
    host.appendChild(section);
  } else {
    const firstHeader = mainEl.querySelector("section");
    if (firstHeader && firstHeader.nextSibling) mainEl.insertBefore(section, firstHeader.nextSibling);
    else mainEl.prepend(section);
  }

  // Track fields the user explicitly touched so AI interpretation never overrides them
  const userTouched = new Set();
  document.addEventListener("click", (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (!e.isTrusted) return;
    if (target.closest(".exam-choice")) userTouched.add("exam");
    if (target.closest(".sub-choice")) userTouched.add("sub");
    if (target.closest(".mode-btn")) userTouched.add("mode");
    if (target.closest(".class-choice")) userTouched.add("class");
    if (target.closest(".diff-choice")) userTouched.add("difficulty");
    if (target.closest(".count-choice")) userTouched.add("count");
  });

  const form = section.querySelector("#piNlPromptForm");
  const input = section.querySelector("#piNlPromptInput");
  const btn = section.querySelector("#piNlPromptBtn");
  const feedback = section.querySelector("#piNlFeedback");

  const showFeedback = ({ recommendation = "", clarificationPrompt = "", applied = [], error = "" }) => {
    feedback.replaceChildren();
    if (error) {
      feedback.classList.remove("hidden");
      const p = document.createElement("p");
      p.className = "font-mono text-xs text-examred border-l-2 border-examred bg-examred/5 px-3 py-1.5";
      p.textContent = error;
      feedback.appendChild(p);
      return;
    }
    if (!recommendation && !clarificationPrompt && applied.length === 0) {
      feedback.classList.add("hidden");
      return;
    }
    feedback.classList.remove("hidden");
    if (applied.length > 0) {
      const p = document.createElement("p");
      p.className = "font-mono text-[11px] text-emerald-700 border-l-2 border-emerald-600 bg-emerald-600/5 px-3 py-1.5";
      p.textContent = `Pre-filled: ${applied.join(" · ")}`;
      feedback.appendChild(p);
    }
    if (recommendation) {
      const p = document.createElement("p");
      p.className = "font-body text-xs text-ink border border-gridline bg-paper px-3 py-2";
      const strong = document.createElement("strong");
      strong.className = "font-mono text-[10px] uppercase text-jeeblue mr-1.5";
      strong.textContent = "Recommendation:";
      p.appendChild(strong);
      p.appendChild(document.createTextNode(recommendation));
      feedback.appendChild(p);
    }
    if (clarificationPrompt) {
      const p = document.createElement("p");
      p.className = "font-body text-xs text-ink border border-amber-500 bg-amber-500/10 px-3 py-2";
      const strong = document.createElement("strong");
      strong.className = "font-mono text-[10px] uppercase text-amber-700 mr-1.5";
      strong.textContent = "Clarification:";
      p.appendChild(strong);
      p.appendChild(document.createTextNode(clarificationPrompt));
      feedback.appendChild(p);
    }
  };

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const promptText = input.value.trim();
    if (!promptText) {
      showFeedback({ error: "Describe the exam, chapter, difficulty, or question count first." });
      return;
    }

    btn.disabled = true;
    btn.textContent = "Thinking…";
    try {
      const { spec, recommendation, clarificationPrompt } = await interpretNaturalRequest(promptText, {
        currentSpec: {
          userLockedFields: [...userTouched],
        },
      });
      const applied = applyInterpretedSpecToPracticeDom(spec, userTouched);
      showFeedback({ recommendation, clarificationPrompt, applied });
    } catch (err) {
      showFeedback({
        error: err?.message || "Could not interpret your request right now. You can select options below directly.",
      });
    } finally {
      btn.disabled = false;
      btn.textContent = "Pre-fill Setup";
    }
  });
}

function applyInterpretedSpecToPracticeDom(spec, userTouched = new Set()) {
  if (!spec || typeof spec !== "object") return [];
  const applied = [];

  // Exam mapping
  const rawExam = String(spec.examId || spec.exam || "").toLowerCase();
  let examKey = "";
  let jeePaper = "";
  if (rawExam.includes("jee_adv") || rawExam === "advanced") {
    examKey = "jee";
    jeePaper = "advanced";
  } else if (rawExam.includes("jee")) {
    examKey = "jee";
    jeePaper = spec.paper === "advanced" ? "advanced" : "main";
  } else if (rawExam.includes("neet")) {
    examKey = "neet";
  } else if (rawExam.includes("mht") || rawExam.includes("cet")) {
    examKey = "mhtcet";
  }

  if (examKey && !userTouched.has("exam")) {
    const examBtn = document.querySelector(`.exam-choice[data-exam="${examKey}"]`);
    if (examBtn) {
      examBtn.click();
      applied.push(examKey.toUpperCase());
    }
  }

  if (jeePaper && !userTouched.has("sub")) {
    const subBtn = document.querySelector(`.sub-choice[data-sub="${jeePaper}"]`);
    if (subBtn) {
      subBtn.click();
      applied.push(jeePaper === "advanced" ? "Advanced" : "Main");
    }
  }

  const grp = String(spec.group || spec.stream || "").toUpperCase();
  if ((grp === "PCM" || grp === "PCB") && !userTouched.has("sub")) {
    const subBtn = document.querySelector(`.sub-choice[data-sub="${grp}"]`);
    if (subBtn) {
      subBtn.click();
      applied.push(grp);
    }
  }

  const rawClass = String(spec.classLevel ?? spec.class ?? spec.classStd ?? "").toLowerCase();
  let clsVal = "";
  if (rawClass.includes("both")) clsVal = "both";
  else if (rawClass.includes("11")) clsVal = "11";
  else if (rawClass.includes("12")) clsVal = "12";
  if (clsVal && !userTouched.has("class")) {
    const clsBtn = document.querySelector(`.class-choice[data-class="${clsVal}"]`);
    if (clsBtn) {
      clsBtn.click();
      applied.push(`Class ${clsVal === "both" ? "11+12" : clsVal}`);
    }
  }

  const rawDiff = String(spec.difficulty || "").toLowerCase();
  const diffVal =
    rawDiff === "easy" ? "easy" : rawDiff === "hard" ? "hard" : rawDiff === "medium" || rawDiff === "moderate" || rawDiff === "standard" ? "medium" : "";
  if (diffVal && !userTouched.has("difficulty")) {
    const diffBtn = document.querySelector(`.diff-choice[data-diff="${diffVal}"]`);
    if (diffBtn) {
      diffBtn.click();
      applied.push(diffVal === "medium" ? "Standard" : diffVal.charAt(0).toUpperCase() + diffVal.slice(1));
    }
  }

  const rawMode = String(spec.learningMode || spec.mode || "").toLowerCase();
  const modeVal = rawMode.includes("weak") || rawMode.includes("mistake")
    ? "weak"
    : rawMode.includes("rev")
    ? "revision"
    : rawMode.includes("sim") || rawMode.includes("full")
    ? "full"
    : rawMode.includes("topic") || rawMode.includes("dir")
    ? "topic"
    : "";
  if (modeVal && !userTouched.has("mode")) {
    const modeBtn = document.querySelector(`.mode-btn[data-mode="${modeVal}"]`);
    if (modeBtn) {
      modeBtn.click();
      applied.push(modeVal);
    }
  }

  const targetCount = Number(spec.numQuestions ?? spec.questionCount ?? spec.count);
  if (Number.isFinite(targetCount) && targetCount > 0 && !userTouched.has("count")) {
    const btns = [...document.querySelectorAll(".count-choice")];
    if (btns.length > 0) {
      let closest = btns[0];
      let bestDist = Infinity;
      for (const b of btns) {
        const c = Number(b.dataset.count);
        const d = Math.abs(c - targetCount);
        if (d < bestDist) {
          bestDist = d;
          closest = b;
        }
      }
      closest.click();
      applied.push(`${closest.dataset.count} Qs`);
    }
  }

  return applied;
}

// ============================================================================
// GENERATOR PAGES (JEE / NEET / MHT-CET) — PI ENGINE INTEGRATION
// ============================================================================

function detectGeneratorExamKey() {
  const path = String(window.location.pathname || "").toLowerCase();
  if (path.includes("neet-generator")) return "neet";
  if (path.includes("mht-cet-generator")) return "mhtcet";
  if (path.includes("jee-generator")) return "jee";
  return "";
}

function readGeneratorFormState(examKey) {
  const activeClassBtn = document.querySelector(".class-btn.bg-ink");
  const activePaperBtn = document.querySelector(".paper-btn.bg-ink");
  const activeGroupBtn = document.querySelector(".group-btn.bg-ink");
  const numSel = document.getElementById("numQuestions");
  const diffSel = document.getElementById("difficulty");

  const checkedTopics = {};
  document.querySelectorAll(".topic-check:checked").forEach((cb) => {
    const subj = cb.dataset.subject || "General";
    const topic = cb.dataset.topic || "";
    if (!topic) return;
    if (!checkedTopics[subj]) checkedTopics[subj] = [];
    checkedTopics[subj].push(topic);
  });

  const classVal = activeClassBtn?.dataset?.value || (examKey === "jee" ? "" : "Class 12th");
  const paper = activePaperBtn?.dataset?.value || (examKey === "jee" ? "" : "");
  const group = activeGroupBtn?.dataset?.value || (examKey === "mhtcet" ? "" : "");
  const numQuestions = Number(numSel?.value) || 15;
  const difficultyRaw = String(diffSel?.value || "medium").trim();

  const totalTopics = Object.values(checkedTopics).reduce((acc, arr) => acc + arr.length, 0);

  let error = "";
  if (!classVal) error = "Pick a class in Step 01.";
  else if (examKey === "jee" && !paper) error = "Pick a paper pattern in Step 02.";
  else if (examKey === "mhtcet" && !group) error = "Select subject group in Step 02.";
  else if (totalTopics === 0) error = "Select at least one topic.";

  const diffLower = difficultyRaw.toLowerCase();
  const difficulty = diffLower.includes("easy") || diffLower.includes("direct")
    ? "easy"
    : diffLower.includes("hard") || diffLower.includes("challeng")
    ? "hard"
    : "medium";

  const classLevel = String(classVal).toLowerCase().includes("both")
    ? "both"
    : String(classVal).includes("11")
    ? "11"
    : "12";

  const urlParams = new URLSearchParams(window.location.search || "");
  const modeParam = String(urlParams.get("mode") || "").toLowerCase();
  const learningMode =
    urlParams.get("daily") === "1" || modeParam === "daily"
      ? "adaptive"
      : urlParams.get("weak") === "1" || modeParam === "weak"
      ? "adaptive"
      : modeParam === "revision"
      ? "revision"
      : modeParam === "full"
      ? "exam_simulation"
      : "user_directed";

  const examMode =
    String(urlParams.get("examMode") || "").toLowerCase() === "simulator"
      ? "simulator"
      : "strict";

  const slugify = (v) =>
    String(v || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");

  const subjectIds = Object.keys(checkedTopics).map((s) => slugify(s)).filter(Boolean);
  const chapterIds = Object.values(checkedTopics).flat().map((t) => slugify(t)).filter(Boolean);

  return {
    error,
    examKey,
    examId: resolvePiExamId(examKey, paper),
    paper,
    group,
    classVal,
    classLevel,
    subjects: checkedTopics,
    subjectIds,
    chapterIds,
    topics: Object.values(checkedTopics).flat(),
    numQuestions,
    count: numQuestions,
    difficultyRaw,
    difficulty,
    learningMode,
    examMode,
  };
}

function mountGeneratorIntegration(examKey) {
  const generateBtn = document.getElementById("generateBtn");
  const generateBtnText = document.getElementById("generateBtnText");
  const generateSpinner = document.getElementById("generateSpinner");
  const formError = document.getElementById("formError");
  const stepperWrap = document.getElementById("generationStepperWrap");
  const stepperBox = document.getElementById("generationStepperBox");
  const outputSection = document.getElementById("outputSection");
  const paperMeta = document.getElementById("paperMeta");
  const paperBody = document.getElementById("paperBody");
  const scoreBox = document.getElementById("scoreBox");
  const timerDisplay = document.getElementById("timerDisplay");
  const submitTestBtn = document.getElementById("submitTestBtn");
  const retryBtn = document.getElementById("retryBtn");
  const printBtn = document.getElementById("printBtn");
  const newTestBtn = document.getElementById("newTestBtn");
  const startModal = document.getElementById("startModal");

  if (!generateBtn || !paperBody) return;

  // Mount unobtrusive engine status chip next to generate controls
  let metaHost = document.getElementById("piEngineMetaHost");
  if (!metaHost && generateBtn.parentElement) {
    metaHost = document.createElement("div");
    metaHost.id = "piEngineMetaHost";
    metaHost.className = "mt-2 flex flex-wrap items-center gap-2";
    generateBtn.parentElement.insertAdjacentElement("afterend", metaHost);
  }

  let fallbackNoticeHost = document.getElementById("piFallbackNoticeHost");
  if (!fallbackNoticeHost && metaHost) {
    fallbackNoticeHost = document.createElement("div");
    fallbackNoticeHost.id = "piFallbackNoticeHost";
    fallbackNoticeHost.className = "hidden mt-2";
    metaHost.insertAdjacentElement("afterend", fallbackNoticeHost);
  }

  const refreshEngineChip = () => {
    if (!metaHost) return;
    let byokActive = false;
    try {
      byokActive = isByokActive();
    } catch {}
    metaHost.replaceChildren();
    const chip = document.createElement("span");
    if (byokActive) {
      chip.className =
        "inline-flex items-center gap-1.5 font-mono text-[10px] uppercase border border-emerald-600 bg-emerald-600/10 text-emerald-700 px-2.5 py-0.5";
      chip.textContent = "BYOK Gemini Key Active — Pi Groq Bypassed";
    } else if (isPiEngineEnabled()) {
      chip.className =
        "inline-flex items-center gap-1.5 font-mono text-[10px] uppercase border border-jeeblue bg-jeeblue/5 text-jeeblue px-2.5 py-0.5";
      chip.textContent = `Pi Engine · ${Math.round(BANK_RATIO * 100)}% Bank / ${Math.round((1 - BANK_RATIO) * 100)}% Verified AI`;
    }
    if (chip.textContent) metaHost.appendChild(chip);
  };
  refreshEngineChip();

  let activeAbort = null;
  let activePiState = null;

  // Watch for revealed explanation blocks (covers BOTH Pi flow AND legacy BYOK flow!)
  const observer = new MutationObserver(() => {
    attachReportButtonsToCards(paperBody, {
      sessionId: activePiState?.sessionId || "",
      examId: activePiState?.examId || resolvePiExamId(examKey),
      questions: activePiState?.questions || [],
    });
  });
  observer.observe(paperBody, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });

  const setBtnLoading = (loading, label = "") => {
    generateBtn.disabled = loading;
    if (generateBtnText) {
      generateBtnText.textContent = loading
        ? label || "GENERATING…"
        : examKey === "neet"
        ? "GENERATE NEET TEST"
        : examKey === "mhtcet"
        ? "GENERATE MHT-CET PAPER"
        : "GENERATE PAPER";
    }
    if (generateSpinner) generateSpinner.classList.toggle("hidden", !loading);
  };

  const formatHms = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  };

  const renderPiExamPaper = async (genResult, formState) => {
    const [{ formatMathText, renderScienceContentInContainer, renderVerifiedBadge, escapeHtml }, { createQuestionTimeTracker }] =
      await Promise.all([import("./ui.js"), import("./timetrack.js")]);

    const answers = {};
    const reviewed = new Set();
    let submitted = false;
    let timerHandle = null;

    const tracker = createQuestionTimeTracker({ totalQuestions: genResult.questions.length });
    tracker.start();

    activePiState = {
      sessionId: genResult.sessionId,
      examId: genResult.examId || formState.examId,
      questions: genResult.questions,
      composition: genResult.composition,
      fallbackNotice: genResult.fallbackNotice,
      answers,
      reviewed,
      submitted: false,
      tracker,
    };

    // Paper meta header + composition badge
    const classDisplay =
      formState.classLevel === "both" ? "Class 11th & 12th" : `Class ${formState.classLevel}`;
    paperMeta.innerHTML = `
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h2 class="font-display text-2xl font-bold text-ink">
          ${escapeHtml(examKey === "neet" ? "NEET (UG)" : examKey === "mhtcet" ? "MHT-CET" : formState.paper === "advanced" ? "JEE Advanced" : "JEE Main")} Practice Paper
        </h2>
        <span class="font-mono text-xs text-pencil">${escapeHtml(new Date().toLocaleDateString())}</span>
      </div>
      <p class="font-mono text-xs text-pencil mt-1">
        ${escapeHtml(classDisplay)} &middot; ${genResult.questions.length} questions &middot; ${escapeHtml(formState.difficultyRaw)}
      </p>
      <div id="piPaperCompositionHost" class="mt-3 flex flex-wrap items-center gap-2"></div>
      <div id="piPaperFallbackHost" class="hidden mt-3"></div>
    `;
    renderCompositionBadge(document.getElementById("piPaperCompositionHost"), genResult.composition);
    renderBankOnlyFallbackNotice(document.getElementById("piPaperFallbackHost"), {
      bankOnly: genResult.composition.bankOnly,
      notice: genResult.fallbackNotice,
    });

    // Render questions grouped by subject
    paperBody.replaceChildren();
    const groups = new Map();
    genResult.questions.forEach((q, idx) => {
      const s = q.subject || "General";
      if (!groups.has(s)) groups.set(s, []);
      groups.get(s).push({ q, idx });
    });

    let displayNum = 0;
    groups.forEach((items, subj) => {
      const header = document.createElement("h3");
      header.className = "font-display font-semibold text-ink text-sm tracking-widest border-b border-ink pb-1.5 mt-6";
      header.textContent = `SECTION — ${subj.toUpperCase()}`;
      paperBody.appendChild(header);

      const wrap = document.createElement("div");
      wrap.className = "space-y-6 mt-4 mb-8";

      items.forEach(({ q, idx }) => {
        displayNum += 1;
        const card = document.createElement("div");
        card.id = `qCard_${idx}`;
        card.dataset.index = String(idx);
        card.dataset.questionId = String(q.questionId || q.id || "");
        card.className = "print-break bg-white p-4 border border-gridline transition-colors duration-200";

        let bodyHtml = "";
        if (q.type === "NUMERICAL") {
          bodyHtml = `
            <div class="mt-3 flex items-center gap-2">
              <span class="font-mono text-xs text-pencil">Answer:</span>
              <input type="text" inputmode="decimal" data-index="${idx}" class="numeric-answer w-36 border-2 border-ink bg-paper px-2.5 py-1.5 font-mono text-sm font-bold" placeholder="0.00" />
            </div>`;
        } else {
          const multi = q.type === "MCQ_MULTIPLE";
          bodyHtml = `
            <div class="mt-3 grid sm:grid-cols-2 gap-2">
              ${(q.options || [])
                .map((opt, oi) => {
                  const letter = OPTION_LETTERS[oi] || String(oi + 1);
                  return `
                  <button type="button" class="opt-row flex items-start gap-2.5 text-left text-sm border border-gridline px-3 py-2 hover:border-ink transition-colors"
                    data-index="${idx}" data-letter="${letter}" data-multi="${multi}">
                    <span class="opt-mark ${multi ? "" : "circle"}">${letter}</span>
                    <span class="opt-text">${formatMathText(opt)}</span>
                  </button>`;
                })
                .join("")}
            </div>`;
        }

        const originBadge = q.fromBank
          ? `<span class="text-[10px] font-mono border border-emerald-600/40 bg-emerald-600/10 text-emerald-700 px-1.5 py-0.5 uppercase">Bank</span>`
          : `<span class="text-[10px] font-mono border border-jeeblue/40 bg-jeeblue/5 text-jeeblue px-1.5 py-0.5 uppercase">AI</span>`;

        card.innerHTML = `
          <div class="flex items-start justify-between gap-3 flex-wrap">
            <div class="font-serif text-[15px] leading-relaxed flex-1 min-w-[200px]">
              <span class="font-mono font-semibold text-ink mr-2">Q${String(displayNum).padStart(2, "0")}</span>${formatMathText(q.question)}
            </div>
            <div class="flex items-center gap-2 shrink-0 flex-wrap">
              ${originBadge}
              ${renderVerifiedBadge(q)}
              <label class="inline-flex items-center gap-1.5 font-mono text-xs cursor-pointer select-none border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 rounded">
                <input type="checkbox" class="review-toggle accent-amber-500" data-index="${idx}" />
                <span class="text-amber-600 dark:text-amber-400 font-semibold">Mark for Review</span>
              </label>
            </div>
          </div>
          <div class="flex flex-wrap gap-2 mt-2">
            <span class="text-[10px] font-mono border border-gridline px-1.5 py-0.5 text-pencil">${escapeHtml(q.topic)}</span>
            <span class="text-[10px] font-mono border border-gridline px-1.5 py-0.5 text-pencil uppercase">${escapeHtml(q.difficulty)}</span>
            ${q.type === "MCQ_MULTIPLE" ? `<span class="text-[10px] font-mono border border-gridline px-1.5 py-0.5 text-pencil">MULTIPLE CORRECT</span>` : ""}
            ${q.type === "NUMERICAL" ? `<span class="text-[10px] font-mono border border-gridline px-1.5 py-0.5 text-pencil">NUMERICAL</span>` : ""}
          </div>
          ${bodyHtml}
          <div class="explanation hidden mt-3 text-sm bg-jeeblue/5 border-l-2 border-jeeblue px-3 py-2 text-pencil"></div>
        `;

        card.querySelector(".review-toggle")?.addEventListener("change", (ev) => {
          if (ev.target.checked) {
            reviewed.add(idx);
            card.classList.add("border-amber-500", "bg-amber-500/5");
          } else {
            reviewed.delete(idx);
            card.classList.remove("border-amber-500", "bg-amber-500/5");
          }
          const badge = document.getElementById("reviewSummaryBadge");
          const cnt = document.getElementById("reviewCountDisplay");
          if (badge && cnt) {
            badge.classList.toggle("hidden", reviewed.size === 0);
            cnt.textContent = String(reviewed.size);
          }
        });

        card.querySelectorAll(".opt-row").forEach((optBtn) => {
          optBtn.addEventListener("click", () => {
            if (submitted) return;
            const letter = optBtn.dataset.letter;
            const isMulti = optBtn.dataset.multi === "true";
            if (isMulti) {
              const s = new Set((answers[idx] || "").split(",").filter(Boolean));
              if (s.has(letter)) s.delete(letter);
              else s.add(letter);
              answers[idx] = [...s].sort().join(",");
              optBtn.classList.toggle("selected");
            } else {
              answers[idx] = letter;
              card.querySelectorAll(".opt-row").forEach((b) => b.classList.remove("selected"));
              optBtn.classList.add("selected");
            }
            tracker.recordAnswerChange(idx, answers[idx]);
          });
        });

        const numIn = card.querySelector(".numeric-answer");
        if (numIn) {
          numIn.addEventListener("input", () => {
            if (submitted) return;
            answers[idx] = numIn.value.trim();
            tracker.recordAnswerChange(idx, answers[idx]);
          });
        }

        wrap.appendChild(card);
      });

      paperBody.appendChild(wrap);
    });

    await renderScienceContentInContainer(paperBody);
    tracker.attachToContainer(paperBody);

    if (scoreBox) {
      scoreBox.classList.add("hidden");
      scoreBox.replaceChildren();
    }
    outputSection?.classList.remove("hidden");
    if (submitTestBtn) submitTestBtn.classList.remove("hidden");
    if (retryBtn) retryBtn.classList.add("hidden");
    if (printBtn) printBtn.classList.add("hidden");

    const deadlineMs = genResult.expiresAt
      ? new Date(genResult.expiresAt).getTime()
      : Date.now() + (genResult.durationSec || 3600) * 1000;

    const doSubmit = async (autoSubmitted = false, autoReason = "") => {
      if (submitted || !activePiState) return;
      submitted = true;
      activePiState.submitted = true;
      if (timerHandle) clearInterval(timerHandle);
      if (submitTestBtn) {
        submitTestBtn.disabled = true;
        submitTestBtn.textContent = "GRADING…";
      }

      const timeMap = tracker.getPerQuestionTimeSec();
      tracker.finalize();
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        document.exitFullscreen?.().catch(() => {});
      }

      try {
        const res = await submitPiSession(genResult.sessionId, {
          answers,
          markedForReview: Object.fromEntries([...reviewed].map((i) => [String(i), true])),
          timeByQuestionSec: timeMap,
          perQuestionTimeSec: timeMap,
          autoSubmitted,
          autoReason,
        });

        const { getCorrectLetters } = await import("./scoring.js");
        const { applyServerSolutionsToCards } = await import("./strict-exam.js");
        const scoreRes = res?.result || res?.scoreResult || res?.summary || res || {};
        const perQ = Array.isArray(scoreRes?.perQuestion) ? scoreRes.perQuestion : [];
        const reviewQs = Array.isArray(res?.reviewQuestions) ? res.reviewQuestions : [];
        const solutions = Array.isArray(res?.solutions)
          ? res.solutions
          : perQ.map((item, idx) => {
              const rq = reviewQs[idx] || {};
              return {
                index: Number.isFinite(Number(item.index)) ? Number(item.index) : idx,
                correctAnswer: item.correctAnswer ?? rq.answer ?? rq.correctAnswer ?? "",
                given: item.given ?? answers[idx] ?? "",
                explanation: rq.solution ?? rq.explanation ?? item.explanation ?? "",
                bankId: rq.id || rq.questionId || item.questionId || "",
                timeSec: Number(timeMap[idx] ?? 0),
              };
            });

        applyServerSolutionsToCards(paperBody, genResult.questions, solutions, {
          explanationLabel: "SOLUTION —",
          formatMath: formatMathText,
          getCorrectLettersFn: getCorrectLetters,
        });
        await renderScienceContentInContainer(paperBody);

        attachReportButtonsToCards(paperBody, {
          sessionId: genResult.sessionId,
          examId: activePiState.examId,
          questions: genResult.questions,
        });

        if (scoreBox) {
          const score = Number(scoreRes.score ?? 0);
          const maxMarks = Number(scoreRes.maxMarks ?? genResult.questions.length * 4);
          const correct = Number(scoreRes.correct ?? 0);
          const wrong = Number(scoreRes.wrong ?? scoreRes.incorrect ?? 0);
          const skipped = Number(scoreRes.skipped ?? Math.max(0, genResult.questions.length - correct - wrong));
          const accuracy = Number(scoreRes.accuracy ?? (correct + wrong > 0 ? Math.round((correct / (correct + wrong)) * 100) : 0));

          scoreBox.classList.remove("hidden");
          scoreBox.innerHTML = `
            <div class="bg-white border-2 border-ink p-6 sm:p-8 shadow-lg space-y-5">
              <div class="flex flex-wrap items-center justify-between gap-3 border-b-2 border-ink pb-4">
                <div>
                  <span class="font-mono text-xs uppercase tracking-widest text-jeeblue font-bold">Pi Engine · Server Graded</span>
                  <h2 class="font-display text-2xl sm:text-3xl font-bold text-ink">Performance Scorecard</h2>
                </div>
                <div class="border-2 border-ink px-4 py-2 bg-paper text-right">
                  <span class="font-mono text-[10px] text-pencil uppercase block font-bold">SCORE</span>
                  <span class="font-display text-2xl font-bold text-ink">${score} <span class="text-xs font-normal text-pencil">/ ${maxMarks}</span></span>
                </div>
              </div>
              <div id="piScoreCompositionHost" class="flex flex-wrap items-center gap-2"></div>
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div class="p-3 bg-paper border border-gridline">
                  <p class="font-mono text-[10px] text-pencil uppercase">Accuracy</p>
                  <p class="font-display text-2xl font-bold text-jeeblue">${accuracy}%</p>
                </div>
                <div class="p-3 bg-paper border border-gridline">
                  <p class="font-mono text-[10px] text-pencil uppercase">Correct</p>
                  <p class="font-display text-2xl font-bold text-emerald-700">${correct}</p>
                </div>
                <div class="p-3 bg-paper border border-gridline">
                  <p class="font-mono text-[10px] text-pencil uppercase">Incorrect</p>
                  <p class="font-display text-2xl font-bold text-examred">${wrong}</p>
                </div>
                <div class="p-3 bg-paper border border-gridline">
                  <p class="font-mono text-[10px] text-pencil uppercase">Skipped</p>
                  <p class="font-display text-2xl font-bold text-ink">${skipped}</p>
                </div>
              </div>
              <p class="font-mono text-xs text-pencil">Solutions are shown below. Spot an issue? Use <strong>Report Question</strong> on any solution card.</p>
              <div class="flex flex-wrap gap-3 pt-2 border-t border-gridline">
                <a href="notebook.html" class="paper-btn-primary text-xs py-2.5 px-4">Review Mistakes &rarr;</a>
                <a href="progress.html" class="paper-btn-secondary text-xs py-2.5 px-4">View All Progress</a>
              </div>
            </div>
          `;
          renderCompositionBadge(document.getElementById("piScoreCompositionHost"), genResult.composition, {
            includeFallback: true,
          });
          scoreBox.scrollIntoView({ behavior: "smooth", block: "start" });
        }

        if (submitTestBtn) submitTestBtn.classList.add("hidden");
        if (printBtn) printBtn.classList.remove("hidden");
      } catch (err) {
        submitted = false;
        activePiState.submitted = false;
        if (submitTestBtn) {
          submitTestBtn.disabled = false;
          submitTestBtn.textContent = "SUBMIT TEST";
        }
        const { showToast } = await import("./ui.js");
        showToast(err?.message || "Could not submit exam. Please retry.", "error");
      }
    };

    const tick = () => {
      const remSec = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
      if (timerDisplay) timerDisplay.textContent = formatHms(remSec);
      if (remSec <= 0 && !submitted) {
        clearInterval(timerHandle);
        doSubmit(true, "time_expired");
      }
    };
    tick();
    timerHandle = setInterval(tick, 1000);

    // Intercept Submit / New Test buttons while a Pi session is active
    const onSubmitClick = async (ev) => {
      if (!activePiState || activePiState.submitted) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      const { confirmDangerDialog } = await import("./ui-states.js");
      const answered = Object.values(answers).filter((v) => String(v || "").trim() !== "").length;
      const ok = await confirmDangerDialog({
        title: "Submit exam now?",
        body: `Answered ${answered} of ${genResult.questions.length} questions (${reviewed.size} flagged). You cannot change answers after submitting.`,
        confirmLabel: "Submit Test",
        cancelLabel: "Keep writing",
        returnFocusTo: submitTestBtn,
      });
      if (ok) await doSubmit(false, "manual");
    };

    const onNewTestClick = () => {
      if (timerHandle) clearInterval(timerHandle);
      activePiState = null;
      submitTestBtn?.removeEventListener("click", onSubmitClick, true);
      newTestBtn?.removeEventListener("click", onNewTestClick, true);
    };

    submitTestBtn?.addEventListener("click", onSubmitClick, true);
    newTestBtn?.addEventListener("click", onNewTestClick, true);

    outputSection?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // Capture-phase intercept on #generateBtn so we do NOT touch inline <script> CSP hashes.
  // Checking isByokActive() synchronously avoids any race with the inline bubble-phase listener.
  // When BYOK Gemini key is active OR ENGINE_MODE !== "pi", this immediately passes through untouched!
  document.addEventListener(
    "click",
    async (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const clickedBtn = target.closest("#generateBtn");
      if (!clickedBtn || clickedBtn !== generateBtn) return;

      if (!isPiEngineEnabled()) return;

      let byokActive = false;
      try {
        byokActive = isByokActive();
      } catch {}
      if (byokActive) {
        refreshEngineChip();
        return; // Preserve existing BYOK Gemini client-side flow 100% untouched!
      }

      e.preventDefault();
      e.stopImmediatePropagation();

      const formState = readGeneratorFormState(examKey);
      if (formState.error) {
        if (formError) {
          formError.textContent = formState.error;
          formError.classList.remove("hidden");
        }
        return;
      }

      const { auth, signInWithGoogle } = await import("./firebase-init.js");
      if (!auth.currentUser) {
        if (formError) {
          formError.textContent = "Please sign in with Google to generate tests.";
          formError.classList.remove("hidden");
        }
        try {
          await signInWithGoogle();
        } catch {}
        return;
      }

      if (formError) formError.classList.add("hidden");
      if (fallbackNoticeHost) {
        fallbackNoticeHost.classList.add("hidden");
        fallbackNoticeHost.replaceChildren();
      }

      activeAbort?.abort();
      activeAbort = new AbortController();
      setBtnLoading(true, "SELECTING…");

      if (stepperWrap) stepperWrap.classList.remove("hidden");
      renderPiProgressStepper(stepperBox, "selecting", {
        onCancel: () => activeAbort?.abort(),
      });

      try {
        const genResult = await generateTestWithPi(
          {
            examId: formState.examId,
            exam: examKey,
            paper: formState.paper || undefined,
            group: formState.group || undefined,
            classLevel: formState.classLevel,
            classStd: formState.classVal,
            subjects: formState.subjects,
            subjectIds: formState.subjectIds,
            chapterIds: formState.chapterIds,
            topics: formState.topics,
            count: formState.count,
            numQuestions: formState.numQuestions,
            difficulty: formState.difficulty,
            difficultyLabel: formState.difficultyRaw,
            mode: formState.learningMode,
            learningMode: formState.learningMode,
            examMode: formState.examMode,
            bankRatio: BANK_RATIO,
          },
          {
            signal: activeAbort.signal,
            acceptSse: true,
            onProgress: ({ stage, label, message, progressPct }) => {
              setBtnLoading(true, `${label.toUpperCase()}…`);
              if (stepperBox) {
                renderPiProgressStepper(stepperBox, stage, {
                  message,
                  progressPct,
                  onCancel: () => activeAbort?.abort(),
                });
              }
            },
          }
        );

        if (genResult.composition.bankOnly) {
          renderBankOnlyFallbackNotice(fallbackNoticeHost, {
            bankOnly: true,
            notice: genResult.fallbackNotice,
          });
        }

        if (stepperWrap) stepperWrap.classList.add("hidden");

        // Open Rules Consent modal using existing Paper AI helper
        if (startModal) {
          const { upgradeRulesConsentModal, requestExamFullscreen } = await import("./strict-exam.js");
          const { openAccessibleModal } = await import("./ui-states.js");
          const startBtn = upgradeRulesConsentModal(startModal, {
            mode: formState.examMode,
            durationSec: genResult.durationSec,
            questionCount: genResult.questions.length,
            resumed: false,
          });
          const closeModal = openAccessibleModal(startModal, {
            role: "dialog",
            initialFocusSelector: "#strictRulesConsentCheckbox",
            closeOnEscape: true,
            closeOnBackdrop: false,
          });
          if (startBtn) {
            startBtn.onclick = async () => {
              closeModal?.();
              await requestExamFullscreen();
              await renderPiExamPaper(genResult, formState);
            };
          } else {
            await renderPiExamPaper(genResult, formState);
          }
        } else {
          await renderPiExamPaper(genResult, formState);
        }
      } catch (err) {
        if (err?.isCancelled || err?.name === "AbortError") {
          if (stepperBox) {
            renderPiProgressStepper(stepperBox, "selecting", {
              errorText: "Generation cancelled.",
              onRetry: () => generateBtn.click(),
            });
          }
        } else {
          if (stepperBox) {
            renderPiProgressStepper(stepperBox, "generating", {
              errorText: err?.message || "Generation failed. Please retry.",
              onRetry: () => generateBtn.click(),
            });
          }
          try {
            const { renderGenerationError } = await import("./byok.js");
            renderGenerationError(formError, err);
          } catch {
            if (formError) {
              formError.textContent = err?.message || "Generation failed.";
              formError.classList.remove("hidden");
            }
          }
        }
      } finally {
        activeAbort = null;
        setBtnLoading(false);
      }
    },
    true
  );
}

/**
 * Initialize Pi frontend integration on the current page.
 * Safe no-op outside browser DOM contexts.
 */
export function initPiPageIntegration() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (!isPiEngineEnabled()) return;

  const path = String(window.location.pathname || "").toLowerCase();
  if (
    path.endsWith("/practice.html") ||
    path.endsWith("/practice") ||
    path === "/practice" ||
    document.getElementById("piPromptBarHost")
  ) {
    mountPracticePromptBar();
    return;
  }

  const examKey = detectGeneratorExamKey();
  if (examKey) {
    mountGeneratorIntegration(examKey);
  }
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initPiPageIntegration, { once: true });
  } else {
    initPiPageIntegration();
  }
}

import { getCurrentIdToken } from "./firebase-init.js";
import { shouldSendByokForPath, getByokRequestHeaders, clearByokKey } from "./byok.js";

export class ApiError extends Error {
  constructor(message, status, data = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

export function isStaticPreviewHost() {
  if (typeof window === "undefined" || !window.location) return false;
  return (
    window.location.protocol === "file:" ||
    (["127.0.0.1", "localhost"].includes(window.location.hostname) &&
      ["5500", "5501", "5502", "5503"].includes(window.location.port))
  );
}

/**
 * Authenticated JSON fetch wrapper for /api/* Vercel Functions.
 * Automatically attaches the Firebase ID token and maps errors cleanly.
 */
export async function apiRequest(
  path,
  { method = "POST", body = null, signal = null, extraHeaders = null, timeoutMs = 30000, idempotencyKey = "" } = {}
) {
  if (typeof path === "string" && path.startsWith("/api/") && isStaticPreviewHost()) {
    throw new ApiError(
      "API backend requires `vercel dev` (http://localhost:3000) or Vercel deployment — static Live Server does not run /api/* functions.",
      503
    );
  }

  let token = await getCurrentIdToken(false);
  const byokHeaders = shouldSendByokForPath(path) ? getByokRequestHeaders() : {};

  const send = async (idToken) => {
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

    let res;
    try {
      res = await fetch(path, {
        method,
        headers: {
          ...byokHeaders,
          ...(idempotencyKey ? { "Idempotency-Key": String(idempotencyKey) } : {}),
          ...(extraHeaders && typeof extraHeaders === "object" ? extraHeaders : {}),
          "Content-Type": "application/json",
          "Authorization": `Bearer ${idToken}`,
        },
        body: body != null ? JSON.stringify(body) : undefined,
        signal: controller ? controller.signal : signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new ApiError("Request timed out waiting for the server. Check status before retrying.", 408, {
          code: "CLIENT_TIMEOUT",
          isTimeout: true,
        });
      }
      if (signal?.aborted) {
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

    const contentType = res.headers?.get?.("content-type") || "";
    if (contentType.includes("application/x-ndjson")) {
      let finalMsg = null;
      const processLine = (line) => {
        const trimmed = String(line || "").trim();
        if (!trimmed) return;
        try {
          const msg = JSON.parse(trimmed);
          if (msg?.type === "result" || msg?.type === "error") {
            finalMsg = msg;
          }
        } catch {
          // ignore malformed heartbeat line
        }
      };

      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";
          for (const line of lines) processLine(line);
        }
        buffer += decoder.decode();
        if (buffer) processLine(buffer);
      } else {
        const fullText = await res.text();
        for (const line of fullText.split("\n")) processLine(line);
      }

      if (!finalMsg) {
        throw new ApiError("AI server stream closed before finishing. Retrying usually resolves this.", 504);
      }
      if (finalMsg.type === "error") {
        throw new ApiError(finalMsg.error || "Request failed.", finalMsg.status || 500, finalMsg);
      }
      return { res, data: finalMsg.data };
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { res, data };
  };

  let { res, data } = await send(token);

  // Retry once with refreshed ID token if token just expired
  if (res.status === 401) {
    try {
      token = await getCurrentIdToken(true);
      ({ res, data } = await send(token));
    } catch {
      // ignore refresh failure, fall through to error handling
    }
  }

  if (!res.ok) {
    if (data?.invalidKey && shouldSendByokForPath(path)) {
      clearByokKey();
    }
    const fallbackMsg =
      res.status === 401
        ? "Your session expired. Please sign in again."
        : res.status === 403
        ? "Access denied."
        : res.status === 429
        ? "Too many requests right now. Please wait a moment and try again."
        : res.status === 502 || res.status === 503 || res.status === 504
        ? "The AI server took too long to respond. Retrying usually resolves this."
        : `Request failed (HTTP ${res.status}).`;
    throw new ApiError(data?.error || fallbackMsg, res.status, data);
  }

  return data;
}

export function apiPost(path, body, opts = {}) {
  return apiRequest(path, { method: "POST", body, ...opts });
}

export function apiGet(path, opts = {}) {
  return apiRequest(path, { method: "GET", body: null, ...opts });
}

export function apiPatch(path, body, opts = {}) {
  return apiRequest(path, { method: "PATCH", body, ...opts });
}

export function apiDelete(path, body = null, opts = {}) {
  return apiRequest(path, { method: "DELETE", body, ...opts });
}

/**
 * Client-side retry session cache: when a student retries a failed/partial generation with the
 * exact same configuration, reuse `sessionId` (and batch idempotency keys) instead of creating
 * a new session or burning extra quota. Cleared when config changes or exam-start succeeds.
 */
let activeGenSessionCache = null;

export function buildGenerationFingerprint(payload = {}) {
  const normObj = (obj) => {
    if (!obj || typeof obj !== "object") return obj;
    if (Array.isArray(obj)) return obj.map(normObj);
    const out = {};
    for (const k of Object.keys(obj).sort()) {
      out[k] = normObj(obj[k]);
    }
    return out;
  };
  return JSON.stringify(
    normObj({
      exam: payload.exam || "",
      paper: payload.paper || null,
      classStd: payload.classStd || "",
      group: payload.group || null,
      subjects: payload.subjects || {},
      numQuestions: Number(payload.numQuestions) || 0,
      difficulty: payload.difficulty || "",
      mode: payload.mode || "normal",
      examMode: payload.examMode || "",
      adaptiveTargets: Array.isArray(payload.adaptiveTargets) ? payload.adaptiveTargets : [],
    })
  );
}

export function clearCachedGenerationSession() {
  activeGenSessionCache = null;
}

/**
 * Shared client orchestrator for Phase 3 bank-first hybrid generation + automated verification.
 * Splits generation and verification across separate batches to stay well within Vercel function & Gemini RPM limits.
 */
export async function generateAndVerifySession(payload, { normalizeFn = null, onProgress = null, signal = null } = {}) {
  let session = null;
  const norm = (list) => (typeof normalizeFn === "function" ? normalizeFn(list) : list);
  const allQuestions = [];
  const targetCount = Number(payload.numQuestions) || 10;
  const fingerprint = buildGenerationFingerprint(payload);
  const nowMs = Date.now();
  const CACHE_TTL_MS = 2 * 60 * 60 * 1000;

  const canReuseSession =
    activeGenSessionCache &&
    activeGenSessionCache.fingerprint === fingerprint &&
    activeGenSessionCache.session?.sessionId &&
    nowMs - (activeGenSessionCache.createdAt || 0) < CACHE_TTL_MS;

  const makeCancelErr = () => {
    const e = new Error("Generation cancelled by user.");
    e.name = "AbortError";
    e.isCancelled = true;
    e.sessionStarted = Boolean(session?.sessionId);
    e.quotaUsed = Boolean(session?.sessionId);
    e.session = session;
    e.partialQuestions = allQuestions.slice();
    e.targetCount = targetCount;
    return e;
  };

  const report = (stepIndex, btnLabel, statusText) => {
    if (typeof onProgress === "function") {
      const progressPct =
        stepIndex >= 3
          ? 100
          : Math.min(95, Math.max(stepIndex === 0 ? 5 : 15, Math.round((allQuestions.length / Math.max(1, targetCount)) * 90)));
      onProgress({
        stepIndex,
        btnLabel,
        statusText,
        readyCount: allQuestions.length,
        targetCount,
        progressPct,
        sessionStarted: Boolean(session?.sessionId),
      });
    }
  };

  if (signal?.aborted) throw makeCancelErr();

  if (canReuseSession) {
    session = activeGenSessionCache.session;
    report(0, "RESUMING SESSION…", "Resuming previous test session and checking cached batches...");
  } else {
    activeGenSessionCache = null;
    report(0, "CHECKING QUOTA…", "Checking 6-hour quota and querying verified question bank...");
    const startIdemKey =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `sess_${crypto.randomUUID()}`
        : (() => {
            const buf = new Uint8Array(8);
            crypto.getRandomValues(buf);
            return `sess_${Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("")}`;
          })();
    try {
      session = await apiPost("/api/session-start", payload, {
        idempotencyKey: startIdemKey,
        timeoutMs: 35000,
        signal,
      });
      if (session?.sessionId) {
        activeGenSessionCache = {
          fingerprint,
          session,
          createdAt: nowMs,
          completedBatches: new Map(),
        };
      }
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError" || err?.isCancelled) throw makeCancelErr();
      throw err;
    }
  }

  const rawBank = Array.isArray(session.bankQuestions) ? session.bankQuestions : [];
  allQuestions.push(...norm(rawBank).map((q) => ({ ...q, verified: true })));

  if (allQuestions.length > 0) {
    report(0, "BANK LOADED…", `Loaded ${allQuestions.length} of ${targetCount} verified questions from question bank.`);
  }

  const batches = session.plan?.batches || [];
  let rejectedTotal = 0;

  const sleepMs = (ms) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(makeCancelErr());
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener?.("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(makeCancelErr());
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  const isRateLimitErr = (err) => {
    const status = Number(err?.status);
    return status === 429 || /\b429\b|rate limit/i.test(String(err?.message || ""));
  };
  const isTransientBatchErr = (err, allowRateLimit = true) => {
    if (isStaticPreviewHost()) return false;
    if (err?.data?.hardQuota) return false;
    if (err?.name === "AbortError" || err?.isCancelled || signal?.aborted) return false;
    const status = Number(err?.status);
    if (status === 429) return allowRateLimit;
    if (status === 502 || status === 503 || status === 504) return true;
    const msg = String(err?.message || "");
    if (!allowRateLimit && /\b429\b|rate limit/i.test(msg)) return false;
    return /\b(429|502|503|504)\b|timed out|timeout|gateway|temporarily|busy|failed to fetch|network/i.test(msg);
  };
  const callBatchWithRetry = async (
    stepIndex,
    batchLabel,
    fn,
    { maxAttempts = 4, allowRateLimit = true } = {}
  ) => {
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) throw makeCancelErr();
      try {
        return await fn();
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError" || err?.isCancelled) throw makeCancelErr();
        lastErr = err;
        if (attempt >= maxAttempts || !isTransientBatchErr(err, allowRateLimit)) throw err;
        const rateLimited = isRateLimitErr(err);
        const hintSec = Number(err?.data?.retryAfterSec);
        const waitMs = rateLimited
          ? Number.isFinite(hintSec) && hintSec > 0
            ? Math.min(45000, Math.max(5000, (Math.ceil(hintSec) + 1) * 1000))
            : Math.min(25000, 6000 * attempt)
          : 1200 * attempt;
        report(
          stepIndex,
          rateLimited ? `PAUSED (${Math.ceil(waitMs / 1000)}s)…` : `RETRYING ${batchLabel}…`,
          rateLimited
            ? `Waiting for next AI verification slot (${Math.ceil(waitMs / 1000)}s) — ${batchLabel.toLowerCase()} (${allQuestions.length} of ${targetCount} ready)...`
            : `Server busy on ${batchLabel.toLowerCase()} — retrying (${attempt}/${maxAttempts - 1})...`
        );
        await sleepMs(waitMs);
      }
    }
    throw lastErr;
  };

  for (let i = 0; i < batches.length; i++) {
    if (signal?.aborted) throw makeCancelErr();
    const bIdx = batches[i].batchIndex;

    // Skip batches already completed in a prior attempt on this same sessionId
    const cachedBatch = activeGenSessionCache?.session?.sessionId === session.sessionId
      ? activeGenSessionCache.completedBatches?.get(bIdx)
      : null;
    if (cachedBatch && Array.isArray(cachedBatch.questions) && cachedBatch.questions.length > 0) {
      allQuestions.push(...cachedBatch.questions);
      rejectedTotal += Number(cachedBatch.rejectedCount) || 0;
      continue;
    }

    if (i > 0) await sleepMs(1500);
    report(
      1,
      `GENERATING BATCH ${i + 1}/${batches.length}…`,
      `Generating batch ${i + 1} of ${batches.length} (${allQuestions.length} of ${targetCount} ready)...`
    );

    const genKey = `gen_${session.sessionId}_${bIdx}`;
    let batchRes;
    try {
      batchRes = await callBatchWithRetry(
        1,
        `BATCH ${i + 1}/${batches.length}`,
        () =>
          apiPost(
            "/api/generate-batch",
            {
              sessionId: session.sessionId,
              batchIndex: bIdx,
            },
            { idempotencyKey: genKey, timeoutMs: 60000, signal }
          ),
        { maxAttempts: 4, allowRateLimit: true }
      );
    } catch (batchErr) {
      if (signal?.aborted || batchErr?.name === "AbortError" || batchErr?.isCancelled) {
        throw makeCancelErr();
      }
      if (batchErr?.status === 404 || batchErr?.status === 410) {
        activeGenSessionCache = null;
      }
      if (allQuestions.length > 0) {
        batchErr.partialQuestions = allQuestions.slice();
        batchErr.session = session;
        batchErr.targetCount = targetCount;
      }
      throw batchErr;
    }

    const candidates = Array.isArray(batchRes.questions) ? norm(batchRes.questions) : [];
    if (candidates.length === 0) continue;

    await sleepMs(1200);

    const verifiedSoFar = allQuestions.filter((q) => q.verified).length;
    report(
      2,
      `VERIFYING BATCH ${i + 1}/${batches.length}…`,
      `Verifying batch ${i + 1} of ${batches.length} (${verifiedSoFar} of ${targetCount} verified)...`
    );

    const verKey = `ver_${session.sessionId}_${bIdx}`;
    try {
      const verifyRes = await callBatchWithRetry(
        2,
        `VERIFY ${i + 1}/${batches.length}`,
        () =>
          apiPost(
            "/api/verify-batch",
            {
              sessionId: session.sessionId,
              batchIndex: bIdx,
            },
            { idempotencyKey: verKey, timeoutMs: 60000, signal }
          ),
        { maxAttempts: 2, allowRateLimit: false }
      );
      const verifiedBatch = Array.isArray(verifyRes.questions) ? norm(verifyRes.questions) : [];
      const stamped = verifiedBatch.map((q) => ({ ...q, verified: true }));
      const rej = Number(verifyRes.rejectedCount) || 0;
      allQuestions.push(...stamped);
      rejectedTotal += rej;
      if (activeGenSessionCache?.session?.sessionId === session.sessionId && stamped.length > 0) {
        activeGenSessionCache.completedBatches.set(bIdx, { questions: stamped, rejectedCount: rej });
      }
    } catch (verifyErr) {
      if (signal?.aborted || verifyErr?.name === "AbortError" || verifyErr?.isCancelled) {
        throw makeCancelErr();
      }
      console.warn("Verification pass failed transiently; keeping unverified batch:", verifyErr?.message || verifyErr);
      const unverified = candidates.map((q) => ({ ...q, verified: false }));
      allQuestions.push(...unverified);
      if (activeGenSessionCache?.session?.sessionId === session.sessionId && unverified.length > 0) {
        activeGenSessionCache.completedBatches.set(bIdx, { questions: unverified, rejectedCount: 0 });
      }
    }
  }

  if (allQuestions.length === 0) {
    throw new Error(
      rejectedTotal > 0
        ? "Verification rejected the generated candidates due to answer mismatches. Please try again."
        : "No questions were generated. Please try again."
    );
  }

  const verifiedCount = allQuestions.filter((q) => q.verified).length;
  report(3, "READY", `Ready — ${allQuestions.length} of ${targetCount} questions (${verifiedCount} verified).`);
  return { session, questions: allQuestions, verifiedCount, rejectedTotal };
}

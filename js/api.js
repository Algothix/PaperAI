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
export async function apiRequest(path, { method = "POST", body = null, signal = null, extraHeaders = null } = {}) {
  if (typeof path === "string" && path.startsWith("/api/") && isStaticPreviewHost()) {
    throw new ApiError(
      "API backend requires `vercel dev` (http://localhost:3000) or Vercel deployment — static Live Server does not run /api/* functions.",
      503
    );
  }

  let token = await getCurrentIdToken(false);
  const byokHeaders = shouldSendByokForPath(path) ? getByokRequestHeaders() : {};

  const send = async (idToken) => {
    const res = await fetch(path, {
      method,
      headers: {
        ...byokHeaders,
        ...(extraHeaders && typeof extraHeaders === "object" ? extraHeaders : {}),
        "Content-Type": "application/json",
        "Authorization": `Bearer ${idToken}`,
      },
      body: body != null ? JSON.stringify(body) : undefined,
      signal,
    });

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
 * Shared client orchestrator for Phase 3 bank-first hybrid generation + automated verification.
 * Splits generation and verification across separate batches to stay well within Vercel function & Gemini RPM limits.
 */
export async function generateAndVerifySession(payload, { normalizeFn = null, onProgress = null } = {}) {
  const report = (stepIndex, btnLabel, statusText) => {
    if (typeof onProgress === "function") {
      onProgress({ stepIndex, btnLabel, statusText });
    }
  };

  report(0, "CHECKING QUOTA…", "Checking 6-hour quota and querying verified question bank...");
  const session = await apiPost("/api/session-start", payload);

  const rawBank = Array.isArray(session.bankQuestions) ? session.bankQuestions : [];
  const norm = (list) => (typeof normalizeFn === "function" ? normalizeFn(list) : list);
  const allQuestions = norm(rawBank).map((q) => ({ ...q, verified: true }));

  const targetCount = Number(payload.numQuestions) || allQuestions.length;
  if (allQuestions.length > 0) {
    report(0, "BANK LOADED…", `Loaded ${allQuestions.length} verified questions from question bank.`);
  }

  const batches = session.plan?.batches || [];
  let rejectedTotal = 0;

  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const isRateLimitErr = (err) => {
    const status = Number(err?.status);
    return status === 429 || /\b429\b|rate limit/i.test(String(err?.message || ""));
  };
  const isTransientBatchErr = (err, allowRateLimit = true) => {
    if (isStaticPreviewHost()) return false;
    if (err?.data?.hardQuota) return false;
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
      try {
        return await fn();
      } catch (err) {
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
            ? `AI rate limit reached on ${batchLabel.toLowerCase()} — waiting ${Math.ceil(waitMs / 1000)}s before retrying...`
            : `Server busy on ${batchLabel.toLowerCase()} — retrying (${attempt}/${maxAttempts - 1})...`
        );
        await sleepMs(waitMs);
      }
    }
    throw lastErr;
  };

  for (let i = 0; i < batches.length; i++) {
    if (i > 0) await sleepMs(1500);
    const bIdx = batches[i].batchIndex;
    report(
      1,
      `GENERATING BATCH ${i + 1}/${batches.length}…`,
      `Generating batch ${i + 1} of ${batches.length} (${allQuestions.length}/${targetCount} ready)...`
    );

    const batchRes = await callBatchWithRetry(
      1,
      `BATCH ${i + 1}/${batches.length}`,
      () =>
        apiPost("/api/generate-batch", {
          sessionId: session.sessionId,
          batchIndex: bIdx,
        }),
      { maxAttempts: 4, allowRateLimit: true }
    );

    const candidates = Array.isArray(batchRes.questions) ? norm(batchRes.questions) : [];
    if (candidates.length === 0) continue;

    await sleepMs(1200);

    const verifiedSoFar = allQuestions.filter((q) => q.verified).length;
    report(
      2,
      `VERIFYING BATCH ${i + 1}/${batches.length}…`,
      `Verifying batch ${i + 1} of ${batches.length} (${verifiedSoFar} verified so far)...`
    );

    try {
      const verifyRes = await callBatchWithRetry(
        2,
        `VERIFY ${i + 1}/${batches.length}`,
        () =>
          apiPost("/api/verify-batch", {
            sessionId: session.sessionId,
            batchIndex: bIdx,
          }),
        { maxAttempts: 2, allowRateLimit: false }
      );
      const verifiedBatch = Array.isArray(verifyRes.questions) ? norm(verifyRes.questions) : [];
      allQuestions.push(...verifiedBatch.map((q) => ({ ...q, verified: true })));
      rejectedTotal += Number(verifyRes.rejectedCount) || 0;
    } catch (verifyErr) {
      console.warn("Verification pass failed transiently; keeping unverified batch:", verifyErr?.message || verifyErr);
      allQuestions.push(...candidates.map((q) => ({ ...q, verified: false })));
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

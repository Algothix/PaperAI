/**
 * Server-side optional Idempotency Key helper (Student & Shared API).
 * - Backward compatible: operations without `idempotencyKey` run normally.
 * - Scoped per user/actor (`uid`) and `route`.
 * - Rejects reusing a key with a different payload (HTTP 409 IDEMPOTENCY_CONFLICT).
 * - Caches sanitized 2xx outcomes ONLY (never 4xx/5xx, answer keys, secrets, or tokens).
 * - Guarded with claimToken so timed-out invocations cannot clobber newer retries.
 * - Expires keys automatically after ~24h (lazy check on expiresAt/expireAt + Firestore TTL Timestamp `expireAt`).
 */
import crypto from "node:crypto";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
// Must exceed Vercel function maxDuration (60s in vercel.json) so retries don't steal active locks.
const IN_FLIGHT_STALE_MS = 70 * 1000;
const SAFE_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

const FORBIDDEN_OUTCOME_KEYS = new Set([
  "correctAnswer",
  "answerKey",
  "solutions",
  "solution",
  "correct",
  "explanation",
  "pinHash",
  "apiKey",
  "token",
  "resultToken",
  "attemptToken",
  "cookie",
  "secret",
  "answers",
]);

function canonicalize(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const sorted = {};
  for (const k of Object.keys(value).sort()) {
    if (k === "idempotencyKey") continue;
    sorted[k] = canonicalize(value[k]);
  }
  return sorted;
}

function getHeaderValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") {
    return headers.get(name) || headers.get(name.toLowerCase()) || "";
  }
  const lower = name.toLowerCase();
  return headers[lower] || headers[name] || "";
}

function getExpiryMs(existing = {}) {
  const candidates = [existing.expiresAt, existing.expireAt];
  for (const raw of candidates) {
    if (raw === null || raw === undefined) continue;
    if (typeof raw?.toMillis === "function") {
      const ms = raw.toMillis();
      if (Number.isFinite(ms)) return ms;
    } else if (raw instanceof Date) {
      const ms = raw.getTime();
      if (Number.isFinite(ms)) return ms;
    } else {
      const ms = Number(raw);
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
  }
  return 0;
}

function defaultShouldCacheStatus(statusCode) {
  return Number.isFinite(statusCode) && statusCode >= 200 && statusCode < 300;
}

function makeClaimToken() {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return crypto.randomBytes(16).toString("hex");
}

async function releaseClaimIfOwned(db, ref, claimToken) {
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const data = snap.data() || {};
      if (data.claimToken && data.claimToken !== claimToken) return;
      if (data.status !== "in_flight") return;
      if (typeof tx.delete === "function") {
        tx.delete(ref);
      } else {
        tx.set(ref, { status: "released", updatedAt: Date.now(), expiresAt: 0 }, { merge: true });
      }
    });
  } catch {
    // Do not force-delete on contention; IN_FLIGHT_STALE_MS recovers abandoned locks safely.
  }
}

async function completeClaimIfOwned(db, ref, claimToken, record) {
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const data = snap.data() || {};
        if (data.claimToken && data.claimToken !== claimToken) return;
      }
      tx.set(ref, record, { merge: true });
    });
  } catch {
    // Non-fatal: still return the real route outcome if caching fails.
  }
}

export function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str || "")).digest("hex");
}

export function computePayloadHash(payload = {}) {
  return sha256Hex(JSON.stringify(canonicalize(payload || {})));
}

export function extractIdempotencyKey({ headers = {}, body = {} } = {}) {
  const fromBody = body && typeof body === "object" ? String(body.idempotencyKey ?? "").trim() : "";
  const fromHeader = String(
    getHeaderValue(headers, "Idempotency-Key") ||
      getHeaderValue(headers, "X-Idempotency-Key") ||
      ""
  ).trim();
  const raw = fromBody || fromHeader;
  if (!raw) return { present: false, valid: true, key: "" };
  if (!SAFE_KEY_RE.test(raw)) return { present: true, valid: false, key: "" };
  return { present: true, valid: true, key: raw };
}

/**
 * Deeply strip answer keys, secrets, tokens, and nested sensitive fields from cached outcomes.
 */
export function sanitizeOutcomeForStorage(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeOutcomeForStorage(item));
  }
  const clean = {};
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_OUTCOME_KEYS.has(k)) continue;
    clean[k] = sanitizeOutcomeForStorage(v);
  }
  return clean;
}

export async function runWithIdempotency({
  db,
  collectionName = "idempotencyKeys",
  uid,
  route,
  headers = {},
  body = {},
  payloadForHash = null,
  nowMs = Date.now(),
  ttlMs = IDEMPOTENCY_TTL_MS,
  staleMs = IN_FLIGHT_STALE_MS,
  shouldCacheStatusFn = defaultShouldCacheStatus,
  sanitizeResultFn = sanitizeOutcomeForStorage,
  onReplayFn = null,
  executeFn,
} = {}) {
  if (typeof executeFn !== "function") {
    throw new Error("executeFn is required");
  }

  const keyInfo = extractIdempotencyKey({ headers, body });
  if (!keyInfo.present) {
    return executeFn();
  }
  if (!keyInfo.valid) {
    return {
      status: 400,
      body: {
        code: "INVALID_IDEMPOTENCY_KEY",
        error: "Invalid idempotencyKey format.",
      },
    };
  }
  if (!db || !uid || !route || typeof db.runTransaction !== "function") {
    return executeFn();
  }

  const scopedId = sha256Hex(`${String(uid)}|${String(route)}|${keyInfo.key}`).slice(0, 48);
  const payloadHash = computePayloadHash(payloadForHash ?? body ?? {});
  const ref = db.collection(collectionName).doc(scopedId);
  const claimToken = makeClaimToken();
  const expiresAtMs = nowMs + ttlMs;
  const expireAtDate = new Date(expiresAtMs);

  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const existing = snap.data() || {};
      const notExpired = getExpiryMs(existing) > nowMs;
      if (notExpired) {
        if (existing.payloadHash !== payloadHash) {
          return {
            action: "conflict",
            response: {
              status: 409,
              body: {
                code: "IDEMPOTENCY_CONFLICT",
                error: "This idempotencyKey was already used with different request data.",
              },
            },
          };
        }

        if (existing.status === "completed") {
          return {
            action: "replay",
            record: existing,
          };
        }

        if (existing.status === "in_flight" && nowMs - (Number(existing.updatedAt) || 0) < staleMs) {
          return {
            action: "in_flight",
            response: {
              status: 409,
              body: {
                code: "REQUEST_IN_FLIGHT",
                error: "This action is already in progress. Check status in a moment instead of repeating it.",
              },
            },
          };
        }
      }
    }

    tx.set(ref, {
      uid: String(uid),
      route: String(route),
      payloadHash,
      claimToken,
      status: "in_flight",
      createdAt: nowMs,
      updatedAt: nowMs,
      expiresAt: expiresAtMs,
      expireAt: expireAtDate,
    });
    return { action: "claimed" };
  });

  if (claim.action === "conflict" || claim.action === "in_flight") {
    return claim.response;
  }

  if (claim.action === "replay") {
    const rec = claim.record || {};
    const status = Number(rec.statusCode) || 200;
    const baseBody =
      rec.responseBody && typeof rec.responseBody === "object" ? rec.responseBody : {};
    if (typeof onReplayFn === "function") {
      const custom = await onReplayFn({ status, body: baseBody, record: rec });
      if (custom && typeof custom === "object" && "status" in custom && "body" in custom) {
        return custom;
      }
      return {
        status,
        body: {
          ...(custom && typeof custom === "object" ? custom : baseBody),
          idempotentReplay: true,
        },
      };
    }
    return {
      status,
      body: {
        ...baseBody,
        idempotentReplay: true,
      },
    };
  }

  let result;
  try {
    result = await executeFn();
  } catch (err) {
    // Release claim cleanly so transient network/upstream errors can be safely retried
    await releaseClaimIfOwned(db, ref, claimToken);
    throw err;
  }

  const statusCode = Number(result?.status ?? result?.statusCode ?? 200);
  const bodyObj = result?.body || {};

  // Only cache successful 2xx outcomes (never lock retries on 429, 408, 401, 404, 409, or 5xx)
  const shouldCache =
    typeof shouldCacheStatusFn === "function"
      ? Boolean(shouldCacheStatusFn(statusCode))
      : defaultShouldCacheStatus(statusCode);
  if (!shouldCache) {
    await releaseClaimIfOwned(db, ref, claimToken);
    return result;
  }

  const sanitizedOutcome = sanitizeResultFn(bodyObj);
  await completeClaimIfOwned(db, ref, claimToken, {
    uid: String(uid),
    route: String(route),
    payloadHash,
    claimToken,
    status: "completed",
    statusCode,
    responseBody: sanitizedOutcome,
    updatedAt: Date.now(),
    expiresAt: expiresAtMs,
    expireAt: expireAtDate,
  });

  return result;
}

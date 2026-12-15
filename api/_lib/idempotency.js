/**
 * Server-side optional Idempotency Key helper (Student & Shared API).
 * - Backward compatible: operations without `idempotencyKey` run normally.
 * - Scoped per user/actor (`uid`) and `route`.
 * - Rejects reusing a key with a different payload (HTTP 409 IDEMPOTENCY_CONFLICT).
 * - Stores sanitized outcomes ONLY (never answer keys, secrets, tokens, or raw answers).
 * - Expires keys automatically after ~24h (lazy check + TTL `expiresAt`).
 */
import crypto from "node:crypto";

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IN_FLIGHT_STALE_MS = 45 * 1000;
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
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const sorted = {};
  for (const k of Object.keys(value).sort()) {
    if (k === "idempotencyKey") continue;
    sorted[k] = canonicalize(value[k]);
  }
  return sorted;
}

export function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str || "")).digest("hex");
}

export function computePayloadHash(payload = {}) {
  return sha256Hex(JSON.stringify(canonicalize(payload || {})));
}

export function extractIdempotencyKey({ headers = {}, body = {} } = {}) {
  const fromBody = body && typeof body === "object" ? body.idempotencyKey : "";
  const fromHeader =
    headers?.["idempotency-key"] ||
    headers?.["Idempotency-Key"] ||
    headers?.["x-idempotency-key"] ||
    headers?.["X-Idempotency-Key"] ||
    "";
  const raw = String(fromBody || fromHeader || "").trim();
  if (!raw) return { present: false, valid: true, key: "" };
  if (!SAFE_KEY_RE.test(raw)) return { present: true, valid: false, key: "" };
  return { present: true, valid: true, key: raw };
}

/**
 * Deeply strip answer keys, secrets, tokens, and full question banks from cached outcomes.
 */
export function sanitizeOutcomeForStorage(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    // Strip embedded full question objects if an endpoint happens to return questions[]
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

  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const existing = snap.data() || {};
      const notExpired = Number(existing.expiresAt || 0) > nowMs;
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

        if (existing.status === "in_flight" && nowMs - (Number(existing.updatedAt) || 0) < IN_FLIGHT_STALE_MS) {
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
      status: "in_flight",
      createdAt: nowMs,
      updatedAt: nowMs,
      expiresAt: nowMs + ttlMs,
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
    await ref.delete().catch(() => {});
    throw err;
  }

  const statusCode = Number(result?.status ?? result?.statusCode ?? 200);
  const bodyObj = result?.body || {};

  // Transient 5xx errors release the claim so retries aren't stuck returning 500 forever
  if (statusCode >= 500) {
    await ref.delete().catch(() => {});
    return result;
  }

  const sanitizedOutcome = sanitizeResultFn(bodyObj);
  await ref
    .set(
      {
        uid: String(uid),
        route: String(route),
        payloadHash,
        status: "completed",
        statusCode,
        responseBody: sanitizedOutcome,
        updatedAt: Date.now(),
        expiresAt: nowMs + ttlMs,
      },
      { merge: true }
    )
    .catch(() => {});

  return result;
}

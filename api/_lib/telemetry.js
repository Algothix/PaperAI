/**
 * Fail-open, sanitized server-side telemetry helpers for Paper Admin 2.0.
 * Zero PII, zero API keys, zero auth tokens, zero stack traces stored.
 * Collections are server-only under firestore.rules catch-all deny.
 */
import crypto from "node:crypto";
import { getIstDateKey } from "./rewards.js";

const VALID_ACTIVITY_TYPES = new Set([
  "test_generated",
  "test_started",
  "test_submitted",
  "test_completed",
  "practice_completed",
]);

function safeShortId(str, maxLen = 96) {
  return String(str || "")
    .replace(/[^A-Za-z0-9_.:-]/g, "_")
    .slice(0, maxLen);
}

/**
 * Record a meaningful student learning activity event (idempotent per uid+type+sessionId).
 * Never throws; never blocks caller flows.
 */
export async function recordActivityEvent(
  db,
  { uid, type, exam = "", sessionId = "", nowMs = Date.now() } = {}
) {
  if (!db || !uid || !VALID_ACTIVITY_TYPES.has(type)) return false;
  try {
    const dateKey = getIstDateKey(nowMs);
    const idSeed = sessionId
      ? `${uid}|${type}|${sessionId}`
      : `${uid}|${type}|${dateKey}|${nowMs}`;
    const docId = crypto.createHash("sha256").update(idSeed).digest("hex").slice(0, 40);
    await db.collection("activityEvents").doc(docId).set(
      {
        uid: safeShortId(uid, 128),
        type,
        exam: String(exam || "").toLowerCase().slice(0, 24),
        sessionId: sessionId ? safeShortId(sessionId, 128) : null,
        dateKey,
        timestamp: nowMs,
      },
      { merge: true }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Record an important privileged admin action in server-only adminAuditLogs.
 * Never stores secrets, tokens, or request bodies.
 */
export async function recordAdminAudit(
  db,
  { adminEmail = "", action = "", category = "admin", targetId = "", summary = "", nowMs = Date.now() } = {}
) {
  if (!db || !action) return false;
  try {
    const ref = db.collection("adminAuditLogs").doc();
    await ref.set({
      adminEmail: String(adminEmail || "admin").toLowerCase().slice(0, 120),
      action: String(action).slice(0, 64),
      category: String(category || "admin").slice(0, 32),
      targetId: targetId ? safeShortId(targetId, 128) : null,
      summary: String(summary || "").slice(0, 240),
      dateKey: getIstDateKey(nowMs),
      timestamp: nowMs,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Record a sanitized operational error/incident (Phase 2 System Health foundation).
 */
export async function recordSystemEvent(
  db,
  { category = "api", severity = "warn", route = "", message = "", status = "open", nowMs = Date.now() } = {}
) {
  if (!db || !message) return false;
  try {
    const cleanMsg = String(message)
      .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[REDACTED]")
      .replace(/gsk_[0-9A-Za-z]{10,}/g, "[REDACTED]")
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
      .slice(0, 240);
    await db.collection("systemEvents").doc().set({
      category: String(category).slice(0, 32),
      severity: ["info", "warn", "error", "critical"].includes(severity) ? severity : "warn",
      route: String(route).slice(0, 80),
      message: cleanMsg,
      status: String(status).slice(0, 24),
      dateKey: getIstDateKey(nowMs),
      timestamp: nowMs,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Update daily aggregated AI provider/model telemetry (Phase 2 AI Monitoring foundation).
 * Never stores keys or prompt contents. Only records provider-reported token counts when present.
 */
export async function recordAiCallStat(
  db,
  {
    provider = "unknown",
    model = "unknown",
    ok = false,
    statusCode = 0,
    latencyMs = 0,
    promptTokens = null,
    completionTokens = null,
    task = "general",
    nowMs = Date.now(),
  } = {}
) {
  if (!db) return false;
  try {
    const dateKey = getIstDateKey(nowMs);
    const ref = db.collection("aiDailyStats").doc(dateKey);
    const safeProv = safeShortId(provider, 24);
    const safeModel = safeShortId(model, 48).replace(/\./g, "_");
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const prev = snap.exists ? snap.data() || {} : {};
      const models = prev.models && typeof prev.models === "object" ? { ...prev.models } : {};
      const mk = `${safeProv}__${safeModel}`;
      const m = models[mk] || {
        provider: safeProv,
        model: String(model).slice(0, 64),
        requests: 0,
        success: 0,
        failed: 0,
        rateLimited: 0,
        totalLatencyMs: 0,
        promptTokens: 0,
        completionTokens: 0,
        tokensReported: 0,
      };
      m.requests += 1;
      if (ok) m.success += 1;
      else m.failed += 1;
      if (Number(statusCode) === 429) m.rateLimited += 1;
      m.totalLatencyMs += Math.max(0, Math.round(Number(latencyMs) || 0));
      if (Number.isFinite(promptTokens) && Number.isFinite(completionTokens)) {
        m.promptTokens += Math.max(0, Math.round(promptTokens));
        m.completionTokens += Math.max(0, Math.round(completionTokens));
        m.tokensReported += 1;
      }
      models[mk] = m;
      tx.set(
        ref,
        {
          dateKey,
          totalRequests: (Number(prev.totalRequests) || 0) + 1,
          totalSuccess: (Number(prev.totalSuccess) || 0) + (ok ? 1 : 0),
          totalFailed: (Number(prev.totalFailed) || 0) + (ok ? 0 : 1),
          totalRateLimited: (Number(prev.totalRateLimited) || 0) + (Number(statusCode) === 429 ? 1 : 0),
          models,
          lastTask: String(task).slice(0, 24),
          updatedAt: nowMs,
        },
        { merge: true }
      );
    });
    return true;
  } catch {
    return false;
  }
}

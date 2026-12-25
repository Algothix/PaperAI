import { authenticateRequest, sendJson } from "../_lib/auth.js";
import { syncUserGamificationWithDeps } from "../_lib/rewards.js";

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, { allowedMethod: "POST", maxBodyBytes: 8192 });
  if (!auth.ok) return;

  const { db, uid, name, body, corsHeaders } = auth;
  try {
    const result = await syncUserGamificationWithDeps(db, uid, {
      displayName: name || "",
      tz: body?.tz || null,
    });
    return sendJson(res, 200, result || { ok: true }, corsHeaders);
  } catch (err) {
    console.error("sync-gamification error:", err?.message || "unknown");
    return sendJson(res, 500, { error: err?.message || "Failed to sync gamification state." }, corsHeaders);
  }
}

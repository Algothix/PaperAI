import { authenticateRequest, jsonResponse } from "./_lib/auth.js";
import { syncUserGamificationWithDeps } from "./_lib/rewards.js";

export const handler = async (event) => {
  const auth = await authenticateRequest(event, { allowedMethod: "POST", maxBodyBytes: 8192 });
  if (!auth.ok) return auth.response;

  const { db, uid, name, corsHeaders } = auth;

  let body = {};
  if (event.body) {
    try {
      body = JSON.parse(event.body);
    } catch {
      return jsonResponse(400, { error: "Invalid JSON request body." }, corsHeaders);
    }
  }

  try {
    const result = await syncUserGamificationWithDeps(db, uid, {
      displayName: name || "",
      tz: body?.tz || null,
    });
    return jsonResponse(200, result || { ok: true }, corsHeaders);
  } catch (err) {
    return jsonResponse(500, { error: err?.message || "Failed to sync gamification state." }, corsHeaders);
  }
};

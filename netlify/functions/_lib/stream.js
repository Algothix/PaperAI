import { GeminiError } from "./gemini.js";

/**
 * Convert a Web Request (Netlify Functions v2) to the v1 event shape expected by authenticateRequest.
 */
export async function requestToEvent(req) {
  const headers = {};
  if (req?.headers && typeof req.headers.forEach === "function") {
    req.headers.forEach((value, key) => {
      headers[key] = value;
    });
  }
  const method = String(req?.method || "GET").toUpperCase();
  const body = method === "GET" || method === "HEAD" ? "" : await req.text();
  return {
    httpMethod: method,
    headers,
    body,
  };
}

/**
 * Convert a v1 handler response object ({ statusCode, headers, body }) into a standard Web Response.
 */
export function toWebResponse(v1Res) {
  const status = Number(v1Res?.statusCode) || 200;
  const headers = { ...(v1Res?.headers || {}) };
  if (status === 204 || status === 304) {
    return new Response(null, { status, headers });
  }
  return new Response(v1Res?.body ?? "", { status, headers });
}

/**
 * Return an immediate NDJSON ReadableStream Response (Netlify Functions v2 streaming, up to 60s)
 * with periodic keepalive pings while async AI work runs, ending with a single result or error event.
 */
export function createNdjsonStreamResponse({
  corsHeaders = {},
  run,
  heartbeatMs = 2500,
  fallbackErrorMessage = "Request failed. Please try again.",
} = {}) {
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const sendLine = (obj) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
        } catch {
          closed = true;
        }
      };

      sendLine({ type: "started" });
      const timer = setInterval(() => {
        sendLine({ type: "ping" });
      }, heartbeatMs);

      try {
        const result = await run();
        if (result && typeof result === "object" && "statusCode" in result && result.statusCode >= 400) {
          sendLine({
            type: "error",
            status: result.statusCode,
            error: result.error || fallbackErrorMessage,
          });
        } else {
          sendLine({
            type: "result",
            status: result?.statusCode || 200,
            data: result?.data ?? result,
          });
        }
      } catch (err) {
        if (err instanceof GeminiError) {
          sendLine({
            type: "error",
            status: err.statusCode,
            error: err.message,
            ...(err.retryAfterSec ? { retryAfterSec: err.retryAfterSec } : {}),
            ...(err.hardQuota ? { hardQuota: true } : {}),
          });
        } else {
          console.error("Streaming function error:", err?.message || err);
          sendLine({
            type: "error",
            status: 500,
            error: fallbackErrorMessage,
          });
        }
      } finally {
        clearInterval(timer);
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore double-close
          }
        }
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
      "X-Accel-Buffering": "no",
    },
  });
}

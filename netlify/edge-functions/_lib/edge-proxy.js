import { callGemini } from "../../functions/_lib/gemini.js";
import { createNdjsonStreamResponse } from "../../functions/_lib/stream.js";

function extractCorsHeaders(headers) {
  const out = {};
  if (!headers) return out;
  for (const key of [
    "access-control-allow-origin",
    "access-control-allow-methods",
    "access-control-allow-headers",
    "vary",
  ]) {
    const val = headers.get(key);
    if (val) out[key] = val;
  }
  return out;
}

/**
 * Shared Netlify Edge Function handler that delegates auth/Firestore prepare & save to Node
 * functions (<1s each) while executing the long-running Gemini fetch on Edge with NDJSON streaming.
 */
export async function handleBatchViaEdge(req, functionPath, fallbackErrorMessage) {
  const fnUrl = new URL(functionPath, req.url).toString();
  const forwardHeaders = { "Content-Type": "application/json" };
  const authHeader = req.headers.get("authorization");
  const originHeader = req.headers.get("origin");
  if (authHeader) forwardHeaders.authorization = authHeader;
  if (originHeader) forwardHeaders.origin = originHeader;

  if (req.method === "OPTIONS") {
    return fetch(fnUrl, { method: "OPTIONS", headers: forwardHeaders });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const prepRes = await fetch(fnUrl, {
    method: "POST",
    headers: forwardHeaders,
    body: JSON.stringify({ ...body, action: "prepare" }),
  });

  const corsHeaders = extractCorsHeaders(prepRes.headers);
  if (!prepRes.ok) {
    const errText = await prepRes.text();
    return new Response(errText, {
      status: prepRes.status,
      headers: {
        ...corsHeaders,
        "Content-Type": prepRes.headers.get("content-type") || "application/json; charset=utf-8",
      },
    });
  }

  const prep = await prepRes.json();
  if (prep?.cached && prep.data) {
    return new Response(JSON.stringify(prep.data), {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  return createNdjsonStreamResponse({
    corsHeaders,
    fallbackErrorMessage,
    run: async () => {
      const parsed = await callGemini(prep.prompt, prep.schema, {
        systemInstruction: prep.systemInstruction,
        temperature: prep.temperature,
        timeoutMs: 120000,
        maxRetries: 1,
        deadlineMs: 130000,
      });

      const saveRes = await fetch(fnUrl, {
        method: "POST",
        headers: forwardHeaders,
        body: JSON.stringify({ ...body, action: "save", parsed }),
      });

      let saveJson = null;
      try {
        saveJson = await saveRes.json();
      } catch {
        saveJson = null;
      }

      if (!saveRes.ok) {
        return {
          statusCode: saveRes.status,
          error: saveJson?.error || fallbackErrorMessage,
        };
      }

      return {
        statusCode: 200,
        data: saveJson,
      };
    },
  });
}

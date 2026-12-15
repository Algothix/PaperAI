import test from "node:test";
import assert from "node:assert/strict";

import { callGemini } from "../../api/_lib/gemini.js";
import { validateByokWithGoogle } from "../../api/byok-validate.js";
import { runTeacherGenerate } from "../../api/teacher/_handlers/teacher-generate.js";

test("B05 & B19: BYOK keys stay isolated, outbound fetch sets redirect=error + signal, and secrets never log", async () => {
  const secretKey = "AIzaSyTestSecretKeyNeverLog123456";
  const logs = [];
  const origErr = console.error;
  const origWarn = console.warn;
  const origLog = console.log;
  console.error = (...a) => logs.push(a.join(" "));
  console.warn = (...a) => logs.push(a.join(" "));
  console.log = (...a) => logs.push(a.join(" "));

  try {
    let seenInit = null;
    let seenUrl = "";
    const fakeFetch = async (url, init) => {
      seenUrl = String(url);
      seenInit = init;
      return {
        ok: false,
        status: 400,
        headers: { get: () => null },
        text: async () => JSON.stringify({ error: { message: `API_KEY_INVALID for ${secretKey}` } }),
      };
    };

    const byokRes = await validateByokWithGoogle(
      { headers: { "x-user-gemini-key": secretKey } },
      { fetchFn: fakeFetch }
    );
    assert.equal(byokRes.status, 400);
    assert.equal(seenInit.redirect, "error");
    assert.ok(seenInit.signal);
    assert.equal(seenUrl.includes(secretKey), false);
    assert.equal(JSON.stringify(byokRes).includes(secretKey), false);

    // callGemini never logs secretKey on failure
    await assert.rejects(() =>
      callGemini("test prompt", { type: "OBJECT", properties: {} }, {
        keyMode: "byok",
        apiKey: secretKey,
        model: "gemini-2.5-flash",
        fetchFn: fakeFetch,
      })
    );

    // teacher-generate redacts key if echoed in Gemini error message
    const genDb = {
      collection: () => ({
        doc: () => ({
          get: async () => ({ exists: false }),
          set: async () => {},
        }),
      }),
      runTransaction: async (fn) => fn({ get: async () => ({ exists: false }), set: () => {} }),
    };
    const tgRes = await runTeacherGenerate({
      db: genDb,
      uid: "t_log_1",
      headers: { "x-user-gemini-key": secretKey },
      body: {
        exam: "jee",
        classLevel: "12",
        count: 2,
        topicsBySubject: { Physics: ["Optics"] },
      },
      generateFn: async () => { throw new Error(`Upstream failed with ${secretKey}`); },
    });
    assert.equal(tgRes.status, 502);
    assert.equal(tgRes.body.error.includes(secretKey), false);
    assert.ok(tgRes.body.error.includes("[REDACTED]"));

    const joinedLogs = logs.join("\n");
    assert.equal(joinedLogs.includes(secretKey), false);
  } finally {
    console.error = origErr;
    console.warn = origWarn;
    console.log = origLog;
  }
});

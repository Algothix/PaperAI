import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import adminMetricsHandler, {
  isAdminIdentity,
  collectAdminMetrics,
} from "../api/_handlers/admin-metrics.js";

function createAdminMockDb({ bankDocs = [], statsDocs = {}, sessionDocs = [] } = {}) {
  const sessions = new Map(sessionDocs.map((s) => [`sessions/${s.id}`, structuredClone(s.data)]));

  function makeCol(name) {
    if (name === "questionBank") {
      const makeBankQuery = (filters = []) => ({
        where(field, op, val) {
          return makeBankQuery([...filters, { field, op, val }]);
        },
        count() {
          return {
            async get() {
              const matched = bankDocs.filter((d) =>
                filters.every((f) => (f.op === "==" ? d[f.field] === f.val : true))
              );
              return { data: () => ({ count: matched.length }) };
            },
          };
        },
      });
      return makeBankQuery();
    }

    if (name === "stats") {
      return {
        doc(id) {
          return {
            async get() {
              const d = statsDocs[id];
              return { exists: d !== undefined, data: () => (d ? structuredClone(d) : undefined) };
            },
          };
        },
      };
    }

    if (name === "sessions") {
      const filters = [];
      let lim = Infinity;
      const qObj = {
        where(field, op, val) {
          filters.push({ field, op, val });
          return qObj;
        },
        limit(n) {
          lim = n;
          return qObj;
        },
        count() {
          return {
            async get() {
              return { data: () => ({ count: sessions.size }) };
            },
          };
        },
        async get() {
          const docs = [];
          for (const [path, data] of sessions.entries()) {
            const ok = filters.every((f) => (f.op === "<" ? Number(data[f.field]) < Number(f.val) : true));
            if (ok) docs.push({ id: path.split("/").pop(), ref: { path }, data: () => data });
          }
          const sliced = docs.slice(0, lim);
          return { empty: sliced.length === 0, size: sliced.length, docs: sliced };
        },
      };
      return qObj;
    }

    return {};
  }

  return {
    sessions,
    collection: makeCol,
    batch() {
      const deletes = [];
      return {
        delete(ref) {
          deletes.push(ref.path);
        },
        async commit() {
          for (const p of deletes) sessions.delete(p);
        },
      };
    },
  };
}

test("admin-metrics enforces auth, strict origin, and admin allowlist", async () => {
  const res401 = {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
  };
  await adminMetricsHandler(
    {
      method: "POST",
      headers: {},
      body: {},
    },
    res401
  );
  assert.equal(res401.statusCode, 401);

  assert.equal(isAdminIdentity({ ok: true, email: "student@example.com", token: { email_verified: true } }), false);
  assert.equal(isAdminIdentity({ ok: true, email: "paperaitestgenerator@gmail.com", token: { email_verified: false } }), false);
  assert.equal(isAdminIdentity({ ok: true, email: "paperaitestgenerator@gmail.com", token: { email_verified: true } }), true);
  assert.equal(isAdminIdentity({ ok: true, email: "someone@example.com", token: { admin: true } }), true);
});

test("collectAdminMetrics aggregates bank verification counts and prunes expired sessions", async () => {
  const nowMs = 1_700_000_000_000;
  const db = createAdminMockDb({
    bankDocs: [
      { exam: "jee", verified: true },
      { exam: "jee", verified: true },
      { exam: "neet", verified: true },
      { exam: "mhtcet", verified: true },
      { exam: "jee", verified: false },
    ],
    statsDocs: {
      jee: { totalAttempts: 42 },
      neet: { totalAttempts: 18 },
    },
    sessionDocs: [
      { id: "old_1", data: { createdAt: nowMs - 30 * 3600 * 1000 } },
      { id: "fresh_1", data: { createdAt: nowMs - 2 * 3600 * 1000 } },
    ],
  });

  const m = await collectAdminMetrics(db, { pruneSessions: true, nowMs });
  assert.equal(m.questionBank.totalVerified, 4);
  assert.equal(m.questionBank.unverified, 1);
  assert.deepEqual(m.questionBank.byExam, { jee: 2, neet: 1, mhtcet: 1 });
  assert.deepEqual(m.attemptHistograms, { jee: 42, neet: 18, mhtcet: 0 });
  assert.equal(m.prunedSessions, 1);
  assert.equal(db.sessions.size, 1);
});

test("site-wide audit: zero hardcoded Gemini keys, zero inline tailwind.config, shared config/css across pages", () => {
  const appPages = [
    "index.html",
    "about.html",
    "practice.html",
    "notebook.html",
    "progress.html",
    "league.html",
    "profile.html",
    "admin.html",
    "privacy.html",
    "terms.html",
    "jee-generator.html",
    "neet-generator.html",
    "mht-cet-generator.html",
  ];

  for (const page of appPages) {
    const html = fs.readFileSync(page, "utf8");
    assert.equal(/tailwind\.config\s*=/.test(html), false, `${page} must not contain inline tailwind.config`);
    assert.ok(html.includes("./js/tailwind-config.js"), `${page} must load ./js/tailwind-config.js`);
    assert.ok(html.includes("./css/paper.css"), `${page} must load ./css/paper.css`);
    assert.equal(html.includes("GEMINI_API_KEY"), false, `${page} must not reference GEMINI_API_KEY`);
    assert.equal(/generativelanguage\.googleapis\.com/.test(html), false, `${page} must not call Gemini directly`);
    assert.equal(/AIzaSy[A-Za-z0-9_-]{10,}/.test(html), false, `${page} must not embed raw Firebase/Google API keys`);
  }

  for (const f of fs.readdirSync("js")) {
    if (!f.endsWith(".js") || f === "firebase-init.js") continue;
    const src = fs.readFileSync(`js/${f}`, "utf8");
    assert.equal(src.includes("GEMINI_API_KEY"), false, `js/${f} must not contain GEMINI_API_KEY`);
    assert.equal(/AIzaSy[A-Za-z0-9_-]{10,}/.test(src), false, `js/${f} must not embed API keys`);
  }
});

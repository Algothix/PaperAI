import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { runIsolationCheck } from "../../scripts/check-isolation.mjs";
import { TEACHER_COLLECTIONS, TEACHER_STATUSES } from "../../api/teacher/_lib/teacher-config.js";
import { validateTeacherApplicationPayload } from "../../api/teacher/_lib/teacher-validators.js";
import { sha256Hex, timingSafeHashEqual, authenticateTeacher, ensureAutoVerifiedTeacher } from "../../api/teacher/_lib/teacher-auth.js";
import { runTeacherApply } from "../../api/teacher/_handlers/teacher-apply.js";
import teacherRouterHandler, { resolveTeacherRouteSlug } from "../../api/teacher/[route].js";

function createTeacherMockDb(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, structuredClone(v));
  }
  let txChain = Promise.resolve();

  function deepMerge(target, src) {
    const out = structuredClone(target || {});
    for (const [k, v] of Object.entries(structuredClone(src || {}))) {
      if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
        out[k] = deepMerge(out[k], v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  function makeDocRef(docPath) {
    return {
      id: docPath.split("/").pop(),
      path: docPath,
      async get() {
        const d = store.get(docPath);
        return {
          id: docPath.split("/").pop(),
          exists: d !== undefined,
          data: () => (d !== undefined ? structuredClone(d) : undefined),
        };
      },
      async set(data, opts = {}) {
        if (opts.merge && store.has(docPath)) {
          store.set(docPath, deepMerge(store.get(docPath), data));
        } else {
          store.set(docPath, structuredClone(data));
        }
      },
      async delete() {
        store.delete(docPath);
      },
    };
  }

  function makeColRef(prefix) {
    let lim = Infinity;
    const colObj = {
      doc(id) {
        if (typeof id !== "string" || !id || id.includes("/")) {
          throw new Error(`Invalid doc id: ${String(id)}`);
        }
        return makeDocRef(`${prefix}/${id}`);
      },
      limit(n) {
        lim = n;
        return colObj;
      },
      async get() {
        const depth = prefix.split("/").length + 1;
        const docs = [];
        for (const [k, v] of store.entries()) {
          if (k.startsWith(`${prefix}/`) && k.split("/").length === depth) {
            docs.push({ id: k.split("/").pop(), exists: true, data: () => structuredClone(v) });
          }
        }
        const sliced = Number.isFinite(lim) ? docs.slice(0, lim) : docs;
        return { docs: sliced, empty: sliced.length === 0, size: sliced.length };
      },
    };
    return colObj;
  }

  return {
    store,
    collection: (name) => makeColRef(name),
    async runTransaction(fn) {
      const run = txChain.then(async () => {
        const writes = [];
        const tx = {
          get: (ref) => ref.get(),
          set: (ref, data, opts) => writes.push(() => ref.set(data, opts)),
        };
        const out = await fn(tx);
        for (const w of writes) await w();
        return out;
      });
      txChain = run.catch(() => {});
      return run;
    },
  };
}

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(txt) {
      this.body = txt;
      return this;
    },
    end(txt) {
      this.body = txt || "";
      return this;
    },
  };
}

test("Isolation guard reports 0 existing files modified and <= 12 Vercel Hobby functions", () => {
  const res = runIsolationCheck();
  assert.equal(res.ok, true, `Isolation violations: ${res.violations.join("; ")}`);
  assert.ok(res.fnCount <= 12, `Expected <= 12 Vercel functions, got ${res.fnCount}`);
});

test("Existing unchanged firestore.rules denies direct client access to all new teacher collections", () => {
  const rules = fs.readFileSync(path.resolve("firestore.rules"), "utf8");
  const rootCatchAll = rules.match(/match\s+\/\{document=\*\*\}\s*\{([^}]*)\}/);
  if (rootCatchAll) {
    assert.match(rootCatchAll[1], /allow\s+read,\s*write:\s*if\s+false\s*;/, "Root catch-all must deny all access");
  }
  assert.equal(/match\s+\/\{col=\*\*\}/.test(rules), false);

  for (const colName of Object.values(TEACHER_COLLECTIONS)) {
    const matchRe = new RegExp(`match\\s+\\/${colName}\\/\\{[^}]+\\}\\s*\\{([^}]*)\\}`);
    const m = rules.match(matchRe);
    if (m) {
      assert.match(m[1], /allow\s+read,\s*write:\s*if\s+false\s*;/, `Explicit rule for ${colName} must deny all client access`);
    }
  }
});

test("Teacher router resolves slugs cleanly and returns 404 for unknown or removed routes", async () => {
  assert.equal(resolveTeacherRouteSlug({ query: { route: "teacher-apply" } }), "teacher-apply");
  assert.equal(resolveTeacherRouteSlug({ url: "/api/teacher/teacher-tests-list" }), "teacher-tests-list");

  const r404 = createMockRes();
  await teacherRouterHandler({ method: "GET", url: "/api/teacher/teacher-admin", headers: {} }, r404);
  assert.equal(r404.statusCode, 404);
  assert.equal(r404.headers["Cache-Control"], "no-store");
});

test("Teacher application validation rejects HTML/URLs/unknown fields and passes clean data", () => {
  const badHtml = validateTeacherApplicationPayload({
    name: "<script>alert(1)</script>",
    institute: "Test Academy",
    exams: ["jee"],
    subjects: ["Physics"],
    note: "I teach Class 12 JEE Physics batches.",
  });
  assert.equal(badHtml.ok, false);

  const badUrl = validateTeacherApplicationPayload({
    name: "Prof. Rao",
    institute: "Apex Academy",
    exams: ["neet"],
    subjects: ["Biology"],
    note: "Check my site https://spam.example.com for details",
  });
  assert.equal(badUrl.ok, false);

  const badField = validateTeacherApplicationPayload({
    name: "Prof. Rao",
    institute: "Apex Academy",
    exams: ["neet"],
    subjects: ["Biology"],
    note: "Teaching NEET Biology since 2019 in Nagpur.",
    status: "approved",
  });
  assert.equal(badField.ok, false);

  const good = validateTeacherApplicationPayload({
    name: "Prof. Ananya Deshmukh",
    institute: "Sahyadri Junior College",
    exams: ["jee", "mhtcet"],
    subjects: ["Physics", "Maths"],
    note: "Teaching HSC and MHT-CET Physics & Maths for Class 11-12.",
  });
  assert.equal(good.ok, true);
  assert.deepEqual(good.data.exams, ["jee", "mhtcet"]);
});

test("Auto-verification workflow verifies every signed-in user immediately without admin approval", async () => {
  const db = createTeacherMockDb();
  const t0 = Date.parse("2026-12-11T08:00:00Z");

  // 1. Any signed-in user calling ensureAutoVerifiedTeacher gets immediate status="approved"
  const autoDoc = await ensureAutoVerifiedTeacher(
    db,
    { uid: "u_auto", email: "newteacher@school.in", token: { name: "Prof. Auto" } },
    t0
  );
  assert.equal(autoDoc.status, TEACHER_STATUSES.APPROVED);
  assert.equal(autoDoc.autoVerified, true);
  assert.equal(autoDoc.name, "Prof. Auto");

  // 2. GET /api/teacher/teacher-apply auto-verifies & returns approved status right away
  const initGet = await runTeacherApply({
    db,
    uid: "u_t1",
    email: "prof@school.in",
    token: { name: "Prof. Kulkarni" },
    method: "GET",
    nowMs: t0,
  });
  assert.equal(initGet.status, 200);
  assert.equal(initGet.body.application.status, TEACHER_STATUSES.APPROVED);

  // 3. Updating educator profile saves immediately with status="approved" (zero admin approval)
  const subRes = await runTeacherApply({
    db,
    uid: "u_t1",
    email: "prof@school.in",
    method: "POST",
    nowMs: t0 + 1000,
    body: {
      name: "Prof. Kulkarni",
      institute: "Pune Science College",
      exams: ["mhtcet"],
      subjects: ["Physics"],
      note: "Conducting weekly MHT-CET physics mock tests for 120 students.",
    },
  });
  assert.equal(subRes.status, 200);
  assert.equal(subRes.body.application.status, TEACHER_STATUSES.APPROVED);

  // 4. Verified teacher can update their educator profile again cleanly
  const updateRes = await runTeacherApply({
    db,
    uid: "u_t1",
    email: "prof@school.in",
    method: "POST",
    nowMs: t0 + 6000,
    body: {
      name: "Prof. Kulkarni",
      institute: "Pune Science College & Lab",
      exams: ["jee", "mhtcet"],
      subjects: ["Physics", "Maths"],
      note: "Updated bio cleanly without admin review.",
    },
  });
  assert.equal(updateRes.status, 200);
  assert.equal(updateRes.body.application.institute, "Pune Science College & Lab");
});

test("Constant-time hash comparison & Phase 1 teacher HTML/JS syntax & CSP compliance", () => {
  const h = sha256Hex("secret-token-123");
  assert.equal(timingSafeHashEqual(h, sha256Hex("secret-token-123")), true);
  assert.equal(timingSafeHashEqual(h, sha256Hex("secret-token-124")), false);
  assert.equal(timingSafeHashEqual(h, "short"), false);
  assert.equal(typeof authenticateTeacher, "function");

  for (const rel of ["teacher/apply.html"]) {
    const html = fs.readFileSync(path.resolve(rel), "utf8");
    assert.ok(html.includes('http-equiv="Content-Security-Policy"'), `${rel} missing CSP meta`);
    const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>/gi)];
    assert.equal(inlineScripts.length, 0, `${rel} must contain zero inline scripts`);
    const iconLink = html.match(/icon_names=([^&"]+)/);
    assert.ok(iconLink, `${rel} missing Material Symbols icon_names`);
    const icons = decodeURIComponent(iconLink[1]).split(",");
    assert.deepEqual(icons, [...icons].sort(), `${rel} icon_names must be alphabetically sorted`);
  }

  for (const jsFile of [
    "scripts/check-isolation.mjs",
    "teacher/js/teacher-config.js",
    "teacher/js/teacher-api.js",
    "teacher/js/teacher-shell.js",
    "teacher/js/teacher-apply.js",
    "api/teacher/[route].js",
    "api/teacher/_lib/teacher-config.js",
    "api/teacher/_lib/teacher-validators.js",
    "api/teacher/_lib/teacher-auth.js",
    "api/teacher/_lib/teacher-rate-limit.js",
    "api/teacher/_handlers/teacher-apply.js",
  ]) {
    execFileSync("node", ["--check", path.resolve(jsFile)]);
  }
});

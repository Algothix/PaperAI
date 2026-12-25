import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { getOrGenerateChapterSummaryWithDeps } from "../api/chapter-summary.js";
import { runTopQuestionsQuery } from "../api/_handlers/top-questions.js";
import { runTopQuestionSubmit } from "../api/_handlers/top-question-submit.js";

function createPhase4MockDb(initial = {}) {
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
      collection(subName) {
        return makeColRef(`${docPath}/${subName}`);
      },
    };
  }

  function makeColRef(prefix) {
    const filters = [];
    let ord = null;
    let ordDir = "asc";
    let lim = Infinity;
    const colObj = {
      doc: (id) => makeDocRef(`${prefix}/${id}`),
      where(field, op, val) {
        filters.push({ field, op, val });
        return colObj;
      },
      orderBy(field, dir = "asc") {
        ord = field;
        ordDir = dir;
        return colObj;
      },
      limit(n) {
        lim = n;
        return colObj;
      },
      async get() {
        const depth = prefix.split("/").length + 1;
        let docs = [];
        for (const [k, v] of store.entries()) {
          if (!k.startsWith(`${prefix}/`) || k.split("/").length !== depth) continue;
          let ok = true;
          for (const f of filters) {
            if (f.op === "==" && v?.[f.field] !== f.val) ok = false;
          }
          if (ok) docs.push({ id: k.split("/").pop(), exists: true, data: () => structuredClone(v) });
        }
        if (ord) {
          docs.sort((a, b) => {
            const va = Number(a.data()[ord]) || 0;
            const vb = Number(b.data()[ord]) || 0;
            return ordDir === "desc" ? vb - va : va - vb;
          });
        }
        if (Number.isFinite(lim)) docs = docs.slice(0, lim);
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
    return colObj;
  }

  return {
    store,
    collection: (name) => makeColRef(name),
    async getAll(...refs) {
      return Promise.all(refs.map((r) => r.get()));
    },
    batch() {
      const ops = [];
      return {
        set: (ref, data, opts) => ops.push(() => ref.set(data, opts)),
        commit: async () => {
          for (const fn of ops) await fn();
        },
      };
    },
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

test("chapter-summary sheet mode generates & caches structured sheet without charging quota on repeat", async () => {
  const nowMs = Date.parse("2026-12-07T10:00:00Z");
  const db = createPhase4MockDb();
  let aiCalls = 0;

  const first = await getOrGenerateChapterSummaryWithDeps({
    db,
    uid: "u1",
    exam: "jee",
    subject: "Physics",
    chapter: "Kinematics",
    sheet: true,
    nowMs,
    callGeminiFn: async () => {
      aiCalls += 1;
      return {
        bullets: ["Motion along 1D uses constant acceleration.", "Slope of v-t is acceleration."],
        coreConcepts: ["Uniformly accelerated motion", "Relative velocity in 2D"],
        keyFormulas: ["$v = u + at$", "$s = ut + \\frac{1}{2}at^2$"],
        commonPitfalls: ["Forgetting sign convention on $g$"],
      };
    },
  });

  assert.equal(first.status, 200);
  assert.equal(first.body.cached, false);
  assert.equal(aiCalls, 1);
  assert.equal(first.body.sheet.keyFormulas.length, 2);

  // Second call returns cached sheet cleanly without calling Gemini
  const second = await getOrGenerateChapterSummaryWithDeps({
    db,
    uid: "u2",
    exam: "jee",
    subject: "Physics",
    chapter: "Kinematics",
    sheet: true,
    nowMs: nowMs + 1000,
    callGeminiFn: async () => {
      aiCalls += 1;
      return {};
    },
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.cached, true);
  assert.equal(aiCalls, 1);
});

test("Most Missed Questions query filters cleanly without answer leaks, and submit enforces server grading + 100 daily XP cap", async () => {
  const nowMs = Date.parse("2026-12-07T14:00:00Z");
  const idHigh = "1".repeat(40);
  const idMed = "2".repeat(40);
  const idIneligible = "3".repeat(40);

  const db = createPhase4MockDb({
    [`questionBank/${idHigh}`]: {
      exam: "jee",
      subject: "Physics",
      topic: "Rotational Motion",
      difficulty: "Hard",
      type: "MCQ_SINGLE",
      question: "Find moment of inertia of solid sphere?",
      options: ["2/5 MR^2", "1/2 MR^2", "2/3 MR^2", "MR^2"],
      correctAnswer: "A",
      explanation: "Solid sphere I = 2/5 MR^2.",
      verified: true,
      eligible: true,
      missScore: 0.84,
      stats: { served: 40, attempted: 35, correct: 7, skipped: 5, avgTimeSec: 65 },
    },
    [`questionBank/${idMed}`]: {
      exam: "jee",
      subject: "Chemistry",
      topic: "Electrochemistry",
      difficulty: "Moderate",
      type: "MCQ_SINGLE",
      question: "Standard electrode potential of SHE?",
      options: ["0 V", "1 V", "-1 V", "2 V"],
      correctAnswer: "A",
      explanation: "SHE is defined at 0.00 V.",
      verified: true,
      eligible: true,
      missScore: 0.62,
      stats: { served: 30, attempted: 25, correct: 12, skipped: 5, avgTimeSec: 40 },
    },
    [`questionBank/${idIneligible}`]: {
      exam: "jee",
      subject: "Maths",
      topic: "Sets",
      eligible: false,
      missScore: 0.99,
      stats: { attempted: 5, correct: 1 },
    },
  });

  // Query ranking & zero leak check
  const qRes = await runTopQuestionsQuery({ db, uid: "u_top", params: { exam: "jee" }, nowMs });
  assert.equal(qRes.status, 200);
  assert.equal(qRes.body.questions.length, 2);
  assert.equal(qRes.body.questions[0].bankId, idHigh);
  assert.equal("correctAnswer" in qRes.body.questions[0], false);
  assert.equal("explanation" in qRes.body.questions[0], false);

  // Submit correct -> +10 XP
  const sub1 = await runTopQuestionSubmit({
    db,
    uid: "u_top",
    nowMs,
    body: { bankId: idHigh, exam: "jee", given: "A", timeSec: 45 },
  });
  assert.equal(sub1.status, 200);
  assert.equal(sub1.body.result, "correct");
  assert.equal(sub1.body.xpAwarded, 10);
  assert.equal(sub1.body.topqXpToday, 10);

  // Repeat submit of same question -> 0 XP (no farming)
  const subRepeat = await runTopQuestionSubmit({
    db,
    uid: "u_top",
    nowMs: nowMs + 1000,
    body: { bankId: idHigh, exam: "jee", given: "A", timeSec: 12 },
  });
  assert.equal(subRepeat.status, 200);
  assert.equal(subRepeat.body.xpAwarded, 0);

  // Wrong answer -> logs mistake into users/u_top/mistakes/{bankId}
  const subWrong = await runTopQuestionSubmit({
    db,
    uid: "u_top",
    nowMs: nowMs + 2000,
    body: { bankId: idMed, exam: "jee", given: "B", timeSec: 20 },
  });
  assert.equal(subWrong.status, 200);
  assert.equal(subWrong.body.result, "wrong");
  assert.equal(subWrong.body.xpAwarded, 0);
  const savedMistake = db.store.get(`users/u_top/mistakes/${idMed}`);
  assert.ok(savedMistake);
  assert.equal(savedMistake.lastGiven, "B");
  assert.equal(savedMistake.box, 0);
  assert.equal(savedMistake.tagSource, "auto");
  assert.equal(savedMistake.wrongCount, 1);
  assert.equal(savedMistake.resolved, false);

  // Daily XP cap 100: simulate already at 100 XP today -> next new solve grants 0 XP
  const gamKey = "users/u_top/profile/gamification";
  const curGam = db.store.get(gamKey);
  db.store.set(gamKey, { ...curGam, topqXpToday: 100 });
  const subCapped = await runTopQuestionSubmit({
    db,
    uid: "u_top",
    nowMs: nowMs + 3000,
    body: { bankId: idMed, exam: "jee", given: "A", timeSec: 18 },
  });
  assert.equal(subCapped.status, 200);
  assert.equal(subCapped.body.result, "correct");
  assert.equal(subCapped.body.xpAwarded, 0);
});

test("notebook.html Sheets tab & top-questions.html syntax, icons, and Stitch tokens are valid", () => {
  for (const file of ["notebook.html", "top-questions.html"]) {
    const html = fs.readFileSync(path.resolve(file), "utf8");
    const mod = html.match(/<script type="module">([\s\S]*?)<\/script>/);
    assert.ok(mod, `${file} missing module script`);
    execFileSync("node", ["--check", "--input-type=module"], { input: mod[1] });
    assert.ok(html.includes('name="viewport"'), `${file} missing viewport`);
    assert.ok(html.includes("css/paper.css"), `${file} missing paper.css`);
    assert.ok(html.includes("js/tailwind-config.js"), `${file} missing tailwind-config.js`);
    assert.ok(html.includes("initTheme"), `${file} missing initTheme`);
    assert.equal(html.includes("data-design-text-token"), false, `${file} has Stitch token attr`);
  }

  const nb = fs.readFileSync(path.resolve("notebook.html"), "utf8");
  assert.ok(nb.includes("tabSheetsBtn"));
  assert.ok(nb.includes("sheetsPanel"));
  assert.ok(nb.includes("top-questions.html"));
});

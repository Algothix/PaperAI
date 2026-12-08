import test from "node:test";
import assert from "node:assert/strict";

import {
  DAY_MS,
  SRS_INTERVALS_DAYS,
  computeNextSrsState,
  inferAutoMistakeTag,
  isMistakeDue,
  formatNextDueLabel,
  summarizeMistakeQueue,
  resolveMistakeDocId,
} from "../js/srs.js";
import { hashQuestion } from "../api/_lib/bank.js";
import classifyHandler, {
  classifyItemsWithDeps,
  buildClassifyPrompt,
} from "../api/classify-mistakes.js";
import submitRevisionHandler, {
  processRevisionWithDeps,
} from "../api/_handlers/submit-revision.js";
import {
  getIstDateKey,
  getPreviousIstDateKey,
  awardRevisionRewards,
} from "../api/_lib/rewards.js";

function createMockFirestore(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, structuredClone(v));
  }

  function docRef(path) {
    return {
      id: path.split("/").pop(),
      path,
      async get() {
        const d = store.get(path);
        return {
          id: path.split("/").pop(),
          exists: d !== undefined,
          data: () => (d !== undefined ? structuredClone(d) : undefined),
        };
      },
      collection(sub) {
        return colRef(`${path}/${sub}`);
      },
    };
  }

  function colRef(prefix) {
    return {
      doc(id) {
        return docRef(`${prefix}/${id}`);
      },
    };
  }

  return {
    store,
    collection(name) {
      return colRef(name);
    },
    async getAll(...refs) {
      return Promise.all(refs.map((r) => r.get()));
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts = {}) {
          ops.push({ ref, data, opts });
        },
        async commit() {
          for (const { ref, data, opts } of ops) {
            const prev = opts.merge && store.has(ref.path) ? structuredClone(store.get(ref.path)) : {};
            store.set(ref.path, { ...prev, ...structuredClone(data) });
          }
        },
      };
    },
    async runTransaction(fn) {
      const staged = [];
      const tx = {
        async get(ref) {
          return ref.get();
        },
        set(ref, data, opts = {}) {
          staged.push({ ref, data, opts });
        },
      };
      const out = await fn(tx);
      for (const { ref, data, opts } of staged) {
        const prev = opts.merge && store.has(ref.path) ? structuredClone(store.get(ref.path)) : {};
        store.set(ref.path, { ...prev, ...structuredClone(data) });
      }
      return out;
    },
  };
}

test("SRS Box 0-5 progression, intervals, mastery, and reset to Box 1", () => {
  const t0 = 1_700_000_000_000;
  assert.deepEqual(SRS_INTERVALS_DAYS, [0, 1, 3, 7, 14, 30]);

  let card = { box: 0, reviewStreak: 0, resolved: false };
  const expectedDays = [1, 3, 7, 14, 30];

  for (let step = 0; step < expectedDays.length; step++) {
    const next = computeNextSrsState(card, { knewIt: true, nowMs: t0 });
    assert.equal(next.box, step + 1);
    assert.equal(next.intervalDays, expectedDays[step]);
    assert.equal(next.nextReviewAt, t0 + expectedDays[step] * DAY_MS);
    assert.equal(next.reviewStreak, step + 1);
    assert.equal(next.resolved, step + 1 === 5);
    card = next;
  }

  // Missing a card drops it back to Box 1 (due tomorrow) and resets streak
  const missed = computeNextSrsState({ box: 3, reviewStreak: 3 }, { knewIt: false, nowMs: t0 });
  assert.equal(missed.box, 1);
  assert.equal(missed.intervalDays, 1);
  assert.equal(missed.nextReviewAt, t0 + DAY_MS);
  assert.equal(missed.reviewStreak, 0);
  assert.equal(missed.resolved, false);
});

test("inferAutoMistakeTag, isMistakeDue, summarizeMistakeQueue & resolveMistakeDocId", async () => {
  assert.equal(inferAutoMistakeTag({ timeSec: 12, benchmarkSecPerQ: 60 }), "silly");
  assert.equal(inferAutoMistakeTag({ timeSec: 80, benchmarkSecPerQ: 60, answerChanges: 1 }), "silly");
  assert.equal(inferAutoMistakeTag({ timeSec: 90, benchmarkSecPerQ: 60, type: "NUMERICAL" }), "calculation");
  assert.equal(inferAutoMistakeTag({ timeSec: 55, benchmarkSecPerQ: 60, type: "MCQ_SINGLE" }), "concept");

  const now = 1_700_000_000_000;
  const cards = [
    { id: "a", box: 0, nextReviewAt: now - 1000, resolved: false },
    { id: "b", box: 1, nextReviewAt: now + DAY_MS, resolved: false },
    { id: "c", box: 5, nextReviewAt: now - 5000, resolved: true },
  ];
  assert.equal(isMistakeDue(cards[0], now), true);
  assert.equal(isMistakeDue(cards[1], now), false);
  assert.equal(isMistakeDue(cards[2], now), false);

  assert.equal(formatNextDueLabel(now - 10, now, false), "Due now");
  assert.equal(formatNextDueLabel(now + DAY_MS, now, false), "Tomorrow");
  assert.equal(formatNextDueLabel(now + 3 * DAY_MS, now, false), "In 3 days");
  assert.equal(formatNextDueLabel(now, now, true), "Mastered");

  assert.deepEqual(summarizeMistakeQueue(cards, now), {
    total: 3,
    unresolved: 2,
    dueNow: 1,
    resolved: 1,
    tomorrowCount: 1,
  });

  // Explicit bankId is preserved; missing bankId produces SHA-1 matching backend hashQuestion
  assert.equal(await resolveMistakeDocId({ bankId: "abc1234567", question: "Foo?" }, "jee"), "abc1234567");
  const text = "What is the SI unit of force?";
  assert.equal(await resolveMistakeDocId({ question: text }, "neet"), hashQuestion(text));
});

test("classify-mistakes enforces auth/CORS and updates AI tags in batch", async () => {
  const makeRes = () => ({
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
  });
  const prevAllowed = process.env.ALLOWED_ORIGIN;
  process.env.ALLOWED_ORIGIN = "https://paperai.example";
  try {
    const res401 = makeRes();
    await classifyHandler(
      {
        method: "POST",
        headers: { origin: "https://paperai.example" },
        body: { items: [{ id: "abcd1234", question: "Q1" }] },
      },
      res401
    );
    assert.equal(res401.statusCode, 401);

    const res403 = makeRes();
    await classifyHandler(
      {
        method: "POST",
        headers: { origin: "https://evil.example" },
        body: { items: [{ id: "abcd1234", question: "Q1" }] },
      },
      res403
    );
    assert.equal(res403.statusCode, 403);
  } finally {
    if (prevAllowed === undefined) delete process.env.ALLOWED_ORIGIN;
    else process.env.ALLOWED_ORIGIN = prevAllowed;
  }

  const cardPath = "users/u1/mistakes/card_abcd1";
  const db = createMockFirestore({
    [cardPath]: { subject: "Physics", topic: "Laws of Motion", tag: "concept", tagSource: "auto" },
  });

  const promptText = buildClassifyPrompt([
    {
      id: "card_abcd1",
      subject: "Physics",
      topic: "Laws of Motion",
      timeSec: 9,
      given: "A",
      correctAnswer: "B",
      question: "A block rests on an incline...",
    },
  ]);
  assert.ok(promptText.includes("card_abcd1"));

  const out = await classifyItemsWithDeps({
    db,
    uid: "u1",
    nowMs: 1_700_000_000_000,
    items: [{ id: "card_abcd1", subject: "Physics", topic: "Laws of Motion", timeSec: 9 }],
    geminiFn: async () => ({
      classifications: [
        { id: "card_abcd1", tag: "silly", rationale: "Answered in 9s and misread sign." },
        { id: "not_in_batch", tag: "concept", rationale: "Ignored unknown ID." },
      ],
    }),
  });

  assert.equal(out.status, 200);
  assert.equal(out.body.classifiedCount, 1);
  const updated = db.store.get(cardPath);
  assert.equal(updated.tag, "silly");
  assert.equal(updated.tagSource, "ai");
  assert.equal(updated.aiRationale, "Answered in 9s and misread sign.");
});

test("submit-revision & rewards enforce auth, update SRS boxes, XP and streak", async () => {
  const res401 = {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
  };
  await submitRevisionHandler(
    {
      method: "POST",
      headers: {},
      body: { reviews: [{ id: "card_1234", knewIt: true }] },
    },
    res401
  );
  assert.equal(res401.statusCode, 401);

  const nowMs = Date.parse("2026-12-05T10:00:00+05:30"); // Saturday IST
  const todayKey = getIstDateKey(nowMs);

  const db = createMockFirestore({
    "users/u1/mistakes/card_one": { box: 0, reviewStreak: 0, resolved: false },
    "users/u1/mistakes/card_two": { box: 3, reviewStreak: 2, resolved: false },
    "users/u1/profile/gamification": {
      xpTotal: 100,
      xpWeek: 40,
      weekId: undefined,
      streak: { type: "weekend", current: 3, best: 3, lastCompletedWeekendId: "2026-11-28", freezes: 0, freezeProgress: 3 },
      dailyGoal: { target: 10, done: 2, date: todayKey },
      badges: [],
    },
  });

  const out = await processRevisionWithDeps({
    db,
    uid: "u1",
    nowMs,
    reviews: [
      { id: "card_one", knewIt: true },
      { id: "card_two", knewIt: false },
    ],
  });

  assert.equal(out.status, 200);
  assert.equal(out.body.reviewedCount, 2);
  assert.equal(out.body.knewCount, 1);
  assert.equal(out.body.promotedCount, 1);
  assert.equal(out.body.movedToBox1Count, 1);
  assert.equal(out.body.tomorrowCount, 2);
  assert.equal(out.body.xpAwarded, 20 + 20); // 20 base + 4*5=20 weekend streak bonus once per weekend
  assert.equal(out.body.streak, 4);
  assert.equal(out.body.streakGrew, true);

  assert.equal(db.store.get("users/u1/mistakes/card_one").box, 1);
  assert.equal(db.store.get("users/u1/mistakes/card_two").box, 1);
  assert.equal(db.store.get("users/u1/mistakes/card_two").reviewStreak, 0);

  const profile = db.store.get("users/u1/profile/gamification");
  assert.equal(profile.xpTotal, 140);
  assert.equal(profile.streak.current, 4);
  assert.equal(profile.dailyGoal.done, 4);

  // Additional same-weekend call unlocks first_revision on >=5 cards without double-growing streak
  const r2 = await awardRevisionRewards(db, "u1", { reviewedCount: 5, knewCount: 5, nowMs: nowMs + 1000 });
  assert.equal(r2.streak, 4);
  assert.equal(r2.streakGrew, false);
  assert.ok(db.store.get("users/u1/profile/gamification").badges.includes("first_revision"));
});

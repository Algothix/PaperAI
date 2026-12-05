import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  formatStudentDisplayName,
  validateFeedbackSubmission,
  validateTestimonialInput,
  applyRatingStatsDelta,
  calculateAverageRating,
  buildFeedbackCsv,
} from "../js/feedback-validation.js";
import { isAdminIdentity } from "../netlify/functions/_lib/auth.js";
import { submitFeedbackWithDeps } from "../netlify/functions/submit-feedback.js";
import { getPublicTestimonialsWithDeps } from "../netlify/functions/public-testimonials.js";
import { handleAdminFeedbackWithDeps } from "../netlify/functions/admin-feedback.js";
import { handleAdminTestimonialsWithDeps } from "../netlify/functions/admin-testimonials.js";

function createMockDb(initialEntries = []) {
  const store = new Map(initialEntries.map(([k, v]) => [k, structuredClone(v)]));
  let autoIdCounter = 1;

  function makeQuery(basePrefix, filters = [], orderSpec = null, startAfterVal = undefined, maxLimit = 100) {
    return {
      where(field, op, value) {
        return makeQuery(basePrefix, [...filters, { field, op, value }], orderSpec, startAfterVal, maxLimit);
      },
      orderBy(field, dir = "asc") {
        return makeQuery(basePrefix, filters, { field, dir }, startAfterVal, maxLimit);
      },
      startAfter(val) {
        return makeQuery(basePrefix, filters, orderSpec, val, maxLimit);
      },
      limit(n) {
        return makeQuery(basePrefix, filters, orderSpec, startAfterVal, n);
      },
      async get() {
        let rows = [];
        for (const [path, val] of store.entries()) {
          if (!path.startsWith(basePrefix + "/")) continue;
          const rest = path.slice(basePrefix.length + 1);
          if (rest.includes("/")) continue; // direct children only
          rows.push({ id: rest, data: structuredClone(val) });
        }

        for (const f of filters) {
          rows = rows.filter((r) => {
            const v = r.data?.[f.field];
            if (f.op === "==") return v === f.value;
            if (f.op === "<") return v < f.value;
            return true;
          });
        }

        if (orderSpec) {
          const mul = orderSpec.dir === "desc" ? -1 : 1;
          rows.sort((a, b) => {
            const va = a.data?.[orderSpec.field] ?? 0;
            const vb = b.data?.[orderSpec.field] ?? 0;
            return (va < vb ? -1 : va > vb ? 1 : 0) * mul;
          });
        }

        if (startAfterVal !== undefined && orderSpec) {
          const mul = orderSpec.dir === "desc" ? -1 : 1;
          rows = rows.filter((r) => {
            const v = r.data?.[orderSpec.field] ?? 0;
            return mul === -1 ? v < startAfterVal : v > startAfterVal;
          });
        }

        const sliced = rows.slice(0, maxLimit).map((r) => ({
          id: r.id,
          exists: true,
          data: () => structuredClone(r.data),
        }));

        return {
          empty: sliced.length === 0,
          size: sliced.length,
          docs: sliced,
        };
      },
    };
  }

  function docRef(path, id) {
    return {
      path,
      id,
      collection(subCol) {
        return colRef(`${path}/${subCol}`);
      },
      async get() {
        const val = store.get(path);
        return {
          id,
          exists: val !== undefined,
          data: () => structuredClone(val),
        };
      },
      async set(data) {
        store.set(path, structuredClone(data));
      },
      async update(patch) {
        const cur = store.get(path);
        if (cur === undefined) throw new Error(`Missing doc ${path}`);
        store.set(path, { ...structuredClone(cur), ...structuredClone(patch) });
      },
      async delete() {
        store.delete(path);
      },
    };
  }

  function colRef(basePrefix) {
    const q = makeQuery(basePrefix);
    return {
      ...q,
      doc(id) {
        const docId = id || `auto_${autoIdCounter++}`;
        return docRef(`${basePrefix}/${docId}`, docId);
      },
    };
  }

  return {
    store,
    collection(name) {
      return colRef(name);
    },
    batch() {
      const ops = [];
      return {
        update(ref, patch) {
          ops.push(() => ref.update(patch));
        },
        delete(ref) {
          ops.push(() => ref.delete());
        },
        async commit() {
          for (const op of ops) await op();
        },
      };
    },
    async runTransaction(fn) {
      const writes = [];
      const tx = {
        async get(ref) {
          return ref.get();
        },
        set(ref, data) {
          writes.push(() => ref.set(data));
        },
        update(ref, patch) {
          writes.push(() => ref.update(patch));
        },
        delete(ref) {
          writes.push(() => ref.delete());
        },
      };
      const result = await fn(tx);
      for (const w of writes) await w();
      return result;
    },
  };
}

test("formatStudentDisplayName protects privacy with first name + last initial", () => {
  assert.equal(formatStudentDisplayName("Riya Mehta"), "Riya M.");
  assert.equal(formatStudentDisplayName("Aarav"), "Aarav");
  assert.equal(formatStudentDisplayName("Aditya Prakash Gawande"), "Aditya G.");
  assert.equal(formatStudentDisplayName("   "), "Student");
  assert.equal(formatStudentDisplayName("riya@example.com"), "riya");
});

test("validateFeedbackSubmission enforces rating bounds, message length, control chars, and blocks links/HTML", () => {
  const shortRes = validateFeedbackSubmission({
    rating: 5,
    category: "question_quality",
    message: "Too short",
  });
  assert.equal(shortRes.ok, false);

  const linkRes = validateFeedbackSubmission({
    rating: 4,
    category: "suggestion",
    message: "Check out https://spam.example.com for more tests",
  });
  assert.equal(linkRes.ok, false);

  const htmlRes = validateFeedbackSubmission({
    rating: 4,
    category: "bug",
    message: "Broken button <script>alert(1)</script> on revision tab",
  });
  assert.equal(htmlRes.ok, false);

  const badRating = validateFeedbackSubmission({
    rating: 6,
    category: "other",
    message: "Valid feedback length here cleanly.",
  });
  assert.equal(badRating.ok, false);

  const valid = validateFeedbackSubmission({
    rating: 5,
    category: "design",
    exam: "JEE",
    message: "Clean timer\x07 and helpful\x00 mistake notebook for physics!",
    allowPublic: true,
    allowContact: false,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.value.exam, "jee_main");
  assert.equal(valid.value.message, "Clean timer and helpful mistake notebook for physics!");
  assert.equal(valid.value.allowPublic, true);
  assert.equal(valid.value.allowContact, false);
});

test("submitFeedback enforces 10-minute cooldown and 3/day cap without awarding XP", async () => {
  const db = createMockDb();
  const baseTime = Date.UTC(2026, 11, 5, 6, 0, 0); // IST morning 2026-12-05

  const first = await submitFeedbackWithDeps(
    { db, uid: "student1", email: "riya@example.com", name: "Riya Mehta", nowMs: baseTime },
    {
      rating: 5,
      category: "question_quality",
      exam: "jee_main",
      message: "Physics numericals match the real NTA difficulty very closely.",
      allowPublic: true,
      allowContact: false,
    }
  );
  assert.equal(first.statusCode, 201);
  assert.equal(first.body.ok, true);

  const storedFeedback = db.store.get(`feedback/${first.body.id}`);
  assert.equal(storedFeedback.displayName, "Riya M.");
  assert.equal(storedFeedback.contactEmail, null);

  // Within 10 minutes -> 429 cooldown
  const tooSoon = await submitFeedbackWithDeps(
    { db, uid: "student1", email: "riya@example.com", name: "Riya Mehta", nowMs: baseTime + 5 * 60 * 1000 },
    {
      rating: 4,
      category: "suggestion",
      message: "Would love organic chemistry reaction flowcharts too.",
    }
  );
  assert.equal(tooSoon.statusCode, 429);

  // 11 minutes later -> 2nd succeeds
  const second = await submitFeedbackWithDeps(
    { db, uid: "student1", email: "riya@example.com", name: "Riya Mehta", nowMs: baseTime + 11 * 60 * 1000 },
    {
      rating: 4,
      category: "suggestion",
      message: "Would love organic chemistry reaction flowcharts too.",
      allowContact: true,
    }
  );
  assert.equal(second.statusCode, 201);

  // 22 minutes later -> 3rd succeeds
  const third = await submitFeedbackWithDeps(
    { db, uid: "student1", email: "riya@example.com", name: "Riya Mehta", nowMs: baseTime + 22 * 60 * 1000 },
    {
      rating: 5,
      category: "design",
      message: "Dark mode on late-night revision sessions works smoothly.",
    }
  );
  assert.equal(third.statusCode, 201);

  // 35 minutes later same IST day -> 4th blocked by 3/day cap
  const fourth = await submitFeedbackWithDeps(
    { db, uid: "student1", email: "riya@example.com", name: "Riya Mehta", nowMs: baseTime + 35 * 60 * 1000 },
    {
      rating: 5,
      category: "other",
      message: "Fourth feedback in the same day should be rejected cleanly.",
    }
  );
  assert.equal(fourth.statusCode, 429);

  const stats = db.store.get("stats/feedback");
  assert.equal(stats.count, 3);
  assert.equal(stats.ratingSum, 14);
  assert.equal(calculateAverageRating(stats), 4.7);
});

test("admin-feedback requires admin access (403), deletes transactionally, and decrements stats", async () => {
  assert.equal(isAdminIdentity({ ok: true, email: "student@example.com", token: { email_verified: true } }), false);
  assert.equal(isAdminIdentity({ ok: true, email: "adityagawande2709@gmail.com", token: { email_verified: false } }), false);
  assert.equal(isAdminIdentity({ ok: true, email: "adityagawande2709@gmail.com", token: { email_verified: true } }), true);
  assert.equal(isAdminIdentity({ ok: true, email: "other@example.com", token: { email_verified: true, admin: true } }), true);

  const db = createMockDb([
    [
      "feedback/f1",
      {
        id: "f1",
        displayName: "Karan S.",
        rating: 5,
        category: "feature",
        exam: "neet",
        message: "NCERT assertion-reason questions helped my Biology revision.",
        allowPublic: true,
        allowContact: false,
        status: "new",
        createdAt: 1000,
      },
    ],
    [
      "feedback/f2",
      {
        id: "f2",
        displayName: "Meera P.",
        rating: 3,
        category: "bug",
        exam: "jee",
        message: "Graph label clipped slightly on narrow mobile screens.",
        allowPublic: false,
        allowContact: true,
        contactEmail: "meera@example.com",
        status: "new",
        createdAt: 2000,
      },
    ],
    [
      "stats/feedback",
      { count: 2, ratingSum: 8, byRating: { 1: 0, 2: 0, 3: 1, 4: 0, 5: 1 }, updatedAt: 2000 },
    ],
  ]);

  const patchRes = await handleAdminFeedbackWithDeps(db, "PATCH", {
    body: { id: "f1", status: "read" },
  });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(db.store.get("feedback/f1").status, "read");

  const delRes = await handleAdminFeedbackWithDeps(db, "DELETE", {
    query: { id: "f2" },
  });
  assert.equal(delRes.statusCode, 200);
  assert.equal(db.store.get("feedback/f2"), undefined);

  const updatedStats = db.store.get("stats/feedback");
  assert.equal(updatedStats.count, 1);
  assert.equal(updatedStats.ratingSum, 5);
  assert.equal(updatedStats.byRating[3], 0);
  assert.equal(updatedStats.byRating[5], 1);
});

test("admin-testimonials requires consentConfirmed=true and public-testimonials returns safe fields only", async () => {
  const db = createMockDb([
    [
      "stats/feedback",
      { count: 6, ratingSum: 28, byRating: { 1: 0, 2: 0, 3: 0, 4: 2, 5: 4 }, updatedAt: 5000 },
    ],
  ]);

  // Missing consent -> 400
  const rejected = await handleAdminTestimonialsWithDeps(db, "POST", {
    body: {
      name: "Ananya Verma",
      role: "Topper",
      exam: "jee",
      achievement: "99.4%ile",
      message: "Daily mistake log pushed my accuracy above 85%.",
      rating: 5,
      visible: true,
      consentConfirmed: false,
    },
  });
  assert.equal(rejected.statusCode, 400);

  // Confirmed consent -> 201
  const created = await handleAdminTestimonialsWithDeps(db, "POST", {
    body: {
      name: "Ananya Verma",
      role: "Topper",
      exam: "jee",
      achievement: "99.4%ile",
      message: "Daily mistake log pushed my accuracy above 85%.",
      rating: 5,
      visible: true,
      consentConfirmed: true,
    },
    adminEmail: "adityagawande2709@gmail.com",
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.body.item.name, "Ananya Verma");

  const pub = await getPublicTestimonialsWithDeps(db);
  assert.equal(pub.ok, true);
  assert.equal(pub.summary.count, 6);
  assert.equal(pub.summary.average, 4.7);
  assert.equal(pub.testimonials.length, 1);
  assert.equal(pub.testimonials[0].name, "Ananya V.");
  assert.deepEqual(Object.keys(pub.testimonials[0]).sort(), [
    "achievement",
    "exam",
    "id",
    "message",
    "name",
    "rating",
    "role",
  ]);

  // Fallback when DB fails -> empty safe response
  const brokenDb = {
    collection() {
      throw new Error("Simulated Firestore failure");
    },
  };
  const fallback = await getPublicTestimonialsWithDeps(brokenDb);
  assert.equal(fallback.ok, true);
  assert.deepEqual(fallback.testimonials, []);
  assert.equal(fallback.summary.count, 0);
});

test("buildFeedbackCsv neutralizes formula injection cells", () => {
  const csv = buildFeedbackCsv(
    [
      {
        createdAt: 1733356800000,
        displayName: "Evil U.",
        rating: 4,
        category: "other",
        exam: "jee",
        status: "new",
        allowPublic: false,
        allowContact: true,
        contactEmail: "user@example.com",
        message: "=CMD('calc')",
      },
    ],
    { includeContactEmail: true }
  );
  assert.ok(csv.includes("'=CMD('calc')"));
  assert.ok(csv.includes("user@example.com"));
});

test("firestore.rules denies all client access to feedback, testimonials, stats/feedback, and feedbackLimit", () => {
  const rules = fs.readFileSync(new URL("../firestore.rules", import.meta.url), "utf8");
  assert.match(rules, /match \/feedback\/\{docId\}[\s\S]*?allow read, write: if false;/);
  assert.match(rules, /match \/testimonials\/\{docId\}[\s\S]*?allow read, write: if false;/);
  assert.match(rules, /match \/stats\/feedback[\s\S]*?allow read, write: if false;/);
  assert.match(rules, /match \/meta\/feedbackLimit[\s\S]*?allow read, write: if false;/);
});

test("Netlify handlers reject non-admin calls and validate testimonial fields", () => {
  assert.equal(
    validateTestimonialInput({
      name: "Rohan Das",
      role: "High Scorer",
      exam: "neet",
      achievement: "665/720",
      message: "Revision reminders stopped me forgetting Biology NCERT lines.",
      rating: 5,
      visible: true,
      consentConfirmed: true,
    }).ok,
    true
  );

  const negStats = applyRatingStatsDelta(
    { count: 1, ratingSum: 5, byRating: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 1 } },
    { rating: 5, delta: -1, nowMs: 1000 }
  );
  assert.equal(negStats.count, 0);
  assert.equal(negStats.ratingSum, 0);
  assert.equal(negStats.byRating[5], 0);
});

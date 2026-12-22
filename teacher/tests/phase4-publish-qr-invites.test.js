import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import {
  generateShareCode,
  generateInviteCode,
  hashInviteCode,
  sanitizeLivePin,
  hashLivePin,
} from "../../api/teacher/_lib/teacher-invites.js";
import { runTeacherTestPublish } from "../../api/teacher/_handlers/teacher-test-publish.js";
import { runTeacherTestUpdate } from "../../api/teacher/_handlers/teacher-test-update.js";
import { runTeacherInvites } from "../../api/teacher/_handlers/teacher-invites.js";
import {
  rsComputeEc,
  computeBchFormatBits,
  encodeQrMatrix,
  buildQrSvgString,
} from "../js/teacher-qr.js";
import { TEACHER_COLLECTIONS, TEACHER_SHARE_CODE_LEN } from "../../api/teacher/_lib/teacher-config.js";

function createPhase4MockDb(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, structuredClone(v));
  }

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
      collection(sub) {
        return makeColRef(`${docPath}/${sub}`);
      },
    };
  }

  function makeColRef(prefix) {
    const filters = [];
    let lim = Infinity;
    const colObj = {
      doc(id) {
        return makeDocRef(`${prefix}/${id}`);
      },
      where(field, op, val) {
        filters.push({ field, op, val });
        return colObj;
      },
      limit(n) {
        lim = n;
        return colObj;
      },
      async get() {
        const prefixSlash = `${prefix}/`;
        const docs = [];
        for (const [k, v] of store.entries()) {
          if (!k.startsWith(prefixSlash)) continue;
          const rest = k.slice(prefixSlash.length);
          if (rest.includes("/")) continue;
          let matched = true;
          for (const f of filters) {
            const actual = f.field.split(".").reduce((acc, p) => (acc ? acc[p] : undefined), v);
            if (f.op === "==" && actual !== f.val) matched = false;
          }
          if (matched) {
            docs.push({ id: rest, exists: true, data: () => structuredClone(v) });
          }
        }
        return { docs: docs.slice(0, lim) };
      },
    };
    return colObj;
  }

  return {
    _store: store,
    collection(name) {
      return makeColRef(name);
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts = {}) {
          ops.push(() => ref.set(data, opts));
        },
        delete(ref) {
          ops.push(() => ref.delete());
        },
        async commit() {
          for (const fn of ops) await fn();
        },
      };
    },
  };
}

test("teacher-invites crypto helpers mint safe share/invite codes and never collide plaintext hashes", () => {
  const sc = generateShareCode();
  assert.equal(sc.length, TEACHER_SHARE_CODE_LEN);
  assert.match(sc, /^[A-Z2-9]{10,}$/);

  const inv1 = generateInviteCode(12);
  const inv2 = generateInviteCode(12);
  assert.notEqual(inv1, inv2);
  assert.equal(hashInviteCode(inv1), hashInviteCode(`  ${inv1.toLowerCase()} `));
  assert.notEqual(hashInviteCode(inv1), hashInviteCode(inv2));

  assert.equal(sanitizeLivePin(" cet 99 "), "CET99");
  assert.equal(sanitizeLivePin("12"), null);
  assert.ok(hashLivePin("CET99").length === 64);
});

test("teacher-test-publish validates window/duration/PIN/consent, freezes paper, and computes resultsReleaseAt", async () => {
  const now = 1_800_000_000_000;
  const testId = "test_pub_1";
  const db = createPhase4MockDb({
    [`${TEACHER_COLLECTIONS.TEACHERS}/t1`]: { name: "Prof. Rao", institute: "Apex Classes", status: "approved" },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}`]: {
      ownerUid: "t1",
      title: "Rotational Motion",
      exam: "jee",
      paper: "main",
      classLevel: "11",
      status: "draft",
      settings: { durationSec: 3600 },
      counts: { started: 0, submitted: 0, scorePctSum: 0 },
    },
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}/questions/q_1`]: {
      id: "q_1",
      order: 0,
      subject: "Physics",
      topic: "Rotational Motion",
      type: "MCQ_SINGLE",
      question: "Moment of inertia of solid sphere about diameter?",
      options: ["2/5 MR^2", "2/3 MR^2", "1/2 MR^2", "MR^2"],
      correctAnswer: "A",
      explanation: "Standard formula",
      origin: "manual",
      verified: false,
    },
  });

  // Window shorter than 60-min duration fails
  const shortWin = await runTeacherTestPublish({
    db,
    uid: "t1",
    nowMs: now,
    body: {
      testId,
      title: "Rotational Motion",
      durationMin: 60,
      window: { opensAt: now + 1000, closesAt: now + 30 * 60 * 1000, hardStop: false },
    },
  });
  assert.equal(shortWin.status, 400);

  // Bank share checked without consent fails
  const badConsent = await runTeacherTestPublish({
    db,
    uid: "t1",
    nowMs: now,
    body: {
      testId,
      title: "Rotational Motion",
      durationMin: 60,
      saveToBank: true,
      bankConsent: false,
      window: { opensAt: now + 1000, closesAt: now + 2 * 3600 * 1000, hardStop: false },
    },
  });
  assert.equal(badConsent.status, 400);

  // Valid publish with PIN + hardStop=false -> resultsReleaseAt = closesAt + 3600s
  const closesAt = now + 2 * 3600 * 1000;
  const opensAt = now + 5 * 60 * 1000;
  const pubRes = await runTeacherTestPublish({
    db,
    uid: "t1",
    nowMs: now,
    body: {
      testId,
      title: "Rotational Motion Live",
      durationMin: 60,
      accessMode: "pin",
      livePin: "ROT2026",
      saveToBank: true,
      bankConsent: true,
      window: { opensAt, closesAt, hardStop: false, tz: "Asia/Kolkata" },
    },
  });

  assert.equal(pubRes.status, 200);
  const code = pubRes.body.test.shareCode;
  assert.ok(code.length >= 10);
  assert.equal(pubRes.body.test.status, "scheduled");
  assert.equal(pubRes.body.test.hasPin, true);
  assert.equal(pubRes.body.test.resultsReleaseAt, closesAt + 3600 * 1000);

  // Check frozen paper & shareCode docs and confirm NO plaintext PIN stored anywhere
  const paper = (await db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId).get()).data();
  const scDoc = (await db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(code).get()).data();
  assert.equal(paper.questions.length, 1);
  assert.equal(paper.questions[0].correctAnswer, "A");
  assert.equal(scDoc.testId, testId);
  assert.ok(!JSON.stringify([...db._store.values()]).includes("ROT2026"), "Plaintext PIN must never persist in DB");

  // Hard stop=true recomputes resultsReleaseAt = closesAt via update_settings
  const updRes = await runTeacherTestUpdate({
    db,
    uid: "t1",
    nowMs: now + 1000,
    body: { testId, action: "update_settings", hardStop: true, releaseAnswerKey: false },
  });
  assert.equal(updRes.status, 200);
  assert.equal(updRes.body.test.resultsReleaseAt, closesAt);

  // regenerate_code deletes old shareCode and creates fresh one
  const regenRes = await runTeacherTestUpdate({
    db,
    uid: "t1",
    nowMs: now + 2000,
    body: { testId, action: "regenerate_code" },
  });
  assert.equal(regenRes.status, 200);
  const nextCode = regenRes.body.test.shareCode;
  assert.notEqual(nextCode, code);
  assert.equal((await db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(code).get()).exists, false);
  assert.equal((await db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(nextCode).get()).exists, true);
});

test("teacher-invites stores hashes only, masks GET responses, enforces PIN rotation and revocation", async () => {
  const now = 1_800_000_000_000;
  const testId = "test_inv_1";
  const db = createPhase4MockDb({
    [`${TEACHER_COLLECTIONS.TESTS}/${testId}`]: {
      ownerUid: "t_owner",
      title: "Organic Test",
      status: "live",
      shareCode: "ABCDE23456",
      accessMode: "open",
      window: { opensAt: now - 1000, closesAt: now + 7200 * 1000, hardStop: true, resultsReleaseAt: now + 7200 * 1000 },
    },
  });

  // Non-owner blocked
  const idor = await runTeacherInvites({ db, uid: "t_other", method: "GET", query: { testId } });
  assert.equal(idor.status, 403);

  // Create student invites -> plaintext returned ONLY in creation response
  const createRes = await runTeacherInvites({
    db,
    uid: "t_owner",
    method: "POST",
    nowMs: now,
    body: {
      testId,
      action: "create",
      students: [
        { name: "Ananya Verma", email: "Ananya@School.edu" },
        { name: "Kabir Mehta", email: "" },
      ],
    },
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.body.accessMode, "invite");
  assert.equal(createRes.body.created.length, 2);
  const firstPlainCode = createRes.body.created[0].code;
  const firstInviteId = createRes.body.created[0].inviteId;

  // Stored doc has inviteHash, NEVER plaintext code
  const storedInv = (await db.collection(TEACHER_COLLECTIONS.INVITES).doc(firstInviteId).get()).data();
  assert.equal(storedInv.inviteHash, hashInviteCode(firstPlainCode));
  assert.ok(!JSON.stringify(storedInv).includes(firstPlainCode));

  // GET returns masked codeHint only
  const listRes = await runTeacherInvites({ db, uid: "t_owner", method: "GET", query: { testId } });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.invites.length, 2);
  assert.ok(!JSON.stringify(listRes.body).includes(firstPlainCode));

  // Regenerate issues new plaintext code and invalidates old hash
  const regen = await runTeacherInvites({
    db,
    uid: "t_owner",
    method: "POST",
    nowMs: now + 500,
    body: { testId, action: "regenerate", inviteId: firstInviteId },
  });
  assert.equal(regen.status, 200);
  assert.notEqual(regen.body.invite.code, firstPlainCode);
  const updatedInv = (await db.collection(TEACHER_COLLECTIONS.INVITES).doc(firstInviteId).get()).data();
  assert.equal(updatedInv.inviteHash, hashInviteCode(regen.body.invite.code));

  // Set live PIN combines invite + pin -> invite_pin, and clear_pin returns to invite
  const pinRes = await runTeacherInvites({
    db,
    uid: "t_owner",
    method: "POST",
    nowMs: now + 1000,
    body: { testId, action: "set_pin", pin: "chem99", pinDeadlineAt: now + 3600 * 1000 },
  });
  assert.equal(pinRes.status, 200);
  assert.equal(pinRes.body.accessMode, "invite_pin");

  const clearPin = await runTeacherInvites({
    db,
    uid: "t_owner",
    method: "POST",
    nowMs: now + 1500,
    body: { testId, action: "clear_pin" },
  });
  assert.equal(clearPin.status, 200);
  assert.equal(clearPin.body.accessMode, "invite");

  // Revoke marks invite revoked
  const rev = await runTeacherInvites({
    db,
    uid: "t_owner",
    method: "POST",
    nowMs: now + 2000,
    body: { testId, action: "revoke", inviteId: firstInviteId },
  });
  assert.equal(rev.status, 200);
  assert.equal((await db.collection(TEACHER_COLLECTIONS.INVITES).doc(firstInviteId).get()).data().status, "revoked");
});

test("teacher-qr produces mathematically valid ECC-M QR matrices and SVG markup", () => {
  const ec = rsComputeEc(Uint8Array.from([0x10, 0x20, 0x0c, 0x56]), 10);
  assert.equal(ec.length, 10);
  // BCH check for format bits on mask 0 -> known standard EC-M mask 0 value 0x5412 ^ 0 = 0x5412
  assert.equal(computeBchFormatBits(0), 0x5412);

  const shortUrl = "https://paperai.app/t/?c=ABCDE23456";
  const longInviteUrl = "https://paperaitestgenerator.vercel.app/t/?c=ABCDE23456&i=INVITE987654";

  for (const url of [shortUrl, longInviteUrl]) {
    const qr = encodeQrMatrix(url);
    assert.ok(qr.size >= 21 && qr.size <= 41);
    // Verify top-left 7x7 finder outer ring corners + center module
    assert.equal(qr.matrix[0][0], true);
    assert.equal(qr.matrix[0][6], true);
    assert.equal(qr.matrix[6][0], true);
    assert.equal(qr.matrix[1][1], false);
    assert.equal(qr.matrix[3][3], true);
    // Verify dark module at [size - 8][8]
    assert.equal(qr.matrix[qr.size - 8][8], true);
  }

  const svg = buildQrSvgString(shortUrl, { sizePx: 200 });
  assert.ok(svg.startsWith("<svg "));
  assert.ok(svg.includes('fill="#ffffff"'));
  assert.ok(svg.includes('fill="#0b1d33"'));
});

test("Phase 4 UI hygiene: zero syntax errors, strict CSP, zero inline scripts, sorted icon_names", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const jsFiles = [
    "teacher/js/teacher-qr.js",
    "teacher/js/teacher-create.js",
    "teacher/js/teacher-test.js",
    "api/teacher/_lib/teacher-invites.js",
    "api/teacher/_lib/teacher-tests.js",
    "api/teacher/_handlers/teacher-test-publish.js",
    "api/teacher/_handlers/teacher-test-update.js",
    "api/teacher/_handlers/teacher-invites.js",
    "api/teacher/[route].js",
  ];
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ["--check", path.join(root, rel)], { stdio: "pipe" });
  }

  for (const page of ["teacher/create.html", "teacher/test.html"]) {
    const html = fs.readFileSync(path.join(root, page), "utf8");
    assert.ok(html.includes('http-equiv="Content-Security-Policy"'), `Missing CSP meta tag in ${page}`);
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, `Inline script forbidden in ${page}`);

    const iconMatch = html.match(/icon_names=([^&"']+)/);
    assert.ok(iconMatch, `Missing Material Symbols icon_names in ${page}`);
    const icons = iconMatch[1].split(",");
    const sorted = [...icons].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(icons, sorted, `Material Symbols icon_names must be strictly alphabetical in ${page}`);
  }
});

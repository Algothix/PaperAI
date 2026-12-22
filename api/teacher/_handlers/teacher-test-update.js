import { authenticateTeacher, sendJson } from "../_lib/teacher-auth.js";
import {
  TEACHER_COLLECTIONS,
  TEACHER_TEST_STATUSES,
  TEACHER_MAX_ACTIVE_TESTS,
  TEACHER_WEEKLY_TEST_LIMIT,
} from "../_lib/teacher-config.js";
import { consumeTeacherWeeklyQuota } from "../_lib/teacher-weekly-quota.js";
import {
  SAFE_TEST_ID_RE,
  computeResultsReleaseAt,
  countTeacherOwnedTests,
  formatTeacherTestSummary,
  generateTestId,
} from "../_lib/teacher-tests.js";
import { generateUniqueShareCode } from "../_lib/teacher-invites.js";
import { runTeacherWithIdempotency } from "../_lib/teacher-idempotency.js";

const ALLOWED_ACTIONS = new Set([
  "duplicate",
  "close_early",
  "extend",
  "archive",
  "unarchive",
  "toggle_link",
  "regenerate_code",
  "update_settings",
]);

export async function runTeacherTestUpdate({ db, uid, headers = {}, body = {}, nowMs = Date.now() } = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const testId = String(body?.testId || "").trim();
  const action = String(body?.action || "").trim().toLowerCase();

  if (!SAFE_TEST_ID_RE.test(testId)) {
    return { status: 400, body: { error: "Valid testId is required." } };
  }
  if (!ALLOWED_ACTIONS.has(action)) {
    return {
      status: 400,
      body: { error: "Invalid action. Supported: duplicate, close_early, extend, archive, unarchive, toggle_link." },
    };
  }

  return runTeacherWithIdempotency({
    db,
    uid,
    route: `teacher-test-update:${action}`,
    headers,
    body,
    payloadForHash: body,
    nowMs,
    executeFn: async () => {

  const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
  const snap = await testRef.get();
  if (!snap.exists) {
    return { status: 404, body: { error: "Test not found." } };
  }

  const testDoc = snap.data() || {};
  if (testDoc.ownerUid !== uid) {
    return { status: 403, body: { error: "You do not have permission to manage this test." } };
  }

  if (action === "duplicate") {
    const activeCount = await countTeacherOwnedTests(db, uid);
    if (activeCount >= TEACHER_MAX_ACTIVE_TESTS) {
      return {
        status: 429,
        body: { error: `Maximum ${TEACHER_MAX_ACTIVE_TESTS} active tests reached. Archive or delete an older test first.` },
      };
    }
    const weeklyQuota = await consumeTeacherWeeklyQuota(db, uid, "test_create", nowMs);
    if (!weeklyQuota.allowed) {
      return {
        status: 429,
        body: {
          code: "TEACHER_WEEKLY_TEST_LIMIT_EXCEEDED",
          error: `Weekly limit reached (${TEACHER_WEEKLY_TEST_LIMIT} tests per week). Wait until your weekly quota resets before creating another test.`,
          quota: weeklyQuota,
        },
      };
    }

    const newId = generateTestId();
    const newRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(newId);
    const qSnap = await testRef.collection("questions").limit(220).get().catch(() => null);
    const qDocs = qSnap?.docs || [];

    const draftCopy = {
      ownerUid: uid,
      title: `${String(testDoc.title || "Untitled Test").slice(0, 100)} (Copy)`,
      exam: testDoc.exam || "jee",
      paper: testDoc.paper || null,
      group: testDoc.group || null,
      classLevel: testDoc.classLevel || "12",
      topics: Array.isArray(testDoc.topics) ? testDoc.topics : [],
      topicsBySubject: testDoc.topicsBySubject || {},
      topicsCount: Number(testDoc.topicsCount) || 0,
      method: testDoc.method || "manual",
      status: TEACHER_TEST_STATUSES.DRAFT,
      settings: {
        ...(testDoc.settings || {}),
        instructions: testDoc.settings?.instructions || "",
      },
      marking: testDoc.marking || null,
      window: null,
      accessMode: testDoc.accessMode || "open",
      shareCode: "",
      linkEnabled: false,
      questionCount: qDocs.length || Number(testDoc.questionCount) || 0,
      maxMarks: Number(testDoc.maxMarks) || 0,
      saveToBank: false,
      bankConsentAt: null,
      counts: { started: 0, submitted: 0, scorePctSum: 0 },
      createdAt: nowMs,
      updatedAt: nowMs,
      publishedAt: null,
    };

    const batch = typeof db.batch === "function" ? db.batch() : null;
    if (batch) {
      batch.set(newRef, draftCopy);
      for (const qd of qDocs) {
        batch.set(newRef.collection("questions").doc(qd.id), { ...qd.data(), updatedAt: nowMs });
      }
      await batch.commit();
    } else {
      await newRef.set(draftCopy);
      await Promise.all(
        qDocs.map((qd) => newRef.collection("questions").doc(qd.id).set({ ...qd.data(), updatedAt: nowMs }))
      );
    }

    return {
      status: 200,
      body: {
        ok: true,
        action: "duplicate",
        test: formatTeacherTestSummary(newId, draftCopy, nowMs),
      },
    };
  }

  if (action === "close_early") {
    if (testDoc.status === TEACHER_TEST_STATUSES.DRAFT || testDoc.status === TEACHER_TEST_STATUSES.ARCHIVED) {
      return { status: 400, body: { error: "Only scheduled or live published tests can be closed early." } };
    }
    const prevWin = testDoc.window || {};
    const prevClose = Number(prevWin.closesAt) || nowMs;
    const nextClose = Math.min(prevClose, nowMs);
    const durSec = Number(testDoc.settings?.durationSec) || 3600;
    const hardStop = Boolean(prevWin.hardStop);
    const nextRelease = computeResultsReleaseAt({ closesAt: nextClose, durationSec: durSec, hardStop });

    const nextWindow = {
      ...prevWin,
      closesAt: nextClose,
      resultsReleaseAt: nextRelease,
      closedEarlyAt: nowMs,
    };
    const patch = {
      status: TEACHER_TEST_STATUSES.CLOSED,
      window: nextWindow,
      updatedAt: nowMs,
    };
    const ops = [testRef.set(patch, { merge: true })];
    const paperRef = db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId);
    ops.push(paperRef.set({ status: TEACHER_TEST_STATUSES.CLOSED, window: nextWindow, updatedAt: nowMs }, { merge: true }).catch(() => {}));
    await Promise.all(ops);

    return {
      status: 200,
      body: { ok: true, action, test: formatTeacherTestSummary(testId, { ...testDoc, ...patch }, nowMs) },
    };
  }

  if (action === "extend") {
    if (testDoc.status === TEACHER_TEST_STATUSES.DRAFT || testDoc.status === TEACHER_TEST_STATUSES.ARCHIVED) {
      return { status: 400, body: { error: "Publish this test before extending its active window." } };
    }
    const newClosesAt = Number(body?.closesAt);
    const opensAt = Number(testDoc.window?.opensAt) || nowMs;
    const durMs = Math.max(60, Number(testDoc.settings?.durationSec) || 3600) * 1000;
    if (!Number.isFinite(newClosesAt) || newClosesAt <= nowMs) {
      return { status: 400, body: { error: "New closing time must be in the future." } };
    }
    if (newClosesAt - opensAt < durMs) {
      return { status: 400, body: { error: "Test window must remain at least as long as the test duration." } };
    }
    const hardStop = Boolean(testDoc.window?.hardStop);
    const nextRelease = computeResultsReleaseAt({
      closesAt: newClosesAt,
      durationSec: Math.round(durMs / 1000),
      hardStop,
    });
    const nextWindow = {
      ...(testDoc.window || {}),
      closesAt: newClosesAt,
      resultsReleaseAt: nextRelease,
    };
    const nextStatus = nowMs < opensAt ? TEACHER_TEST_STATUSES.SCHEDULED : TEACHER_TEST_STATUSES.LIVE;
    const patch = {
      status: nextStatus,
      window: nextWindow,
      updatedAt: nowMs,
    };

    const paperRef = db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId);
    await Promise.all([
      testRef.set(patch, { merge: true }),
      paperRef.set({ status: nextStatus, window: nextWindow, updatedAt: nowMs }, { merge: true }).catch(() => {}),
    ]);

    return {
      status: 200,
      body: { ok: true, action, test: formatTeacherTestSummary(testId, { ...testDoc, ...patch }, nowMs) },
    };
  }

  if (action === "archive" || action === "unarchive") {
    if (action === "unarchive") {
      const activeCount = await countTeacherOwnedTests(db, uid);
      if (activeCount >= TEACHER_MAX_ACTIVE_TESTS) {
        return {
          status: 429,
          body: { error: `Maximum ${TEACHER_MAX_ACTIVE_TESTS} active tests reached. Delete an existing test first.` },
        };
      }
    }
    const nextStatus =
      action === "archive"
        ? TEACHER_TEST_STATUSES.ARCHIVED
        : testDoc.publishedAt
        ? TEACHER_TEST_STATUSES.CLOSED
        : TEACHER_TEST_STATUSES.DRAFT;
    const patch = {
      status: nextStatus,
      ...(action === "archive" ? { linkEnabled: false } : {}),
      updatedAt: nowMs,
    };
    await testRef.set(patch, { merge: true });
    if (testDoc.shareCode) {
      await db
        .collection(TEACHER_COLLECTIONS.SHARE_CODES)
        .doc(testDoc.shareCode)
        .set({ linkEnabled: action === "archive" ? false : Boolean(testDoc.linkEnabled), updatedAt: nowMs }, { merge: true })
        .catch(() => {});
    }
    return {
      status: 200,
      body: { ok: true, action, test: formatTeacherTestSummary(testId, { ...testDoc, ...patch }, nowMs) },
    };
  }

  if (action === "regenerate_code") {
    if (testDoc.status === TEACHER_TEST_STATUSES.DRAFT || testDoc.status === TEACHER_TEST_STATUSES.ARCHIVED || !testDoc.publishedAt) {
      return { status: 400, body: { error: "Publish this test before regenerating its share code." } };
    }
    const oldCode = testDoc.shareCode || "";
    let newCode = await generateUniqueShareCode(db);
    if (newCode === oldCode) {
      newCode = await generateUniqueShareCode(db);
    }
    const patch = { shareCode: newCode, updatedAt: nowMs };
    const ops = [
      testRef.set(patch, { merge: true }),
      db
        .collection(TEACHER_COLLECTIONS.PAPERS)
        .doc(testId)
        .set({ shareCode: newCode, updatedAt: nowMs }, { merge: true })
        .catch(() => {}),
      db
        .collection(TEACHER_COLLECTIONS.SHARE_CODES)
        .doc(newCode)
        .set({
          testId,
          ownerUid: uid,
          linkEnabled: testDoc.linkEnabled !== false,
          accessMode: testDoc.accessMode || "open",
          updatedAt: nowMs,
        }),
    ];
    if (oldCode && oldCode !== newCode) {
      ops.push(db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(oldCode).delete().catch(() => {}));
    }
    await Promise.all(ops);
    return {
      status: 200,
      body: { ok: true, action, test: formatTeacherTestSummary(testId, { ...testDoc, ...patch }, nowMs) },
    };
  }

  if (action === "update_settings") {
    if (testDoc.status === TEACHER_TEST_STATUSES.DRAFT || testDoc.status === TEACHER_TEST_STATUSES.ARCHIVED) {
      return { status: 400, body: { error: "Publish this test first to manage live test settings." } };
    }
    const prevSettings = testDoc.settings || {};
    const releaseAnswerKey =
      typeof body?.releaseAnswerKey === "boolean"
        ? body.releaseAnswerKey
        : prevSettings.releaseAnswerKey !== false;
    const hardStop =
      typeof body?.hardStop === "boolean" && Number(testDoc.counts?.started || 0) === 0
        ? body.hardStop
        : Boolean(testDoc.window?.hardStop);

    const prevWin = testDoc.window || {};
    const closesAt = Number(prevWin.closesAt) || 0;
    const durSec = Number(prevSettings.durationSec) || 3600;
    const resultsReleaseAt = closesAt
      ? computeResultsReleaseAt({ closesAt, durationSec: durSec, hardStop })
      : null;
    const nextWindow = { ...prevWin, hardStop, resultsReleaseAt };
    const nextSettings = { ...prevSettings, releaseAnswerKey };
    const patch = { settings: nextSettings, window: nextWindow, updatedAt: nowMs };

    await Promise.all([
      testRef.set(patch, { merge: true }),
      db
        .collection(TEACHER_COLLECTIONS.PAPERS)
        .doc(testId)
        .set({ settings: nextSettings, window: nextWindow, updatedAt: nowMs }, { merge: true })
        .catch(() => {}),
    ]);
    return {
      status: 200,
      body: { ok: true, action, test: formatTeacherTestSummary(testId, { ...testDoc, ...patch }, nowMs) },
    };
  }

  // action === "toggle_link"
  if (!testDoc.shareCode) {
    return { status: 400, body: { error: "Publish this test first to generate a share link." } };
  }
  const nextEnabled = typeof body?.linkEnabled === "boolean" ? body.linkEnabled : !(testDoc.linkEnabled !== false);
  const patch = { linkEnabled: nextEnabled, updatedAt: nowMs };
  await Promise.all([
    testRef.set(patch, { merge: true }),
    db
      .collection(TEACHER_COLLECTIONS.SHARE_CODES)
      .doc(testDoc.shareCode)
      .set({ linkEnabled: nextEnabled, updatedAt: nowMs }, { merge: true })
      .catch(() => {}),
    db
      .collection(TEACHER_COLLECTIONS.PAPERS)
      .doc(testId)
      .set({ linkEnabled: nextEnabled, updatedAt: nowMs }, { merge: true })
      .catch(() => {}),
  ]);

  return {
    status: 200,
    body: { ok: true, action, test: formatTeacherTestSummary(testId, { ...testDoc, ...patch }, nowMs) },
  };
    },
  });
}

export default async function handler(req, res) {
  const auth = await authenticateTeacher(req, res, { allowedMethod: "POST", maxBodyBytes: 8192 });
  if (!auth.ok) return;

  const { db, uid, body, corsHeaders } = auth;
  const out = await runTeacherTestUpdate({ db, uid, headers: req.headers || {}, body: body || {} });
  return sendJson(res, out.status, out.body, corsHeaders);
}

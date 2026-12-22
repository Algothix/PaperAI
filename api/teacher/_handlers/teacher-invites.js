/**
 * GET & POST /api/teacher/teacher-invites
 * Manages access modes for a teacher's test:
 * - Single-use invite codes (stored ONLY as SHA-256 hashes; plaintext returned once on create/regenerate)
 * - Live PIN rotation & expiry deadline (stored ONLY as SHA-256 hash)
 */
import crypto from "node:crypto";
import { authenticateTeacher, sendJson } from "../_lib/teacher-auth.js";
import {
  TEACHER_COLLECTIONS,
  TEACHER_ACCESS_MODES,
  TEACHER_MAX_ATTEMPTS_PER_TEST,
} from "../_lib/teacher-config.js";
import { cleanPlainText, isValidEmail, normalizeEmail, hasRejectedMarkupOrUrl, isValidSafeDocId } from "../_lib/teacher-validators.js";
import { SAFE_TEST_ID_RE } from "../_lib/teacher-tests.js";
import {
  generateInviteCode,
  hashInviteCode,
  sanitizeLivePin,
  hashLivePin,
} from "../_lib/teacher-invites.js";
import { runTeacherWithIdempotency } from "../_lib/teacher-idempotency.js";

function sanitizeInviteRow(id, d = {}) {
  return {
    inviteId: id,
    codeHint: d.codeHint || "****",
    studentName: d.studentName || "",
    studentEmail: d.studentEmail || "",
    status: d.status || "active",
    createdAt: d.createdAt || null,
    usedAt: d.usedAt || null,
    revokedAt: d.revokedAt || null,
  };
}

export async function runTeacherInvites({
  db,
  uid,
  method = "GET",
  headers = {},
  query = {},
  body = {},
  nowMs = Date.now(),
} = {}) {
  if (!db || !uid) {
    return { status: 500, body: { error: "Service unavailable." } };
  }

  const testId = String(method === "GET" ? query?.testId : body?.testId || "").trim();
  if (!SAFE_TEST_ID_RE.test(testId)) {
    return { status: 400, body: { error: "Valid testId is required." } };
  }

  const testRef = db.collection(TEACHER_COLLECTIONS.TESTS).doc(testId);
  const testSnap = await testRef.get();
  if (!testSnap.exists) {
    return { status: 404, body: { error: "Test not found." } };
  }
  const testDoc = testSnap.data() || {};
  if (testDoc.ownerUid !== uid) {
    return { status: 403, body: { error: "You do not have permission to manage invites for this test." } };
  }

  const invitesCol = db.collection(TEACHER_COLLECTIONS.INVITES);

  if (method === "GET") {
    const snap = await invitesCol.where("testId", "==", testId).limit(TEACHER_MAX_ATTEMPTS_PER_TEST + 20).get();
    const invites = (snap?.docs || [])
      .map((d) => sanitizeInviteRow(d.id, d.data() || {}))
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));

    return {
      status: 200,
      body: {
        ok: true,
        accessMode: testDoc.accessMode || TEACHER_ACCESS_MODES.OPEN,
        shareCode: testDoc.shareCode || "",
        hasPin: Boolean(testDoc.pinConfig?.hasPin),
        pinDeadlineAt: testDoc.pinConfig?.deadlineAt || null,
        invites,
      },
    };
  }

  const action = String(body?.action || "").trim().toLowerCase();

  return runTeacherWithIdempotency({
    db,
    uid,
    route: `teacher-invites:${action || "post"}`,
    headers,
    body,
    payloadForHash: body,
    nowMs,
    sanitizeResultFn: (outBody) => {
      if (!outBody || typeof outBody !== "object") return outBody;
      if (Array.isArray(outBody.created)) {
        return { ...outBody, createdCount: outBody.created.length, created: [] };
      }
      if (outBody.invite) {
        return { ...outBody, invite: { ...outBody.invite, code: undefined } };
      }
      return outBody;
    },
    onReplayFn: ({ body: cachedBody }) => ({
      ...cachedBody,
      duplicateSuppressed: true,
    }),
    executeFn: async () => {

  if (action === "create") {
    const existingSnap = await invitesCol.where("testId", "==", testId).limit(TEACHER_MAX_ATTEMPTS_PER_TEST + 10).get();
    const existingCount = (existingSnap?.docs || []).filter((d) => d.data()?.status !== "revoked").length;

    let items = [];
    if (Array.isArray(body?.students) && body.students.length > 0) {
      if (body.students.length > 100) {
        return { status: 400, body: { error: "Create at most 100 invites per batch." } };
      }
      for (const st of body.students) {
        const studentName = cleanPlainText(st?.name || "", { maxLen: 80 });
        if (studentName.length < 2 || hasRejectedMarkupOrUrl(studentName)) {
          return { status: 400, body: { error: "Each invite student name must be 2–80 plain-text characters." } };
        }
        const rawEmail = String(st?.email || "").trim();
        const studentEmail = rawEmail ? normalizeEmail(rawEmail) : "";
        if (studentEmail && !isValidEmail(studentEmail)) {
          return { status: 400, body: { error: `Invalid student email for ${studentName}.` } };
        }
        items.push({ studentName, studentEmail });
      }
    } else {
      const count = Math.floor(Number(body?.count || 0));
      if (!Number.isFinite(count) || count < 1 || count > 100) {
        return { status: 400, body: { error: "Provide a student list or a count between 1 and 100." } };
      }
      for (let i = 0; i < count; i++) {
        items.push({ studentName: `Candidate ${existingCount + i + 1}`, studentEmail: "" });
      }
    }

    if (existingCount + items.length > TEACHER_MAX_ATTEMPTS_PER_TEST) {
      return {
        status: 429,
        body: { error: `Maximum ${TEACHER_MAX_ATTEMPTS_PER_TEST} active invites per test reached.` },
      };
    }

    const created = [];
    const batch = typeof db.batch === "function" ? db.batch() : null;
    const ops = [];

    for (const item of items) {
      const plainCode = generateInviteCode(12);
      const inviteHash = hashInviteCode(plainCode);
      const inviteId = `inv_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
      const docData = {
        testId,
        ownerUid: uid,
        inviteHash,
        codeHint: `****${plainCode.slice(-4)}`,
        studentName: item.studentName,
        studentEmail: item.studentEmail,
        status: "active",
        createdAt: nowMs,
        usedAt: null,
        revokedAt: null,
      };
      const ref = invitesCol.doc(inviteId);
      if (batch) batch.set(ref, docData);
      else ops.push(ref.set(docData));

      created.push({
        inviteId,
        code: plainCode,
        codeHint: docData.codeHint,
        studentName: item.studentName,
        studentEmail: item.studentEmail,
      });
    }

    // Ensure test accessMode enables invite enforcement if currently "open" or "pin"
    let nextMode = testDoc.accessMode || TEACHER_ACCESS_MODES.OPEN;
    if (nextMode === TEACHER_ACCESS_MODES.OPEN) nextMode = TEACHER_ACCESS_MODES.INVITE;
    else if (nextMode === TEACHER_ACCESS_MODES.PIN) nextMode = TEACHER_ACCESS_MODES.INVITE_PIN;

    const modePatch = { accessMode: nextMode, updatedAt: nowMs };
    if (batch) {
      batch.set(testRef, modePatch, { merge: true });
      await batch.commit();
    } else {
      ops.push(testRef.set(modePatch, { merge: true }));
      await Promise.all(ops);
    }

    if (testDoc.shareCode) {
      await Promise.all([
        db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(testDoc.shareCode).set(modePatch, { merge: true }).catch(() => {}),
        db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId).set(modePatch, { merge: true }).catch(() => {}),
      ]);
    }

    return {
      status: 200,
      body: { ok: true, action: "create", accessMode: nextMode, created },
    };
  }

  if (action === "revoke" || action === "regenerate") {
    const inviteId = cleanPlainText(body?.inviteId || "", { maxLen: 64 });
    if (!inviteId || !isValidSafeDocId(inviteId)) {
      return { status: 400, body: { error: "Valid inviteId is required." } };
    }
    const invRef = invitesCol.doc(inviteId);
    const invSnap = await invRef.get();
    if (!invSnap.exists) {
      return { status: 404, body: { error: "Invite not found." } };
    }
    const invDoc = invSnap.data() || {};
    if (invDoc.testId !== testId || invDoc.ownerUid !== uid) {
      return { status: 403, body: { error: "Permission denied for this invite." } };
    }

    if (action === "revoke") {
      if (invDoc.status === "consumed") {
        return { status: 400, body: { error: "Used invite cannot be revoked retroactively." } };
      }
      await invRef.set({ status: "revoked", revokedAt: nowMs }, { merge: true });
      return { status: 200, body: { ok: true, action: "revoke", inviteId } };
    }

    // action === "regenerate"
    if (invDoc.status === "consumed") {
      return { status: 400, body: { error: "Used invite cannot be regenerated. Reset the student's attempt instead." } };
    }
    const plainCode = generateInviteCode(12);
    const inviteHash = hashInviteCode(plainCode);
    const codeHint = `****${plainCode.slice(-4)}`;
    await invRef.set(
      {
        inviteHash,
        codeHint,
        status: "active",
        revokedAt: null,
        regeneratedAt: nowMs,
      },
      { merge: true }
    );
    return {
      status: 200,
      body: {
        ok: true,
        action: "regenerate",
        invite: {
          inviteId,
          code: plainCode,
          codeHint,
          studentName: invDoc.studentName || "",
          studentEmail: invDoc.studentEmail || "",
        },
      },
    };
  }

  if (action === "set_pin" || action === "clear_pin" || action === "set_access_mode") {
    const curMode = testDoc.accessMode || TEACHER_ACCESS_MODES.OPEN;
    const closesAt = Number(testDoc.window?.closesAt) || (nowMs + 24 * 60 * 60 * 1000);
    const opensAt = Number(testDoc.window?.opensAt) || nowMs;

    if (action === "clear_pin") {
      const nextMode = curMode === TEACHER_ACCESS_MODES.INVITE_PIN ? TEACHER_ACCESS_MODES.INVITE : TEACHER_ACCESS_MODES.OPEN;
      const patch = {
        accessMode: nextMode,
        pinConfig: { hasPin: false, pinHash: "", deadlineAt: null, updatedAt: nowMs },
        updatedAt: nowMs,
      };
      await Promise.all([
        testRef.set(patch, { merge: true }),
        db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId).set({ accessMode: nextMode, pinHash: "", pinDeadlineAt: null, updatedAt: nowMs }, { merge: true }).catch(() => {}),
        testDoc.shareCode ? db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(testDoc.shareCode).set({ accessMode: nextMode, updatedAt: nowMs }, { merge: true }).catch(() => {}) : Promise.resolve(),
      ]);
      return { status: 200, body: { ok: true, action: "clear_pin", accessMode: nextMode } };
    }

    if (action === "set_access_mode") {
      const allowed = new Set(Object.values(TEACHER_ACCESS_MODES));
      const requested = String(body?.accessMode || "").toLowerCase();
      if (!allowed.has(requested)) {
        return { status: 400, body: { error: "Invalid accessMode." } };
      }
      if ((requested === TEACHER_ACCESS_MODES.PIN || requested === TEACHER_ACCESS_MODES.INVITE_PIN) && !testDoc.pinConfig?.hasPin) {
        return { status: 400, body: { error: "Set a Live PIN first before enabling PIN access mode." } };
      }
      const patch = { accessMode: requested, updatedAt: nowMs };
      await Promise.all([
        testRef.set(patch, { merge: true }),
        db.collection(TEACHER_COLLECTIONS.PAPERS).doc(testId).set(patch, { merge: true }).catch(() => {}),
        testDoc.shareCode ? db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(testDoc.shareCode).set(patch, { merge: true }).catch(() => {}) : Promise.resolve(),
      ]);
      return { status: 200, body: { ok: true, action: "set_access_mode", accessMode: requested } };
    }

    // action === "set_pin"
    const cleanPin = sanitizeLivePin(body?.pin);
    if (!cleanPin) {
      return { status: 400, body: { error: "Live PIN must be 4 to 8 letters or digits." } };
    }
    const pinHash = hashLivePin(cleanPin);
    const rawDeadline = Number(body?.pinDeadlineAt ?? closesAt);
    const pinDeadlineAt = Number.isFinite(rawDeadline)
      ? Math.max(Math.min(opensAt, nowMs) + 60 * 1000, Math.min(closesAt, rawDeadline))
      : closesAt;
    const nextMode =
      curMode === TEACHER_ACCESS_MODES.INVITE || curMode === TEACHER_ACCESS_MODES.INVITE_PIN
        ? TEACHER_ACCESS_MODES.INVITE_PIN
        : TEACHER_ACCESS_MODES.PIN;

    const patch = {
      accessMode: nextMode,
      pinConfig: { hasPin: true, pinHash, deadlineAt: pinDeadlineAt, updatedAt: nowMs },
      updatedAt: nowMs,
    };
    await Promise.all([
      testRef.set(patch, { merge: true }),
      db
        .collection(TEACHER_COLLECTIONS.PAPERS)
        .doc(testId)
        .set({ accessMode: nextMode, pinHash, pinDeadlineAt, updatedAt: nowMs }, { merge: true })
        .catch(() => {}),
      testDoc.shareCode
        ? db.collection(TEACHER_COLLECTIONS.SHARE_CODES).doc(testDoc.shareCode).set({ accessMode: nextMode, updatedAt: nowMs }, { merge: true }).catch(() => {})
        : Promise.resolve(),
    ]);

    return {
      status: 200,
      body: { ok: true, action: "set_pin", accessMode: nextMode, pinDeadlineAt },
    };
  }

  return { status: 400, body: { error: "Invalid action. Supported: create, revoke, regenerate, set_pin, clear_pin, set_access_mode." } };
    },
  });
}

export default async function handler(req, res) {
  const method = String(req.method || "").toUpperCase();
  if (method !== "GET" && method !== "POST") {
    return sendJson(res, 405, { error: "Method Not Allowed." });
  }
  const auth = await authenticateTeacher(req, res, { allowedMethod: method, maxBodyBytes: 64 * 1024 });
  if (!auth.ok) return;

  const { db, uid, query, body, corsHeaders } = auth;
  const out = await runTeacherInvites({
    db,
    uid,
    method,
    headers: req.headers || {},
    query: query || {},
    body: body || {},
    nowMs: Date.now(),
  });
  return sendJson(res, out.status, out.body, {
    ...corsHeaders,
    "Cache-Control": "no-store",
  });
}

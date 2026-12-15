import { authenticateRequest, hasRecentAuthTime, isAdminIdentity, sendJson } from "../_lib/auth.js";
import { isValidFirestoreDocId } from "../_lib/http.js";
import { validateTestimonialInput } from "../../js/feedback-validation.js";
import { runWithIdempotency } from "../_lib/idempotency.js";

function projectAdminTestimonial(docId, data = {}) {
  return {
    id: String(docId || data.id || ""),
    name: String(data.name || ""),
    role: String(data.role || "Aspirant"),
    exam: String(data.exam || "all"),
    achievement: String(data.achievement || ""),
    message: String(data.message || ""),
    rating: Number(data.rating) || 5,
    visible: Boolean(data.visible),
    order: Number(data.order) || 1,
    consentConfirmed: Boolean(data.consentConfirmed),
    sourceFeedbackId: data.sourceFeedbackId || null,
    createdAt: Number(data.createdAt) || 0,
    updatedAt: Number(data.updatedAt) || Number(data.createdAt) || 0,
  };
}

export async function handleAdminTestimonialsWithDeps(
  db,
  method,
  { query = {}, body = {}, adminEmail = "", headers = {}, nowMs = Date.now() } = {}
) {
  if (!db) return { statusCode: 500, body: { error: "Database unavailable." } };

  if (method === "GET") {
    const snap = await db.collection("testimonials").orderBy("order", "asc").limit(100).get();
    const items = (snap?.docs || [])
      .map((doc) => projectAdminTestimonial(doc.id, doc.data() || {}))
      .sort((a, b) => (a.order - b.order) || (b.createdAt - a.createdAt));

    return {
      statusCode: 200,
      body: {
        ok: true,
        items,
        maxHomeVisible: 12,
      },
    };
  }

  if (method === "POST") {
    const idemOut = await runWithIdempotency({
      db,
      collectionName: "idempotencyKeys",
      uid: adminEmail || "admin",
      route: "admin-testimonials-post",
      headers,
      body: body || {},
      payloadForHash: body || {},
      nowMs,
      executeFn: async () => {
        const existingSnap = await db.collection("testimonials").orderBy("order", "asc").limit(100).get();
        const existingDocs = existingSnap?.docs || [];
        const maxOrder = existingDocs.reduce((max, d) => {
          const ord = Number(d.data()?.order) || 0;
          return ord > max ? ord : max;
        }, 0);

        const payload = {
          ...body,
          order: body?.order !== undefined && body?.order !== null && body?.order !== "" ? body.order : maxOrder + 1,
        };

        const validated = validateTestimonialInput(payload);
        if (!validated.ok) {
          return { status: 400, body: { error: validated.error } };
        }

        const docRef = db.collection("testimonials").doc();
        const record = {
          id: docRef.id,
          ...validated.value,
          createdAt: nowMs,
          updatedAt: nowMs,
          updatedBy: adminEmail || null,
        };

        await docRef.set(record);

        if (validated.value.sourceFeedbackId) {
          try {
            const fbRef = db.collection("feedback").doc(validated.value.sourceFeedbackId);
            const fbSnap = await fbRef.get();
            if (fbSnap.exists) {
              await fbRef.update({
                featuredTestimonialId: docRef.id,
                status: "read",
                updatedAt: nowMs,
              });
            }
          } catch {
            // Non-fatal cross-link update
          }
        }

        return {
          status: 201,
          body: {
            ok: true,
            item: projectAdminTestimonial(docRef.id, record),
          },
        };
      },
    });
    return { statusCode: idemOut.status, body: idemOut.body };
  }

  if (method === "PATCH") {
    if (body?.action === "reorder") {
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0 || items.length > 100) {
        return { statusCode: 400, body: { error: "Provide 1 to 100 items to reorder." } };
      }

      const batch = db.batch();
      for (const entry of items) {
        const id = String(entry?.id || "").trim();
        const order = Number(entry?.order);
        if (!isValidFirestoreDocId(id) || !Number.isInteger(order) || order < 0 || order > 9999) {
          return { statusCode: 400, body: { error: "Invalid reorder item ID or order value." } };
        }
        batch.update(db.collection("testimonials").doc(id), { order, updatedAt: nowMs });
      }
      await batch.commit();
      return { statusCode: 200, body: { ok: true, reordered: items.length } };
    }

    const id = String(body?.id || "").trim();
    if (!isValidFirestoreDocId(id)) return { statusCode: 400, body: { error: "Valid Testimonial ID is required." } };

    const ref = db.collection("testimonials").doc(id);
    const snap = await ref.get();
    if (!snap.exists) return { statusCode: 404, body: { error: "Testimonial not found." } };

    const existing = snap.data() || {};
    const keys = Object.keys(body).filter((k) => k !== "id");

    // Fast visibility toggle if only `visible` is sent on an already-consented card
    if (keys.length === 1 && keys[0] === "visible") {
      if (Boolean(body.visible) && !existing.consentConfirmed) {
        return {
          statusCode: 400,
          body: { error: "Cannot publish a testimonial without confirmed consent." },
        };
      }
      const nextVisible = Boolean(body.visible);
      await ref.update({ visible: nextVisible, updatedAt: nowMs, updatedBy: adminEmail || null });
      return {
        statusCode: 200,
        body: {
          ok: true,
          item: projectAdminTestimonial(id, { ...existing, visible: nextVisible, updatedAt: nowMs }),
        },
      };
    }

    const merged = {
      name: body.name !== undefined ? body.name : existing.name,
      role: body.role !== undefined ? body.role : existing.role,
      exam: body.exam !== undefined ? body.exam : existing.exam,
      achievement: body.achievement !== undefined ? body.achievement : existing.achievement,
      message: body.message !== undefined ? body.message : existing.message,
      rating: body.rating !== undefined ? body.rating : existing.rating,
      visible: body.visible !== undefined ? body.visible : existing.visible,
      order: body.order !== undefined ? body.order : existing.order,
      consentConfirmed:
        body.consentConfirmed !== undefined ? body.consentConfirmed : existing.consentConfirmed,
      sourceFeedbackId:
        body.sourceFeedbackId !== undefined ? body.sourceFeedbackId : existing.sourceFeedbackId,
    };

    const validated = validateTestimonialInput(merged);
    if (!validated.ok) {
      return { statusCode: 400, body: { error: validated.error } };
    }

    const updated = {
      ...existing,
      ...validated.value,
      updatedAt: nowMs,
      updatedBy: adminEmail || null,
    };
    await ref.set(updated);

    return {
      statusCode: 200,
      body: {
        ok: true,
        item: projectAdminTestimonial(id, updated),
      },
    };
  }

  if (method === "DELETE") {
    const id = String(query?.id || body?.id || "").trim();
    if (!isValidFirestoreDocId(id)) return { statusCode: 400, body: { error: "Valid Testimonial ID is required." } };

    const ref = db.collection("testimonials").doc(id);
    const snap = await ref.get();
    if (!snap.exists) return { statusCode: 404, body: { error: "Testimonial not found." } };

    await ref.delete();
    return { statusCode: 200, body: { ok: true, id, deleted: true } };
  }

  return { statusCode: 405, body: { error: "Method not allowed." } };
}

export default async function handler(req, res) {
  const auth = await authenticateRequest(req, res, {
    allowedMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    maxBodyBytes: 16384,
    checkRevoked: true,
  });
  if (!auth.ok) return;

  const { db, email, method, query, body, token, corsHeaders } = auth;
  if (!isAdminIdentity(auth)) {
    return sendJson(res, 403, { error: "Admin access required." }, corsHeaders);
  }
  if ((method === "POST" || method === "PATCH" || method === "DELETE") && !hasRecentAuthTime(token, 1800)) {
    return sendJson(
      res,
      401,
      { error: "Recent sign-in required to manage testimonials.", code: "auth/requires-recent-login" },
      corsHeaders
    );
  }

  try {
    const result = await handleAdminTestimonialsWithDeps(db, method, {
      query: query || {},
      body: body || {},
      adminEmail: email || "",
      headers: req.headers || {},
    });
    return sendJson(res, result.statusCode, result.body, corsHeaders);
  } catch (err) {
    console.error("admin-testimonials error:", err?.message || "unknown");
    return sendJson(res, 500, { error: err?.message || "Failed to process testimonials request." }, corsHeaders);
  }
}

import { isValidFirestoreDocId, readJsonBody, sendJson } from "../../../api/_lib/http.js";
import { verifyAdmin } from "../auth.js";
import { TaxonomyCreateSchema, TaxonomyUpdateSchema, TAXONOMY_KINDS } from "../schemas.js";
import { listTaxonomy, upsertTaxonomyItem, deleteTaxonomyItem } from "../kb.js";
import { slugifyTaxonomy } from "../../shared/syllabus.js";

const VALID_KINDS = [...TAXONOMY_KINDS];
const VALID_KIND_SET = new Set(VALID_KINDS);

function resolveKind(ctx, body = {}) {
  return String(
    ctx.params?.kind ||
      ctx.query?.kind ||
      ctx.query?.type ||
      ctx.query?.collection ||
      body?.kind ||
      body?.type ||
      body?.collection ||
      ""
  )
    .trim()
    .toLowerCase();
}

export async function handleAdminTaxonomy(req, res, ctx) {
  const auth = await verifyAdmin(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 403, { error: auth.error || "Forbidden." }, ctx.corsHeaders);
  }

  if (ctx.method === "GET") {
    const requested = resolveKind(ctx) || "all";
    if (requested !== "all" && !VALID_KIND_SET.has(requested)) {
      return sendJson(res, 400, { error: `Invalid taxonomy kind: ${requested}` }, ctx.corsHeaders);
    }

    const filter = ctx.query?.examId ? { examId: String(ctx.query.examId) } : {};

    if (requested === "all") {
      const entries = await Promise.all(
        VALID_KINDS.map(async (k) => [k, await listTaxonomy(auth.db, k, filter).catch(() => [])])
      );
      const taxonomy = Object.fromEntries(entries);
      return sendJson(res, 200, { ok: true, taxonomy, ...taxonomy }, ctx.corsHeaders);
    }

    const items = await listTaxonomy(auth.db, requested, filter);
    return sendJson(res, 200, { ok: true, kind: requested, items, [requested]: items }, ctx.corsHeaders);
  }

  let body = {};
  if (ctx.method === "DELETE") {
    const parsed = await readJsonBody(req).catch(() => ({ ok: true, body: {} }));
    if (parsed.ok && parsed.body && typeof parsed.body === "object") {
      body = parsed.body;
    }
    const kind = resolveKind(ctx, body);
    if (!VALID_KIND_SET.has(kind)) {
      return sendJson(
        res,
        400,
        { error: `Specify a valid taxonomy kind: ${VALID_KINDS.join(", ")}.` },
        ctx.corsHeaders
      );
    }
    const id = String(ctx.params?.id || ctx.query?.id || body.id || "").trim();
    if (!isValidFirestoreDocId(id)) {
      return sendJson(res, 400, { error: "Valid taxonomy entry id is required." }, ctx.corsHeaders);
    }
    const deleted = await deleteTaxonomyItem(auth.db, kind, id);
    if (!deleted) {
      return sendJson(res, 404, { error: "Taxonomy item not found." }, ctx.corsHeaders);
    }
    return sendJson(res, 200, { ok: true, deleted: true, kind, id }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const kind = resolveKind(ctx, body);
  if (!VALID_KIND_SET.has(kind)) {
    return sendJson(
      res,
      400,
      { error: `Specify a valid taxonomy kind: ${VALID_KINDS.join(", ")}.` },
      ctx.corsHeaders
    );
  }

  if (ctx.method === "POST") {
    const check = TaxonomyCreateSchema.safeParse({ ...body, kind });
    if (!check.success) {
      return sendJson(
        res,
        400,
        {
          error: "Invalid taxonomy entry.",
          issues: (check.error?.issues || []).map((i) => ({ path: i.path?.join?.(".") || "", message: i.message })),
        },
        ctx.corsHeaders
      );
    }
    const data = check.data;
    const id = data.id || slugifyTaxonomy(data.name) || `${kind}_${Date.now().toString(36)}`;
    if (!isValidFirestoreDocId(id)) {
      return sendJson(res, 400, { error: "Invalid taxonomy ID." }, ctx.corsHeaders);
    }
    const saved = await upsertTaxonomyItem(auth.db, kind, id, {
      ...data,
      createdBy: auth.uid,
      updatedBy: auth.uid,
    });
    return sendJson(res, 201, { ok: true, kind, item: saved }, ctx.corsHeaders);
  }

  // PATCH
  const id = String(ctx.params?.id || body.id || ctx.query?.id || "").trim();
  if (!isValidFirestoreDocId(id)) {
    return sendJson(res, 400, { error: "Valid taxonomy entry id is required." }, ctx.corsHeaders);
  }
  const check = TaxonomyUpdateSchema.safeParse({ ...body, kind, id });
  if (!check.success) {
    return sendJson(
      res,
      400,
      {
        error: "Invalid taxonomy update.",
        issues: (check.error?.issues || []).map((i) => ({ path: i.path?.join?.(".") || "", message: i.message })),
      },
      ctx.corsHeaders
    );
  }
  const saved = await upsertTaxonomyItem(auth.db, kind, id, {
    ...check.data,
    updatedBy: auth.uid,
  });
  return sendJson(res, 200, { ok: true, kind, item: saved }, ctx.corsHeaders);
}

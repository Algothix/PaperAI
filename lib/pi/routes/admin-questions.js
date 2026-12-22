import { isValidFirestoreDocId, readJsonBody, sendJson } from "../../../api/_lib/http.js";
import { verifyAdmin } from "../auth.js";
import {
  AdminQuestionCreateSchema,
  AdminQuestionUpdateSchema,
  BulkActionSchema,
  fromQbpRecord,
  normalizeQuestionDoc,
} from "../schemas.js";
import {
  KB_COLLECTIONS,
  listQuestionsAdmin,
  getKbKpiCounts,
  getQuestionById,
  createQuestion,
  updateQuestion,
  archiveQuestion,
  hardDeleteQuestion,
  promoteQuestionToBank,
  bulkUpdateQuestions,
  batchImportQuestions,
  exportQuestions,
} from "../kb.js";
import { verifyQuestionBatch } from "../verify.js";

/**
 * RFC-4180 CSV cell escaper with formula injection neutralization
 * (prefixes leading whitespace or = + - @ \t \r formulas with a single quote).
 */
export function csvEscapeCell(raw) {
  const s = String(raw ?? "");
  const safe = /^[ \t]*[=+\-@\t\r]/.test(s) || /\n[ \t]*[=+\-@]/.test(s)
    ? `'${s.replace(/\r?\n/g, " ")}`
    : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

function parseCsvRows(csvText = "") {
  const src = String(csvText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim().length > 0)) rows.push(row);
  return rows;
}

function parseImportRecords(format, rawContent, itemsArray) {
  if (Array.isArray(itemsArray)) return { ok: true, records: itemsArray };
  const fmt = String(format || "json").toLowerCase();
  const text = String(rawContent || "").trim();
  if (!text) return { ok: true, records: [] };

  if (fmt === "jsonl") {
    const records = [];
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      try {
        records.push(JSON.parse(lines[i]));
      } catch {
        return { ok: false, error: `Invalid JSONL on line ${i + 1}.` };
      }
    }
    return { ok: true, records };
  }

  if (fmt === "csv") {
    const rows = parseCsvRows(text);
    if (rows.length < 2) return { ok: true, records: [] };
    const headers = rows[0].map((h) => h.trim());
    const records = [];
    for (let r = 1; r < rows.length; r++) {
      const obj = {};
      for (let c = 0; c < headers.length; c++) {
        obj[headers[c]] = rows[r][c] ?? "";
      }
      if (typeof obj.options === "string" && obj.options.includes("|")) {
        obj.options = obj.options.split("|").map((x) => x.trim()).filter(Boolean);
      } else if (obj.optionA || obj.optionB) {
        obj.options = [obj.optionA, obj.optionB, obj.optionC, obj.optionD].filter((x) => x !== undefined && x !== "");
      }
      if (typeof obj.examIds === "string" && obj.examIds.trim()) {
        obj.examIds = obj.examIds.split(/[,|]/).map((x) => x.trim()).filter(Boolean);
      }
      if (typeof obj.conceptIds === "string" && obj.conceptIds.trim()) {
        obj.conceptIds = obj.conceptIds.split(/[,|]/).map((x) => x.trim()).filter(Boolean);
      }
      if (typeof obj.tags === "string" && obj.tags.trim()) {
        obj.tags = obj.tags.split(/[,|]/).map((x) => x.trim()).filter(Boolean);
      }
      records.push(obj);
    }
    return { ok: true, records };
  }

  try {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.questions)
      ? parsed.questions
      : Array.isArray(parsed?.items)
      ? parsed.items
      : Array.isArray(parsed?.records)
      ? parsed.records
      : [parsed];
    return { ok: true, records: list };
  } catch {
    return { ok: false, error: `Invalid ${fmt.toUpperCase()} payload.` };
  }
}

function buildCsvExport(rows) {
  const headers = [
    "id",
    "bankType",
    "questionType",
    "stem",
    "options",
    "answer",
    "numericTolerance",
    "solution",
    "examIds",
    "subjectId",
    "chapterId",
    "conceptIds",
    "classLevel",
    "difficulty",
    "publicationStatus",
    "verificationStatus",
    "isPyq",
    "pyqYear",
    "tags",
    "reportCount",
  ];
  const lines = [headers.map(csvEscapeCell).join(",")];
  for (const q of rows) {
    lines.push(
      [
        q.id ?? "",
        q.bankType ?? "official_bank",
        q.questionType ?? "",
        q.stem ?? q.question ?? "",
        Array.isArray(q.options)
          ? q.options.map((o) => (typeof o === "object" && o !== null ? o.text ?? "" : String(o ?? ""))).join(" | ")
          : "",
        Array.isArray(q.answer) ? q.answer.join(",") : q.answer ?? q.correctAnswer ?? "",
        q.numericTolerance ?? "",
        q.solution ?? q.explanation ?? "",
        Array.isArray(q.examIds) ? q.examIds.join(",") : "",
        q.subjectId ?? "",
        q.chapterId ?? "",
        Array.isArray(q.conceptIds) ? q.conceptIds.join(",") : "",
        q.classLevel ?? "",
        q.difficulty ?? "",
        q.publicationStatus ?? "",
        q.verification?.status ?? "",
        Boolean(q.isPyq),
        q.pyqYear ?? "",
        Array.isArray(q.tags) ? q.tags.join(",") : "",
        q.stats?.reportCount ?? q.reportCount ?? 0,
      ]
        .map(csvEscapeCell)
        .join(",")
    );
  }
  return lines.join("\n");
}

function parseListFilters(query = {}) {
  const pageRaw = Number(query.page);
  const limitRaw = Number(query.limit ?? query.pageSize);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.round(limitRaw))) : 25;
  const page = Number.isFinite(pageRaw) ? Math.max(1, Math.round(pageRaw)) : 1;
  const offset = query.offset !== undefined ? Math.max(0, Number(query.offset) || 0) : (page - 1) * limit;
  const sort = String(query.sort || "newest").trim() || "newest";
  const cursor = query.cursor ? String(query.cursor).trim() : null;

  return {
    filters: {
      collection: String(query.collection || "").trim() || undefined,
      search: String(query.search || query.q || "").trim() || undefined,
      bankType:
        query.bankType && query.bankType !== "all"
          ? String(query.bankType).trim()
          : query.bank && query.bank !== "all"
          ? String(query.bank).trim()
          : undefined,
      examId: String(query.examId || query.exam || "").trim() || undefined,
      subjectId: String(query.subjectId || query.subject || "").trim() || undefined,
      chapterId: String(query.chapterId || query.chapter || "").trim() || undefined,
      conceptId: String(query.conceptId || query.concept || "").trim() || undefined,
      difficulty: String(query.difficulty || "").trim() || undefined,
      questionType: String(query.questionType || query.type || "").trim() || undefined,
      publicationStatus: String(query.publicationStatus || query.status || "").trim() || undefined,
      isPyq: query.isPyq === "true" ? true : query.isPyq === "false" ? false : undefined,
    },
    limit,
    offset,
    page,
    sort,
    cursor,
  };
}

function sendRawFile(res, corsHeaders, bodyStr, contentType, filename) {
  if (typeof res.setHeader === "function") {
    for (const [k, v] of Object.entries(corsHeaders || {})) res.setHeader(k, v);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "no-store");
  }
  if (typeof res.status === "function" && typeof res.send === "function") {
    return res.status(200).send(bodyStr);
  }
  res.statusCode = 200;
  if (typeof res.end === "function") return res.end(bodyStr);
  res.body = bodyStr;
  return res;
}

export async function handleAdminQuestionsCollection(req, res, ctx) {
  const auth = await verifyAdmin(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 403, { error: auth.error || "Forbidden." }, ctx.corsHeaders);
  }

  if (ctx.method === "GET") {
    const { filters, limit, offset, page, sort, cursor } = parseListFilters(ctx.query || {});
    const includeKpis = ctx.query?.kpis !== "false";
    const [listing, kpis] = await Promise.all([
      listQuestionsAdmin(auth.db, filters, { limit, offset, sort, cursor }),
      includeKpis ? getKbKpiCounts(auth.db).catch(() => null) : Promise.resolve(null),
    ]);
    return sendJson(
      res,
      200,
      {
        ok: true,
        ...listing,
        questions: listing.items,
        page,
        pageSize: limit,
        ...(kpis ? { kpis } : {}),
      },
      ctx.corsHeaders
    );
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) {
    return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
  }

  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const normalized = normalizeQuestionDoc(body, { createdBy: auth.uid, updatedBy: auth.uid });
  const check = AdminQuestionCreateSchema.safeParse(normalized);
  if (!check.success) {
    return sendJson(
      res,
      400,
      {
        error: "Invalid question data.",
        issues: (check.error?.issues || []).map((i) => ({ path: i.path?.join?.(".") || "", message: i.message })),
      },
      ctx.corsHeaders
    );
  }

  const collection = body.bankTarget === "variant" || body.bankType === "variant"
    ? KB_COLLECTIONS.QUESTION_VARIANTS
    : KB_COLLECTIONS.QUESTIONS;

  const created = await createQuestion(auth.db, check.data, {
    actorUid: auth.uid,
    collection,
  });

  return sendJson(res, 201, { ok: true, question: created, id: created?.id }, ctx.corsHeaders);
}

export async function handleAdminQuestionItem(req, res, ctx) {
  const auth = await verifyAdmin(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 403, { error: auth.error || "Forbidden." }, ctx.corsHeaders);
  }

  const id = String(ctx.params?.id || "").trim();
  if (!isValidFirestoreDocId(id)) {
    return sendJson(res, 400, { error: "Invalid question ID." }, ctx.corsHeaders);
  }

  const requestedCol =
    ctx.query?.bankType === "variant" || ctx.query?.bank === "variant"
      ? KB_COLLECTIONS.QUESTION_VARIANTS
      : KB_COLLECTIONS.QUESTIONS;
  const fallbackCol =
    requestedCol === KB_COLLECTIONS.QUESTIONS ? KB_COLLECTIONS.QUESTION_VARIANTS : KB_COLLECTIONS.QUESTIONS;

  if (ctx.method === "GET") {
    let item = await getQuestionById(auth.db, id, requestedCol);
    if (!item) item = await getQuestionById(auth.db, id, fallbackCol);
    if (!item) return sendJson(res, 404, { error: "Question not found." }, ctx.corsHeaders);
    return sendJson(res, 200, { ok: true, question: item }, ctx.corsHeaders);
  }

  if (ctx.method === "PATCH") {
    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);
    }
    const check = AdminQuestionUpdateSchema.safeParse(parsed.body || {});
    if (!check.success) {
      return sendJson(
        res,
        400,
        {
          error: "Invalid question update.",
          issues: (check.error?.issues || []).map((i) => ({ path: i.path?.join?.(".") || "", message: i.message })),
        },
        ctx.corsHeaders
      );
    }
    let updated = await updateQuestion(auth.db, id, check.data, {
      actorUid: auth.uid,
      collection: requestedCol,
    });
    if (!updated) {
      updated = await updateQuestion(auth.db, id, check.data, {
        actorUid: auth.uid,
        collection: fallbackCol,
      });
    }
    if (!updated) return sendJson(res, 404, { error: "Question not found." }, ctx.corsHeaders);
    return sendJson(res, 200, { ok: true, question: updated }, ctx.corsHeaders);
  }

  // DELETE: soft archive by default, ?hard=true for permanent deletion
  const isHard = String(ctx.query?.hard || "").toLowerCase() === "true";
  if (isHard) {
    let deleted = await hardDeleteQuestion(auth.db, id, { collection: requestedCol });
    if (!deleted) deleted = await hardDeleteQuestion(auth.db, id, { collection: fallbackCol });
    if (!deleted) return sendJson(res, 404, { error: "Question not found." }, ctx.corsHeaders);
    return sendJson(res, 200, { ok: true, deleted: true, hard: true, id }, ctx.corsHeaders);
  }

  const archived = await archiveQuestion(auth.db, id, { actorUid: auth.uid });
  if (!archived) {
    const archivedVar = await updateQuestion(
      auth.db,
      id,
      { publicationStatus: "archived" },
      { actorUid: auth.uid, collection: KB_COLLECTIONS.QUESTION_VARIANTS }
    );
    if (!archivedVar) return sendJson(res, 404, { error: "Question not found." }, ctx.corsHeaders);
    return sendJson(res, 200, { ok: true, archived: true, hard: false, id, question: archivedVar }, ctx.corsHeaders);
  }
  return sendJson(res, 200, { ok: true, archived: true, hard: false, id, question: archived }, ctx.corsHeaders);
}

export async function handleAdminQuestionsPromote(req, res, ctx) {
  const auth = await verifyAdmin(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 403, { error: auth.error || "Forbidden." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);

  const id = String(parsed.body?.id || parsed.body?.variantId || "").trim();
  if (!isValidFirestoreDocId(id)) {
    return sendJson(res, 400, { error: "Valid question/variant id is required." }, ctx.corsHeaders);
  }

  const promoted = await promoteQuestionToBank(auth.db, id, {
    actorUid: auth.uid,
    bankType: parsed.body?.bankType || "official_bank",
  });

  if (!promoted) {
    return sendJson(res, 404, { error: "Question or variant not found." }, ctx.corsHeaders);
  }
  return sendJson(
    res,
    200,
    {
      ok: true,
      id: promoted.id,
      masterId: promoted.masterId,
      alreadyPromoted: Boolean(promoted.alreadyPromoted),
      question: promoted.question,
    },
    ctx.corsHeaders
  );
}

export async function handleAdminQuestionsBulk(req, res, ctx) {
  const auth = await verifyAdmin(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 403, { error: auth.error || "Forbidden." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);

  const check = BulkActionSchema.safeParse(parsed.body || {});
  if (!check.success) {
    return sendJson(
      res,
      400,
      {
        error: "Invalid bulk action payload.",
        issues: (check.error?.issues || []).map((i) => ({ path: i.path?.join?.(".") || "", message: i.message })),
      },
      ctx.corsHeaders
    );
  }

  const { action, ids, ...opts } = check.data;
  const collectionOpt = parsed.body?.collection ? String(parsed.body.collection).trim() : undefined;

  if (action === "promote") {
    const validIds = [...new Set(ids.map((x) => String(x).trim()).filter(isValidFirestoreDocId))];
    if (validIds.length === 0) {
      return sendJson(res, 400, { error: "Provide at least one valid document id to promote." }, ctx.corsHeaders);
    }
    const bankType = opts.bankType && opts.bankType !== "variant" ? opts.bankType : "official_bank";
    const promotedIds = [];
    const alreadyPromotedIds = [];
    const CHUNK = 20;
    for (let i = 0; i < validIds.length; i += CHUNK) {
      const slice = validIds.slice(i, i + CHUNK);
      const outcomes = await Promise.all(
        slice.map((qid) => promoteQuestionToBank(auth.db, qid, { actorUid: auth.uid, bankType }))
      );
      for (const out of outcomes) {
        if (!out) continue;
        promotedIds.push(out.masterId || out.id);
        if (out.alreadyPromoted) alreadyPromotedIds.push(out.masterId || out.id);
      }
    }
    return sendJson(
      res,
      200,
      {
        ok: true,
        action,
        requested: validIds.length,
        committed: promotedIds.length,
        promotedIds,
        alreadyPromotedIds,
      },
      ctx.corsHeaders
    );
  }

  const result = await bulkUpdateQuestions(auth.db, action, ids, {
    ...opts,
    ...(collectionOpt ? { collection: collectionOpt } : {}),
    actorUid: auth.uid,
  });
  return sendJson(res, 200, { ok: true, ...result }, ctx.corsHeaders);
}

const MAX_ADMIN_VERIFY_BATCH = 10;

export async function handleAdminQuestionsVerify(req, res, ctx) {
  const auth = await verifyAdmin(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 403, { error: auth.error || "Forbidden." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req);
  if (!parsed.ok) return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);

  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  let targets = Array.isArray(body.questions) ? body.questions.slice(0, MAX_ADMIN_VERIFY_BATCH) : [];
  if (targets.length === 0 && body.question) {
    targets = [body.question];
  }
  if (targets.length === 0 && Array.isArray(body.ids)) {
    const ids = body.ids.slice(0, MAX_ADMIN_VERIFY_BATCH).filter(isValidFirestoreDocId);
    const loaded = await Promise.all(
      ids.map(async (id) => (await getQuestionById(auth.db, id)) || getQuestionById(auth.db, id, KB_COLLECTIONS.QUESTION_VARIANTS))
    );
    targets = loaded.filter(Boolean);
  }

  if (targets.length === 0) {
    return sendJson(res, 400, { error: "Provide question(s) or ids to verify." }, ctx.corsHeaders);
  }

  const result = await verifyQuestionBatch(targets, {
    db: body.persistOutcomes === true ? auth.db : null,
    skipStage2: body.runBlindSolver === false,
  });

  return sendJson(res, 200, { ok: true, ...result }, ctx.corsHeaders);
}

export async function handleAdminQuestionsImport(req, res, ctx) {
  const auth = await verifyAdmin(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 403, { error: auth.error || "Forbidden." }, ctx.corsHeaders);
  }

  const parsed = await readJsonBody(req, { maxBodyBytes: 2 * 1024 * 1024 });
  if (!parsed.ok) return sendJson(res, parsed.status || 400, { error: parsed.error }, ctx.corsHeaders);

  const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};
  const format = String(body.format || "json").toLowerCase();
  const dryRun = body.dryRun !== false;
  const target = body.target === KB_COLLECTIONS.QUESTIONS ? KB_COLLECTIONS.QUESTIONS : KB_COLLECTIONS.QUESTION_VARIANTS;

  const parsedRecords = parseImportRecords(format, body.content ?? body.data, body.records || body.items);
  if (!parsedRecords.ok) {
    return sendJson(res, 400, { error: parsedRecords.error }, ctx.corsHeaders);
  }

  const records = parsedRecords.records;
  const validItems = [];
  const errors = [];

  for (let i = 0; i < records.length; i++) {
    const raw = records[i];
    const mapped =
      format === "qbp" || (raw && typeof raw === "object" && (raw.question !== undefined || raw.correctAnswer !== undefined))
        ? fromQbpRecord(raw, {
            examId: body.defaultExamId || "jee_main",
            bankType: body.defaultBankType || "qbp_import",
            publicationStatus: body.defaultStatus || "pending_review",
          })
        : normalizeQuestionDoc(raw, {
            examId: body.defaultExamId || "jee_main",
            bankType: body.defaultBankType || "qbp_import",
            publicationStatus: body.defaultStatus || "pending_review",
          });

    if (mapped.id && !isValidFirestoreDocId(mapped.id)) {
      errors.push({
        row: i + 1,
        reasons: ["id: Invalid document ID."],
      });
      continue;
    }

    const check = AdminQuestionCreateSchema.safeParse(mapped);
    if (!check.success) {
      errors.push({
        row: i + 1,
        reasons: (check.error?.issues || []).map((iss) => `${iss.path?.join?.(".") || "root"}: ${iss.message}`),
      });
    } else {
      validItems.push({
        ...check.data,
        ...(mapped.id ? { id: mapped.id } : {}),
      });
    }
  }

  const batchResult = await batchImportQuestions(auth.db, validItems, {
    dryRun,
    target,
    defaultExamId: body.defaultExamId || "jee_main",
    defaultBankType: body.defaultBankType || "qbp_import",
    defaultStatus: body.defaultStatus || "pending_review",
    sourceName: body.sourceName || "import",
    actorUid: auth.uid,
  });

  const rejectedRights = Array.isArray(batchResult.rejectedRights) ? batchResult.rejectedRights : [];
  const skipped = Array.isArray(batchResult.skipped) ? batchResult.skipped : [];

  return sendJson(
    res,
    200,
    {
      ok: true,
      dryRun,
      format,
      target: batchResult.target,
      totalRows: records.length,
      validCount: validItems.length,
      importableCount: batchResult.count,
      committedCount: batchResult.committed,
      skippedCount: skipped.length,
      rejectedRightsCount: rejectedRights.length,
      rejectedRights: rejectedRights.slice(0, 100),
      skipped: skipped.slice(0, 100),
      errorCount: errors.length,
      errors: errors.slice(0, 100),
      summary: {
        target: batchResult.target,
        totalRows: records.length,
        validCount: validItems.length,
        importableCount: batchResult.count,
        committedCount: batchResult.committed,
        skippedCount: skipped.length,
        rejectedRightsCount: rejectedRights.length,
        errorCount: errors.length,
      },
    },
    ctx.corsHeaders
  );
}

export async function handleAdminQuestionsExport(req, res, ctx) {
  const auth = await verifyAdmin(req);
  if (!auth.ok) {
    return sendJson(res, auth.status || 403, { error: auth.error || "Forbidden." }, ctx.corsHeaders);
  }

  const format = String(ctx.query?.format || "jsonl").toLowerCase();
  const { filters } = parseListFilters(ctx.query || {});
  const limitRaw = Number(ctx.query?.limit);
  const limit = Number.isFinite(limitRaw) ? Math.min(5000, Math.max(1, Math.round(limitRaw))) : 1000;

  let rows = await exportQuestions(auth.db, filters, { limit });
  if (ctx.query?.ids) {
    const idSet = new Set(String(ctx.query.ids).split(",").map((s) => s.trim()).filter(Boolean));
    rows = rows.filter((r) => idSet.has(r.id));
  }

  if (format === "csv") {
    return sendRawFile(res, ctx.corsHeaders, buildCsvExport(rows), "text/csv; charset=utf-8", "paperai-questions.csv");
  }
  const jsonl = rows.map((r) => JSON.stringify(r)).join("\n");
  return sendRawFile(res, ctx.corsHeaders, jsonl, "application/x-ndjson; charset=utf-8", "paperai-questions.jsonl");
}

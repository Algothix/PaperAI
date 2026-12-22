/**
 * Admin Dashboard — Pi Question Bank Manager, Review Queue & Taxonomy UI.
 * Loaded externally from admin.html so existing hashed inline <script> stays untouched (strict CSP).
 * All privileged reads/writes go through /api/v1/admin/* with Firebase ID token Bearer auth.
 */
import { auth, onAuth } from "./firebase-init.js";
import {
  escapeHtml,
  formatMathText,
  renderScienceContentInContainer,
  showToast,
  formatDuration,
} from "./ui.js";
import { openAccessibleModal } from "./ui-states.js";
import { SYLLABUS } from "./syllabus.js";

const API_BASE = "/api/v1/admin";
const DEFAULT_EXAMS = [
  { id: "jee_main", name: "JEE Main", code: "JEE-M", active: true },
  { id: "jee_advanced", name: "JEE Advanced", code: "JEE-A", active: true },
  { id: "neet_ug", name: "NEET UG", code: "NEET", active: true },
  { id: "mht_cet", name: "MHT-CET", code: "CET", active: true },
];
const EXAM_LABELS = {
  jee_main: "JEE Main",
  jee_advanced: "JEE Adv",
  neet_ug: "NEET UG",
  mht_cet: "MHT-CET",
  jee: "JEE",
  neet: "NEET",
  mhtcet: "MHT-CET",
};
const BULK_VERIFY_CAP = 10;

// -------------------- STATE --------------------
const state = {
  activePiTab: null,
  bankLoaded: false,
  reviewLoaded: false,
  taxonomyLoaded: false,
  renderMode: "rendered", // "rendered" | "raw"
  page: 1,
  pageSize: 25,
  total: 0,
  cursorStack: [],
  questions: [],
  selectedIds: new Set(),
  selectedMap: new Map(),
  reviewTasks: [],
  taxonomy: {
    exams: [...DEFAULT_EXAMS],
    subjects: [],
    chapters: [],
    concepts: [],
    sources: [],
  },
  activeTaxKind: "exams",
  importPayload: null,
  importFormat: "json",
  importRecords: [],
  modalCloseFn: null,
  deleteModalCloseFn: null,
  importModalCloseFn: null,
  bulkCatModalCloseFn: null,
  pendingDeleteQuestion: null,
  previewTimer: null,
};

function slugify(str) {
  return String(str || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
}

function buildFallbackTaxonomy() {
  const subjectsMap = new Map();
  const chaptersMap = new Map();
  const examMap = { jee: ["jee_main", "jee_advanced"], neet: ["neet_ug"], mhtcet: ["mht_cet"] };

  for (const [legacyExam, classes] of Object.entries(SYLLABUS || {})) {
    const examIds = examMap[legacyExam] || [legacyExam];
    for (const [cls, subjects] of Object.entries(classes || {})) {
      for (const [subjName, chList] of Object.entries(subjects || {})) {
        const subjectId = slugify(subjName);
        if (!subjectsMap.has(subjectId)) {
          subjectsMap.set(subjectId, {
            id: subjectId,
            name: subjName,
            examIds: [...examIds],
            active: true,
          });
        } else {
          const s = subjectsMap.get(subjectId);
          for (const e of examIds) if (!s.examIds.includes(e)) s.examIds.push(e);
        }
        (chList || []).forEach((chName) => {
          const cleanName = typeof chName === "string" ? chName : chName?.name || "";
          if (!cleanName) return;
          const chapterId = `${subjectId}_${slugify(cleanName)}`;
          if (!chaptersMap.has(chapterId)) {
            chaptersMap.set(chapterId, {
              id: chapterId,
              name: cleanName,
              subjectId,
              classLevel: String(cls),
              examIds: [...examIds],
              active: true,
            });
          } else {
            const c = chaptersMap.get(chapterId);
            if (c.classLevel !== String(cls)) c.classLevel = "both";
            for (const e of examIds) if (!c.examIds.includes(e)) c.examIds.push(e);
          }
        });
      }
    }
  }

  return {
    exams: [...DEFAULT_EXAMS],
    subjects: Array.from(subjectsMap.values()),
    chapters: Array.from(chaptersMap.values()),
    concepts: [],
    sources: [],
  };
}

// Seed local fallback so cascading dropdowns work immediately
state.taxonomy = buildFallbackTaxonomy();

// -------------------- AUTH FETCH HELPER --------------------
async function getAuthHeaders(extra = {}) {
  const user = auth.currentUser;
  if (!user) throw new Error("Please sign in with an authorized admin Google account.");
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

async function piFetch(path, { method = "GET", body = undefined, expectRaw = false, timeoutMs = 45000 } = {}) {
  const headers = await getAuthHeaders(body !== undefined ? { "Content-Type": "application/json" } : {});
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller ? controller.signal : undefined,
    });
    if (expectRaw) {
      if (!res.ok) {
        let msg = `Request failed (${res.status})`;
        try {
          const j = await res.json();
          msg = j.error || j.message || msg;
        } catch {}
        throw new Error(msg);
      }
      return res;
    }
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      const err = new Error(data.error || data.message || `API error (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// -------------------- HELPERS --------------------
function csvCellSafe(val) {
  let s = String(val ?? "");
  if (/^[\s]*[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function normalizeQuestion(q) {
  if (!q || typeof q !== "object") return {};
  const id = q.id || q.questionId || q._id || "";
  const rawBankType = q.bankType || q.bankTarget || (q.parentQuestionId ? "variant" : "official_bank");
  const bankType = rawBankType === "master" ? "official_bank" : rawBankType;
  const questionType = String(q.questionType || q.type || "MCQ_SINGLE").toUpperCase();
  const options = Array.isArray(q.options)
    ? q.options
    : q.options && typeof q.options === "object"
    ? ["A", "B", "C", "D"].map((k) => q.options[k] ?? "")
    : ["", "", "", ""];
  const answer = q.answer ?? q.correctAnswer ?? "";
  const solution = q.solution ?? q.explanation ?? "";
  const stem = q.stem ?? q.question ?? "";
  const verification =
    q.verification && typeof q.verification === "object"
      ? q.verification
      : { status: q.verificationStatus || "pending" };
  const rights =
    q.rights && typeof q.rights === "object"
      ? q.rights
      : { license: "proprietary", attribution: "", commercialUse: true };
  const source =
    q.source && typeof q.source === "object"
      ? q.source
      : { type: typeof q.source === "string" ? q.source : "internal", name: q.sourceName || "" };
  const stats = q.stats && typeof q.stats === "object" ? q.stats : {};
  const rawWeight = q.examWeightage;
  const examWeightage =
    typeof rawWeight === "number"
      ? rawWeight >= 0.75
        ? "high"
        : rawWeight <= 0.45
        ? "low"
        : "medium"
      : String(rawWeight || "medium").toLowerCase();
  return {
    ...q,
    id,
    bankType,
    isVariant: bankType === "variant",
    questionType,
    stem,
    options,
    answer,
    solution,
    hint: q.hint || "",
    examIds: Array.isArray(q.examIds) ? q.examIds : q.examId ? [q.examId] : [],
    subjectId: q.subjectId || slugify(q.subject || ""),
    chapterId: q.chapterId || slugify(q.chapter || ""),
    conceptIds: Array.isArray(q.conceptIds) ? q.conceptIds : [],
    tags: Array.isArray(q.tags) ? q.tags : [],
    classLevel: Number(q.classLevel) === 11 ? "11" : "12",
    difficulty: String(q.difficulty || "medium").toLowerCase(),
    difficultyScore: typeof q.difficultyScore === "number" ? q.difficultyScore : 0.55,
    examWeightage,
    estimatedTimeSec: Number(q.estimatedTimeSec) || 120,
    isPyq: Boolean(q.isPyq),
    pyqYear: q.pyqYear ?? "",
    source,
    rights,
    verification,
    publicationStatus: q.publicationStatus || "pending_review",
    tenantId: q.tenantId || "global",
    stats,
    adminNotes: q.adminNotes || "",
  };
}

function getOptionText(opt) {
  if (typeof opt === "string") return opt;
  if (opt && typeof opt === "object") return opt.text ?? opt.label ?? opt.value ?? "";
  return "";
}

function formatAnswerDisplay(q) {
  if (Array.isArray(q.answer)) return q.answer.join(", ");
  if (q.answer === undefined || q.answer === null || q.answer === "") return "—";
  return String(q.answer);
}

function formatDateCompact(val) {
  if (!val) return "—";
  const ms =
    typeof val === "number"
      ? val
      : typeof val?.toMillis === "function"
      ? val.toMillis()
      : typeof val?._seconds === "number"
      ? val._seconds * 1000
      : Date.parse(val);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
}

function statusPillClass(status) {
  switch (String(status || "").toLowerCase()) {
    case "approved":
    case "human_verified":
    case "passed":
      return "border-emerald-600 bg-emerald-50 text-emerald-700";
    case "pending_review":
    case "pending":
    case "uncertain":
      return "border-amber-600 bg-paper text-amber-600";
    case "rejected":
    case "failed":
      return "border-examred bg-examred/5 text-examred";
    case "archived":
    default:
      return "border-gridline bg-paper text-pencil";
  }
}

function subjectLabel(id) {
  const found = state.taxonomy.subjects.find((s) => s.id === id);
  return found?.name || id || "—";
}

function chapterLabel(id) {
  const found = state.taxonomy.chapters.find((c) => c.id === id);
  return found?.name || id || "—";
}

function truncateText(str, maxLen = 180) {
  const s = String(str || "").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen).trim()}…`;
}

// -------------------- STAGE-1 CLIENT VALIDATION --------------------
function isLatexBalanced(text) {
  const s = String(text || "");
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "$" && s[i - 1] !== "\\") {
      // treat $$ as a pair toggle
      if (s[i + 1] === "$") {
        i++;
        continue;
      }
      count++;
    }
  }
  return count % 2 === 0;
}

function isNumericAnswerValid(val) {
  const s = String(val ?? "").trim();
  if (!s) return false;
  return /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(s) || /^[-+]?\d+\s*\/\s*\d+$/.test(s);
}

// -------------------- TOP-LEVEL TAB SWITCHING --------------------
const piTabButtons = Array.from(document.querySelectorAll(".pi-tab-btn"));
const legacyTabButtons = Array.from(document.querySelectorAll(".admin-tab-btn"));
const piPanels = {
  bank: document.getElementById("tabPiBankPanel"),
  review: document.getElementById("tabPiReviewPanel"),
  taxonomy: document.getElementById("tabPiTaxonomyPanel"),
};
const legacyPanels = [
  "tabOverviewPanel",
  "tabFeedbackPanel",
  "tabTestimonialsPanel",
  "tabIntegrityPanel",
].map((id) => document.getElementById(id));

function highlightTabButton(btn, active) {
  btn.setAttribute("aria-selected", String(active));
  btn.classList.toggle("bg-ink", active);
  btn.classList.toggle("text-paper", active);
  btn.classList.toggle("bg-white", !active);
  btn.classList.toggle("text-ink", !active);
}

function switchPiTab(tabName) {
  state.activePiTab = tabName;
  legacyTabButtons.forEach((btn) => highlightTabButton(btn, false));
  legacyPanels.forEach((p) => p?.classList.add("hidden"));
  piTabButtons.forEach((btn) => highlightTabButton(btn, btn.dataset.piTab === tabName));
  Object.entries(piPanels).forEach(([k, p]) => p?.classList.toggle("hidden", k !== tabName));

  if (!auth.currentUser) return;
  if (tabName === "bank" && !state.bankLoaded) {
    loadTaxonomy().then(() => loadQuestions({ resetPage: true }));
  } else if (tabName === "review" && !state.reviewLoaded) {
    loadReviewTasks();
  } else if (tabName === "taxonomy" && !state.taxonomyLoaded) {
    loadTaxonomy().then(() => renderTaxonomyView());
  }
}

piTabButtons.forEach((btn) => {
  btn.addEventListener("click", () => switchPiTab(btn.dataset.piTab));
});

legacyTabButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    state.activePiTab = null;
    piTabButtons.forEach((b) => highlightTabButton(b, false));
    Object.values(piPanels).forEach((p) => p?.classList.add("hidden"));
  });
});

// -------------------- TAXONOMY SYNC & CASCADING DROPDOWNS --------------------
async function loadTaxonomy() {
  try {
    const res = await piFetch("/taxonomy");
    const tax = res.taxonomy || res.data || res;
    const fallback = buildFallbackTaxonomy();

    state.taxonomy = {
      exams: Array.isArray(tax.exams) && tax.exams.length ? tax.exams : fallback.exams,
      subjects: Array.isArray(tax.subjects) && tax.subjects.length ? tax.subjects : fallback.subjects,
      chapters: Array.isArray(tax.chapters) && tax.chapters.length ? tax.chapters : fallback.chapters,
      concepts: Array.isArray(tax.concepts) ? tax.concepts : [],
      sources: Array.isArray(tax.sources) ? tax.sources : [],
    };
    state.taxonomyLoaded = true;
  } catch (err) {
    // Keep fallback so dropdowns stay functional even before seeding
    console.warn("Taxonomy fetch fallback:", err?.message || err);
  }
  populateAllTaxonomyDropdowns();
}

function populateSelectOptions(el, items, { allLabel = "", valueKey = "id", labelKey = "name", keepValue = true } = {}) {
  if (!el) return;
  const prev = keepValue ? el.value : "";
  const opts = [];
  if (allLabel) opts.push(`<option value="${allLabel === "Keep existing" ? "" : "all"}">${escapeHtml(allLabel)}</option>`);
  for (const it of items) {
    const v = String(it[valueKey] ?? "");
    const label = String(it[labelKey] ?? v);
    opts.push(`<option value="${escapeHtml(v)}">${escapeHtml(label)}</option>`);
  }
  el.innerHTML = opts.join("");
  if (prev && Array.from(el.options).some((o) => o.value === prev)) {
    el.value = prev;
  }
}

function filterChaptersFor(subjectId, examId = "") {
  return state.taxonomy.chapters.filter((ch) => {
    if (subjectId && subjectId !== "all" && ch.subjectId !== subjectId) return false;
    if (examId && examId !== "all" && Array.isArray(ch.examIds) && ch.examIds.length && !ch.examIds.includes(examId)) {
      return false;
    }
    return true;
  });
}

function populateAllTaxonomyDropdowns() {
  // Filter bar
  const examFilter = document.getElementById("piFilterExam");
  const subjFilter = document.getElementById("piFilterSubject");
  const chapFilter = document.getElementById("piFilterChapter");
  const conceptFilter = document.getElementById("piFilterConcept");

  populateSelectOptions(examFilter, state.taxonomy.exams, { allLabel: "Exam: All" });
  populateSelectOptions(subjFilter, state.taxonomy.subjects, { allLabel: "Subject: All" });
  populateSelectOptions(chapFilter, filterChaptersFor(subjFilter?.value, examFilter?.value), { allLabel: "Chapter: All" });
  populateSelectOptions(conceptFilter, state.taxonomy.concepts, { allLabel: "Concept: All" });

  // Modal dropdowns
  const qSubj = document.getElementById("piQSubject");
  const qChap = document.getElementById("piQChapter");
  const qExamsWrap = document.getElementById("piQExamsWrap");

  if (qExamsWrap) {
    const checked = new Set(Array.from(qExamsWrap.querySelectorAll(".pi-q-exam:checked")).map((c) => c.value));
    qExamsWrap.innerHTML = state.taxonomy.exams
      .map(
        (ex) =>
          `<label class="inline-flex items-center gap-1.5 cursor-pointer">` +
          `<input type="checkbox" class="pi-q-exam accent-jeeblue" value="${escapeHtml(ex.id)}" ${checked.has(ex.id) ? "checked" : ""} /> ` +
          `${escapeHtml(ex.name || ex.id)}</label>`
      )
      .join("");
  }

  populateSelectOptions(qSubj, state.taxonomy.subjects, { keepValue: true });
  populateSelectOptions(qChap, filterChaptersFor(qSubj?.value || state.taxonomy.subjects[0]?.id || ""), { keepValue: true });

  // Bulk categorise modal dropdowns
  const bExam = document.getElementById("piBulkCatExam");
  const bSubj = document.getElementById("piBulkCatSubject");
  const bChap = document.getElementById("piBulkCatChapter");
  populateSelectOptions(bExam, state.taxonomy.exams, { allLabel: "Keep existing" });
  populateSelectOptions(bSubj, state.taxonomy.subjects, { allLabel: "Keep existing" });
  populateSelectOptions(bChap, filterChaptersFor(bSubj?.value || ""), { allLabel: "Keep existing" });
}

document.getElementById("piFilterExam")?.addEventListener("change", () => {
  const subj = document.getElementById("piFilterSubject")?.value;
  const exam = document.getElementById("piFilterExam")?.value;
  populateSelectOptions(document.getElementById("piFilterChapter"), filterChaptersFor(subj, exam), { allLabel: "Chapter: All" });
});
document.getElementById("piFilterSubject")?.addEventListener("change", () => {
  const subj = document.getElementById("piFilterSubject")?.value;
  const exam = document.getElementById("piFilterExam")?.value;
  populateSelectOptions(document.getElementById("piFilterChapter"), filterChaptersFor(subj, exam), { allLabel: "Chapter: All" });
});
document.getElementById("piQSubject")?.addEventListener("change", (e) => {
  populateSelectOptions(document.getElementById("piQChapter"), filterChaptersFor(e.target.value), { keepValue: false });
});
document.getElementById("piBulkCatSubject")?.addEventListener("change", (e) => {
  populateSelectOptions(document.getElementById("piBulkCatChapter"), filterChaptersFor(e.target.value), { allLabel: "Keep existing", keepValue: false });
});

// -------------------- FILTER PARAMS & LISTING --------------------
function readFilterParams({ includePaging = true } = {}) {
  const params = new URLSearchParams();
  const val = (id) => (document.getElementById(id)?.value || "").trim();

  const search = val("piFilterSearch");
  const bank = val("piFilterBank");
  const exam = val("piFilterExam");
  const subject = val("piFilterSubject");
  const chapter = val("piFilterChapter");
  const concept = val("piFilterConcept");
  const classLevel = val("piFilterClass");
  const type = val("piFilterType");
  const difficulty = val("piFilterDifficulty");
  const pubStatus = val("piFilterPubStatus");
  const verStatus = val("piFilterVerStatus");
  const rights = val("piFilterRights");
  const tenant = val("piFilterTenant");
  const pyq = val("piFilterPyq");
  const sortRaw = val("piFilterSort") || "updatedAt:desc";
  const [sortBy, sortDir] = sortRaw.split(":");

  if (search) params.set("q", search);
  if (bank && bank !== "all") params.set("bankType", bank);
  if (exam && exam !== "all") params.set("examId", exam);
  if (subject && subject !== "all") params.set("subjectId", subject);
  if (chapter && chapter !== "all") params.set("chapterId", chapter);
  if (concept && concept !== "all") params.set("conceptId", concept);
  if (classLevel && classLevel !== "all") params.set("classLevel", classLevel);
  if (type && type !== "all") params.set("questionType", type);
  if (difficulty && difficulty !== "all") params.set("difficulty", difficulty);
  if (pubStatus && pubStatus !== "all") params.set("publicationStatus", pubStatus);
  if (verStatus && verStatus !== "all") params.set("verificationStatus", verStatus);
  if (rights && rights !== "all") params.set("licenseStatus", rights);
  if (tenant) params.set("tenantId", tenant);
  if (pyq && pyq !== "all") params.set("isPyq", pyq);
  if (sortBy) params.set("sortBy", sortBy);
  if (sortDir) params.set("sortDir", sortDir);

  if (includePaging) {
    params.set("page", String(state.page));
    params.set("limit", String(state.pageSize));
    params.set("offset", String((state.page - 1) * state.pageSize));
  }
  return params;
}

function updateKpiStrip(kpis, items = []) {
  const set = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v ?? "—";
  };

  if (kpis && typeof kpis === "object") {
    const bs = kpis.byStatus || {};
    const variantsLoaded = items.filter((q) => q.bankType === "variant" && q.publicationStatus === "approved").length;
    const flaggedLoaded = items.filter((q) => {
      const reps = Number(q.stats?.reportCount || 0);
      const att = Number(q.stats?.attempted ?? q.stats?.attempts ?? q.stats?.attemptCount ?? 0);
      const acc = att > 0 ? (Number(q.stats?.correct ?? q.stats?.correctCount ?? 0) / att) * 100 : 100;
      return reps > 0 || (att >= 5 && acc < 35);
    }).length;
    const missingLoaded = items.filter((q) => !q.conceptIds?.length || !String(q.solution || "").trim()).length;

    set("piKpiMaster", kpis.masterCount ?? kpis.totalQuestions ?? kpis.master ?? kpis.totalMaster ?? 0);
    set("piKpiVariants", kpis.approvedVariants ?? kpis.variants ?? variantsLoaded);
    set("piKpiPending", kpis.pendingReview ?? bs.pending_review ?? kpis.openReviewTasks ?? kpis.pending ?? 0);
    set("piKpiArchived", (Number(bs.archived ?? kpis.archived ?? 0) + Number(bs.rejected ?? kpis.rejected ?? 0)) || kpis.archivedOrRejected || 0);
    set("piKpiFlagged", kpis.reportedOrLowAccuracy ?? kpis.flagged ?? flaggedLoaded);
    set("piKpiMissing", kpis.missingConceptOrSolution ?? kpis.missingMeta ?? missingLoaded);
    if (typeof kpis.openReviewTasks === "number") {
      const badge = document.getElementById("piReviewPendingBadge");
      if (badge) {
        badge.textContent = String(kpis.openReviewTasks);
        badge.classList.toggle("hidden", kpis.openReviewTasks <= 0);
      }
    }
    return;
  }

  // Fallback derived from loaded page
  const master = items.filter((q) => q.bankType !== "variant").length;
  const variants = items.filter((q) => q.bankType === "variant" && q.publicationStatus === "approved").length;
  const pending = items.filter((q) => q.publicationStatus === "pending_review").length;
  const archived = items.filter((q) => ["archived", "rejected"].includes(q.publicationStatus)).length;
  const flagged = items.filter((q) => {
    const reps = Number(q.stats?.reportCount || 0);
    const att = Number(q.stats?.attempted ?? q.stats?.attempts ?? q.stats?.attemptCount ?? 0);
    const acc = att > 0 ? (Number(q.stats?.correct ?? q.stats?.correctCount ?? 0) / att) * 100 : 100;
    return reps > 0 || (att >= 5 && acc < 35);
  }).length;
  const missing = items.filter((q) => !q.conceptIds?.length || !String(q.solution || "").trim()).length;

  set("piKpiMaster", master);
  set("piKpiVariants", variants);
  set("piKpiPending", pending);
  set("piKpiArchived", archived);
  set("piKpiFlagged", flagged);
  set("piKpiMissing", missing);
}

async function loadQuestions({ resetPage = false } = {}) {
  if (resetPage) state.page = 1;
  state.pageSize = Number(document.getElementById("piPageSize")?.value) || 25;

  const tbody = document.getElementById("piBankTableBody");
  const cards = document.getElementById("piBankCardsContainer");
  const errBanner = document.getElementById("piBankErrorBanner");
  if (errBanner) errBanner.classList.add("hidden");
  if (tbody) tbody.innerHTML = `<tr><td colspan="9" class="py-10 text-center font-mono text-xs text-pencil">Loading questions…</td></tr>`;
  if (cards) cards.innerHTML = `<div class="bg-white border-2 border-ink p-6 text-center font-mono text-xs text-pencil">Loading questions…</div>`;

  try {
    const params = readFilterParams({ includePaging: true });
    const data = await piFetch(`/questions?${params.toString()}`);
    const rawList = data.items || data.questions || data.data || [];
    state.questions = Array.isArray(rawList) ? rawList.map(normalizeQuestion) : [];
    state.total = Number(data.total ?? data.totalCount ?? data.count ?? state.questions.length);
    state.bankLoaded = true;

    updateKpiStrip(data.kpis || data.summary || null, state.questions);
    renderQuestionsList();
    renderPagination();

    const sumEl = document.getElementById("piFilterSummary");
    if (sumEl) {
      sumEl.textContent = `${state.total} matching question${state.total === 1 ? "" : "s"}`;
    }
  } catch (err) {
    if (errBanner) {
      errBanner.textContent = err?.message || "Failed to load question bank.";
      errBanner.classList.remove("hidden");
    }
    if (tbody) tbody.innerHTML = `<tr><td colspan="9" class="py-8 text-center font-mono text-xs text-examred">${escapeHtml(err?.message || "Load failed")}</td></tr>`;
    if (cards) cards.innerHTML = `<div class="bg-white border-2 border-examred p-5 text-center font-mono text-xs text-examred">${escapeHtml(err?.message || "Load failed")}</div>`;
  }
}

function formatStatsHtml(q) {
  const attempts = Number(q.stats?.attempted ?? q.stats?.attempts ?? q.stats?.attemptCount ?? 0);
  const correct = Number(q.stats?.correct ?? q.stats?.correctCount ?? 0);
  const acc =
    typeof q.stats?.accuracy === "number"
      ? `${Math.round(q.stats.accuracy <= 1 ? q.stats.accuracy * 100 : q.stats.accuracy)}%`
      : attempts > 0
      ? `${Math.round((correct / attempts) * 100)}%`
      : "—";
  const avgTime = formatDuration(Number(q.stats?.avgTimeSec ?? q.stats?.avgTime ?? 0));
  const reports = Number(q.stats?.reportCount ?? q.reportCount ?? 0);
  return (
    `<div class="font-mono text-[10px] space-y-0.5 whitespace-nowrap">` +
    `<div><span class="text-pencil">Att:</span> <strong class="text-ink">${attempts}</strong> · <span class="text-pencil">Acc:</span> <strong class="text-ink">${acc}</strong></div>` +
    `<div><span class="text-pencil">Time:</span> ${escapeHtml(avgTime)} · <span class="${reports > 0 ? "text-examred font-bold" : "text-pencil"}">Rep: ${reports}</span></div>` +
    `</div>`
  );
}

function renderStemSnippetHtml(q) {
  const snippet = truncateText(q.stem, 220);
  if (state.renderMode === "raw") {
    return `<code class="font-mono text-[11px] text-ink break-words whitespace-pre-wrap">${escapeHtml(snippet)}</code>`;
  }
  return `<div class="pi-math-cell font-serif text-xs text-ink leading-snug break-words">${formatMathText(snippet)}</div>`;
}

function renderTaxonomyChips(q) {
  const exams = (q.examIds || [])
    .slice(0, 3)
    .map((e) => `<span class="px-1.5 py-0.5 border border-jeeblue/40 bg-jeeblue/5 text-jeeblue font-mono text-[9px] uppercase">${escapeHtml(EXAM_LABELS[e] || e)}</span>`)
    .join(" ");
  const sub = subjectLabel(q.subjectId);
  const ch = truncateText(chapterLabel(q.chapterId), 28);
  const missingConcept = !q.conceptIds?.length
    ? `<span class="px-1 py-0.5 border border-amber-600/50 text-amber-600 font-mono text-[9px]" title="Missing conceptIds">No concept</span>`
    : "";
  return `<div class="space-y-1"><div class="flex flex-wrap gap-1">${exams}</div><div class="font-mono text-[10px] text-ink font-semibold">${escapeHtml(sub)}</div><div class="font-mono text-[10px] text-pencil">${escapeHtml(ch)}</div>${missingConcept}</div>`;
}

function renderQuestionsList() {
  const tbody = document.getElementById("piBankTableBody");
  const cards = document.getElementById("piBankCardsContainer");

  if (!state.questions.length) {
    const empty = "No questions match the current filters.";
    if (tbody) tbody.innerHTML = `<tr><td colspan="9" class="py-10 text-center font-mono text-xs text-pencil">${empty}</td></tr>`;
    if (cards) cards.innerHTML = `<div class="bg-white border-2 border-ink p-8 text-center font-mono text-xs text-pencil">${empty}</div>`;
    syncSelectAllCheckbox();
    return;
  }

  if (tbody) {
    tbody.innerHTML = state.questions
      .map((q) => {
        const checked = state.selectedIds.has(q.id) ? "checked" : "";
        const bankBadge =
          q.bankType === "variant"
            ? `<span class="px-1.5 py-0.5 border border-jeeblue bg-jeeblue/5 text-jeeblue font-mono text-[9px] uppercase font-bold">VARIANT</span>`
            : `<span class="px-1.5 py-0.5 border border-ink bg-ink text-paper font-mono text-[9px] uppercase font-bold">MASTER</span>`;
        const pyqBadge = q.isPyq
          ? `<span class="px-1 py-0.5 border border-examred bg-examred/5 text-examred font-mono text-[9px] uppercase">PYQ${q.pyqYear ? ` ${escapeHtml(q.pyqYear)}` : ""}</span>`
          : "";
        const pubCls = statusPillClass(q.publicationStatus);
        const verStatus = q.verification?.status || "pending";
        const verCls = statusPillClass(verStatus);
        const promoteBtn =
          q.bankType === "variant"
            ? `<button type="button" data-pi-act="promote" data-id="${escapeHtml(q.id)}" class="border border-emerald-600 bg-emerald-50 text-emerald-700 px-2 py-0.5 font-mono text-[10px] font-bold hover:bg-emerald-600 hover:text-white cursor-pointer" title="Promote variant to Master Bank">Promote</button>`
            : "";
        return `
          <tr class="hover:bg-paper/60 align-top">
            <td class="py-3 px-3"><input type="checkbox" class="pi-row-cb w-4 h-4 accent-jeeblue" data-id="${escapeHtml(q.id)}" ${checked} /></td>
            <td class="py-3 px-3 whitespace-nowrap">
              <div class="font-mono text-[10px] text-ink font-bold select-all" title="${escapeHtml(q.id)}">${escapeHtml(truncateText(q.id, 14))}</div>
              <div class="flex flex-wrap gap-1 mt-1">${bankBadge}${pyqBadge}</div>
            </td>
            <td class="py-3 px-3 max-w-[340px]">${renderStemSnippetHtml(q)}</td>
            <td class="py-3 px-3 min-w-[140px]">${renderTaxonomyChips(q)}</td>
            <td class="py-3 px-3 whitespace-nowrap">
              <span class="px-1.5 py-0.5 border border-ink bg-paper font-mono text-[10px] text-ink">${escapeHtml(q.questionType.replace("MCQ_", ""))}</span>
            </td>
            <td class="py-3 px-3 whitespace-nowrap">
              <select data-pi-inline-diff="${escapeHtml(q.id)}" aria-label="Difficulty for ${escapeHtml(q.id)}" class="border border-ink bg-paper px-1.5 py-1 font-mono text-[10px] text-ink cursor-pointer">
                <option value="easy" ${q.difficulty === "easy" ? "selected" : ""}>easy</option>
                <option value="medium" ${q.difficulty === "medium" ? "selected" : ""}>medium</option>
                <option value="hard" ${q.difficulty === "hard" ? "selected" : ""}>hard</option>
              </select>
            </td>
            <td class="py-3 px-3 whitespace-nowrap space-y-1">
              <div><span class="px-1.5 py-0.5 border font-mono text-[9px] uppercase ${pubCls}">${escapeHtml(q.publicationStatus)}</span></div>
              <div><span class="px-1.5 py-0.5 border font-mono text-[9px] uppercase ${verCls}">${escapeHtml(verStatus)}</span></div>
            </td>
            <td class="py-3 px-3">${formatStatsHtml(q)}</td>
            <td class="py-3 px-3 text-right">
              <div class="flex flex-wrap justify-end gap-1 max-w-[170px] ml-auto">
                <button type="button" data-pi-act="edit" data-id="${escapeHtml(q.id)}" class="border border-ink bg-white px-2 py-0.5 font-mono text-[10px] font-bold text-ink hover:bg-ink hover:text-paper cursor-pointer">Edit</button>
                <button type="button" data-pi-act="verify" data-id="${escapeHtml(q.id)}" class="border border-jeeblue bg-jeeblue/5 px-2 py-0.5 font-mono text-[10px] font-bold text-jeeblue hover:bg-jeeblue hover:text-white cursor-pointer">Verify</button>
                <button type="button" data-pi-act="duplicate" data-id="${escapeHtml(q.id)}" class="border border-ink bg-white px-2 py-0.5 font-mono text-[10px] text-ink hover:bg-paper cursor-pointer">Dup</button>
                ${promoteBtn}
                <button type="button" data-pi-act="delete" data-id="${escapeHtml(q.id)}" class="border border-examred bg-examred/5 px-2 py-0.5 font-mono text-[10px] font-bold text-examred hover:bg-examred hover:text-white cursor-pointer">Del</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");
  }

  if (cards) {
    cards.innerHTML = state.questions
      .map((q) => {
        const checked = state.selectedIds.has(q.id) ? "checked" : "";
        const verStatus = q.verification?.status || "pending";
        const promoteBtn =
          q.bankType === "variant"
            ? `<button type="button" data-pi-act="promote" data-id="${escapeHtml(q.id)}" class="border border-emerald-600 bg-emerald-50 text-emerald-700 px-2 py-1 font-mono text-[10px] font-bold cursor-pointer">Promote</button>`
            : "";
        return `
          <article class="bg-white border-2 border-ink p-3.5 paper-stamp-shadow space-y-2.5">
            <div class="flex items-start justify-between gap-2">
              <label class="flex items-center gap-2 font-mono text-[10px]">
                <input type="checkbox" class="pi-row-cb w-4 h-4 accent-jeeblue" data-id="${escapeHtml(q.id)}" ${checked} />
                <span class="font-bold text-ink">${escapeHtml(truncateText(q.id, 18))}</span>
                <span class="px-1.5 py-0.5 border border-ink uppercase">${escapeHtml(q.bankType)}</span>
              </label>
              <span class="px-1.5 py-0.5 border font-mono text-[9px] uppercase ${statusPillClass(q.publicationStatus)}">${escapeHtml(q.publicationStatus)}</span>
            </div>
            ${renderStemSnippetHtml(q)}
            <div class="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono">
              <span class="text-ink font-semibold">${escapeHtml(subjectLabel(q.subjectId))} · ${escapeHtml(truncateText(chapterLabel(q.chapterId), 24))}</span>
              <span class="px-1.5 py-0.5 border ${statusPillClass(verStatus)} uppercase">${escapeHtml(verStatus)}</span>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-gridline">
              <select data-pi-inline-diff="${escapeHtml(q.id)}" aria-label="Difficulty" class="border border-ink bg-paper px-1.5 py-1 font-mono text-[10px] text-ink">
                <option value="easy" ${q.difficulty === "easy" ? "selected" : ""}>easy</option>
                <option value="medium" ${q.difficulty === "medium" ? "selected" : ""}>medium</option>
                <option value="hard" ${q.difficulty === "hard" ? "selected" : ""}>hard</option>
              </select>
              ${formatStatsHtml(q)}
            </div>
            <div class="flex flex-wrap gap-1.5 pt-1">
              <button type="button" data-pi-act="edit" data-id="${escapeHtml(q.id)}" class="border border-ink bg-white px-2.5 py-1 font-mono text-[10px] font-bold text-ink cursor-pointer">Edit</button>
              <button type="button" data-pi-act="verify" data-id="${escapeHtml(q.id)}" class="border border-jeeblue bg-jeeblue/5 px-2.5 py-1 font-mono text-[10px] font-bold text-jeeblue cursor-pointer">Verify</button>
              <button type="button" data-pi-act="duplicate" data-id="${escapeHtml(q.id)}" class="border border-ink bg-white px-2.5 py-1 font-mono text-[10px] text-ink cursor-pointer">Dup</button>
              ${promoteBtn}
              <button type="button" data-pi-act="delete" data-id="${escapeHtml(q.id)}" class="border border-examred bg-examred/5 px-2.5 py-1 font-mono text-[10px] font-bold text-examred cursor-pointer">Archive/Del</button>
            </div>
          </article>
        `;
      })
      .join("");
  }

  syncSelectAllCheckbox();
  if (state.renderMode === "rendered") {
    if (tbody) renderScienceContentInContainer(tbody).catch(() => {});
    if (cards) renderScienceContentInContainer(cards).catch(() => {});
  }
}

function renderPagination() {
  const totalPages = Math.max(1, Math.ceil(state.total / state.pageSize));
  const start = state.total === 0 ? 0 : (state.page - 1) * state.pageSize + 1;
  const end = Math.min(state.total, state.page * state.pageSize);
  const info = document.getElementById("piPaginationInfo");
  const ind = document.getElementById("piPageIndicator");
  const prev = document.getElementById("piPagePrevBtn");
  const next = document.getElementById("piPageNextBtn");

  if (info) info.textContent = `Showing ${start}–${end} of ${state.total}`;
  if (ind) ind.textContent = `Page ${state.page} / ${totalPages}`;
  if (prev) prev.disabled = state.page <= 1;
  if (next) next.disabled = state.page >= totalPages;
}

document.getElementById("piPagePrevBtn")?.addEventListener("click", () => {
  if (state.page > 1) {
    state.page -= 1;
    loadQuestions();
  }
});
document.getElementById("piPageNextBtn")?.addEventListener("click", () => {
  const totalPages = Math.max(1, Math.ceil(state.total / state.pageSize));
  if (state.page < totalPages) {
    state.page += 1;
    loadQuestions();
  }
});

// -------------------- SELECTION & BULK ACTIONS --------------------
function updateBulkBar() {
  const bar = document.getElementById("piBulkBar");
  const cnt = document.getElementById("piBulkCount");
  const n = state.selectedIds.size;
  if (cnt) cnt.textContent = String(n);
  if (bar) bar.classList.toggle("hidden", n === 0);
}

function syncSelectAllCheckbox() {
  const selAll = document.getElementById("piSelectAllCheckbox");
  if (!selAll) return;
  if (!state.questions.length) {
    selAll.checked = false;
    selAll.indeterminate = false;
    return;
  }
  const count = state.questions.filter((q) => state.selectedIds.has(q.id)).length;
  selAll.checked = count === state.questions.length;
  selAll.indeterminate = count > 0 && count < state.questions.length;
}

document.getElementById("piSelectAllCheckbox")?.addEventListener("change", (e) => {
  const on = e.target.checked;
  state.questions.forEach((q) => {
    if (on) {
      state.selectedIds.add(q.id);
      state.selectedMap.set(q.id, q);
    } else {
      state.selectedIds.delete(q.id);
      state.selectedMap.delete(q.id);
    }
  });
  document.querySelectorAll(".pi-row-cb").forEach((cb) => {
    cb.checked = on;
  });
  updateBulkBar();
});

function handleListChange(e) {
  const cb = e.target.closest(".pi-row-cb");
  if (cb) {
    const id = cb.dataset.id;
    const q = state.questions.find((it) => it.id === id);
    if (cb.checked) {
      state.selectedIds.add(id);
      if (q) state.selectedMap.set(id, q);
    } else {
      state.selectedIds.delete(id);
      state.selectedMap.delete(id);
    }
    syncSelectAllCheckbox();
    updateBulkBar();
    return;
  }

  const diffSel = e.target.closest("[data-pi-inline-diff]");
  if (diffSel) {
    const id = diffSel.dataset.piInlineDiff;
    const nextDiff = diffSel.value;
    const q = state.questions.find((it) => it.id === id);
    const prevDiff = q?.difficulty || "medium";
    diffSel.disabled = true;
    piFetch(`/questions/${encodeURIComponent(id)}?bankType=${encodeURIComponent(q?.bankType || "official_bank")}`, {
      method: "PATCH",
      body: { difficulty: nextDiff },
    })
      .then(() => {
        if (q) q.difficulty = nextDiff;
        showToast(`Updated ${truncateText(id, 14)} → ${nextDiff}`, "success");
      })
      .catch((err) => {
        diffSel.value = prevDiff;
        showToast(err?.message || "Failed to update difficulty.", "error");
      })
      .finally(() => {
        diffSel.disabled = false;
      });
  }
}

async function handleListClick(e) {
  const btn = e.target.closest("[data-pi-act]");
  if (!btn) return;
  const act = btn.dataset.piAct;
  const id = btn.dataset.id;
  const q = state.questions.find((it) => it.id === id) || state.selectedMap.get(id);
  if (!q) return;

  if (act === "edit") {
    openQuestionModal(q);
  } else if (act === "duplicate") {
    const clone = {
      ...q,
      id: "",
      bankType: "official_bank",
      publicationStatus: "pending_review",
      verification: { status: "pending" },
      stats: {},
      adminNotes: q.adminNotes ? `Cloned from ${q.id}. ${q.adminNotes}` : `Cloned from ${q.id}`,
    };
    openQuestionModal(clone, { isDuplicate: true });
  } else if (act === "promote") {
    btn.disabled = true;
    try {
      await piFetch("/questions/promote", {
        method: "POST",
        body: { id: q.id, questionId: q.id },
      });
      showToast(`Promoted ${truncateText(q.id, 14)} to Master Bank!`, "success");
      await loadQuestions();
    } catch (err) {
      showToast(err?.message || "Promote failed.", "error");
    } finally {
      btn.disabled = false;
    }
  } else if (act === "verify") {
    btn.disabled = true;
    btn.textContent = "…";
    try {
      const res = await piFetch("/questions/verify", {
        method: "POST",
        body: { ids: [q.id], question: q, persistOutcomes: true, runBlindSolver: true },
      });
      const out0 = res.outcomes?.[0];
      const verdict = out0?.status || res.verdict || res.result?.verdict || res.status || "checked";
      showToast(`Verification: ${String(verdict).toUpperCase()}`, String(verdict).toLowerCase() === "failed" ? "error" : "success");
      await loadQuestions();
      refreshReviewBadge();
    } catch (err) {
      showToast(err?.message || "Verification failed.", "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Verify";
    }
  } else if (act === "delete") {
    openDeleteModal(q);
  }
}

document.getElementById("piBankTableBody")?.addEventListener("change", handleListChange);
document.getElementById("piBankCardsContainer")?.addEventListener("change", handleListChange);
document.getElementById("piBankTableBody")?.addEventListener("click", handleListClick);
document.getElementById("piBankCardsContainer")?.addEventListener("click", handleListClick);

document.getElementById("piBulkClearBtn")?.addEventListener("click", () => {
  state.selectedIds.clear();
  state.selectedMap.clear();
  document.querySelectorAll(".pi-row-cb").forEach((cb) => (cb.checked = false));
  syncSelectAllCheckbox();
  updateBulkBar();
});

async function runBulkAction(action, patch = {}) {
  const ids = Array.from(state.selectedIds);
  if (!ids.length) return;
  try {
    await piFetch("/questions/bulk", {
      method: "POST",
      body: { action, ids, ...patch },
    });
    showToast(`Bulk ${action} applied to ${ids.length} question(s).`, "success");
    state.selectedIds.clear();
    state.selectedMap.clear();
    updateBulkBar();
    await loadQuestions();
  } catch (err) {
    showToast(err?.message || `Bulk ${action} failed.`, "error");
  }
}

async function patchSelectedQuestions(patch) {
  const ids = Array.from(state.selectedIds);
  if (!ids.length) return;
  let ok = 0;
  let fail = 0;
  for (let i = 0; i < ids.length; i += 5) {
    const chunk = ids.slice(i, i + 5);
    await Promise.all(
      chunk.map(async (id) => {
        const q = state.selectedMap.get(id) || state.questions.find((x) => x.id === id);
        try {
          await piFetch(`/questions/${encodeURIComponent(id)}?bankType=${encodeURIComponent(q?.bankType || "official_bank")}`, {
            method: "PATCH",
            body: patch,
          });
          ok++;
        } catch {
          fail++;
        }
      })
    );
  }
  showToast(`Updated ${ok} question(s)${fail ? `, ${fail} failed` : ""}.`, fail ? "error" : "success");
  state.selectedIds.clear();
  state.selectedMap.clear();
  updateBulkBar();
  await loadQuestions();
}

document.getElementById("piBulkDiffSelect")?.addEventListener("change", async (e) => {
  const difficulty = e.target.value;
  if (!difficulty) return;
  await patchSelectedQuestions({ difficulty });
  e.target.value = "";
});

document.getElementById("piBulkStatusSelect")?.addEventListener("change", async (e) => {
  const publicationStatus = e.target.value;
  if (!publicationStatus) return;
  await runBulkAction("assign_status", { publicationStatus });
  e.target.value = "";
});

document.getElementById("piBulkArchiveBtn")?.addEventListener("click", () => {
  runBulkAction("archive", { publicationStatus: "archived" });
});
document.getElementById("piBulkRestoreBtn")?.addEventListener("click", () => {
  runBulkAction("approve", { publicationStatus: "approved" });
});

document.getElementById("piBulkCategoriseBtn")?.addEventListener("click", () => {
  const modal = document.getElementById("piBulkCategoriseModal");
  state.bulkCatModalCloseFn = openAccessibleModal(modal, {
    ariaLabelledBy: "piBulkCatTitle",
    closeOnEscape: true,
    closeOnBackdrop: true,
  });
});
document.getElementById("piBulkCatCloseBtn")?.addEventListener("click", () => state.bulkCatModalCloseFn?.());
document.getElementById("piBulkCatCancelBtn")?.addEventListener("click", () => state.bulkCatModalCloseFn?.());
document.getElementById("piBulkCatApplyBtn")?.addEventListener("click", async () => {
  const updates = {};
  const examId = document.getElementById("piBulkCatExam")?.value;
  const subjectId = document.getElementById("piBulkCatSubject")?.value;
  const chapterId = document.getElementById("piBulkCatChapter")?.value;
  const conceptsRaw = document.getElementById("piBulkCatConcepts")?.value?.trim();
  const classLevel = document.getElementById("piBulkCatClass")?.value;
  if (examId) updates.examIds = [examId];
  if (subjectId) updates.subjectId = subjectId;
  if (chapterId) updates.chapterId = chapterId;
  if (conceptsRaw) updates.conceptIds = conceptsRaw.split(",").map((s) => s.trim()).filter(Boolean);
  if (classLevel === "11" || classLevel === "12") updates.classLevel = Number(classLevel);
  if (!Object.keys(updates).length) {
    showToast("Select at least one field to update.", "error");
    return;
  }
  state.bulkCatModalCloseFn?.();
  await patchSelectedQuestions(updates);
});

document.getElementById("piBulkVerifyBtn")?.addEventListener("click", async () => {
  const ids = Array.from(state.selectedIds);
  if (!ids.length) return;
  const batch = ids.slice(0, BULK_VERIFY_CAP);
  if (ids.length > BULK_VERIFY_CAP) {
    showToast(`Capped Qwen verification batch to ${BULK_VERIFY_CAP} questions.`, "info");
  }
  const wrap = document.getElementById("piBulkProgressWrap");
  const label = document.getElementById("piBulkProgressLabel");
  const pct = document.getElementById("piBulkProgressPct");
  const bar = document.getElementById("piBulkProgressBar");
  wrap?.classList.remove("hidden");

  let passed = 0;
  let uncertain = 0;
  let failed = 0;
  for (let i = 0; i < batch.length; i++) {
    const id = batch[i];
    const q = state.selectedMap.get(id) || state.questions.find((x) => x.id === id);
    const p = Math.round((i / batch.length) * 100);
    if (label) label.textContent = `Verifying ${i + 1}/${batch.length}: ${truncateText(id, 14)}`;
    if (pct) pct.textContent = `${p}%`;
    if (bar) bar.style.width = `${p}%`;
    try {
      const res = await piFetch("/questions/verify", {
        method: "POST",
        body: { ids: [id], question: q, persistOutcomes: true, runBlindSolver: true },
      });
      const v = String(res.outcomes?.[0]?.status || res.verdict || res.result?.verdict || "").toLowerCase();
      if (v === "passed") passed++;
      else if (v === "failed") failed++;
      else uncertain++;
    } catch {
      failed++;
    }
  }
  if (label) label.textContent = `Done: ${passed} passed · ${uncertain} uncertain · ${failed} failed`;
  if (pct) pct.textContent = "100%";
  if (bar) bar.style.width = "100%";
  showToast(`Batch verified: ${passed} passed, ${uncertain} uncertain, ${failed} failed.`, "success");
  setTimeout(() => wrap?.classList.add("hidden"), 4000);
  await loadQuestions();
  refreshReviewBadge();
});

// -------------------- EXPORT (FILTERED & BULK) --------------------
async function exportFiltered(format) {
  try {
    const params = readFilterParams({ includePaging: false });
    params.set("format", format);
    const res = await piFetch(`/questions/export?${params.toString()}`, { expectRaw: true });
    const text = await res.text();
    const mime = format === "csv" ? "text/csv;charset=utf-8" : "application/x-ndjson;charset=utf-8";
    downloadTextFile(`paper-ai-questions.${format}`, text, mime);
    showToast(`Exported filtered questions as ${format.toUpperCase()}.`, "success");
  } catch (err) {
    showToast(err?.message || "Export failed.", "error");
  }
}

function exportSelectedLocal(format) {
  const rows = Array.from(state.selectedIds)
    .map((id) => state.selectedMap.get(id) || state.questions.find((q) => q.id === id))
    .filter(Boolean);
  if (!rows.length) return;
  if (format === "jsonl") {
    const content = rows.map((r) => JSON.stringify(r)).join("\n");
    downloadTextFile("paper-ai-selected.jsonl", content, "application/x-ndjson;charset=utf-8");
  } else {
    const headers = ["id", "bankType", "questionType", "stem", "optionA", "optionB", "optionC", "optionD", "answer", "solution", "examIds", "subjectId", "chapterId", "difficulty", "publicationStatus"];
    const lines = [headers.join(",")];
    rows.forEach((q) => {
      const opts = q.options || [];
      lines.push(
        [
          q.id,
          q.bankType,
          q.questionType,
          q.stem,
          getOptionText(opts[0]),
          getOptionText(opts[1]),
          getOptionText(opts[2]),
          getOptionText(opts[3]),
          formatAnswerDisplay(q),
          q.solution,
          (q.examIds || []).join("|"),
          q.subjectId,
          q.chapterId,
          q.difficulty,
          q.publicationStatus,
        ]
          .map(csvCellSafe)
          .join(",")
      );
    });
    downloadTextFile("paper-ai-selected.csv", lines.join("\n"), "text/csv;charset=utf-8");
  }
  showToast(`Exported ${rows.length} selected question(s) as ${format.toUpperCase()}.`, "success");
}

document.getElementById("piExportJsonlBtn")?.addEventListener("click", () => exportFiltered("jsonl"));
document.getElementById("piExportCsvBtn")?.addEventListener("click", () => exportFiltered("csv"));
document.getElementById("piBulkExportJsonlBtn")?.addEventListener("click", () => exportSelectedLocal("jsonl"));
document.getElementById("piBulkExportCsvBtn")?.addEventListener("click", () => exportSelectedLocal("csv"));

// -------------------- FILTER TOOLBAR EVENTS --------------------
document.getElementById("piRefreshBankBtn")?.addEventListener("click", () => loadQuestions());
document.getElementById("piApplyFiltersBtn")?.addEventListener("click", () => loadQuestions({ resetPage: true }));
document.getElementById("piFilterSearch")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    loadQuestions({ resetPage: true });
  }
});
document.getElementById("piPageSize")?.addEventListener("change", () => loadQuestions({ resetPage: true }));
document.getElementById("piFilterSort")?.addEventListener("change", () => loadQuestions({ resetPage: true }));

document.getElementById("piResetFiltersBtn")?.addEventListener("click", () => {
  [
    "piFilterSearch",
    "piFilterTenant",
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = "";
  });
  [
    "piFilterBank",
    "piFilterExam",
    "piFilterSubject",
    "piFilterChapter",
    "piFilterConcept",
    "piFilterClass",
    "piFilterType",
    "piFilterDifficulty",
    "piFilterPubStatus",
    "piFilterVerStatus",
    "piFilterRights",
    "piFilterPyq",
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = "all";
  });
  populateSelectOptions(document.getElementById("piFilterChapter"), state.taxonomy.chapters, { allLabel: "Chapter: All", keepValue: false });
  loadQuestions({ resetPage: true });
});

document.getElementById("piRenderModeToggle")?.addEventListener("click", (e) => {
  state.renderMode = state.renderMode === "rendered" ? "raw" : "rendered";
  e.currentTarget.dataset.mode = state.renderMode;
  e.currentTarget.textContent = state.renderMode === "rendered" ? "Preview: Rendered" : "Preview: Raw TeX";
  renderQuestionsList();
});

// -------------------- SPLIT-SCREEN ADD / EDIT MODAL --------------------
function syncQuestionTypeControls() {
  const type = document.getElementById("piQType")?.value || "MCQ_SINGLE";
  const optsSec = document.getElementById("piQOptionsSection");
  const wSingle = document.getElementById("piQAnswerSingleWrap");
  const wMulti = document.getElementById("piQAnswerMultiWrap");
  const wNum = document.getElementById("piQAnswerNumWrap");

  const isNum = type === "NUMERICAL";
  const isMulti = type === "MCQ_MULTIPLE";
  optsSec?.classList.toggle("hidden", isNum);
  wSingle?.classList.toggle("hidden", isNum || isMulti);
  wMulti?.classList.toggle("hidden", !isMulti);
  wNum?.classList.toggle("hidden", !isNum);
}

function readModalFormPayload() {
  const id = document.getElementById("piQId")?.value.trim() || "";
  const rawBankTarget = document.getElementById("piQBankTarget")?.value || "master";
  const questionType = document.getElementById("piQType")?.value || "MCQ_SINGLE";
  const stem = document.getElementById("piQStem")?.value || "";
  const options =
    questionType === "NUMERICAL"
      ? []
      : ["piQOptA", "piQOptB", "piQOptC", "piQOptD"].map((oid) => document.getElementById(oid)?.value || "");

  let answer;
  if (questionType === "MCQ_SINGLE") {
    answer = document.getElementById("piQAnswerSingle")?.value || "A";
  } else if (questionType === "MCQ_MULTIPLE") {
    answer = Array.from(document.querySelectorAll(".pi-multi-ans:checked")).map((c) => c.value);
  } else {
    answer = document.getElementById("piQAnswerNum")?.value.trim() || "";
  }

  const examIds = Array.from(document.querySelectorAll(".pi-q-exam:checked")).map((c) => c.value);
  const conceptIds = (document.getElementById("piQConcepts")?.value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const tags = (document.getElementById("piQTags")?.value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const isPyq = Boolean(document.getElementById("piQIsPyq")?.checked);
  const pyqYearRaw = document.getElementById("piQPyqYear")?.value.trim();
  const rawWeightLabel = document.getElementById("piQWeightage")?.value || "medium";
  const examWeightage = rawWeightLabel === "high" ? 0.85 : rawWeightLabel === "low" ? 0.35 : 0.6;
  const rawVer = String(document.getElementById("piQVerStatus")?.value || "pending").toLowerCase();
  const canonicalVerStatus =
    rawVer === "passed" || rawVer === "human_verified"
      ? "PASSED"
      : rawVer === "uncertain"
      ? "UNCERTAIN"
      : rawVer === "failed"
      ? "FAILED"
      : "pending";
  const bankType = rawBankTarget === "variant" ? "variant" : "official_bank";
  const rawClass = Number(document.getElementById("piQClassLevel")?.value);
  const classLevel = rawClass === 11 ? 11 : 12;

  return {
    ...(id ? { id } : {}),
    bankType,
    bankTarget: rawBankTarget,
    questionType,
    stem: stem.trim(),
    options,
    answer,
    numericTolerance: questionType === "NUMERICAL" ? Number(document.getElementById("piQTolerance")?.value || 0.05) : 0.05,
    solution: document.getElementById("piQSolution")?.value.trim() || "",
    hint: document.getElementById("piQHint")?.value.trim() || "",
    examIds,
    subjectId: document.getElementById("piQSubject")?.value || "",
    chapterId: document.getElementById("piQChapter")?.value || "",
    conceptIds,
    classLevel,
    tags,
    difficulty: document.getElementById("piQDifficulty")?.value || "medium",
    difficultyScore: Number(document.getElementById("piQDifficultyScore")?.value || 0.55),
    examWeightage,
    estimatedTimeSec: Number(document.getElementById("piQEstTime")?.value || 120),
    isPyq,
    pyqYear: isPyq && pyqYearRaw ? Number(pyqYearRaw) : null,
    source: {
      type: document.getElementById("piQSourceOrigin")?.value.trim() || "internal",
      name: document.getElementById("piQSourceName")?.value.trim() || "",
      model: document.getElementById("piQModelVersion")?.value.trim() || "",
    },
    rights: {
      license: document.getElementById("piQLicenseStatus")?.value || "proprietary",
      attribution: document.getElementById("piQAttribution")?.value.trim() || "",
      commercialUse: Boolean(document.getElementById("piQRedistAllowed")?.checked),
      redistributionAllowed: Boolean(document.getElementById("piQRedistAllowed")?.checked),
    },
    tenantId: document.getElementById("piQTenantId")?.value.trim() || "global",
    publicationStatus: document.getElementById("piQPubStatus")?.value || "pending_review",
    verification: {
      status: canonicalVerStatus,
    },
    adminNotes: document.getElementById("piQAdminNotes")?.value.trim() || "",
  };
}

function resetQuestionModalForm() {
  document.getElementById("piQId").value = "";
  document.getElementById("piQReviewTaskId").value = "";
  document.getElementById("piQBankTarget").value = "master";
  document.getElementById("piQType").value = "MCQ_SINGLE";
  document.getElementById("piQStem").value = "";
  ["piQOptA", "piQOptB", "piQOptC", "piQOptD"].forEach((id) => (document.getElementById(id).value = ""));
  document.getElementById("piQAnswerSingle").value = "A";
  document.querySelectorAll(".pi-multi-ans").forEach((c) => (c.checked = false));
  document.getElementById("piQAnswerNum").value = "";
  document.getElementById("piQTolerance").value = "0.01";
  document.getElementById("piQSolution").value = "";
  document.getElementById("piQHint").value = "";
  document.querySelectorAll(".pi-q-exam").forEach((c, idx) => (c.checked = idx === 0));
  document.getElementById("piQConcepts").value = "";
  document.getElementById("piQClassLevel").value = "12";
  document.getElementById("piQTags").value = "";
  document.getElementById("piQDifficulty").value = "medium";
  document.getElementById("piQDifficultyScore").value = "0.5";
  document.getElementById("piQWeightage").value = "medium";
  document.getElementById("piQEstTime").value = "120";
  document.getElementById("piQIsPyq").checked = false;
  document.getElementById("piQPyqYear").value = "";
  document.getElementById("piQSourceOrigin").value = "manual";
  document.getElementById("piQSourceName").value = "";
  document.getElementById("piQAttribution").value = "";
  document.getElementById("piQModelVersion").value = "";
  document.getElementById("piQLicenseStatus").value = "owned";
  document.getElementById("piQRedistAllowed").checked = true;
  document.getElementById("piQTenantId").value = "global";
  document.getElementById("piQPubStatus").value = "approved";
  document.getElementById("piQVerStatus").value = "pending";
  document.getElementById("piQAdminNotes").value = "";
  document.getElementById("piQAuditBox").classList.add("hidden");
  document.getElementById("piQFormError").classList.add("hidden");
  document.getElementById("piModalVerifyResult").classList.add("hidden");
  document.getElementById("piDupWarningBox").classList.add("hidden");
  syncQuestionTypeControls();
}

function openQuestionModal(q = null, { isDuplicate = false, reviewTaskId = "" } = {}) {
  populateAllTaxonomyDropdowns();
  resetQuestionModalForm();

  const titleEl = document.getElementById("piQModalTitle");
  const badgeEl = document.getElementById("piQModalBadge");
  const saveAddBtn = document.getElementById("piQSaveAddBtn");

  if (q && !isDuplicate && q.id) {
    if (titleEl) titleEl.textContent = reviewTaskId ? "Edit & Approve Question" : "Edit Question";
    if (badgeEl) badgeEl.textContent = truncateText(q.id, 18);
    if (saveAddBtn) saveAddBtn.classList.add("hidden");
  } else {
    if (titleEl) titleEl.textContent = isDuplicate ? "Duplicate Question" : "Add Question";
    if (badgeEl) badgeEl.textContent = isDuplicate ? "CLONE" : "NEW";
    if (saveAddBtn) saveAddBtn.classList.remove("hidden");
  }

  document.getElementById("piQReviewTaskId").value = reviewTaskId || "";

  if (q) {
    const nq = normalizeQuestion(q);
    document.getElementById("piQId").value = isDuplicate ? "" : nq.id || "";
    document.getElementById("piQBankTarget").value = nq.bankType === "variant" ? "variant" : "master";
    document.getElementById("piQType").value = nq.questionType || "MCQ_SINGLE";
    document.getElementById("piQStem").value = nq.stem || "";
    const opts = nq.options || [];
    ["piQOptA", "piQOptB", "piQOptC", "piQOptD"].forEach((oid, idx) => {
      document.getElementById(oid).value = getOptionText(opts[idx]);
    });
    if (nq.questionType === "MCQ_SINGLE") {
      document.getElementById("piQAnswerSingle").value = String(nq.answer || "A").toUpperCase();
    } else if (nq.questionType === "MCQ_MULTIPLE") {
      const set = new Set((Array.isArray(nq.answer) ? nq.answer : String(nq.answer || "").split(",")).map((s) => s.trim().toUpperCase()));
      document.querySelectorAll(".pi-multi-ans").forEach((c) => (c.checked = set.has(c.value)));
    } else {
      document.getElementById("piQAnswerNum").value = nq.answer !== undefined && nq.answer !== null ? String(nq.answer) : "";
      document.getElementById("piQTolerance").value = String(nq.numericTolerance ?? 0.01);
    }
    document.getElementById("piQSolution").value = nq.solution || "";
    document.getElementById("piQHint").value = nq.hint || "";
    const exSet = new Set(nq.examIds || []);
    document.querySelectorAll(".pi-q-exam").forEach((c) => (c.checked = exSet.has(c.value)));
    const qSubj = document.getElementById("piQSubject");
    if (qSubj && nq.subjectId) {
      if (!Array.from(qSubj.options).some((o) => o.value === nq.subjectId)) {
        const opt = document.createElement("option");
        opt.value = nq.subjectId;
        opt.textContent = nq.subjectId;
        qSubj.appendChild(opt);
      }
      qSubj.value = nq.subjectId;
      populateSelectOptions(document.getElementById("piQChapter"), filterChaptersFor(nq.subjectId), { keepValue: false });
    }
    const qChap = document.getElementById("piQChapter");
    if (qChap && nq.chapterId) {
      if (!Array.from(qChap.options).some((o) => o.value === nq.chapterId)) {
        const opt = document.createElement("option");
        opt.value = nq.chapterId;
        opt.textContent = nq.chapterId;
        qChap.appendChild(opt);
      }
      qChap.value = nq.chapterId;
    }
    document.getElementById("piQConcepts").value = (nq.conceptIds || []).join(", ");
    document.getElementById("piQClassLevel").value = nq.classLevel || "12";
    document.getElementById("piQTags").value = (nq.tags || []).join(", ");
    document.getElementById("piQDifficulty").value = nq.difficulty || "medium";
    document.getElementById("piQDifficultyScore").value = String(nq.difficultyScore ?? 0.5);
    document.getElementById("piQWeightage").value = nq.examWeightage || "medium";
    document.getElementById("piQEstTime").value = String(nq.estimatedTimeSec || 120);
    document.getElementById("piQIsPyq").checked = Boolean(nq.isPyq);
    document.getElementById("piQPyqYear").value = nq.pyqYear ? String(nq.pyqYear) : "";
    document.getElementById("piQSourceOrigin").value = nq.source?.type || nq.source?.origin || "internal";
    document.getElementById("piQSourceName").value = nq.source?.name || "";
    document.getElementById("piQAttribution").value = nq.rights?.attribution || nq.source?.attribution || nq.attribution || "";
    document.getElementById("piQModelVersion").value = nq.source?.model || nq.source?.modelVersion || nq.modelVersion || "";
    document.getElementById("piQLicenseStatus").value = nq.rights?.license || nq.rights?.licenseStatus || "owned";
    document.getElementById("piQRedistAllowed").checked = nq.rights?.commercialUse !== false && nq.rights?.redistributionAllowed !== false;
    document.getElementById("piQTenantId").value = nq.tenantId || "global";
    document.getElementById("piQPubStatus").value = nq.publicationStatus || "pending_review";
    document.getElementById("piQVerStatus").value = String(nq.verification?.status || "pending").toLowerCase();
    document.getElementById("piQAdminNotes").value = nq.adminNotes || "";

    if (!isDuplicate && nq.id) {
      const auditBox = document.getElementById("piQAuditBox");
      if (auditBox) {
        auditBox.innerHTML =
          `<div><strong>ID:</strong> <span class="select-all text-ink">${escapeHtml(nq.id)}</span>` +
          (nq.parentQuestionId ? ` · <strong>Parent:</strong> ${escapeHtml(nq.parentQuestionId)}` : "") +
          `</div><div><strong>Created:</strong> ${escapeHtml(formatDateCompact(nq.createdAt))} by ${escapeHtml(nq.createdBy || "—")} · ` +
          `<strong>Updated:</strong> ${escapeHtml(formatDateCompact(nq.updatedAt))} by ${escapeHtml(nq.updatedBy || "—")}</div>`;
        auditBox.classList.remove("hidden");
      }
    }
    syncQuestionTypeControls();
  }

  const modal = document.getElementById("piQuestionModal");
  state.modalCloseFn = openAccessibleModal(modal, {
    ariaLabelledBy: "piQModalTitle",
    closeOnEscape: true,
    closeOnBackdrop: false,
    initialFocusSelector: "#piQStem",
  });
  scheduleLivePreview();
}

function scheduleLivePreview() {
  clearTimeout(state.previewTimer);
  state.previewTimer = setTimeout(renderLivePreview, 180);
}

function renderLivePreview() {
  const payload = readModalFormPayload();
  const badgesEl = document.getElementById("piStage1Badges");
  const texOk = isLatexBalanced(payload.stem) && isLatexBalanced(payload.solution);
  const isNum = payload.questionType === "NUMERICAL";
  const optsOk = isNum || (payload.options.length === 4 && payload.options.every((o) => String(o || "").trim().length > 0));
  const ansOk = isNum
    ? isNumericAnswerValid(payload.answer)
    : payload.questionType === "MCQ_MULTIPLE"
    ? Array.isArray(payload.answer) && payload.answer.length > 0
    : ["A", "B", "C", "D"].includes(String(payload.answer));

  const badge = (ok, label) =>
    `<span class="px-2 py-0.5 border font-bold ${ok ? "border-emerald-600 bg-emerald-50 text-emerald-700" : "border-examred bg-examred/5 text-examred"}">${ok ? "✓" : "✕"} ${escapeHtml(label)}</span>`;

  if (badgesEl) {
    badgesEl.innerHTML = [
      badge(texOk, "Balanced $...$"),
      isNum ? badge(ansOk, "Valid Numeric Answer") : badge(optsOk, "Valid Options (4)"),
      !isNum ? badge(ansOk, "Valid Answer Key") : "",
    ].join("");
  }

  const metaEl = document.getElementById("piPrevMeta");
  const examEl = document.getElementById("piPrevExamTags");
  const stemEl = document.getElementById("piPrevStem");
  const optsEl = document.getElementById("piPrevOptions");
  const hintBox = document.getElementById("piPrevHintBox");
  const solBox = document.getElementById("piPrevSolutionBox");

  if (metaEl) metaEl.textContent = `${payload.questionType.replace("_", " ")} · ${payload.difficulty.toUpperCase()} · ${payload.estimatedTimeSec}s`;
  if (examEl) examEl.textContent = payload.examIds.map((e) => EXAM_LABELS[e] || e).join(" · ");

  if (stemEl) {
    stemEl.innerHTML = payload.stem
      ? formatMathText(payload.stem)
      : `<span class="pi-preview-muted italic">Start typing a question stem to see live MathJax, SMILES, and SVG preview…</span>`;
  }

  if (optsEl) {
    if (isNum) {
      optsEl.innerHTML = `<div class="pi-preview-box border p-3 font-mono text-xs">Numerical Answer: <strong>${escapeHtml(payload.answer || "—")}</strong> ± ${escapeHtml(payload.numericTolerance ?? 0.01)}</div>`;
    } else {
      const correctSet = new Set(Array.isArray(payload.answer) ? payload.answer : [String(payload.answer)]);
      optsEl.innerHTML = ["A", "B", "C", "D"]
        .map((letter, idx) => {
          const isAns = correctSet.has(letter);
          const txt = payload.options[idx] || "";
          return (
            `<div class="pi-preview-box border ${isAns ? "border-emerald-600" : ""} p-2.5 flex items-start gap-2.5 text-sm">` +
            `<span class="font-mono text-xs font-bold px-1.5 py-0.5 border ${isAns ? "border-emerald-600 text-emerald-700" : "border-ink"} shrink-0">${letter}</span>` +
            `<div class="flex-1 font-serif leading-snug">${txt ? formatMathText(txt) : `<span class="pi-preview-muted italic">Option ${letter}</span>`}</div>` +
            (isAns ? `<span class="font-mono text-[10px] font-bold text-emerald-700 shrink-0">✓ KEY</span>` : "") +
            `</div>`
          );
        })
        .join("");
    }
  }

  if (hintBox) {
    if (payload.hint) {
      hintBox.innerHTML = `<strong class="font-mono text-[10px] uppercase block mb-0.5">Hint:</strong>${formatMathText(payload.hint)}`;
      hintBox.classList.remove("hidden");
    } else {
      hintBox.classList.add("hidden");
    }
  }

  if (solBox) {
    if (payload.solution) {
      solBox.innerHTML = `<strong class="font-mono text-[10px] uppercase block">Solution:</strong><div>${formatMathText(payload.solution)}</div>`;
      solBox.classList.remove("hidden");
    } else {
      solBox.classList.add("hidden");
    }
  }

  const card = document.getElementById("piLivePreviewCard");
  if (card) renderScienceContentInContainer(card).catch(() => {});
}

// Quick-insert tokens into stem textarea
document.querySelectorAll(".pi-insert-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const ta = document.getElementById("piQStem");
    if (!ta) return;
    const token = btn.dataset.piInsert || "";
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
    ta.focus();
    ta.selectionStart = ta.selectionEnd = start + token.length;
    scheduleLivePreview();
  });
});

document.getElementById("piQType")?.addEventListener("change", () => {
  syncQuestionTypeControls();
  scheduleLivePreview();
});
document.getElementById("piQuestionForm")?.addEventListener("input", scheduleLivePreview);
document.getElementById("piQuestionForm")?.addEventListener("change", scheduleLivePreview);

document.getElementById("piPreviewThemeBtn")?.addEventListener("click", (e) => {
  const card = document.getElementById("piLivePreviewCard");
  const isLight = e.currentTarget.dataset.theme !== "dark";
  e.currentTarget.dataset.theme = isLight ? "dark" : "light";
  e.currentTarget.textContent = isLight ? "Preview: Dark" : "Preview: Light";
  card?.classList.toggle("pi-preview-light", !isLight);
  card?.classList.toggle("pi-preview-dark", isLight);
});

document.getElementById("piCheckDuplicatesBtn")?.addEventListener("click", async () => {
  const payload = readModalFormPayload();
  const box = document.getElementById("piDupWarningBox");
  if (!payload.stem) {
    showToast("Enter a question stem first.", "error");
    return;
  }
  box.classList.remove("hidden");
  box.textContent = "Checking for similar questions…";
  try {
    const res = await piFetch("/questions/verify", {
      method: "POST",
      body: { question: payload, persistOutcomes: false, runBlindSolver: false },
    });
    const out0 = res.outcomes?.[0];
    const v = out0?.verification || {};
    const dups = res.duplicates || (v.duplicateOf ? [{ id: v.duplicateOf, score: v.duplicateScore, stem: "" }] : []);
    if (!dups.length) {
      box.className = "border-2 border-emerald-600 bg-emerald-50 p-2.5 font-mono text-[11px] text-emerald-700";
      box.textContent = "No near-duplicate questions found (threshold 87%).";
    } else {
      box.className = "border-2 border-amber-600 bg-paper p-2.5 font-mono text-[11px] text-ink space-y-1";
      box.innerHTML =
        `<strong class="text-amber-600 block">⚠ ${dups.length} possible duplicate(s) found:</strong>` +
        dups
          .slice(0, 4)
          .map((d) => `<div>• <code>${escapeHtml(d.id || "—")}</code> (${escapeHtml(d.score ?? d.similarity ?? "?")}%): ${escapeHtml(truncateText(d.stem || "", 90))}</div>`)
          .join("");
    }
  } catch (err) {
    box.className = "border-2 border-examred bg-examred/5 p-2.5 font-mono text-[11px] text-examred";
    box.textContent = err?.message || "Duplicate check failed.";
  }
});

// Side-by-side Verify inside modal (does NOT overwrite stored answer)
document.getElementById("piQRunVerifyBtn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const payload = readModalFormPayload();
  const out = document.getElementById("piModalVerifyResult");
  if (!payload.stem) {
    showToast("Enter a question stem before verifying.", "error");
    return;
  }
  btn.disabled = true;
  out.classList.remove("hidden");
  out.innerHTML = `<p class="font-mono text-xs text-jeeblue">Running Stage-1 (MathJS/LaTeX) + Qwen blind verification…</p>`;
  try {
    const res = await piFetch("/questions/verify", {
      method: "POST",
      body: { question: payload, persistOutcomes: false, runBlindSolver: true },
    });
    const out0 = res.outcomes?.[0];
    const v = out0?.verification || {};
    const verdict = String(out0?.status || res.verdict || res.result?.verdict || "uncertain").toUpperCase();
    const qwenAns = v.stage2Answer ?? res.qwenAnswer ?? res.result?.qwenAnswer ?? res.result?.blindAnswer ?? "—";
    const reasoning = v.notes || res.reasoning || res.result?.reasoning || res.message || "";
    const issues = v.stage1Issues || res.issues || res.stage1?.issues || [];
    const cls = verdict === "PASSED" ? "text-emerald-700 border-emerald-600" : verdict === "FAILED" ? "text-examred border-examred" : "text-amber-600 border-amber-600";
    out.innerHTML =
      `<div class="flex items-center justify-between border-b border-gridline pb-1.5">` +
      `<span class="font-mono text-[11px] font-bold uppercase text-ink">Verification Result (Read-only Preview)</span>` +
      `<span class="px-2 py-0.5 border font-mono text-[10px] font-bold ${cls}">${escapeHtml(verdict)}</span></div>` +
      `<div class="grid grid-cols-2 gap-2 font-mono text-xs">` +
      `<div class="bg-paper border border-gridline p-2"><span class="text-[10px] text-pencil block">STORED ANSWER</span><strong class="text-ink">${escapeHtml(formatAnswerDisplay(payload))}</strong></div>` +
      `<div class="bg-paper border border-gridline p-2"><span class="text-[10px] text-pencil block">QWEN BLIND ANSWER</span><strong class="text-jeeblue">${escapeHtml(String(qwenAns))}</strong></div>` +
      `</div>` +
      (issues.length ? `<div class="font-mono text-[11px] text-examred">Stage-1 Issues: ${escapeHtml(issues.join("; "))}</div>` : "") +
      (reasoning ? `<p class="font-serif text-xs text-graphite">${escapeHtml(reasoning)}</p>` : "");
  } catch (err) {
    out.innerHTML = `<p class="font-mono text-xs text-examred">${escapeHtml(err?.message || "Verification failed.")}</p>`;
  } finally {
    btn.disabled = false;
  }
});

async function saveQuestionFromModal({ addAnother = false } = {}) {
  const errEl = document.getElementById("piQFormError");
  errEl?.classList.add("hidden");
  const payload = readModalFormPayload();
  const reviewTaskId = document.getElementById("piQReviewTaskId")?.value.trim();

  if (!payload.stem) {
    errEl.textContent = "Question stem is required.";
    errEl.classList.remove("hidden");
    return;
  }
  if (!payload.examIds.length) {
    errEl.textContent = "Select at least one exam.";
    errEl.classList.remove("hidden");
    return;
  }
  if (payload.questionType === "NUMERICAL" && !isNumericAnswerValid(payload.answer)) {
    errEl.textContent = "Enter a valid numeric answer (e.g. 42, -3.14, or 3/4).";
    errEl.classList.remove("hidden");
    return;
  }
  if (payload.questionType !== "NUMERICAL" && payload.options.some((o) => !String(o).trim())) {
    errEl.textContent = "All four options (A–D) must be non-empty for MCQ questions.";
    errEl.classList.remove("hidden");
    return;
  }

  const saveBtn = document.getElementById("piQSaveBtn");
  const saveAddBtn = document.getElementById("piQSaveAddBtn");
  if (saveBtn) saveBtn.disabled = true;
  if (saveAddBtn) saveAddBtn.disabled = true;

  try {
    let savedId = payload.id;
    if (payload.id) {
      await piFetch(`/questions/${encodeURIComponent(payload.id)}?bankType=${encodeURIComponent(payload.bankType || "official_bank")}`, {
        method: "PATCH",
        body: payload,
      });
    } else {
      const res = await piFetch("/questions", {
        method: "POST",
        body: payload,
      });
      savedId = res.id || res.question?.id || "";
    }

    if (reviewTaskId) {
      await piFetch(`/review-tasks/${encodeURIComponent(reviewTaskId)}`, {
        method: "PATCH",
        body: { decision: "edit_and_approve", notes: payload.adminNotes || "Edited and approved in admin UI", edits: payload },
      });
      showToast("Question saved & review task approved!", "success");
      state.reviewLoaded = false;
      loadReviewTasks();
      refreshReviewBadge();
    } else {
      showToast(payload.id ? "Question updated." : "Question added to bank.", "success");
    }

    await loadQuestions();
    if (addAnother) {
      const keepExamIds = payload.examIds;
      const keepSubject = payload.subjectId;
      const keepChapter = payload.chapterId;
      resetQuestionModalForm();
      document.querySelectorAll(".pi-q-exam").forEach((c) => (c.checked = keepExamIds.includes(c.value)));
      const qSubj = document.getElementById("piQSubject");
      if (qSubj && keepSubject) qSubj.value = keepSubject;
      populateSelectOptions(document.getElementById("piQChapter"), filterChaptersFor(keepSubject), { keepValue: false });
      const qChap = document.getElementById("piQChapter");
      if (qChap && keepChapter) qChap.value = keepChapter;
      scheduleLivePreview();
      document.getElementById("piQStem")?.focus();
    } else {
      state.modalCloseFn?.();
    }
  } catch (err) {
    errEl.textContent = err?.message || "Failed to save question.";
    errEl.classList.remove("hidden");
  } finally {
    if (saveBtn) saveBtn.disabled = false;
    if (saveAddBtn) saveAddBtn.disabled = false;
  }
}

document.getElementById("piAddQuestionBtn")?.addEventListener("click", () => openQuestionModal(null));
document.getElementById("piQModalCloseBtn")?.addEventListener("click", () => state.modalCloseFn?.());
document.getElementById("piQuestionForm")?.addEventListener("submit", (e) => {
  e.preventDefault();
  saveQuestionFromModal({ addAnother: false });
});
document.getElementById("piQSaveAddBtn")?.addEventListener("click", () => saveQuestionFromModal({ addAnother: true }));

// -------------------- ARCHIVE / PERMANENT DELETE SAFETY MODAL --------------------
function openDeleteModal(q) {
  state.pendingDeleteQuestion = q;
  document.getElementById("piDeleteQId").textContent = q.id;
  const input = document.getElementById("piHardDeleteConfirmInput");
  const hardBtn = document.getElementById("piHardDeleteBtn");
  if (input) input.value = "";
  if (hardBtn) hardBtn.disabled = true;

  state.deleteModalCloseFn = openAccessibleModal(document.getElementById("piDeleteModal"), {
    role: "alertdialog",
    closeOnEscape: true,
    initialFocusSelector: "#piSoftArchiveBtn",
  });
}

document.getElementById("piHardDeleteConfirmInput")?.addEventListener("input", (e) => {
  const hardBtn = document.getElementById("piHardDeleteBtn");
  if (hardBtn) hardBtn.disabled = e.target.value.trim() !== "DELETE";
});
document.getElementById("piDeleteCloseBtn")?.addEventListener("click", () => state.deleteModalCloseFn?.());
document.getElementById("piDeleteCancelBtn")?.addEventListener("click", () => state.deleteModalCloseFn?.());

document.getElementById("piSoftArchiveBtn")?.addEventListener("click", async () => {
  const q = state.pendingDeleteQuestion;
  if (!q) return;
  try {
    await piFetch(`/questions/${encodeURIComponent(q.id)}?bankType=${encodeURIComponent(q.bankType || "master")}`, { method: "DELETE" });
    showToast(`Archived ${truncateText(q.id, 14)}.`, "success");
    state.deleteModalCloseFn?.();
    await loadQuestions();
  } catch (err) {
    showToast(err?.message || "Archive failed.", "error");
  }
});

document.getElementById("piHardDeleteBtn")?.addEventListener("click", async () => {
  const q = state.pendingDeleteQuestion;
  if (!q) return;
  try {
    await piFetch(`/questions/${encodeURIComponent(q.id)}?hard=true&bankType=${encodeURIComponent(q.bankType || "master")}`, { method: "DELETE" });
    showToast(`Permanently deleted ${truncateText(q.id, 14)}.`, "success");
    state.selectedIds.delete(q.id);
    state.selectedMap.delete(q.id);
    updateBulkBar();
    state.deleteModalCloseFn?.();
    await loadQuestions();
  } catch (err) {
    showToast(err?.message || "Permanent delete failed.", "error");
  }
});

// -------------------- IMPORT MODAL (QBP / JSON / JSONL / CSV) --------------------
function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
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
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => (obj[h] = r[idx] ?? ""));
    return obj;
  });
}

function parseImportFileContent(name, content) {
  const lower = String(name || "").toLowerCase();
  const trimmed = String(content || "").trim();
  if (!trimmed) throw new Error("Selected file is empty.");

  if (lower.endsWith(".csv")) {
    return { format: "csv", records: parseCsvRows(trimmed) };
  }
  if (lower.endsWith(".jsonl") || (!trimmed.startsWith("[") && !trimmed.startsWith("{") && trimmed.includes("\n"))) {
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
    return { format: "jsonl", records: lines.map((l, idx) => { try { return JSON.parse(l); } catch { throw new Error(`Invalid JSONL on line ${idx + 1}`); } }) };
  }
  const parsed = JSON.parse(trimmed);
  if (Array.isArray(parsed)) return { format: "json", records: parsed };
  if (Array.isArray(parsed.questions)) return { format: "qbp", records: parsed.questions };
  if (Array.isArray(parsed.items)) return { format: "json", records: parsed.items };
  if (Array.isArray(parsed.records)) return { format: "json", records: parsed.records };
  return { format: "json", records: [parsed] };
}

function handleImportFile(file) {
  if (!file) return;
  const errEl = document.getElementById("piImportError");
  const label = document.getElementById("piImportFileLabel");
  errEl?.classList.add("hidden");
  document.getElementById("piImportPreviewBox")?.classList.add("hidden");
  document.getElementById("piImportFinalLog")?.classList.add("hidden");
  document.getElementById("piImportCommitBtn").disabled = true;

  const reader = new FileReader();
  reader.onload = () => {
    try {
      const { format, records } = parseImportFileContent(file.name, String(reader.result || ""));
      state.importFormat = format;
      state.importRecords = records;
      if (label) label.textContent = `Loaded ${file.name} (${records.length} record${records.length === 1 ? "" : "s"}, ${format.toUpperCase()})`;
      document.getElementById("piImportDryRunBtn").disabled = records.length === 0;
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || "Could not parse import file.";
        errEl.classList.remove("hidden");
      }
      document.getElementById("piImportDryRunBtn").disabled = true;
    }
  };
  reader.readAsText(file);
}

document.getElementById("piOpenImportBtn")?.addEventListener("click", () => {
  state.importRecords = [];
  document.getElementById("piImportFileLabel").textContent = "";
  document.getElementById("piImportError").classList.add("hidden");
  document.getElementById("piImportPreviewBox").classList.add("hidden");
  document.getElementById("piImportFinalLog").classList.add("hidden");
  document.getElementById("piImportDryRunBtn").disabled = true;
  document.getElementById("piImportCommitBtn").disabled = true;
  state.importModalCloseFn = openAccessibleModal(document.getElementById("piImportModal"), {
    closeOnEscape: true,
    closeOnBackdrop: false,
  });
});
document.getElementById("piImportCloseBtn")?.addEventListener("click", () => state.importModalCloseFn?.());
document.getElementById("piImportCancelBtn")?.addEventListener("click", () => state.importModalCloseFn?.());

const dropzone = document.getElementById("piImportDropzone");
const fileInput = document.getElementById("piImportFileInput");
dropzone?.addEventListener("click", () => fileInput?.click());
fileInput?.addEventListener("change", (e) => handleImportFile(e.target.files?.[0]));
dropzone?.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("is-dragover");
});
dropzone?.addEventListener("dragleave", () => dropzone.classList.remove("is-dragover"));
dropzone?.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("is-dragover");
  handleImportFile(e.dataTransfer?.files?.[0]);
});

document.getElementById("piImportDryRunBtn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const errEl = document.getElementById("piImportError");
  const prevBox = document.getElementById("piImportPreviewBox");
  const details = document.getElementById("piImportDetails");
  errEl?.classList.add("hidden");
  btn.disabled = true;
  try {
    const targetBank = document.getElementById("piImportTarget")?.value || "master";
    const defaultBankType = targetBank === "variant" ? "variant" : "official_bank";
    const res = await piFetch("/questions/import", {
      method: "POST",
      body: {
        dryRun: true,
        format: state.importFormat,
        defaultBankType,
        sourceName: document.getElementById("piImportSourceName")?.value.trim() || undefined,
        records: state.importRecords,
      },
    });
    const sum = res.summary || res;
    const validNum = Number(sum.validCount ?? sum.validMaster ?? sum.valid ?? sum.approved ?? 0);
    const pendingNum = Number(sum.pendingReview ?? sum.pending ?? 0);
    const dupNum = Number(sum.duplicates ?? (Array.isArray(sum.duplicateRows) ? sum.duplicateRows.length : 0));
    const errs = res.errors || sum.errorRows || [];
    const dups = res.duplicateRows || sum.duplicateRows || [];
    const errNum = Number(sum.errorCount ?? sum.schemaErrors ?? errs.length ?? 0);
    document.getElementById("piImpValidCount").textContent = String(validNum);
    document.getElementById("piImpPendingCount").textContent = String(pendingNum);
    document.getElementById("piImpDupCount").textContent = String(dupNum);
    document.getElementById("piImpErrCount").textContent = String(errNum);

    const lines = [];
    errs.slice(0, 50).forEach((er) => {
      const reasonTxt = Array.isArray(er.reasons) ? er.reasons.join("; ") : er.reason || er.error || JSON.stringify(er);
      lines.push(`<div class="text-examred">✕ Row ${escapeHtml(er.row ?? er.index ?? "?")}: ${escapeHtml(reasonTxt)}</div>`);
    });
    dups.slice(0, 50).forEach((dp) => {
      lines.push(`<div class="text-jeeblue">≈ Row ${escapeHtml(dp.row ?? dp.index ?? "?")}: Duplicate of ${escapeHtml(dp.matchId || dp.id || "existing")} (${escapeHtml(dp.score ?? "")}%)</div>`);
    });
    if (!lines.length) {
      lines.push(`<div class="text-emerald-700 font-bold">✓ All records passed dry-run validation. Ready to commit.</div>`);
    }
    if (details) details.innerHTML = lines.join("");
    prevBox?.classList.remove("hidden");
    document.getElementById("piImportCommitBtn").disabled = validNum + pendingNum === 0;
  } catch (err) {
    if (errEl) {
      errEl.textContent = err?.message || "Dry-run import failed.";
      errEl.classList.remove("hidden");
    }
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("piImportCommitBtn")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  const errEl = document.getElementById("piImportError");
  const logEl = document.getElementById("piImportFinalLog");
  errEl?.classList.add("hidden");
  btn.disabled = true;

  const targetBank = document.getElementById("piImportTarget")?.value || "master";
  const defaultBankType = targetBank === "variant" ? "variant" : "official_bank";
  const sourceName = document.getElementById("piImportSourceName")?.value.trim() || undefined;
  const chunkSize = 200;
  let committed = 0;
  let skipped = 0;
  let failed = 0;

  try {
    for (let i = 0; i < state.importRecords.length; i += chunkSize) {
      const chunk = state.importRecords.slice(i, i + chunkSize);
      const res = await piFetch("/questions/import", {
        method: "POST",
        body: {
          dryRun: false,
          format: state.importFormat,
          defaultBankType,
          sourceName,
          records: chunk,
        },
        timeoutMs: 60000,
      });
      const sum = res.summary || res;
      committed += Number(sum.committedCount ?? sum.imported ?? sum.committed ?? sum.created ?? 0);
      skipped += Number(sum.duplicates ?? sum.skipped ?? 0);
      failed += Number(sum.errorCount ?? sum.schemaErrors ?? sum.failed ?? (res.errors?.length || 0));
    }
    if (logEl) {
      logEl.innerHTML = `<strong>Import Complete:</strong> ${committed} committed · ${skipped} skipped/duplicates · ${failed} errors.`;
      logEl.classList.remove("hidden");
    }
    showToast(`Imported ${committed} question(s).`, "success");
    await loadQuestions({ resetPage: true });
    refreshReviewBadge();
  } catch (err) {
    if (errEl) {
      errEl.textContent = err?.message || "Import commit failed.";
      errEl.classList.remove("hidden");
    }
    btn.disabled = false;
  }
});

// -------------------- REVIEW QUEUE TAB --------------------
async function refreshReviewBadge() {
  const badge = document.getElementById("piReviewPendingBadge");
  if (!badge || !auth.currentUser) return;
  try {
    const res = await piFetch("/review-tasks?status=open&limit=1");
    const openCount = Number(res.pendingCount ?? res.openCount ?? res.total ?? (Array.isArray(res.tasks) ? res.tasks.length : 0));
    if (openCount > 0) {
      badge.textContent = String(openCount);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  } catch {
    // Non-fatal on initial load
  }
}

async function loadReviewTasks() {
  const list = document.getElementById("piReviewList");
  const type = document.getElementById("piReviewTypeFilter")?.value || "all";
  const status = document.getElementById("piReviewStatusFilter")?.value || "open";
  if (list) list.innerHTML = `<div class="bg-white border-2 border-ink p-8 text-center font-mono text-xs text-pencil">Loading review queue…</div>`;

  try {
    const params = new URLSearchParams();
    if (type !== "all") params.set("type", type);
    if (status !== "all") params.set("status", status);
    const res = await piFetch(`/review-tasks?${params.toString()}`);
    const items = res.tasks || res.items || res.data || [];
    state.reviewTasks = Array.isArray(items) ? items : [];
    state.reviewLoaded = true;
    renderReviewTasks();
    const openCount = Number(res.pendingCount ?? res.openCount ?? (status === "open" ? state.reviewTasks.length : 0));
    const badge = document.getElementById("piReviewPendingBadge");
    if (badge) {
      badge.textContent = String(openCount);
      badge.classList.toggle("hidden", openCount <= 0);
    }
  } catch (err) {
    if (list) list.innerHTML = `<div class="bg-white border-2 border-examred p-6 text-center font-mono text-xs text-examred">${escapeHtml(err?.message || "Failed to load review queue.")}</div>`;
  }
}

function renderReviewTasks() {
  const list = document.getElementById("piReviewList");
  if (!list) return;
  if (!state.reviewTasks.length) {
    list.innerHTML = `<div class="bg-white border-2 border-ink p-8 text-center font-mono text-xs text-pencil">No review tasks in this view. 🎉</div>`;
    return;
  }

  list.innerHTML = state.reviewTasks
    .map((task) => {
      const id = task.id || task.taskId || "";
      const q = task.question ? normalizeQuestion(task.question) : null;
      const reason = task.type || task.reason || "verification_uncertain";
      const storedAns = task.storedAnswer ?? (q ? formatAnswerDisplay(q) : "—");
      const blindAns = task.verification?.stage2Answer ?? task.qwenAnswer ?? task.blindAnswer ?? "—";
      const comment = task.reportComment || task.details || task.comment || task.message || (typeof task.reason === "string" && task.type ? task.reason : "");
      const status = task.status || "open";
      const isOpen = status === "open" || status === "pending";

      const rightCol =
        reason === "user_report"
          ? `<div class="bg-examred/5 border border-examred p-3 space-y-1"><span class="font-mono text-[10px] font-bold uppercase text-examred block">Student Report</span><p class="font-serif text-xs text-ink">${escapeHtml(comment || "No comment provided.")}</p></div>`
          : `<div class="bg-jeeblue/5 border border-jeeblue p-3 space-y-1"><span class="font-mono text-[10px] font-bold uppercase text-jeeblue block">Qwen Blind Answer</span><strong class="font-mono text-sm text-ink">${escapeHtml(String(blindAns))}</strong>${task.reasoning ? `<p class="font-serif text-[11px] text-pencil">${escapeHtml(task.reasoning)}</p>` : ""}</div>`;

      return `
        <article class="bg-white border-2 border-ink p-4 paper-card-shadow space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-gridline pb-2">
            <div class="flex flex-wrap items-center gap-2 font-mono text-[10px]">
              <span class="px-2 py-0.5 border border-ink bg-paper font-bold uppercase">${escapeHtml(reason)}</span>
              <span class="px-2 py-0.5 border uppercase ${statusPillClass(status)}">${escapeHtml(status)}</span>
              <span class="text-pencil">QID: <strong class="text-ink select-all">${escapeHtml(task.questionId || q?.id || "—")}</strong></span>
            </div>
            <span class="font-mono text-[10px] text-pencil">${escapeHtml(formatDateCompact(task.createdAt))}</span>
          </div>
          ${q?.stem ? `<div class="pi-math-cell font-serif text-sm text-ink bg-paper border border-gridline p-3">${formatMathText(truncateText(q.stem, 400))}</div>` : ""}
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div class="bg-paper border border-gridline p-3 space-y-1">
              <span class="font-mono text-[10px] font-bold uppercase text-pencil block">Stored Answer</span>
              <strong class="font-mono text-sm text-ink">${escapeHtml(String(storedAns))}</strong>
            </div>
            ${rightCol}
          </div>
          ${
            isOpen
              ? `<div class="flex flex-wrap justify-end gap-2 pt-2 border-t border-gridline">
                  <button type="button" data-rev-act="approve" data-id="${escapeHtml(id)}" class="border-2 border-emerald-600 bg-emerald-50 text-emerald-700 px-3 py-1.5 font-mono text-xs font-bold uppercase hover:bg-emerald-600 hover:text-white cursor-pointer">Approve</button>
                  <button type="button" data-rev-act="edit" data-id="${escapeHtml(id)}" class="border-2 border-ink bg-ink text-paper px-3 py-1.5 font-mono text-xs font-bold uppercase hover:bg-jeeblue hover:border-jeeblue cursor-pointer">Edit &amp; Approve</button>
                  <button type="button" data-rev-act="reject" data-id="${escapeHtml(id)}" class="border-2 border-examred bg-examred/5 text-examred px-3 py-1.5 font-mono text-xs font-bold uppercase hover:bg-examred hover:text-white cursor-pointer">Reject</button>
                  <button type="button" data-rev-act="dismiss" data-id="${escapeHtml(id)}" class="border-2 border-ink bg-white text-ink px-3 py-1.5 font-mono text-xs font-bold uppercase hover:bg-paper cursor-pointer">Dismiss Report</button>
                </div>`
              : ""
          }
        </article>
      `;
    })
    .join("");

  renderScienceContentInContainer(list).catch(() => {});
}

document.getElementById("piReviewList")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-rev-act]");
  if (!btn) return;
  const act = btn.dataset.revAct;
  const id = btn.dataset.id;
  const task = state.reviewTasks.find((t) => (t.id || t.taskId) === id);
  if (!task) return;

  if (act === "edit") {
    if (task.question) {
      openQuestionModal(task.question, { reviewTaskId: id });
    } else if (task.questionId) {
      try {
        const res = await piFetch(`/questions/${encodeURIComponent(task.questionId)}${task.bankType ? `?bankType=${encodeURIComponent(task.bankType)}` : ""}`);
        openQuestionModal(res.question || res.data || res, { reviewTaskId: id });
      } catch (err) {
        showToast(err?.message || "Could not load linked question.", "error");
      }
    } else {
      showToast("No linked question payload found.", "error");
    }
    return;
  }

  btn.disabled = true;
  try {
    await piFetch(`/review-tasks/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: { decision: act, notes: "" },
    });
    showToast(`Review task ${act}d.`, "success");
    await loadReviewTasks();
  } catch (err) {
    btn.disabled = false;
    showToast(err?.message || `Action "${act}" failed.`, "error");
  }
});

document.getElementById("piReviewTypeFilter")?.addEventListener("change", loadReviewTasks);
document.getElementById("piReviewStatusFilter")?.addEventListener("change", loadReviewTasks);
document.getElementById("piRefreshReviewBtn")?.addEventListener("click", loadReviewTasks);

// -------------------- TAXONOMY & SOURCES TAB --------------------
const TAX_SCHEMAS = {
  exams: {
    label: "Exam",
    cols: [
      { key: "id", label: "ID / Slug", placeholder: "e.g. jee_main" },
      { key: "name", label: "Name", placeholder: "e.g. JEE Main" },
      { key: "code", label: "Short Code", placeholder: "e.g. JEE-M" },
      { key: "weightageNote", label: "Description", placeholder: "Optional note..." },
    ],
  },
  subjects: {
    label: "Subject",
    cols: [
      { key: "id", label: "ID / Slug", placeholder: "e.g. physics" },
      { key: "name", label: "Name", placeholder: "e.g. Physics" },
      { key: "examIds", label: "Exam IDs (comma-sep)", placeholder: "jee_main, neet_ug" },
      { key: "code", label: "Short Code", placeholder: "PHY" },
    ],
  },
  chapters: {
    label: "Chapter",
    cols: [
      { key: "id", label: "ID / Slug", placeholder: "e.g. physics_kinematics" },
      { key: "name", label: "Name", placeholder: "e.g. Kinematics" },
      { key: "subjectId", label: "Subject ID", placeholder: "physics" },
      { key: "classLevel", label: "Class (11/12/both)", placeholder: "11" },
    ],
  },
  concepts: {
    label: "Concept",
    cols: [
      { key: "id", label: "ID / Slug", placeholder: "e.g. projectile_range" },
      { key: "name", label: "Name", placeholder: "e.g. Projectile Range" },
      { key: "chapterId", label: "Chapter ID", placeholder: "physics_kinematics" },
      { key: "subjectId", label: "Subject ID", placeholder: "physics" },
    ],
  },
  sources: {
    label: "Source",
    cols: [
      { key: "id", label: "ID / Slug", placeholder: "e.g. qbp_curated" },
      { key: "name", label: "Name", placeholder: "e.g. QBP Internal Bank" },
      { key: "licenseStatus", label: "License Status", placeholder: "owned / licensed / open" },
      { key: "url", label: "Reference URL", placeholder: "https://..." },
    ],
  },
};

function renderTaxonomyForm(entry = null) {
  const kind = state.activeTaxKind;
  const schema = TAX_SCHEMAS[kind];
  document.getElementById("piTaxFormTitle").textContent = entry ? `Edit ${schema.label}` : `Add ${schema.label}`;
  document.getElementById("piTaxEditId").value = entry?.id || "";
  document.getElementById("piTaxCancelEditBtn").classList.toggle("hidden", !entry);
  document.getElementById("piTaxFormError").textContent = "";

  const fields = document.getElementById("piTaxFormFields");
  fields.innerHTML = schema.cols
    .map((c) => {
      const rawVal = entry ? (Array.isArray(entry[c.key]) ? entry[c.key].join(", ") : entry[c.key] ?? "") : "";
      const ro = entry && c.key === "id" ? "readonly" : "";
      return `
        <label class="block">
          <span class="font-mono text-[10px] font-bold uppercase text-ink block mb-1">${escapeHtml(c.label)}</span>
          <input type="text" name="${escapeHtml(c.key)}" value="${escapeHtml(String(rawVal))}" placeholder="${escapeHtml(c.placeholder)}" ${ro} class="w-full border border-ink bg-paper px-2.5 py-1.5 font-mono text-xs text-ink ${ro ? "opacity-60" : ""}" />
        </label>
      `;
    })
    .join("");
}

function renderTaxonomyView() {
  const kind = state.activeTaxKind;
  const schema = TAX_SCHEMAS[kind];
  const q = (document.getElementById("piTaxSearch")?.value || "").trim().toLowerCase();
  const rows = (state.taxonomy[kind] || []).filter((item) => {
    if (!q) return true;
    return JSON.stringify(item).toLowerCase().includes(q);
  });

  document.getElementById("piTaxTableCount").textContent = `${rows.length} ${kind} entries`;
  const thead = document.getElementById("piTaxTableHead");
  const tbody = document.getElementById("piTaxTableBody");
  if (thead) {
    thead.innerHTML = `<tr>${schema.cols.map((c) => `<th class="py-2 px-3">${escapeHtml(c.label)}</th>`).join("")}<th class="py-2 px-3 text-right">Action</th></tr>`;
  }
  if (tbody) {
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="${schema.cols.length + 1}" class="py-6 text-center font-mono text-xs text-pencil">No ${escapeHtml(kind)} entries found.</td></tr>`;
      return;
    }
    tbody.innerHTML = rows
      .map(
        (row) =>
          `<tr class="hover:bg-paper/60">` +
          schema.cols
            .map((c) => {
              const v = Array.isArray(row[c.key]) ? row[c.key].join(", ") : row[c.key] ?? "—";
              return `<td class="py-2 px-3 font-mono text-[11px] text-ink">${escapeHtml(String(v))}</td>`;
            })
            .join("") +
          `<td class="py-2 px-3 text-right"><button type="button" data-tax-edit="${escapeHtml(row.id)}" class="border border-ink bg-white px-2.5 py-0.5 font-mono text-[10px] font-bold text-ink hover:bg-ink hover:text-paper cursor-pointer">Edit</button></td>` +
          `</tr>`
      )
      .join("");
  }
}

document.querySelectorAll(".pi-subtab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.activeTaxKind = btn.dataset.taxKind;
    document.querySelectorAll(".pi-subtab-btn").forEach((b) => b.classList.toggle("active", b === btn));
    renderTaxonomyForm(null);
    renderTaxonomyView();
  });
});

document.getElementById("piTaxSearch")?.addEventListener("input", renderTaxonomyView);
document.getElementById("piTaxCancelEditBtn")?.addEventListener("click", () => renderTaxonomyForm(null));
document.getElementById("piRefreshTaxonomyBtn")?.addEventListener("click", () => loadTaxonomy().then(renderTaxonomyView));

document.getElementById("piTaxTableBody")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-tax-edit]");
  if (!btn) return;
  const id = btn.dataset.taxEdit;
  const entry = (state.taxonomy[state.activeTaxKind] || []).find((x) => x.id === id);
  if (entry) renderTaxonomyForm(entry);
});

document.getElementById("piTaxonomyForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const kind = state.activeTaxKind;
  const editId = document.getElementById("piTaxEditId").value.trim();
  const errEl = document.getElementById("piTaxFormError");
  errEl.textContent = "";

  const formData = new FormData(e.target);
  const payload = {};
  for (const [k, v] of formData.entries()) {
    const val = String(v).trim();
    if (!val) continue;
    if (k === "examIds") {
      payload[k] = val.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (k === "classLevel") {
      payload[k] = Number(val) === 11 ? 11 : 12;
    } else {
      payload[k] = val;
    }
  }
  if (!payload.name) {
    errEl.textContent = "Name is required.";
    return;
  }
  if (!payload.id) payload.id = slugify(payload.name);

  try {
    await piFetch("/taxonomy", {
      method: editId ? "PATCH" : "POST",
      body: { kind, id: editId || payload.id, ...payload },
    });
    showToast(`${TAX_SCHEMAS[kind].label} ${editId ? "updated" : "saved"}.`, "success");
    await loadTaxonomy();
    renderTaxonomyForm(null);
    renderTaxonomyView();
  } catch (err) {
    errEl.textContent = err?.message || "Failed to save taxonomy entry.";
  }
});

// Initialize default taxonomy form
renderTaxonomyForm(null);

// Refresh review badge & trigger lazy reload when user authenticates
onAuth((user) => {
  if (user) {
    refreshReviewBadge();
    if (state.activePiTab === "bank" && !state.bankLoaded) {
      loadTaxonomy().then(() => loadQuestions({ resetPage: true }));
    } else if (state.activePiTab === "review" && !state.reviewLoaded) {
      loadReviewTasks();
    } else if (state.activePiTab === "taxonomy" && !state.taxonomyLoaded) {
      loadTaxonomy().then(renderTaxonomyView);
    }
  } else {
    state.bankLoaded = false;
    state.reviewLoaded = false;
    state.taxonomyLoaded = false;
  }
});

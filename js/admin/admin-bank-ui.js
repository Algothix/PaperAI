/**
 * Paper Admin Dashboard 2.0 — Full Admin Question Bank Manager & JSON Importer.
 * Supports Add, Edit, Delete, Bulk Verify/Delete, 1-click Verify Toggle,
 * Filtered JSON Export, and Validated Chunked JSON File Import.
 * Node-safe: pure JSON parse/validate/template helpers exported for unit testing.
 * Zero backdrop-blur, zero inline onclick handlers, full light & dark mode support.
 */
import { esc, renderEmptyState, renderErrorState, renderSkeletonCards } from "./admin-shell.js";

const VALID_EXAMS = new Set(["jee", "jee_main", "jee_advanced", "neet", "mhtcet"]);
const VALID_TYPES = new Set(["MCQ_SINGLE", "MCQ_MULTI", "MCQ_MULTIPLE", "NUMERICAL"]);
const IMPORT_CHUNK_SIZE = 50;

export function parseImportedQuestionsJson(rawText) {
  const txt = String(rawText || "").trim();
  if (!txt) return { ok: false, error: "JSON input is empty." };
  let parsed;
  try {
    parsed = JSON.parse(txt);
  } catch (err) {
    return { ok: false, error: `Invalid JSON syntax: ${err?.message || "parse error"}` };
  }
  const arr = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.questions)
    ? parsed.questions
    : null;
  if (!arr) {
    return {
      ok: false,
      error: 'Expected a JSON array `[...]` or an object with a `"questions": [...]` array.',
    };
  }
  if (arr.length === 0) return { ok: false, error: "The questions array is empty." };
  return { ok: true, questions: arr };
}

function normStem(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[^\p{L}\p{N}\s$+\-*/=^_.()]/gu, "")
    .trim();
}

export function validateImportPreview(questions = [], defaults = {}) {
  const valid = [];
  const invalid = [];
  const seen = new Set();
  let duplicates = 0;

  questions.forEach((raw, idx) => {
    const q = raw && typeof raw === "object" ? raw : {};
    const errs = [];
    const exam = String(q.exam || defaults.exam || "").trim().toLowerCase();
    if (!VALID_EXAMS.has(exam)) errs.push("invalid exam");
    const subject = String(q.subject || defaults.subject || "").trim();
    if (subject.length < 2) errs.push("missing subject");
    const topic = String(q.topic ?? q.chapter ?? defaults.topic ?? "").trim();
    if (topic.length < 2) errs.push("missing topic/chapter");
    const stem = String(q.question ?? "").trim();
    if (stem.length < 5) errs.push("question too short");
    const rawType = String(q.type || defaults.type || "MCQ_SINGLE").trim().toUpperCase();
    const type = VALID_TYPES.has(rawType) ? rawType : "MCQ_SINGLE";
    const opts = Array.isArray(q.options)
      ? q.options.filter((o) => String(o ?? "").trim() !== "")
      : q.options && typeof q.options === "object"
      ? ["A", "B", "C", "D"].filter((k) => String(q.options[k] ?? q.options[k.toLowerCase()] ?? "").trim() !== "")
      : [];
    if (type !== "NUMERICAL" && opts.length < 4) errs.push("needs >=4 options");
    const ans = q.correctAnswer ?? q.answer ?? "";
    if (Array.isArray(ans) ? ans.length === 0 : String(ans).trim() === "") {
      errs.push("missing correctAnswer");
    }

    if (errs.length > 0) {
      invalid.push({ index: idx + 1, reason: errs.join(", "), snippet: stem.slice(0, 60) });
      return;
    }

    const key = normStem(stem);
    if (seen.has(key)) {
      duplicates += 1;
      return;
    }
    seen.add(key);
    valid.push(q);
  });

  return { total: questions.length, valid, invalid, duplicates };
}

export function buildSampleBankJson() {
  return JSON.stringify(
    {
      questions: [
        {
          exam: "jee",
          class: "12",
          subject: "Physics",
          topic: "Electrostatics",
          difficulty: "Moderate",
          type: "MCQ_SINGLE",
          question: "Two point charges $+q$ and $-q$ are separated by a distance $d$. What is the electric potential at the midpoint between them?",
          options: ["Zero", "$\\frac{kq}{d}$", "$\\frac{2kq}{d}$", "$-\\frac{2kq}{d}$"],
          correctAnswer: "A",
          explanation: "Potentials from equal and opposite charges at equidistant midpoint cancel: $V = \\frac{kq}{d/2} + \\frac{k(-q)}{d/2} = 0$.",
          verified: true,
        },
        {
          exam: "jee",
          class: "11",
          subject: "Maths",
          topic: "Quadratic Equations",
          difficulty: "Easy",
          type: "NUMERICAL",
          question: "Find the sum of the roots of the quadratic equation $2x^2 - 10x + 7 = 0$.",
          options: [],
          correctAnswer: "5",
          explanation: "By Vieta's formulas, sum of roots $= -b/a = 10/2 = 5$.",
          verified: true,
        },
      ],
    },
    null,
    2
  );
}

function downloadJsonFile(filename, content) {
  const blob = new Blob([content], { type: "application/json;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Mount full Question Bank Manager (CRUD + Bulk Actions + JSON Import) into a host element.
 */
export function mountBankManager(hostEl, { apiPost, onChanged } = {}) {
  if (!hostEl || typeof document === "undefined") return null;

  let filters = { exam: "all", subject: "all", status: "all", search: "", page: 1, pageSize: 20 };
  let lastItems = [];
  let selectedIds = new Set();
  let searchTimer = null;

  hostEl.innerHTML = `
    <div class="adm2-card" style="margin-top:16px;" id="adm2BankMgrCard">
      <div class="adm2-chart-head" style="flex-wrap:wrap;gap:10px;">
        <div>
          <h3 class="adm2-chart-title">Question Bank Manager (Full Admin Access)</h3>
          <span class="adm2-chart-meta">Add, edit, verify, delete, export, or bulk import JSON</span>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">
          <button type="button" class="adm2-btn" id="adm2BmAddBtn">+ Add Question</button>
          <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2BmImportBtn">Import JSON</button>
          <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2BmExportBtn">Export JSON</button>
        </div>
      </div>

      <div class="adm2-filters">
        <input id="adm2BmSearch" type="search" class="adm2-input" placeholder="Search question text, topic, ID..." aria-label="Search question bank" />
        <select id="adm2BmExam" class="adm2-select" aria-label="Filter exam">
          <option value="all">Bank: All</option>
          <option value="jee_main">JEE Main</option>
          <option value="jee_advanced">JEE Advanced</option>
          <option value="jee_legacy">JEE Legacy (untagged)</option>
          <option value="neet">NEET</option>
          <option value="mhtcet">MHT-CET</option>
        </select>
        <input id="adm2BmSubj" type="text" class="adm2-input" placeholder="Subject (optional)" style="max-width:160px;" aria-label="Filter subject" />
        <select id="adm2BmStatus" class="adm2-select" aria-label="Filter status">
          <option value="all">Status: All</option>
          <option value="verified">Verified</option>
          <option value="pending">Pending</option>
          <option value="issues">Has Issues</option>
        </select>
        <button type="button" id="adm2BmFilterBtn" class="adm2-btn adm2-btn-secondary">Filter</button>
      </div>

      <div id="adm2BmBulkBar" class="adm2-bulk-bar hidden">
        <span id="adm2BmBulkCount">0 selected</span>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">
          <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2BmBulkVerifyBtn">Mark Verified</button>
          <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2BmBulkPendingBtn">Mark Pending</button>
          <button type="button" class="adm2-btn adm2-btn-danger" id="adm2BmBulkDeleteBtn">Delete Selected</button>
          <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2BmBulkClearBtn">Clear</button>
        </div>
      </div>

      <div id="adm2BmStatusMsg" class="adm2-bm-msg hidden" role="status" aria-live="polite"></div>
      <div id="adm2BmTableHost">${renderSkeletonCards(2)}</div>
      <div id="adm2BmPager" class="adm2-pager"></div>
    </div>
  `;

  // Ensure shared modals exist once on document.body
  const ensureModals = () => {
    if (document.getElementById("adm2QModal")) return;
    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <!-- Add / Edit Question Modal -->
      <div id="adm2QModal" class="adm2-modal-scrim hidden" role="dialog" aria-modal="true" aria-labelledby="adm2QModalTitle">
        <div class="adm2-modal">
          <div class="adm2-modal-head">
            <h3 id="adm2QModalTitle" class="adm2-chart-title">Add Question</h3>
            <button type="button" class="adm2-icon-btn" id="adm2QCloseBtn" aria-label="Close modal">✕</button>
          </div>
          <form id="adm2QForm" class="adm2-modal-body" novalidate>
            <input type="hidden" id="adm2QId" />
            <div class="adm2-form-grid">
              <label class="adm2-field"><span>Question Bank *</span>
                <select id="adm2QExam" class="adm2-select" required>
                  <option value="jee_main">JEE Main</option>
                  <option value="jee_advanced">JEE Advanced</option>
                  <option value="neet">NEET</option>
                  <option value="mhtcet">MHT-CET</option>
                </select>
              </label>
              <label class="adm2-field"><span>Class *</span>
                <select id="adm2QClass" class="adm2-select">
                  <option value="11">11</option>
                  <option value="12">12</option>
                  <option value="both">both</option>
                  <option value="Class 11th">Class 11th</option>
                  <option value="Class 12th">Class 12th</option>
                  <option value="Both (11th & 12th)">Both (11th & 12th)</option>
                </select>
              </label>
              <label class="adm2-field"><span>Subject *</span>
                <input id="adm2QSubject" type="text" class="adm2-input" placeholder="Physics / Chemistry / Maths / Biology" required />
              </label>
              <label class="adm2-field"><span>Chapter / Topic *</span>
                <input id="adm2QTopic" type="text" class="adm2-input" placeholder="e.g. Electrostatics" required />
              </label>
              <label class="adm2-field"><span>Difficulty</span>
                <select id="adm2QDifficulty" class="adm2-select">
                  <option value="Easy">Easy</option>
                  <option value="Moderate" selected>Moderate</option>
                  <option value="Hard">Hard</option>
                </select>
              </label>
              <label class="adm2-field"><span>Question Type</span>
                <select id="adm2QType" class="adm2-select">
                  <option value="MCQ_SINGLE">MCQ_SINGLE</option>
                  <option value="MCQ_MULTIPLE">MCQ_MULTIPLE (Adv only)</option>
                  <option value="NUMERICAL">NUMERICAL</option>
                </select>
              </label>
            </div>

            <label class="adm2-field"><span>Question Text (supports LaTeX $...$) *</span>
              <textarea id="adm2QText" rows="3" class="adm2-input" placeholder="Enter question text..." required></textarea>
            </label>

            <div id="adm2QOptsWrap" class="adm2-form-grid">
              <label class="adm2-field"><span>Option A *</span><input id="adm2QOptA" type="text" class="adm2-input" /></label>
              <label class="adm2-field"><span>Option B *</span><input id="adm2QOptB" type="text" class="adm2-input" /></label>
              <label class="adm2-field"><span>Option C *</span><input id="adm2QOptC" type="text" class="adm2-input" /></label>
              <label class="adm2-field"><span>Option D *</span><input id="adm2QOptD" type="text" class="adm2-input" /></label>
            </div>

            <div class="adm2-form-grid">
              <label class="adm2-field"><span>Correct Answer * (e.g. A, A,C, or 42)</span>
                <input id="adm2QAnswer" type="text" class="adm2-input" placeholder="A" required />
              </label>
              <label class="adm2-field" style="justify-content:flex-end;">
                <span style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                  <input id="adm2QVerified" type="checkbox" checked /> Verified (live in pool)
                </span>
                <span id="adm2QOverwriteWrap" style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-top:6px;">
                  <input id="adm2QOverwrite" type="checkbox" /> Overwrite if duplicate text
                </span>
              </label>
            </div>

            <label class="adm2-field"><span>Explanation</span>
              <textarea id="adm2QExplanation" rows="3" class="adm2-input" placeholder="Step-by-step solution..."></textarea>
            </label>

            <div id="adm2QError" class="adm2-callout is-error hidden" style="margin-top:0;"></div>

            <div class="adm2-modal-foot">
              <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2QCancelBtn">Cancel</button>
              <button type="submit" class="adm2-btn" id="adm2QSaveBtn">Save Question</button>
            </div>
          </form>
        </div>
      </div>

      <!-- JSON Import Modal -->
      <div id="adm2ImpModal" class="adm2-modal-scrim hidden" role="dialog" aria-modal="true" aria-labelledby="adm2ImpTitle">
        <div class="adm2-modal">
          <div class="adm2-modal-head">
            <h3 id="adm2ImpTitle" class="adm2-chart-title">Import Questions from JSON</h3>
            <button type="button" class="adm2-icon-btn" id="adm2ImpCloseBtn" aria-label="Close modal">✕</button>
          </div>
          <div class="adm2-modal-body">
            <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;">
              <label class="adm2-btn adm2-btn-secondary" style="display:inline-flex;align-items:center;cursor:pointer;">
                Choose .json File
                <input id="adm2ImpFile" type="file" accept=".json,application/json" style="display:none;" />
              </label>
              <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2ImpTemplateBtn">Download Sample JSON</button>
            </div>
            <label class="adm2-field"><span>Or paste JSON array / <code>{"questions":[...]}</code></span>
              <textarea id="adm2ImpText" rows="7" class="adm2-input" placeholder='[{"exam":"jee","class":"12","subject":"Physics","topic":"Electrostatics","type":"MCQ_SINGLE","question":"...","options":["...","...","...","..."],"correctAnswer":"A","explanation":"..."}]'></textarea>
            </label>
            <div class="adm2-form-grid">
              <label class="adm2-field"><span>Default Bank (fallback)</span>
                <select id="adm2ImpDefExam" class="adm2-select">
                  <option value="">None (must be in JSON)</option>
                  <option value="jee_main">JEE Main (jee_main)</option>
                  <option value="jee_advanced">JEE Advanced (jee_advanced)</option>
                  <option value="neet">NEET</option>
                  <option value="mhtcet">MHT-CET</option>
                </select>
              </label>
              <label class="adm2-field"><span>Default Class (fallback)</span>
                <input id="adm2ImpDefClass" type="text" class="adm2-input" placeholder="e.g. 12 or both" />
              </label>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:16px;font-family:'IBM Plex Mono',monospace;font-size:11px;">
              <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input id="adm2ImpVerified" type="checkbox" checked /> Mark imported as Verified</label>
              <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input id="adm2ImpOverwrite" type="checkbox" /> Overwrite existing duplicates</label>
            </div>
            <div id="adm2ImpPreview" class="adm2-callout hidden" style="margin-top:0;"></div>
            <div id="adm2ImpProgressWrap" class="hidden" style="font-family:'IBM Plex Mono',monospace;font-size:11px;">
              <div class="adm2-funnel-track"><div id="adm2ImpProgressBar" class="adm2-funnel-fill" style="width:0%;"></div></div>
              <div id="adm2ImpProgressText" style="margin-top:4px;">Preparing…</div>
            </div>
            <div id="adm2ImpError" class="adm2-callout is-error hidden" style="margin-top:0;"></div>
            <div class="adm2-modal-foot">
              <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2ImpValidateBtn">Validate &amp; Preview</button>
              <button type="button" class="adm2-btn" id="adm2ImpRunBtn" disabled>Import Questions</button>
            </div>
          </div>
        </div>
      </div>

      <!-- Delete Confirm Modal -->
      <div id="adm2DelModal" class="adm2-modal-scrim hidden" role="alertdialog" aria-modal="true" aria-labelledby="adm2DelTitle">
        <div class="adm2-modal" style="max-width:440px;">
          <div class="adm2-modal-head">
            <h3 id="adm2DelTitle" class="adm2-chart-title">Confirm Permanent Delete</h3>
            <button type="button" class="adm2-icon-btn" id="adm2DelCloseBtn" aria-label="Close">✕</button>
          </div>
          <div class="adm2-modal-body">
            <p id="adm2DelMsg" style="margin:0;font-family:'Source Serif 4',serif;font-size:13.5px;"></p>
            <div class="adm2-modal-foot">
              <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2DelCancelBtn">Cancel</button>
              <button type="button" class="adm2-btn adm2-btn-danger" id="adm2DelConfirmBtn">Delete Permanently</button>
            </div>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);

    // Sync MCQ options visibility & MCQ_MULTIPLE availability by bank
    const syncTypeOptions = () => {
      const bankVal = document.getElementById("adm2QExam")?.value || "jee_main";
      const typeSel = document.getElementById("adm2QType");
      if (!typeSel) return;
      const multiOpt = [...typeSel.options].find((o) => o.value === "MCQ_MULTIPLE");
      if (multiOpt) {
        const allowMulti = bankVal === "jee_advanced";
        multiOpt.disabled = !allowMulti;
        multiOpt.hidden = !allowMulti;
        if (!allowMulti && typeSel.value === "MCQ_MULTIPLE") {
          typeSel.value = "MCQ_SINGLE";
        }
      }
      document.getElementById("adm2QOptsWrap")?.classList.toggle("hidden", typeSel.value === "NUMERICAL");
    };
    document.getElementById("adm2QExam")?.addEventListener("change", syncTypeOptions);
    document.getElementById("adm2QType")?.addEventListener("change", syncTypeOptions);

    // Close modals on Escape or button click
    const hideAll = () => {
      ["adm2QModal", "adm2ImpModal", "adm2DelModal"].forEach((id) => {
        document.getElementById(id)?.classList.add("hidden");
      });
    };
    ["adm2QCloseBtn", "adm2QCancelBtn", "adm2ImpCloseBtn", "adm2DelCloseBtn", "adm2DelCancelBtn"].forEach((id) => {
      document.getElementById(id)?.addEventListener("click", hideAll);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") hideAll();
    });
  };
  ensureModals();

  const statusEl = hostEl.querySelector("#adm2BmStatusMsg");
  const showMsg = (msg, isErr = false) => {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.className = `adm2-bm-msg ${isErr ? "is-error" : "is-ok"}`;
    statusEl.classList.remove("hidden");
  };

  const updateBulkBar = () => {
    const bar = hostEl.querySelector("#adm2BmBulkBar");
    const cnt = hostEl.querySelector("#adm2BmBulkCount");
    if (!bar || !cnt) return;
    bar.classList.toggle("hidden", selectedIds.size === 0);
    cnt.textContent = `${selectedIds.size} selected`;
  };

  const loadList = async () => {
    const tableHost = hostEl.querySelector("#adm2BmTableHost");
    const pagerEl = hostEl.querySelector("#adm2BmPager");
    tableHost.innerHTML = renderSkeletonCards(2);
    try {
      const res = await apiPost("/api/admin-bank", {
        action: "list",
        exam: filters.exam,
        subject: filters.subject || "all",
        status: filters.status,
        search: filters.search,
        page: filters.page,
        pageSize: filters.pageSize,
      });
      lastItems = Array.isArray(res.items) ? res.items : [];
      if (lastItems.length === 0) {
        tableHost.innerHTML = renderEmptyState("No questions found matching these filters.", "Add a question manually or import a JSON file.");
        pagerEl.innerHTML = "";
        return;
      }

      const allChecked = lastItems.every((it) => selectedIds.has(it.id));
      tableHost.innerHTML = `
        <div class="adm2-table-wrap">
          <table class="adm2-table">
            <thead>
              <tr>
                <th style="width:32px;"><input type="checkbox" id="adm2BmSelectAll" aria-label="Select all on page" ${allChecked ? "checked" : ""} /></th>
                <th>Exam / Subj</th>
                <th>Chapter &amp; Meta</th>
                <th>Status</th>
                <th>Question Preview &amp; Ans</th>
                <th style="text-align:right;">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${lastItems
                .map((it) => {
                  const ansPreview = String(it.correctAnswer ?? "").slice(0, 24);
                  const snip = String(it.question || "").replace(/\s+/g, " ").trim().slice(0, 110);
                  const bk = String(it.bankKey || it.exam || "").toLowerCase();
                  const bkText = bk === "jee_main" ? "JEE MAIN" : bk === "jee_advanced" ? "JEE ADV" : bk === "jee_legacy" ? "JEE LEGACY" : bk.toUpperCase();
                  const bkCls = bk === "jee_advanced" ? "is-amber" : bk === "jee_main" ? "is-blue" : bk === "neet" ? "is-red" : bk === "mhtcet" ? "is-green" : "";
                  return `
                  <tr>
                    <td><input type="checkbox" data-bm-chk="${esc(it.id)}" aria-label="Select question" ${selectedIds.has(it.id) ? "checked" : ""} /></td>
                    <td><span class="adm2-badge ${bkCls}">${esc(bkText)}</span> · ${esc(it.class || "—")}<div style="font-size:10px;color:#5b6472;margin-top:2px;">${esc(it.subject)}</div></td>
                    <td><strong>${esc(it.topic)}</strong><div style="font-size:10px;color:#5b6472;">${esc(it.type)} · ${esc(it.difficulty || "—")}</div></td>
                    <td><button type="button" class="adm2-badge ${it.verified ? "is-green" : "is-amber"}" style="cursor:pointer;" data-bm-toggle="${esc(it.id)}" data-bm-next="${String(!it.verified)}">${it.verified ? "Verified" : "Pending"}</button></td>
                    <td>${esc(snip)}<div style="font-size:10px;color:#5b6472;">Ans: <strong>${esc(ansPreview || "—")}</strong>${it.type !== "NUMERICAL" ? ` · ${(it.options || []).length} opts` : ""}</div></td>
                    <td style="text-align:right;white-space:nowrap;">
                      <button type="button" class="adm2-btn adm2-btn-secondary" data-bm-edit="${esc(it.id)}">Edit</button>
                      <button type="button" class="adm2-btn adm2-btn-danger" data-bm-del="${esc(it.id)}">Delete</button>
                    </td>
                  </tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>
      `;

      tableHost.querySelector("#adm2BmSelectAll")?.addEventListener("change", (e) => {
        lastItems.forEach((it) => {
          if (e.target.checked) selectedIds.add(it.id);
          else selectedIds.delete(it.id);
        });
        tableHost.querySelectorAll("[data-bm-chk]").forEach((cb) => {
          cb.checked = e.target.checked;
        });
        updateBulkBar();
      });

      tableHost.querySelectorAll("[data-bm-chk]").forEach((cb) => {
        cb.addEventListener("change", () => {
          if (cb.checked) selectedIds.add(cb.dataset.bmChk);
          else selectedIds.delete(cb.dataset.bmChk);
          updateBulkBar();
        });
      });

      tableHost.querySelectorAll("[data-bm-toggle]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          const nextVal = btn.dataset.bmNext === "true";
          try {
            await apiPost("/api/admin-bank", {
              action: "update",
              id: btn.dataset.bmToggle,
              patch: { verifiedOnly: true, verified: nextVal },
            });
            showMsg(`Question marked ${nextVal ? "Verified" : "Pending"}.`);
            await loadList();
            if (typeof onChanged === "function") onChanged();
          } catch (err) {
            btn.disabled = false;
            showMsg(err?.message || "Status update failed.", true);
          }
        });
      });

      tableHost.querySelectorAll("[data-bm-edit]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const item = lastItems.find((x) => x.id === btn.dataset.bmEdit);
          if (item) openQuestionModal(item);
        });
      });

      tableHost.querySelectorAll("[data-bm-del]").forEach((btn) => {
        btn.addEventListener("click", () => {
          openDeleteConfirm([btn.dataset.bmDel]);
        });
      });

      pagerEl.innerHTML = `
        <span>Showing ${lastItems.length} of ${res.totalCount} matched (${res.totalScanned} scanned${res.truncated ? "+" : ""}) · Page ${res.page}/${res.totalPages}</span>
        <div style="display:flex;gap:6px;">
          <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2BmPrev" ${res.page <= 1 ? "disabled" : ""}>Prev</button>
          <button type="button" class="adm2-btn adm2-btn-secondary" id="adm2BmNext" ${res.page >= res.totalPages ? "disabled" : ""}>Next</button>
        </div>
      `;
      pagerEl.querySelector("#adm2BmPrev")?.addEventListener("click", () => {
        if (filters.page > 1) { filters.page -= 1; loadList(); }
      });
      pagerEl.querySelector("#adm2BmNext")?.addEventListener("click", () => {
        if (filters.page < res.totalPages) { filters.page += 1; loadList(); }
      });
    } catch (err) {
      tableHost.innerHTML = renderErrorState(err?.message || "Failed to load question bank list.");
      tableHost.querySelector("[data-adm2-retry]")?.addEventListener("click", loadList);
    }
  };

  const openQuestionModal = (existing = null) => {
    const modal = document.getElementById("adm2QModal");
    const errEl = document.getElementById("adm2QError");
    errEl?.classList.add("hidden");
    document.getElementById("adm2QModalTitle").textContent = existing ? "Edit Question" : "Add New Question";
    document.getElementById("adm2QId").value = existing ? existing.id : "";
    const existingBk =
      existing?.bankKey === "jee_advanced"
        ? "jee_advanced"
        : existing?.bankKey === "jee_main" || existing?.exam === "jee"
        ? "jee_main"
        : existing?.exam || "jee_main";
    document.getElementById("adm2QExam").value = existingBk;
    document.getElementById("adm2QClass").value = existing?.class || "12";
    document.getElementById("adm2QSubject").value = existing?.subject || "";
    document.getElementById("adm2QTopic").value = existing?.topic || "";
    document.getElementById("adm2QDifficulty").value = existing?.difficulty || "Moderate";
    const t = existing?.type || "MCQ_SINGLE";
    document.getElementById("adm2QType").value = t;
    document.getElementById("adm2QExam")?.dispatchEvent(new Event("change"));
    document.getElementById("adm2QText").value = existing?.question || "";
    const opts = Array.isArray(existing?.options) ? existing.options : [];
    document.getElementById("adm2QOptA").value = opts[0] || "";
    document.getElementById("adm2QOptB").value = opts[1] || "";
    document.getElementById("adm2QOptC").value = opts[2] || "";
    document.getElementById("adm2QOptD").value = opts[3] || "";
    document.getElementById("adm2QAnswer").value = existing?.correctAnswer ?? "";
    document.getElementById("adm2QExplanation").value = existing?.explanation || "";
    document.getElementById("adm2QVerified").checked = existing ? Boolean(existing.verified) : true;
    document.getElementById("adm2QOverwrite").checked = false;
    document.getElementById("adm2QOverwriteWrap").style.display = existing ? "none" : "flex";
    modal?.classList.remove("hidden");
    document.getElementById("adm2QSubject")?.focus();

    const form = document.getElementById("adm2QForm");
    form.onsubmit = async (e) => {
      e.preventDefault();
      const saveBtn = document.getElementById("adm2QSaveBtn");
      const editId = document.getElementById("adm2QId").value;
      const typeVal = document.getElementById("adm2QType").value;
      const rawBank = document.getElementById("adm2QExam").value;
      const mappedExam = rawBank === "jee_main" || rawBank === "jee_advanced" ? "jee" : rawBank;
      const mappedPaper = rawBank === "jee_advanced" ? "advanced" : rawBank === "jee_main" ? "main" : null;
      const payload = {
        exam: mappedExam,
        paper: mappedPaper,
        bankKey: rawBank,
        class: document.getElementById("adm2QClass").value,
        subject: document.getElementById("adm2QSubject").value.trim(),
        topic: document.getElementById("adm2QTopic").value.trim(),
        difficulty: document.getElementById("adm2QDifficulty").value,
        type: typeVal,
        question: document.getElementById("adm2QText").value.trim(),
        options:
          typeVal === "NUMERICAL"
            ? []
            : [
                document.getElementById("adm2QOptA").value.trim(),
                document.getElementById("adm2QOptB").value.trim(),
                document.getElementById("adm2QOptC").value.trim(),
                document.getElementById("adm2QOptD").value.trim(),
              ].filter(Boolean),
        correctAnswer: document.getElementById("adm2QAnswer").value.trim(),
        explanation: document.getElementById("adm2QExplanation").value.trim(),
        verified: document.getElementById("adm2QVerified").checked,
        overwrite: document.getElementById("adm2QOverwrite").checked,
      };
      saveBtn.disabled = true;
      errEl?.classList.add("hidden");
      try {
        if (editId) {
          await apiPost("/api/admin-bank", { action: "update", id: editId, question: payload });
          showMsg("Question updated successfully.");
        } else {
          await apiPost("/api/admin-bank", { action: "create", question: payload });
          showMsg("Question added to questionBank.");
        }
        modal?.classList.add("hidden");
        await loadList();
        if (typeof onChanged === "function") onChanged();
      } catch (err) {
        errEl.textContent = err?.message || "Failed to save question.";
        errEl.classList.remove("hidden");
      } finally {
        saveBtn.disabled = false;
      }
    };
  };

  const openDeleteConfirm = (ids) => {
    const modal = document.getElementById("adm2DelModal");
    const msg = document.getElementById("adm2DelMsg");
    const confirmBtn = document.getElementById("adm2DelConfirmBtn");
    msg.textContent = `Permanently delete ${ids.length} question(s) from Firestore questionBank? This action cannot be undone.`;
    modal?.classList.remove("hidden");
    confirmBtn.onclick = async () => {
      confirmBtn.disabled = true;
      try {
        const out = await apiPost("/api/admin-bank", {
          action: ids.length === 1 ? "delete" : "bulk-delete",
          id: ids[0],
          ids,
        });
        ids.forEach((id) => selectedIds.delete(id));
        updateBulkBar();
        modal?.classList.add("hidden");
        showMsg(`Deleted ${out.deletedCount || ids.length} question(s).`);
        await loadList();
        if (typeof onChanged === "function") onChanged();
      } catch (err) {
        modal?.classList.add("hidden");
        showMsg(err?.message || "Delete failed.", true);
      } finally {
        confirmBtn.disabled = false;
      }
    };
  };

  const openImportModal = () => {
    const modal = document.getElementById("adm2ImpModal");
    const fileInput = document.getElementById("adm2ImpFile");
    const textEl = document.getElementById("adm2ImpText");
    const previewEl = document.getElementById("adm2ImpPreview");
    const errEl = document.getElementById("adm2ImpError");
    const runBtn = document.getElementById("adm2ImpRunBtn");
    const progWrap = document.getElementById("adm2ImpProgressWrap");
    const progBar = document.getElementById("adm2ImpProgressBar");
    const progText = document.getElementById("adm2ImpProgressText");

    let validatedBatch = [];
    previewEl.classList.add("hidden");
    errEl.classList.add("hidden");
    progWrap.classList.add("hidden");
    runBtn.disabled = true;
    modal?.classList.remove("hidden");

    fileInput.onchange = async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        textEl.value = await file.text();
        errEl.classList.add("hidden");
        previewEl.classList.add("hidden");
        runBtn.disabled = true;
      } catch {
        errEl.textContent = "Could not read selected file.";
        errEl.classList.remove("hidden");
      }
    };

    document.getElementById("adm2ImpTemplateBtn").onclick = () => {
      downloadJsonFile("paper-ai-question-bank-template.json", buildSampleBankJson());
    };

    document.getElementById("adm2ImpValidateBtn").onclick = () => {
      errEl.classList.add("hidden");
      const parsed = parseImportedQuestionsJson(textEl.value);
      if (!parsed.ok) {
        errEl.textContent = parsed.error;
        errEl.classList.remove("hidden");
        previewEl.classList.add("hidden");
        runBtn.disabled = true;
        return;
      }
      const defaults = {
        exam: document.getElementById("adm2ImpDefExam").value,
        classStd: document.getElementById("adm2ImpDefClass").value.trim(),
        verified: document.getElementById("adm2ImpVerified").checked,
      };
      const prev = validateImportPreview(parsed.questions, defaults);
      validatedBatch = prev.valid;
      const errListHtml = prev.invalid.length
        ? `<ul style="margin-top:6px;">${prev.invalid.slice(0, 8).map((x) => `<li>Row ${x.index}: ${esc(x.reason)} (${esc(x.snippet)})</li>`).join("")}${prev.invalid.length > 8 ? `<li>…and ${prev.invalid.length - 8} more invalid row(s)</li>` : ""}</ul>`
        : "";
      previewEl.innerHTML = `<strong>Validation Summary:</strong> ${prev.valid.length} valid · ${prev.duplicates} duplicate(s) inside file · ${prev.invalid.length} invalid (of ${prev.total} total).${errListHtml}`;
      previewEl.className = `adm2-callout ${prev.invalid.length > 0 ? "is-warn" : ""}`;
      previewEl.classList.remove("hidden");
      runBtn.disabled = validatedBatch.length === 0;
      runBtn.textContent = `Import ${validatedBatch.length} Question(s)`;
    };

    runBtn.onclick = async () => {
      if (validatedBatch.length === 0) return;
      runBtn.disabled = true;
      errEl.classList.add("hidden");
      progWrap.classList.remove("hidden");
      const defaults = {
        exam: document.getElementById("adm2ImpDefExam").value,
        classStd: document.getElementById("adm2ImpDefClass").value.trim(),
        verified: document.getElementById("adm2ImpVerified").checked,
      };
      const overwriteDuplicates = document.getElementById("adm2ImpOverwrite").checked;

      let totalInserted = 0;
      let totalUpdated = 0;
      let totalSkipped = 0;
      let totalInvalid = 0;
      const total = validatedBatch.length;

      try {
        for (let i = 0; i < total; i += IMPORT_CHUNK_SIZE) {
          const chunk = validatedBatch.slice(i, i + IMPORT_CHUNK_SIZE);
          progText.textContent = `Importing ${Math.min(i + chunk.length, total)} / ${total}…`;
          const out = await apiPost("/api/admin-bank", {
            action: "import",
            questions: chunk,
            defaults,
            overwriteDuplicates,
          });
          totalInserted += Number(out.inserted) || 0;
          totalUpdated += Number(out.updated) || 0;
          totalSkipped += Number(out.skippedExisting) || 0;
          totalInvalid += Number(out.invalidCount) || 0;
          progBar.style.width = `${Math.round(((i + chunk.length) / total) * 100)}%`;
        }
        progText.textContent = "Import complete!";
        showMsg(`JSON import finished: +${totalInserted} added, ${totalUpdated} updated, ${totalSkipped} skipped existing, ${totalInvalid} invalid.`);
        modal?.classList.add("hidden");
        filters.page = 1;
        await loadList();
        if (typeof onChanged === "function") onChanged();
      } catch (err) {
        errEl.textContent = err?.message || "Import failed mid-batch.";
        errEl.classList.remove("hidden");
        runBtn.disabled = false;
      }
    };
  };

  // Wire toolbar & filters
  hostEl.querySelector("#adm2BmAddBtn")?.addEventListener("click", () => openQuestionModal(null));
  hostEl.querySelector("#adm2BmImportBtn")?.addEventListener("click", openImportModal);
  hostEl.querySelector("#adm2BmExportBtn")?.addEventListener("click", () => {
    downloadJsonFile(
      `paper-ai-question-bank-export-${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify({ exportedAt: new Date().toISOString(), count: lastItems.length, questions: lastItems }, null, 2)
    );
  });

  const applyFilters = () => {
    filters.exam = hostEl.querySelector("#adm2BmExam")?.value || "all";
    filters.subject = hostEl.querySelector("#adm2BmSubj")?.value.trim() || "all";
    filters.status = hostEl.querySelector("#adm2BmStatus")?.value || "all";
    filters.search = hostEl.querySelector("#adm2BmSearch")?.value.trim() || "";
    filters.page = 1;
    loadList();
  };
  hostEl.querySelector("#adm2BmFilterBtn")?.addEventListener("click", applyFilters);
  hostEl.querySelector("#adm2BmSearch")?.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(applyFilters, 300);
  });

  hostEl.querySelector("#adm2BmBulkClearBtn")?.addEventListener("click", () => {
    selectedIds.clear();
    hostEl.querySelectorAll("[data-bm-chk], #adm2BmSelectAll").forEach((cb) => { cb.checked = false; });
    updateBulkBar();
  });
  hostEl.querySelector("#adm2BmBulkVerifyBtn")?.addEventListener("click", async () => {
    if (selectedIds.size === 0) return;
    try {
      const out = await apiPost("/api/admin-bank", { action: "bulk-verify", ids: [...selectedIds], verified: true });
      selectedIds.clear();
      updateBulkBar();
      showMsg(`Verified ${out.updatedCount} question(s).`);
      await loadList();
      if (typeof onChanged === "function") onChanged();
    } catch (err) {
      showMsg(err?.message || "Bulk verify failed.", true);
    }
  });
  hostEl.querySelector("#adm2BmBulkPendingBtn")?.addEventListener("click", async () => {
    if (selectedIds.size === 0) return;
    try {
      const out = await apiPost("/api/admin-bank", { action: "bulk-verify", ids: [...selectedIds], verified: false });
      selectedIds.clear();
      updateBulkBar();
      showMsg(`Marked ${out.updatedCount} question(s) Pending.`);
      await loadList();
      if (typeof onChanged === "function") onChanged();
    } catch (err) {
      showMsg(err?.message || "Bulk update failed.", true);
    }
  });
  hostEl.querySelector("#adm2BmBulkDeleteBtn")?.addEventListener("click", () => {
    if (selectedIds.size > 0) openDeleteConfirm([...selectedIds]);
  });

  loadList();
  return { reload: loadList, openAdd: () => openQuestionModal(null), openImport: openImportModal };
}

/**
 * Reusable Editable Questions Editor for Teacher Platform Create Test Wizard.
 * Supports AI-generated drafts and manual authoring, LaTeX + SMILES live preview,
 * AI Verified / Edited / Manual origin badges, option reordering, and CSV import.
 */
import { escapeHtml, formatMathText, renderScienceContentInContainer, showToast } from "/js/ui.js";
import { UX_STRINGS } from "/js/ux-strings.js";
import { showUndoToast } from "/js/ui-states.js";
import { parseQuestionsCsv } from "/teacher/js/teacher-csv.js";
import { TEACHER_MAX_QUESTIONS_PER_TEST } from "/teacher/js/teacher-config.js";

const OPTION_LETTERS = ["A", "B", "C", "D", "E"];
function genQuestionId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `tq_${crypto.randomUUID().slice(0, 12)}`;
  }
  const buf = new Uint8Array(6);
  crypto.getRandomValues(buf);
  return `tq_${Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function createBlankQuestion({ subject = "Physics", topic = "General" } = {}) {
  return {
    id: genQuestionId(),
    subject: subject || "Physics",
    topic: topic || "General",
    type: "MCQ_SINGLE",
    difficulty: "Moderate",
    question: "",
    options: ["", "", "", ""],
    correctAnswer: "A",
    explanation: "",
    marksOverride: null,
    origin: "manual",
    verified: false,
  };
}

export function validateDraftQuestionsClient(questions = []) {
  const errors = [];
  if (!Array.isArray(questions) || questions.length === 0) {
    return { ok: false, errors: ["Add or generate at least 1 question."] };
  }
  if (questions.length > TEACHER_MAX_QUESTIONS_PER_TEST) {
    errors.push(`Maximum ${TEACHER_MAX_QUESTIONS_PER_TEST} questions per test.`);
  }

  const seen = new Set();
  questions.forEach((q, idx) => {
    const n = idx + 1;
    const text = String(q?.question || "").trim();
    if (text.length < 3) errors.push(`Q${n}: Question text is required.`);
    const norm = text.toLowerCase().replace(/\s+/g, " ");
    if (norm && seen.has(norm)) {
      errors.push(`Q${n}: Duplicate question detected.`);
    }
    if (norm) seen.add(norm);

    if (!String(q?.subject || "").trim()) errors.push(`Q${n}: Subject is required.`);
    if (String(q?.topic || "").trim().length < 2) errors.push(`Q${n}: Topic is required.`);

    const type = String(q?.type || "MCQ_SINGLE").toUpperCase();
    if (type === "NUMERICAL") {
      if (!Number.isFinite(Number.parseFloat(String(q?.correctAnswer ?? "").trim()))) {
        errors.push(`Q${n}: Enter a numeric correct answer.`);
      }
    } else {
      const opts = Array.isArray(q?.options) ? q.options : [];
      const nonEmpty = opts.filter((o) => String(o || "").trim().length > 0);
      if (opts.length < 2 || nonEmpty.length < 2) {
        errors.push(`Q${n}: Provide at least 2 non-empty options.`);
      }
      const allowed = OPTION_LETTERS.slice(0, opts.length);
      const ans = String(q?.correctAnswer || "")
        .toUpperCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (ans.length === 0) {
        errors.push(`Q${n}: Select the correct answer.`);
      } else if (type === "MCQ_SINGLE" && ans.length !== 1) {
        errors.push(`Q${n}: Single-correct MCQ needs 1 correct option.`);
      } else if (ans.some((l) => !allowed.includes(l))) {
        errors.push(`Q${n}: Correct option letter must match available options.`);
      }
    }
  });

  return { ok: errors.length === 0, errors };
}

function downgradeIfAiVerified(q) {
  if (q.verified || q.origin === "ai_verified") {
    q.verified = false;
    q.origin = "edited";
  }
}

function originBadgeHtml(q) {
  if (q.verified && q.origin === "ai_verified") {
    return `<span class="teacher-status-badge teacher-status-approved">AI Verified</span>`;
  }
  if (q.origin === "edited") {
    return `<span class="teacher-status-badge teacher-status-pending">Edited</span>`;
  }
  return `<span class="teacher-status-badge border-ink bg-white text-ink">Manual</span>`;
}

function reorderLetterString(ansStr, oldIdx, newIdx) {
  const letters = String(ansStr || "")
    .toUpperCase()
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const oldLetter = OPTION_LETTERS[oldIdx];
  const newLetter = OPTION_LETTERS[newIdx];
  const mapped = letters.map((l) => {
    if (l === oldLetter) return newLetter;
    if (l === newLetter) return oldLetter;
    return l;
  });
  return [...new Set(mapped)].sort().join(",");
}

export function mountQuestionEditor({
  container,
  getQuestions,
  setQuestions,
  getSubjectChoices,
  getTopicSuggestions,
  getDefaultMarking,
  isLocked = () => false,
  onMutate = () => {},
} = {}) {
  if (!container) return { refresh: () => {} };

  const previewOpenSet = new Set();
  let csvDrawerOpen = false;
  let lastCsvReport = null;

  function computeTotalMarks(questions) {
    const scheme = getDefaultMarking();
    return questions.reduce((sum, q) => {
      if (q.marksOverride !== null && q.marksOverride !== undefined && Number.isFinite(Number(q.marksOverride))) {
        return sum + Number(q.marksOverride);
      }
      if (q.type === "MCQ_MULTIPLE") return sum + Number(scheme.multiFull || scheme.correct || 4);
      if (q.type === "NUMERICAL") return sum + Number(scheme.numericalCorrect || scheme.correct || 4);
      if (scheme.useSubjectWeights && q.subject === "Maths") return sum + Number(scheme.mathsWeight || 2);
      return sum + Number(scheme.correct || 4);
    }, 0);
  }

  function render() {
    const questions = getQuestions();
    const locked = isLocked();
    const subjects = getSubjectChoices();
    const topics = getTopicSuggestions();
    const validation = validateDraftQuestionsClient(questions);
    const totalMarks = computeTotalMarks(questions);

    const verifiedCount = questions.filter((q) => q.verified && q.origin === "ai_verified").length;
    const editedCount = questions.filter((q) => q.origin === "edited").length;
    const manualCount = questions.filter((q) => !q.verified && q.origin !== "edited").length;

    const topicOptionsHtml = topics
      .slice(0, 80)
      .map((t) => `<option value="${escapeHtml(t)}"></option>`)
      .join("");

    const cardsHtml =
      questions.length === 0
        ? `<div class="bg-white border-2 border-ink p-xl text-center space-y-sm paper-card-shadow">
             <p class="font-display text-title-md text-ink">No questions added yet</p>
             <p class="font-body text-xs text-pencil">Add manual questions below, import a CSV file, or switch to the AI Generator above.</p>
           </div>`
        : questions
            .map((q, idx) => {
              const type = String(q.type || "MCQ_SINGLE").toUpperCase();
              const opts = Array.isArray(q.options) ? q.options : [];
              const rawQText = String(q.question || "").slice(0, 12000);
              const lowQ = rawQText.toLowerCase();
              const hasAiSvg = lowQ.includes("[svg:") && lowQ.includes("</svg>]");
              const previewOpen = previewOpenSet.has(q.id);
              const subjList = subjects.includes(q.subject) ? subjects : [q.subject, ...subjects].filter(Boolean);
              const selectedAns = String(q.correctAnswer || "")
                .toUpperCase()
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean);

              const optionsHtml =
                type === "NUMERICAL"
                  ? `<div class="border border-gridline bg-paper p-sm">
                       <label class="flex flex-col gap-1 max-w-xs">
                         <span class="font-label text-[10px] text-pencil uppercase font-semibold">Correct Numeric Answer</span>
                         <input type="text" data-q-field="correctAnswer" data-idx="${idx}" value="${escapeHtml(q.correctAnswer ?? "")}" ${locked ? "disabled" : ""}
                           placeholder="e.g. 25 or 3.14" class="border border-ink bg-white px-3 py-1.5 font-mono text-xs text-ink" />
                       </label>
                     </div>`
                  : `<div class="space-y-2">
                       <div class="flex items-center justify-between gap-2">
                         <span class="font-label text-[10px] text-pencil uppercase font-semibold">Options (${type === "MCQ_MULTIPLE" ? "Tick all correct" : "Select one correct"})</span>
                         ${!locked && opts.length < 5 ? `<button type="button" data-q-act="add-opt" data-idx="${idx}" class="font-label text-[11px] text-jeeblue hover:underline uppercase cursor-pointer">+ Add Option</button>` : ""}
                       </div>
                       ${opts
                         .map((optVal, oIdx) => {
                           const letter = OPTION_LETTERS[oIdx] || String(oIdx + 1);
                           const checked = selectedAns.includes(letter);
                           return `
                           <div class="flex flex-wrap sm:flex-nowrap items-center gap-2 border border-gridline bg-paper p-2">
                             <label class="inline-flex items-center gap-1.5 shrink-0 cursor-pointer font-mono text-xs font-bold text-ink">
                               <input type="${type === "MCQ_MULTIPLE" ? "checkbox" : "radio"}" name="correct_${escapeHtml(q.id)}" value="${letter}"
                                 data-q-act="toggle-ans" data-idx="${idx}" data-letter="${letter}" ${checked ? "checked" : ""} ${locked ? "disabled" : ""}
                                 class="w-4 h-4 accent-ink" aria-label="Mark option ${letter} as correct" />
                               <span>${letter}</span>
                             </label>
                             <input type="text" data-q-field="option" data-idx="${idx}" data-opt="${oIdx}" value="${escapeHtml(optVal)}" ${locked ? "disabled" : ""}
                               placeholder="Option ${letter} text (supports $LaTeX$)" class="flex-1 min-w-[160px] border border-ink bg-white px-2.5 py-1.5 font-body text-xs text-ink" />
                             <div class="flex items-center gap-1 shrink-0">
                               ${!locked && oIdx > 0 ? `<button type="button" data-q-act="opt-up" data-idx="${idx}" data-opt="${oIdx}" class="border border-ink bg-white px-1.5 py-1 text-[10px] font-mono cursor-pointer" title="Move option up" aria-label="Move option ${letter} up">&uarr;</button>` : ""}
                               ${!locked && oIdx < opts.length - 1 ? `<button type="button" data-q-act="opt-down" data-idx="${idx}" data-opt="${oIdx}" class="border border-ink bg-white px-1.5 py-1 text-[10px] font-mono cursor-pointer" title="Move option down" aria-label="Move option ${letter} down">&darr;</button>` : ""}
                               ${!locked && opts.length > 2 ? `<button type="button" data-q-act="opt-del" data-idx="${idx}" data-opt="${oIdx}" class="border border-examred bg-white text-examred px-1.5 py-1 text-[10px] font-mono cursor-pointer" title="Remove option" aria-label="Remove option ${letter}">&times;</button>` : ""}
                             </div>
                           </div>`;
                         })
                         .join("")}
                     </div>`;

              return `
              <article data-question-card="${escapeHtml(q.id)}" class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-md">
                <div class="flex flex-wrap items-center justify-between gap-sm border-b border-gridline pb-sm">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="font-mono text-xs font-bold bg-ink text-paper px-2 py-0.5">Q${idx + 1}</span>
                    ${originBadgeHtml(q)}
                    ${hasAiSvg ? `<span class="font-label text-[10px] border border-jeeblue text-jeeblue px-1.5 py-0.5 uppercase">AI Diagram</span>` : ""}
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5">
                    <button type="button" data-q-act="preview" data-idx="${idx}" class="border border-ink bg-paper px-2.5 py-1 font-label text-[10px] uppercase cursor-pointer">
                      ${previewOpen ? "Hide Preview" : "Live Preview"}
                    </button>
                    ${!locked && idx > 0 ? `<button type="button" data-q-act="move-up" data-idx="${idx}" class="border border-ink bg-white px-2 py-1 font-mono text-xs cursor-pointer" aria-label="Move question up">&uarr;</button>` : ""}
                    ${!locked && idx < questions.length - 1 ? `<button type="button" data-q-act="move-down" data-idx="${idx}" class="border border-ink bg-white px-2 py-1 font-mono text-xs cursor-pointer" aria-label="Move question down">&darr;</button>` : ""}
                    ${!locked ? `<button type="button" data-q-act="dup" data-idx="${idx}" class="border border-ink bg-white px-2 py-1 font-label text-[10px] uppercase cursor-pointer">Duplicate</button>` : ""}
                    ${!locked ? `<button type="button" data-q-act="del" data-idx="${idx}" class="border border-examred bg-white text-examred px-2 py-1 font-label text-[10px] uppercase cursor-pointer">Delete</button>` : ""}
                  </div>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-sm">
                  <label class="flex flex-col gap-1">
                    <span class="font-label text-[10px] text-pencil uppercase font-semibold">Subject</span>
                    <select data-q-field="subject" data-idx="${idx}" ${locked ? "disabled" : ""} class="border border-ink bg-paper px-2.5 py-1.5 font-body text-xs text-ink">
                      ${subjList.map((s) => `<option value="${escapeHtml(s)}" ${s === q.subject ? "selected" : ""}>${escapeHtml(s)}</option>`).join("")}
                    </select>
                  </label>
                  <label class="flex flex-col gap-1 lg:col-span-2">
                    <span class="font-label text-[10px] text-pencil uppercase font-semibold">Topic</span>
                    <input type="text" list="editorTopicList" data-q-field="topic" data-idx="${idx}" value="${escapeHtml(q.topic || "")}" ${locked ? "disabled" : ""}
                      placeholder="Chapter / Topic" class="border border-ink bg-paper px-2.5 py-1.5 font-body text-xs text-ink" />
                  </label>
                  <label class="flex flex-col gap-1">
                    <span class="font-label text-[10px] text-pencil uppercase font-semibold">Type</span>
                    <select data-q-field="type" data-idx="${idx}" ${locked ? "disabled" : ""} class="border border-ink bg-paper px-2.5 py-1.5 font-body text-xs text-ink">
                      <option value="MCQ_SINGLE" ${type === "MCQ_SINGLE" ? "selected" : ""}>Single Correct MCQ</option>
                      <option value="MCQ_MULTIPLE" ${type === "MCQ_MULTIPLE" ? "selected" : ""}>Multiple Correct MCQ</option>
                      <option value="NUMERICAL" ${type === "NUMERICAL" ? "selected" : ""}>Numerical Value</option>
                    </select>
                  </label>
                  <div class="grid grid-cols-2 gap-2">
                    <label class="flex flex-col gap-1">
                      <span class="font-label text-[10px] text-pencil uppercase font-semibold">Difficulty</span>
                      <select data-q-field="difficulty" data-idx="${idx}" ${locked ? "disabled" : ""} class="border border-ink bg-paper px-2 py-1.5 font-body text-xs text-ink">
                        <option value="Easy" ${q.difficulty === "Easy" ? "selected" : ""}>Easy</option>
                        <option value="Moderate" ${q.difficulty === "Moderate" || !q.difficulty ? "selected" : ""}>Moderate</option>
                        <option value="Hard" ${q.difficulty === "Hard" ? "selected" : ""}>Hard</option>
                      </select>
                    </label>
                    <label class="flex flex-col gap-1">
                      <span class="font-label text-[10px] text-pencil uppercase font-semibold">Marks (Opt)</span>
                      <input type="number" min="0.5" max="50" step="0.5" data-q-field="marksOverride" data-idx="${idx}"
                        value="${q.marksOverride !== null && q.marksOverride !== undefined ? escapeHtml(String(q.marksOverride)) : ""}" ${locked ? "disabled" : ""}
                        placeholder="Default" class="border border-ink bg-paper px-2 py-1.5 font-mono text-xs text-ink" />
                    </label>
                  </div>
                </div>

                <div class="space-y-1">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <span class="font-label text-[10px] text-pencil uppercase font-semibold">Question Text ($LaTeX$ and [SMILES: ...] supported)</span>
                    ${hasAiSvg && !locked ? `<button type="button" data-q-act="strip-svg" data-idx="${idx}" class="font-label text-[10px] text-examred hover:underline uppercase cursor-pointer">Remove AI Diagram</button>` : ""}
                  </div>
                  <textarea rows="3" data-q-field="question" data-idx="${idx}" ${locked ? "disabled" : ""}
                    placeholder="Write the complete question statement..." class="w-full border border-ink bg-paper px-3 py-2 font-body text-xs text-ink">${escapeHtml(q.question || "")}</textarea>
                </div>

                ${optionsHtml}

                <label class="flex flex-col gap-1">
                  <span class="font-label text-[10px] text-pencil uppercase font-semibold">Step-by-step Solution / Explanation (held on server until results release)</span>
                  <textarea rows="2" data-q-field="explanation" data-idx="${idx}" ${locked ? "disabled" : ""}
                    placeholder="Concise derivation or NCERT citation..." class="w-full border border-ink bg-paper px-3 py-2 font-body text-xs text-ink">${escapeHtml(q.explanation || "")}</textarea>
                </label>

                ${
                  previewOpen
                    ? `<div class="border-2 border-dashed border-ink bg-paper p-md space-y-sm" data-preview-box="${idx}">
                         <span class="font-label text-[10px] text-jeeblue uppercase font-bold">Student View Preview (LaTeX + SMILES + Sanitized SVG)</span>
                         <div class="font-body text-sm text-ink leading-relaxed question-preview-body">${formatMathText(q.question || "")}</div>
                         ${
                           type !== "NUMERICAL"
                             ? `<ul class="space-y-1 pl-2">
                                  ${opts
                                    .map((o, oi) => `<li class="font-body text-xs text-ink"><span class="font-mono font-bold mr-1">${OPTION_LETTERS[oi]}.</span> ${formatMathText(o || "")}</li>`)
                                    .join("")}
                                </ul>`
                             : `<div class="font-mono text-xs text-pencil">Numerical Input Field (Key: ${escapeHtml(q.correctAnswer || "—")})</div>`
                         }
                         ${q.explanation ? `<div class="border-t border-gridline pt-2 font-body text-xs text-pencil"><strong class="text-ink">Solution:</strong> ${formatMathText(q.explanation)}</div>` : ""}
                       </div>`
                    : ""
                }
              </article>`;
            })
            .join("");

    container.innerHTML = `
      <datalist id="editorTopicList">${topicOptionsHtml}</datalist>

      <div class="bg-paper border-2 border-ink p-md space-y-sm">
        <div class="flex flex-wrap items-center justify-between gap-sm">
          <div class="flex flex-wrap items-center gap-3 font-mono text-xs">
            <span class="font-bold text-ink">${questions.length} Qs</span>
            <span class="text-pencil">&middot;</span>
            <span class="font-bold text-ink">${totalMarks} Max Marks</span>
            <span class="text-pencil">&middot;</span>
            <span class="text-emerald">${verifiedCount} AI Verified</span>
            <span class="text-pencil">/</span>
            <span class="text-ink">${editedCount} Edited</span>
            <span class="text-pencil">/</span>
            <span class="text-pencil">${manualCount} Manual</span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            ${
              !locked
                ? `<button type="button" id="editorToggleCsvBtn" class="paper-btn-secondary py-1.5 px-3 text-[11px]">
                     <span class="material-symbols-outlined text-sm" aria-hidden="true">upload_file</span>
                     <span>Import CSV</span>
                   </button>
                   <button type="button" id="editorAddQuestionBtn" class="paper-btn-primary py-1.5 px-3 text-[11px]">
                     <span class="material-symbols-outlined text-sm" aria-hidden="true">add</span>
                     <span>Add Question</span>
                   </button>`
                : ""
            }
          </div>
        </div>
        <p class="font-body text-[11px] text-pencil">
          Note: Diagrams and image uploads are not supported for manual questions (use text, <code>$LaTeX$</code>, and <code>[SMILES: ...]</code>). AI-generated diagrams may be kept or removed, not edited. Editing an AI Verified question clears its verified badge.
        </p>
        ${
          !validation.ok
            ? `<div class="border border-examred bg-white p-sm space-y-1">
                 <p class="font-label text-[10px] text-examred uppercase font-bold">Checklist before publish (${validation.errors.length})</p>
                 <ul class="list-disc pl-4 font-body text-[11px] text-examred space-y-0.5">
                   ${validation.errors.slice(0, 5).map((e) => `<li>${escapeHtml(e)}</li>`).join("")}
                 </ul>
               </div>`
            : `<div class="border border-emerald bg-white p-xs font-label text-[10px] text-emerald uppercase font-bold">All ${questions.length} questions pass pre-publish checks.</div>`
        }
      </div>

      ${
        csvDrawerOpen && !locked
          ? `<div class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-sm">
               <div class="flex items-center justify-between gap-sm">
                 <h3 class="font-display text-title-md text-ink">Import Questions from CSV (Optional)</h3>
                 <button type="button" id="editorCloseCsvBtn" class="font-label text-xs text-pencil hover:text-ink uppercase cursor-pointer">Close</button>
               </div>
               <p class="font-body text-xs text-pencil">Columns: <code>question, optionA, optionB, optionC, optionD, correctAnswer, type, subject, topic, difficulty, explanation, marks</code></p>
               <input type="file" id="editorCsvFileInput" accept=".csv,text/csv" class="font-mono text-xs text-ink" />
               <textarea id="editorCsvTextarea" rows="4" placeholder="Paste CSV rows here..." class="w-full border border-ink bg-paper p-2 font-mono text-xs text-ink"></textarea>
               <div class="flex justify-end">
                 <button type="button" id="editorImportCsvRunBtn" class="paper-btn-primary py-1.5 px-4 text-xs">Import Rows</button>
               </div>
             </div>`
          : ""
      }

      ${
        lastCsvReport
          ? `<div role="status" class="border-2 ${lastCsvReport.skippedCount > 0 ? "border-examred bg-examred/5" : "border-emerald bg-emerald-tint"} p-sm space-y-1 text-xs">
               <div class="flex items-center justify-between gap-sm">
                 <strong class="font-display text-ink">${escapeHtml(UX_STRINGS.p1.partialSuccess.csvSummary(lastCsvReport.addedCount, lastCsvReport.skippedCount))}</strong>
                 <button type="button" id="dismissCsvReportBtn" class="font-label text-[10px] underline uppercase cursor-pointer">Dismiss</button>
               </div>
               ${
                 lastCsvReport.warnings.length > 0
                   ? `<ul class="list-disc pl-4 font-mono text-[11px] text-examred space-y-0.5">${lastCsvReport.warnings.slice(0, 6).map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>`
                   : ""
               }
             </div>`
          : ""
      }

      <div class="space-y-md">${cardsHtml}</div>
    `;

    // Render live previews with MathJax + SMILES
    container.querySelectorAll("[data-preview-box]").forEach((box) => {
      renderScienceContentInContainer(box);
    });

    bindEvents();
  }

  function bindEvents() {
    document.getElementById("editorAddQuestionBtn")?.addEventListener("click", () => {
      const list = [...getQuestions()];
      const subjects = getSubjectChoices();
      const topics = getTopicSuggestions();
      list.push(createBlankQuestion({ subject: subjects[0] || "Physics", topic: topics[0] || "General" }));
      setQuestions(list);
      onMutate();
      render();
    });

    document.getElementById("editorToggleCsvBtn")?.addEventListener("click", () => {
      csvDrawerOpen = !csvDrawerOpen;
      render();
    });

    document.getElementById("editorCloseCsvBtn")?.addEventListener("click", () => {
      csvDrawerOpen = false;
      render();
    });

    document.getElementById("editorCsvFileInput")?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      const area = document.getElementById("editorCsvTextarea");
      if (area) area.value = text;
    });

    document.getElementById("dismissCsvReportBtn")?.addEventListener("click", () => {
      lastCsvReport = null;
      render();
    });

    document.getElementById("editorImportCsvRunBtn")?.addEventListener("click", () => {
      const raw = document.getElementById("editorCsvTextarea")?.value || "";
      const subjects = getSubjectChoices();
      const topics = getTopicSuggestions();
      const { questions: parsed, warnings } = parseQuestionsCsv(raw, {
        defaultSubject: subjects[0] || "Physics",
        defaultTopic: topics[0] || "General",
      });
      const existing = getQuestions();
      const capacityLeft = Math.max(0, TEACHER_MAX_QUESTIONS_PER_TEST - existing.length);
      const accepted = parsed.slice(0, capacityLeft);
      const overflowCount = Math.max(0, parsed.length - accepted.length);
      const fullWarnings = [...warnings];
      if (overflowCount > 0) {
        fullWarnings.push(`Skipped ${overflowCount} row(s) because each test allows up to ${TEACHER_MAX_QUESTIONS_PER_TEST} questions.`);
      }
      const skippedCount = fullWarnings.length;

      if (accepted.length === 0) {
        lastCsvReport = { addedCount: 0, skippedCount: Math.max(1, skippedCount), warnings: fullWarnings.length ? fullWarnings : ["No valid CSV rows found."] };
        showToast(lastCsvReport.warnings[0], "error", 3500);
        render();
        return;
      }

      setQuestions([...existing, ...accepted]);
      lastCsvReport = { addedCount: accepted.length, skippedCount, warnings: fullWarnings };
      csvDrawerOpen = false;
      onMutate();
      render();
      showToast(
        skippedCount > 0
          ? UX_STRINGS.p1.partialSuccess.csvSummary(accepted.length, skippedCount)
          : `Imported ${accepted.length} question(s) from CSV.`,
        skippedCount > 0 ? "info" : "success",
        3600
      );
    });

    container.querySelectorAll("[data-q-field]").forEach((el) => {
      const handler = () => {
        const idx = Number(el.dataset.idx);
        const field = el.dataset.qField;
        const list = getQuestions();
        const q = list[idx];
        if (!q) return;

        if (field === "option") {
          const oIdx = Number(el.dataset.opt);
          const nextOpts = Array.isArray(q.options) ? [...q.options] : ["", ""];
          nextOpts[oIdx] = el.value;
          q.options = nextOpts;
          downgradeIfAiVerified(q);
        } else if (field === "type") {
          const nextType = el.value;
          q.type = nextType;
          if (nextType === "NUMERICAL") {
            q.options = [];
            if (!Number.isFinite(Number.parseFloat(q.correctAnswer))) q.correctAnswer = "";
          } else {
            if (!Array.isArray(q.options) || q.options.length < 2) q.options = ["", "", "", ""];
            if (nextType === "MCQ_SINGLE") q.correctAnswer = OPTION_LETTERS.includes(q.correctAnswer) ? q.correctAnswer : "A";
          }
          downgradeIfAiVerified(q);
          render();
        } else if (field === "marksOverride") {
          q.marksOverride = el.value === "" ? null : Number(el.value);
        } else if (field === "subject") {
          q.subject = el.value;
        } else if (field === "topic") {
          q.topic = el.value;
        } else if (field === "difficulty") {
          q.difficulty = el.value;
        } else if (field === "question") {
          // Disallow manual injection of [SVG:] unless already from AI (only preserved if existing block wasn't newly forged)
          q.question = q.origin === "manual" ? el.value.replace(SVG_BLOCK_RE, "") : el.value;
          downgradeIfAiVerified(q);
        } else if (field === "correctAnswer") {
          q.correctAnswer = el.value;
          downgradeIfAiVerified(q);
        } else if (field === "explanation") {
          q.explanation = el.value;
          downgradeIfAiVerified(q);
        }

        if (previewOpenSet.has(q.id)) {
          const box = container.querySelector(`[data-preview-box="${idx}"]`);
          if (box && field !== "type") {
            const curOpts = Array.isArray(q.options) ? q.options : [];
            box.innerHTML = `
              <span class="font-label text-[10px] text-jeeblue uppercase font-bold">Student View Preview (LaTeX + SMILES + Sanitized SVG)</span>
              <div class="font-body text-sm text-ink leading-relaxed question-preview-body">${formatMathText(q.question || "")}</div>
              ${
                String(q.type || "MCQ_SINGLE").toUpperCase() !== "NUMERICAL"
                  ? `<ul class="space-y-1 pl-2">
                       ${curOpts
                         .map((o, oi) => `<li class="font-body text-xs text-ink"><span class="font-mono font-bold mr-1">${OPTION_LETTERS[oi]}.</span> ${formatMathText(o || "")}</li>`)
                         .join("")}
                     </ul>`
                  : `<div class="font-mono text-xs text-pencil">Numerical Input Field (Key: ${escapeHtml(q.correctAnswer || "—")})</div>`
              }
              ${q.explanation ? `<div class="border-t border-gridline pt-2 font-body text-xs text-pencil"><strong class="text-ink">Solution:</strong> ${formatMathText(q.explanation)}</div>` : ""}
            `;
            renderScienceContentInContainer(box);
          }
        }
        onMutate();
      };

      el.addEventListener(el.tagName === "SELECT" ? "change" : "input", handler);
    });

    container.querySelectorAll("[data-q-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.idx);
        const act = btn.dataset.qAct;
        const list = [...getQuestions()];
        const q = list[idx];
        if (!q) return;

        if (act === "preview") {
          if (previewOpenSet.has(q.id)) previewOpenSet.delete(q.id);
          else previewOpenSet.add(q.id);
          render();
          return;
        }
        if (act === "del") {
          const [removedQ] = list.splice(idx, 1);
          setQuestions(list);
          onMutate();
          render();
          showUndoToast({
            message: UX_STRINGS.p2.undo.deleteQuestionMsg(idx + 1),
            durationMs: 6000,
            onUndo: () => {
              const cur = [...getQuestions()];
              cur.splice(Math.min(idx, cur.length), 0, removedQ);
              setQuestions(cur);
              onMutate();
              render();
            },
          });
          return;
        } else if (act === "dup") {
        } else if (act === "dup") {
          const copy = {
            ...q,
            id: genQuestionId(),
            options: Array.isArray(q.options) ? [...q.options] : [],
            origin: "manual",
            verified: false,
            question: `${q.question || ""} (Copy)`,
          };
          list.splice(idx + 1, 0, copy);
          setQuestions(list);
        } else if (act === "move-up" && idx > 0) {
          [list[idx - 1], list[idx]] = [list[idx], list[idx - 1]];
          setQuestions(list);
        } else if (act === "move-down" && idx < list.length - 1) {
          [list[idx + 1], list[idx]] = [list[idx], list[idx + 1]];
          setQuestions(list);
        } else if (act === "add-opt" && q.options.length < 5) {
          q.options.push("");
          downgradeIfAiVerified(q);
        } else if (act === "opt-del" && q.options.length > 2) {
          const oIdx = Number(btn.dataset.opt);
          const delLetter = OPTION_LETTERS[oIdx];
          q.options.splice(oIdx, 1);
          const remaining = String(q.correctAnswer || "")
            .split(",")
            .filter((l) => l && l !== delLetter && OPTION_LETTERS.indexOf(l) < q.options.length);
          q.correctAnswer = remaining[0] ? remaining.join(",") : "A";
          downgradeIfAiVerified(q);
        } else if (act === "opt-up" || act === "opt-down") {
          const oIdx = Number(btn.dataset.opt);
          const swapIdx = act === "opt-up" ? oIdx - 1 : oIdx + 1;
          if (swapIdx >= 0 && swapIdx < q.options.length) {
            [q.options[oIdx], q.options[swapIdx]] = [q.options[swapIdx], q.options[oIdx]];
            q.correctAnswer = reorderLetterString(q.correctAnswer, oIdx, swapIdx);
            downgradeIfAiVerified(q);
          }
        } else if (act === "toggle-ans") {
          const letter = btn.dataset.letter;
          if (q.type === "MCQ_MULTIPLE") {
            const cur = new Set(String(q.correctAnswer || "").split(",").map((s) => s.trim()).filter(Boolean));
            if (cur.has(letter)) cur.delete(letter);
            else cur.add(letter);
            q.correctAnswer = [...cur].sort().join(",");
          } else {
            q.correctAnswer = letter;
          }
          downgradeIfAiVerified(q);
          onMutate();
          return;
        } else if (act === "strip-svg") {
          q.question = String(q.question || "").replace(SVG_BLOCK_RE, "").trim();
          downgradeIfAiVerified(q);
        }

        onMutate();
        render();
      });
    });
  }

  return { refresh: render };
}

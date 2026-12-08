/**
 * Syllabus Coverage Heat Map (Part B3).
 * Maps canonical SYLLABUS chapters against users/{uid}/profile/coverage (and falls back seamlessly
 * to topicAnalytics when pre-v3 accounts lack profile/coverage yet).
 * Pure model functions exported cleanly for Node unit tests.
 */
import { COVERAGE_LEVELS, COVERAGE_THRESHOLDS } from "./config.js";
import { listAllChaptersForExam } from "./syllabus.js";
import { normalizeSubjectName } from "./scoring.js";
import { escapeHtml } from "./ui.js";

const LEVEL_META = {
  [COVERAGE_LEVELS.NOT_STARTED]: {
    label: "Not started",
    shortSymbol: "·",
    tileCls: "border-gridline bg-paper text-pencil",
  },
  [COVERAGE_LEVELS.EXPLORED]: {
    label: "Explored",
    shortSymbol: "1",
    tileCls: "border-amber-500 bg-amber-500/15 text-ink",
  },
  [COVERAGE_LEVELS.PRACTISING]: {
    label: "Practising",
    shortSymbol: "▲",
    tileCls: "border-jeeblue bg-jeeblue/15 text-jeeblue font-semibold",
  },
  [COVERAGE_LEVELS.MASTERED]: {
    label: "Mastered",
    shortSymbol: "✓",
    tileCls: "border-emerald bg-emerald-tint text-emerald font-bold",
  },
};

export function classifyCoverageLevel(attempted = 0, accuracyPct = 0) {
  const att = Number(attempted) || 0;
  const acc = Number(accuracyPct) || 0;
  if (att <= 0) return COVERAGE_LEVELS.NOT_STARTED;
  if (att >= COVERAGE_THRESHOLDS.masteredMinAttempted && acc >= COVERAGE_THRESHOLDS.masteredMinAccuracyPct) {
    return COVERAGE_LEVELS.MASTERED;
  }
  if (att >= COVERAGE_THRESHOLDS.practisingMinAttempted && acc >= COVERAGE_THRESHOLDS.practisingMinAccuracyPct) {
    return COVERAGE_LEVELS.PRACTISING;
  }
  return COVERAGE_LEVELS.EXPLORED;
}

export function buildHeatmapModel(examKey = "jee", coverageDoc = {}, topicAnalyticsFallback = {}) {
  const exam = String(examKey || "jee").toLowerCase();
  const chapters = listAllChaptersForExam(exam);
  const examCov = coverageDoc?.[exam] || {};

  // Build fallback lookup from topicAnalytics keyed by `${subject}::${topicLower}`
  const fallbackLookup = new Map();
  for (const row of Object.values(topicAnalyticsFallback || {})) {
    if (!row || !row.topic) continue;
    if (row.exam && String(row.exam).toLowerCase() !== exam) continue;
    const normSubj = normalizeSubjectName(row.subject || "");
    const k = `${normSubj}::${String(row.topic).trim().toLowerCase()}`;
    const prev = fallbackLookup.get(k) || { attempted: 0, correct: 0 };
    fallbackLookup.set(k, {
      attempted: prev.attempted + (Number(row.attempted) || 0),
      correct: prev.correct + (Number(row.correct) || 0),
    });
  }

  const bySubject = {};
  let coveredCount = 0;
  let masteredCount = 0;

  for (const ch of chapters) {
    if (!bySubject[ch.subject]) bySubject[ch.subject] = [];
    const covEntry = examCov?.[ch.subject]?.[ch.topic] || null;
    const fb = fallbackLookup.get(`${ch.subject}::${ch.topic.toLowerCase()}`) || null;

    const attempted = covEntry ? Number(covEntry.attempted) || 0 : Number(fb?.attempted) || 0;
    const correct = covEntry ? Number(covEntry.correct) || 0 : Number(fb?.correct) || 0;
    const accuracyPct = attempted > 0 ? Math.round((correct / attempted) * 100) : 0;
    const level = covEntry && covEntry.level != null ? Number(covEntry.level) : classifyCoverageLevel(attempted, accuracyPct);

    if (level >= COVERAGE_LEVELS.EXPLORED) coveredCount += 1;
    if (level === COVERAGE_LEVELS.MASTERED) masteredCount += 1;

    bySubject[ch.subject].push({
      ...ch,
      attempted,
      correct,
      accuracyPct,
      level,
      levelLabel: LEVEL_META[level]?.label || "Not started",
    });
  }

  const totalChapters = chapters.length;
  const coveragePct = totalChapters > 0 ? Math.round((coveredCount / totalChapters) * 100) : 0;

  return {
    exam,
    bySubject,
    totalChapters,
    coveredCount,
    masteredCount,
    coveragePct,
  };
}

function examGeneratorHref(exam) {
  if (exam === "neet") return "neet-generator.html";
  if (exam === "mhtcet") return "mht-cet-generator.html";
  return "jee-generator.html";
}

export function renderCoverageHeatmap(
  containerEl,
  { examKey = "jee", coverageDoc = {}, topicAnalytics = {}, onExamChange = null } = {}
) {
  if (!containerEl) return;
  const model = buildHeatmapModel(examKey, coverageDoc, topicAnalytics);
  const examTabs = [
    { key: "jee", label: "JEE" },
    { key: "neet", label: "NEET" },
    { key: "mhtcet", label: "MHT-CET" },
  ];

  const subjectsHtml = Object.entries(model.bySubject)
    .map(([subj, list]) => {
      const done = list.filter((c) => c.level >= 1).length;
      const tilesHtml = list
        .map((ch) => {
          const meta = LEVEL_META[ch.level] || LEVEL_META[0];
          const weightTag = ch.weightage === "High" ? "★ " : "";
          return `<button type="button"
            data-cov-cell="1"
            data-subject="${escapeHtml(subj)}"
            data-topic="${escapeHtml(ch.topic)}"
            data-weightage="${escapeHtml(ch.weightage)}"
            data-attempted="${ch.attempted}"
            data-correct="${ch.correct}"
            data-accuracy="${ch.accuracyPct}"
            data-level="${escapeHtml(meta.label)}"
            aria-label="${escapeHtml(`${ch.topic} (${subj}) — ${meta.label}, ${ch.attempted} attempts, ${ch.accuracyPct}% accuracy`)}"
            title="${escapeHtml(`${ch.topic} · ${meta.label} (${ch.attempted} Qs, ${ch.accuracyPct}%)`)}"
            class="px-2 py-1 border text-[11px] font-label text-left transition-transform hover:-translate-y-0.5 cursor-pointer inline-flex items-center gap-1 ${meta.tileCls}">
            <span class="font-mono text-[10px] opacity-85" aria-hidden="true">${meta.shortSymbol}</span>
            <span class="truncate max-w-[140px]">${weightTag}${escapeHtml(ch.topic)}</span>
          </button>`;
        })
        .join("");

      return `
        <div class="space-y-xs">
          <div class="flex items-center justify-between text-xs font-label border-b border-gridline pb-1">
            <span class="font-bold text-ink uppercase">${escapeHtml(subj)}</span>
            <span class="text-pencil tabular-nums">${done} / ${list.length} chapters touched</span>
          </div>
          <div class="flex flex-wrap gap-1.5 pt-xs">${tilesHtml}</div>
        </div>
      `;
    })
    .join("");

  containerEl.innerHTML = `
    <div class="space-y-lg">
      <div class="flex flex-wrap items-center justify-between gap-sm">
        <div class="inline-flex border-2 border-ink bg-paper" role="tablist" aria-label="Coverage exam switch">
          ${examTabs
            .map((t, i) => {
              const active = t.key === model.exam;
              const sep = i < examTabs.length - 1 ? "border-r border-ink" : "";
              return `<button type="button" data-cov-exam="${t.key}" class="px-md py-xs font-label text-xs uppercase cursor-pointer ${sep} ${
                active ? "bg-ink text-paper font-bold" : "bg-white text-ink hover:bg-paper"
              }">${t.label}</button>`;
            })
            .join("")}
        </div>
        <div class="font-label text-xs text-ink tabular-nums border border-ink bg-paper px-sm py-xs">
          <strong>${model.coveredCount} / ${model.totalChapters}</strong> explored (${model.coveragePct}%) &middot; <strong class="text-emerald">${model.masteredCount}</strong> mastered
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-md text-[11px] font-label text-pencil">
        ${Object.values(LEVEL_META)
          .map(
            (m) =>
              `<span class="inline-flex items-center gap-1.5"><span class="w-4 h-4 border inline-flex items-center justify-center font-mono text-[10px] ${m.tileCls}">${m.shortSymbol}</span><span>${m.label}</span></span>`
          )
          .join("")}
        <span class="ml-auto text-[10px] uppercase">★ High Weightage</span>
      </div>

      <div class="space-y-md">${subjectsHtml}</div>

      <div id="covInspectorBox" class="hidden border-2 border-ink bg-paper p-md flex flex-col sm:flex-row sm:items-center sm:justify-between gap-sm">
        <div class="space-y-0.5">
          <span id="covInspTitle" class="font-display font-bold text-sm text-ink block"></span>
          <span id="covInspMeta" class="font-label text-xs text-pencil block"></span>
        </div>
        <div class="flex flex-wrap gap-xs shrink-0">
          <a id="covInspPracticeLink" href="practice.html" class="paper-btn-primary py-1.5 px-3 text-[11px]">Practise Chapter &rarr;</a>
          <a id="covInspSheetLink" href="notebook.html?tab=sheets" class="paper-btn-secondary py-1.5 px-3 text-[11px]">Revision Sheet</a>
        </div>
      </div>
    </div>
  `;

  containerEl.querySelectorAll("[data-cov-exam]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextExam = btn.dataset.covExam;
      if (typeof onExamChange === "function") onExamChange(nextExam);
    });
  });

  const inspBox = containerEl.querySelector("#covInspectorBox");
  const inspTitle = containerEl.querySelector("#covInspTitle");
  const inspMeta = containerEl.querySelector("#covInspMeta");
  const inspPractice = containerEl.querySelector("#covInspPracticeLink");
  const inspSheet = containerEl.querySelector("#covInspSheetLink");

  containerEl.querySelectorAll("[data-cov-cell]").forEach((cell) => {
    cell.addEventListener("click", () => {
      const { subject, topic, weightage, attempted, correct, accuracy, level } = cell.dataset;
      if (!inspBox) return;
      inspBox.classList.remove("hidden");
      inspTitle.textContent = `${topic} (${subject})`;
      inspMeta.textContent = `Status: ${level} · ${weightage} Weightage · ${correct}/${attempted} correct (${accuracy}%)`;
      inspPractice.href = `${examGeneratorHref(model.exam)}?topic=${encodeURIComponent(topic)}&weak=1`;
      inspSheet.href = `notebook.html?tab=sheets&exam=${encodeURIComponent(model.exam)}&subject=${encodeURIComponent(subject)}&chapter=${encodeURIComponent(topic)}`;
    });
  });
}

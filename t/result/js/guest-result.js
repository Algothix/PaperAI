/**
 * Delayed Guest Result View Controller (/t/result/?k=<resultToken>)
 * Server enforces release gating before resultsReleaseAt; renders score, rank, subject marks,
 * and optional answer key + solutions once released.
 */
import { escapeHtml, formatMathText, initTheme, renderScienceContentInContainer } from "/js/ui.js";
import { buildIcsReminder } from "/t/js/guest-ics.js";

function setView(mode) {
  for (const [k, id] of [
    ["loading", "resLoading"],
    ["error", "resError"],
    ["waiting", "resWaiting"],
    ["released", "resReleasedView"],
  ]) {
    document.getElementById(id)?.classList.toggle("hidden", k !== mode);
  }
}

function fmtHms(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const p = (n) => String(n).padStart(2, "0");
  return `${p(h)}:${p(m)}:${p(r)}`;
}

function fmtDate(ms) {
  if (!ms) return "--";
  return new Date(Number(ms)).toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

let waitTimer = null;

async function loadResultView() {
  clearInterval(waitTimer);
  setView("loading");

  let k = "";
  const rawHash = String(window.location.hash || "").replace(/^#/, "");
  if (rawHash) {
    k = String(new URLSearchParams(rawHash).get("k") || "").trim();
  }
  if (!k) {
    k = String(new URLSearchParams(window.location.search).get("k") || "").trim();
    if (k && typeof window.history?.replaceState === "function") {
      try {
        window.history.replaceState(null, "", `${window.location.pathname}#k=${encodeURIComponent(k)}`);
      } catch {}
    }
  }
  if (!k) {
    setView("error");
    document.getElementById("resErrorMsg").textContent = "Missing result token (#k=...) in URL.";
    return;
  }

  try {
    const res = await fetch("/api/teacher/result-view", {
      method: "POST",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "PaperAI",
      },
      body: JSON.stringify({ k }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error || "Could not load result.");
    }

    if (!data.released) {
      setView("waiting");
      document.getElementById("waitTestTitle").textContent = data.title || "Strict Assessment";
      document.getElementById("waitReleaseDesc").textContent =
        `Results for this class test unlock after ${fmtDate(data.resultsReleaseAt)}.`;

      const clockEl = document.getElementById("waitReleaseClock");
      const offsetMs = Number(data.serverNowMs || Date.now()) - Date.now();
      waitTimer = setInterval(() => {
        const rem = Math.max(0, Math.ceil((data.resultsReleaseAt - (Date.now() + offsetMs)) / 1000));
        clockEl.textContent = fmtHms(rem);
        if (rem <= 0) {
          clearInterval(waitTimer);
          loadResultView();
        }
      }, 1000);

      document.getElementById("waitCalendarBtn")?.addEventListener("click", () => {
        const ics = buildIcsReminder({
          title: data.title,
          releaseAtMs: data.resultsReleaseAt,
          resultUrl: window.location.href,
        });
        const blob = new Blob([ics], { type: "text/calendar;charset=utf-8;" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "paper-ai-result-reminder.ics";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      });
      return;
    }

    // Released report
    setView("released");
    const r = data.result || {};
    document.getElementById("relExamBadge").textContent = String(data.exam || "EXAM").toUpperCase();
    document.getElementById("relTestTitle").textContent = data.title || "Test Result";
    document.getElementById("relStudentMeta").textContent = `${r.name || "Student"} · By ${data.teacherName || "Educator"} · Submitted ${fmtDate(data.submittedAt)}`;
    document.getElementById("relScoreMain").textContent = `${r.score} / ${r.maxMarks}`;
    document.getElementById("relRankCell").textContent = `#${r.rank} of ${r.totalCandidates} (${r.percentile}%ile)`;
    document.getElementById("relAccCell").textContent = `${r.accuracy}%`;
    document.getElementById("relBreakdownCell").textContent = `${r.correct} / ${r.wrong} / ${r.unattempted}`;
    document.getElementById("relTimeCell").textContent = `${Math.floor((r.timeTakenSec || 0) / 60)}m ${(r.timeTakenSec || 0) % 60}s`;

    const subjEntries = Object.entries(r.subjectMarks || {});
    document.getElementById("relSubjectHost").innerHTML = subjEntries.length
      ? `<div class="grid grid-cols-1 sm:grid-cols-3 gap-sm">
           ${subjEntries
             .map(
               ([subj, s]) => `
             <div class="border border-ink bg-white p-sm text-xs">
               <div class="font-display font-bold text-ink">${escapeHtml(subj)}</div>
               <div class="font-mono text-jeeblue font-bold">${s.marks} / ${s.maxMarks} Marks</div>
               <div class="font-mono text-[10px] text-pencil">${s.correct} Right &middot; ${s.wrong} Wrong &middot; ${s.skipped} Skip</div>
             </div>`
             )
             .join("")}
         </div>`
      : "";

    const keySection = document.getElementById("relAnswerKeySection");
    const noKeySection = document.getElementById("relNoKeyNote");
    if (Array.isArray(data.answerKey) && data.answerKey.length > 0) {
      keySection.classList.remove("hidden");
      noKeySection.classList.add("hidden");

      const host = document.getElementById("relAnswerKeyList");
      host.innerHTML = data.answerKey
        .map(
          (q, idx) => `
          <article class="bg-white border-2 border-ink p-lg paper-card-shadow space-y-sm">
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-gridline pb-2">
              <span class="font-mono text-xs font-bold bg-ink text-paper px-2 py-0.5">Q${idx + 1}</span>
              <span class="font-mono text-[11px] text-pencil">${escapeHtml(q.subject)} &middot; ${escapeHtml(q.topic)}</span>
            </div>
            <div class="font-body text-sm text-ink rel-math-box">${formatMathText(q.question || "")}</div>
            ${
              Array.isArray(q.options) && q.options.length > 0
                ? `<ul class="space-y-1 pl-2 text-xs">
                     ${q.options
                       .map(
                         (opt, oi) =>
                           `<li class="rel-math-box text-ink"><strong class="font-mono mr-1">${["A", "B", "C", "D", "E"][oi]}.</strong> ${formatMathText(opt)}</li>`
                       )
                       .join("")}
                   </ul>`
                : ""
            }
            <div class="border-t border-gridline pt-2 text-xs space-y-1">
              <div class="font-mono font-bold text-emerald">Correct Answer: ${escapeHtml(q.correctAnswer)}</div>
              ${q.explanation ? `<div class="font-body text-graphite rel-math-box"><strong>Solution:</strong> ${formatMathText(q.explanation)}</div>` : ""}
            </div>
          </article>`
        )
        .join("");

      host.querySelectorAll(".rel-math-box").forEach((el) => renderScienceContentInContainer(el));
    } else {
      keySection.classList.add("hidden");
      noKeySection.classList.remove("hidden");
    }
  } catch (err) {
    setView("error");
    document.getElementById("resErrorMsg").textContent = err?.message || "Failed to load result.";
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    initTheme("resThemeBtn");
    document.getElementById("resRetryBtn")?.addEventListener("click", loadResultView);
    loadResultView();
  });
}

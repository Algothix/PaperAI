/**
 * Per-question time tracker & timing analysis utilities.
 * Timing math/classification functions are pure ES module exports runnable in Node tests.
 */

export const TIMING_CLASSES = {
  "quick-correct": {
    key: "quick-correct",
    label: "Quick & correct",
    icon: "bolt",
    badgeClass: "border-emerald bg-emerald-tint text-ink",
    iconClass: "text-emerald",
  },
  "slow-correct": {
    key: "slow-correct",
    label: "Slow & correct",
    icon: "schedule",
    badgeClass: "border-emerald bg-white text-ink",
    iconClass: "text-emerald",
  },
  "rushed-wrong": {
    key: "rushed-wrong",
    label: "Rushed & wrong",
    icon: "warning",
    badgeClass: "border-examred bg-white text-examred",
    iconClass: "text-examred",
  },
  "slow-wrong": {
    key: "slow-wrong",
    label: "Slow & wrong",
    icon: "hourglass_bottom",
    badgeClass: "border-examred bg-white text-examred",
    iconClass: "text-examred",
  },
  skipped: {
    key: "skipped",
    label: "Skipped",
    icon: "skip_next",
    badgeClass: "border-gridline bg-paper text-pencil",
    iconClass: "text-pencil",
  },
};

/**
 * Classify a single question by result and time spent relative to benchmark pace.
 */
export function classifyQuestionTiming({ result = "skipped", timeSec = 0 }, benchmarkSec = 60) {
  const sec = Math.max(0, Number(timeSec) || 0);
  const bench = Math.max(15, Number(benchmarkSec) || 60);
  const rushedThreshold = Math.max(10, Math.round(bench * 0.45));

  if (result === "skipped") return "skipped";
  if (result === "correct") {
    return sec <= bench ? "quick-correct" : "slow-correct";
  }
  return sec < rushedThreshold ? "rushed-wrong" : "slow-wrong";
}

function fmtSec(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m === 0 ? `${rem}s` : `${m}m ${rem}s`;
}

/**
 * Analyze question timing array to produce classification counts, subject time split,
 * slowest 5 questions, and up to 4 concise insights.
 */
export function analyzeAttemptTiming(records = [], { benchmarkSecPerQ = 60, totalDurationSec = null } = {}) {
  const bench = Math.max(15, Number(benchmarkSecPerQ) || 60);
  const list = Array.isArray(records) ? records : [];

  const counts = {
    "quick-correct": 0,
    "slow-correct": 0,
    "rushed-wrong": 0,
    "slow-wrong": 0,
    skipped: 0,
  };

  const subjectMap = {};
  let totalTrackedSec = 0;
  let wrongTimeSec = 0;
  let wrongCount = 0;
  let skippedTimeSec = 0;
  let skippedCount = 0;
  let changedAnswersCount = 0;

  const enriched = list.map((r, i) => {
    const idx = r.index != null ? r.index : i;
    const timeSec = Math.max(0, Math.round(Number(r.timeSec) || 0));
    const result = r.result || "skipped";
    const subject = r.subject || "General";
    const topic = r.topic || "General";
    const cls = classifyQuestionTiming({ result, timeSec }, bench);

    counts[cls] = (counts[cls] || 0) + 1;
    totalTrackedSec += timeSec;

    if (result === "wrong") {
      wrongTimeSec += timeSec;
      wrongCount += 1;
    } else if (result === "skipped") {
      skippedTimeSec += timeSec;
      skippedCount += 1;
    }

    if ((Number(r.answerChanges) || 0) > 0) {
      changedAnswersCount += 1;
    }

    if (!subjectMap[subject]) {
      subjectMap[subject] = { subject, timeSec: 0, count: 0 };
    }
    subjectMap[subject].timeSec += timeSec;
    subjectMap[subject].count += 1;

    return {
      index: idx,
      qNum: idx + 1,
      subject,
      topic,
      result,
      timeSec,
      visits: Number(r.visits) || 0,
      answerChanges: Number(r.answerChanges) || 0,
      timingClass: cls,
    };
  });

  const denomSec = totalTrackedSec > 0 ? totalTrackedSec : Number(totalDurationSec) || 1;
  const subjectSplit = Object.values(subjectMap).map((s) => ({
    ...s,
    avgSec: s.count > 0 ? Math.round(s.timeSec / s.count) : 0,
    pct: totalTrackedSec > 0 ? Math.round((s.timeSec / denomSec) * 100) : 0,
  }));

  const slowest5 = enriched
    .slice()
    .sort((a, b) => b.timeSec - a.timeSec)
    .slice(0, 5);

  const insights = [];
  if (totalTrackedSec > 0 && wrongCount > 0) {
    const wrongPct = Math.round((wrongTimeSec / denomSec) * 100);
    insights.push(
      `You spent ${wrongPct}% of your time (${fmtSec(wrongTimeSec)}) on ${wrongCount} ${wrongCount === 1 ? "question" : "questions"} you got wrong.`
    );
  }

  if (counts["rushed-wrong"] > 0) {
    insights.push(
      `${counts["rushed-wrong"]} wrong ${counts["rushed-wrong"] === 1 ? "answer was" : "answers were"} rushed (< ${Math.max(10, Math.round(bench * 0.45))}s each) — slow down slightly on first read.`
    );
  }

  if (subjectSplit.length > 1) {
    const activeSubjects = subjectSplit.filter((s) => s.timeSec > 0).sort((a, b) => a.avgSec - b.avgSec);
    if (activeSubjects.length > 0) {
      const fastest = activeSubjects[0];
      insights.push(
        `${fastest.subject} was your fastest section at ${fastest.avgSec}s per question.`
      );
    }
  }

  if (insights.length < 4 && skippedCount > 0 && skippedTimeSec >= bench) {
    insights.push(
      `You spent ${fmtSec(skippedTimeSec)} evaluating ${skippedCount} skipped ${skippedCount === 1 ? "question" : "questions"} before moving on.`
    );
  }

  if (insights.length < 4 && changedAnswersCount >= 2) {
    insights.push(
      `You changed answers on ${changedAnswersCount} questions — check your solutions carefully to see if your first instinct was right.`
    );
  }

  if (insights.length === 0 && list.length > 0) {
    insights.push(
      `Steady pacing around ${Math.round(totalTrackedSec / Math.max(1, list.length))}s per question compared to the ${bench}s benchmark.`
    );
  }

  return {
    benchmarkSecPerQ: bench,
    totalTrackedSec,
    counts,
    subjectSplit,
    slowest5,
    insights: insights.slice(0, 4),
    items: enriched,
  };
}

/**
 * Runtime per-question timer using IntersectionObserver + explicit interaction hooks.
 * Pauses cleanly when caution modal appears or document becomes hidden.
 */
export function createQuestionTimeTracker({ totalQuestions = 0, nowFn = () => Date.now() } = {}) {
  const n = Math.max(0, Number(totalQuestions) || 0);
  const entries = Array.from({ length: n }, () => ({
    ms: 0,
    visits: 0,
    answerChanges: 0,
    firstAnswerSec: null,
    lastAnswer: "",
  }));

  let startMs = nowFn();
  let activeIdx = null;
  let activeSinceMs = null;
  let isPaused = true;
  let totalActiveMs = 0;
  let activeSessionStart = null;
  let observer = null;
  const visibleScores = new Map();

  const ensureEntry = (idx) => {
    while (entries.length <= idx) {
      entries.push({ ms: 0, visits: 0, answerChanges: 0, firstAnswerSec: null, lastAnswer: "" });
    }
    return entries[idx];
  };

  const flushActive = (now) => {
    if (isPaused) return;
    if (activeIdx !== null && activeSinceMs !== null && now > activeSinceMs) {
      ensureEntry(activeIdx).ms += now - activeSinceMs;
    }
    activeSinceMs = activeIdx !== null ? now : null;

    if (activeSessionStart !== null && now > activeSessionStart) {
      totalActiveMs += now - activeSessionStart;
    }
    activeSessionStart = now;
  };

  const switchFocus = (nextIdx) => {
    if (nextIdx === null || nextIdx === undefined || Number.isNaN(Number(nextIdx))) return;
    const idx = Number(nextIdx);
    const now = nowFn();
    flushActive(now);

    if (activeIdx !== idx) {
      activeIdx = idx;
      if (!isPaused) {
        ensureEntry(idx).visits += 1;
        activeSinceMs = now;
      }
    }
  };

  return {
    start() {
      const now = nowFn();
      startMs = now;
      isPaused = false;
      activeSessionStart = now;
      if (activeIdx === null && entries.length > 0) {
        activeIdx = 0;
        entries[0].visits = Math.max(1, entries[0].visits);
      }
      if (activeIdx !== null) activeSinceMs = now;
    },

    pause() {
      if (isPaused) return;
      flushActive(nowFn());
      isPaused = true;
      activeSinceMs = null;
      activeSessionStart = null;
    },

    resume() {
      if (!isPaused) return;
      const now = nowFn();
      isPaused = false;
      activeSessionStart = now;
      if (activeIdx !== null) {
        activeSinceMs = now;
      }
    },

    recordVisit(idx) {
      switchFocus(idx);
    },

    recordAnswerChange(idx, value) {
      const i = Number(idx);
      if (Number.isNaN(i) || i < 0) return;
      const now = nowFn();
      switchFocus(i);
      const entry = ensureEntry(i);
      const valStr = String(value ?? "").trim();

      if (valStr && entry.firstAnswerSec === null) {
        flushActive(now);
        entry.firstAnswerSec = Math.max(1, Math.round((totalActiveMs || (now - startMs)) / 1000));
      }
      if (entry.lastAnswer !== "" && valStr !== entry.lastAnswer) {
        entry.answerChanges += 1;
      }
      if (valStr !== "") {
        entry.lastAnswer = valStr;
      } else {
        entry.lastAnswer = "";
      }
    },

    attachToContainer(container) {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (!container || typeof IntersectionObserver === "undefined") return;

      const cards = container.querySelectorAll("[data-index]");
      observer = new IntersectionObserver(
        (ioEntries) => {
          ioEntries.forEach((io) => {
            const idx = Number(io.target?.dataset?.index);
            if (Number.isNaN(idx)) return;
            if (io.isIntersecting) visibleScores.set(idx, io.intersectionRatio);
            else visibleScores.delete(idx);
          });

          if (visibleScores.size === 0 || isPaused) return;
          let bestIdx = null;
          let bestRatio = -1;
          for (const [idx, ratio] of visibleScores.entries()) {
            if (ratio > bestRatio) {
              bestRatio = ratio;
              bestIdx = idx;
            }
          }
          if (bestIdx !== null) {
            switchFocus(bestIdx);
          }
        },
        { threshold: [0.25, 0.55, 0.85] }
      );

      cards.forEach((el) => observer.observe(el));
    },

    getPerQuestionTimeSec(seedMap = {}) {
      const now = nowFn();
      const extraMs = !isPaused && activeIdx !== null && activeSinceMs !== null ? Math.max(0, now - activeSinceMs) : 0;
      const out = {};
      entries.forEach((e, idx) => {
        const baseSec = Math.max(0, Number(seedMap?.[String(idx)]) || 0);
        const curMs = e.ms + (idx === activeIdx ? extraMs : 0);
        const totalSec = baseSec + Math.round(curMs / 1000);
        if (totalSec > 0) out[String(idx)] = totalSec;
      });
      return out;
    },

    finalize() {
      this.pause();
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      visibleScores.clear();
      return entries.map((e, index) => ({
        index,
        timeSec: Math.round(e.ms / 1000),
        visits: e.visits,
        answerChanges: e.answerChanges,
        firstAnswerSec: e.firstAnswerSec,
      }));
    },
  };
}

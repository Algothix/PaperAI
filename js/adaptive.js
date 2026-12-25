/**
 * Shared Adaptive Weak-Topic UI & Firestore preset loader for JEE, NEET, and MHT-CET generators.
 */
import { db, doc, getDoc } from "./firebase-init.js";
import { buildAdaptiveDistribution } from "./analytics.js";
import { escapeHtml } from "./ui.js";

const topicAnalyticsCache = new Map();

export async function fetchUserTopicAnalytics(uid) {
  if (!uid) return {};
  if (topicAnalyticsCache.has(uid)) {
    return topicAnalyticsCache.get(uid);
  }
  try {
    const snap = await getDoc(doc(db, "users", uid));
    const analytics = snap.exists() ? snap.data()?.topicAnalytics || {} : {};
    topicAnalyticsCache.set(uid, analytics);
    return analytics;
  } catch (err) {
    console.warn("Could not read topicAnalytics for adaptive mode:", err?.message || err);
    return {};
  }
}

export async function loadAdaptivePlan({
  uid,
  exam,
  syllabus,
  numQuestions,
  classKey = null,
  allowedSubjects = null,
  preferredTopic = null,
}) {
  const topicAnalytics = await fetchUserTopicAnalytics(uid);
  return buildAdaptiveDistribution({
    topicAnalytics,
    exam,
    syllabus,
    numQuestions,
    classKey,
    allowedSubjects,
    weakRatio: 0.7,
    preferredTopic,
  });
}

export function renderAdaptiveBanner(container, plan, { onClear } = {}) {
  if (!container) return;
  if (!plan) {
    container.innerHTML = "";
    container.classList.add("hidden");
    return;
  }

  const weakNames = (plan.weakTopicsPicked || [])
    .slice(0, 4)
    .map((w) => `${w.topic} (${w.accuracy}%)`);
  const summaryText = plan.hasHistory && weakNames.length > 0
    ? `${plan.weakSharePct}% focused on your weak topics (${weakNames.join(", ")}) + ${100 - plan.weakSharePct}% adjacent reinforcement.`
    : "No weak-topic history yet — foundational syllabus chapters have been pre-selected across subjects.";

  container.classList.remove("hidden");
  container.innerHTML = `
    <div class="border-2 border-examred bg-examred/5 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div class="space-y-1">
        <div class="flex items-center gap-2">
          <span class="px-2 py-0.5 bg-examred text-paper font-label text-[10px] uppercase font-bold">ADAPTIVE 70/30</span>
          <span class="font-display font-bold text-xs text-ink uppercase">Weak-Topic Mode Active</span>
        </div>
        <p class="font-mono text-[11px] text-graphite">${escapeHtml(summaryText)}</p>
      </div>
      <button type="button" id="clearAdaptiveBtn" class="font-label text-[11px] border border-ink bg-white text-ink px-3 py-1.5 uppercase hover:bg-ink hover:text-paper transition-colors shrink-0 cursor-pointer">
        Switch to Manual
      </button>
    </div>`;

  const clearBtn = container.querySelector("#clearAdaptiveBtn");
  if (clearBtn && typeof onClear === "function") {
    clearBtn.addEventListener("click", onClear);
  }
}

export function applyAdaptiveCheckboxes(topicsContainer, targets = []) {
  if (!topicsContainer) return 0;
  const targetKeys = new Set(
    targets.map((t) => `${String(t.subject)}::${String(t.topic)}`)
  );
  let selected = 0;

  topicsContainer.querySelectorAll(".topic-check").forEach((cb) => {
    const key = `${cb.dataset.subject}::${cb.dataset.topic}`;
    const shouldCheck = targetKeys.has(key);
    if (cb.checked !== shouldCheck) {
      cb.checked = shouldCheck;
      cb.dispatchEvent(new Event("change"));
    }
    if (shouldCheck) selected += 1;
  });

  return selected;
}

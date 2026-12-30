/**
 * Enhanced Chapter/Topic Selection UI for JEE, NEET, and MHT-CET generator pages.
 * Enhances the existing #topicsContainer DOM in place so every existing checkbox
 * listener, Select All button (including mode=full), class/group switch, and
 * Auto-Pick Weak Topics handler continues to work without modifying inline HTML scripts.
 *
 * CSP-safe: no inline event handlers, no inline <style> tags, no fake weights/badges.
 * Dark-mode aware via scoped .cp-* rules in css/paper.css.
 */
import { SYLLABUS, CHAPTER_WEIGHTAGE } from "./syllabus.js";
import { escapeHtml } from "./ui.js";
import { scoreWeakTopics } from "./analytics.js";

const EXAM_META = {
  jee: {
    label: "JEE",
    stepLabel: "STEP 03 · SYLLABUS",
    defaultGroupLabel: "PCM",
    subtitle: "Pick chapters across Physics, Chemistry and Mathematics.",
    classKeyMap: { "11": "11", "12": "12", both: "both" },
  },
  neet: {
    label: "NEET",
    stepLabel: "STEP 02 · SYLLABUS",
    defaultGroupLabel: "PCB",
    subtitle: "Pick chapters across Physics, Chemistry, Botany and Zoology.",
    classKeyMap: {
      "Class 11th": "Class 11th",
      "Class 12th": "Class 12th",
      "Both (11th & 12th)": "both",
    },
  },
  mhtcet: {
    label: "MHT-CET",
    stepLabel: "STEP 03 · SYLLABUS",
    defaultGroupLabel: "",
    subtitlePCM: "Pick chapters across Physics, Chemistry and Mathematics.",
    subtitlePCB: "Pick chapters across Physics, Chemistry and Biology.",
    subtitleDefault: "Choose your class and subject group above to load syllabus chapters.",
    classKeyMap: {
      "Class 11th": "Class 11th",
      "Class 12th": "Class 12th",
      "Both (11th & 12th)": "both",
    },
  },
};

const SUBJECT_DOT_CLASS = {
  Physics: "bg-jeeblue",
  Chemistry: "bg-emerald",
  Maths: "bg-amber",
  Botany: "bg-amber",
  Zoology: "bg-examred",
  Biology: "bg-examred",
};

const SUBJECT_DISPLAY = {
  Maths: "Mathematics",
};

const SEARCH_ICON_SVG =
  '<svg class="cp-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square" aria-hidden="true">' +
  '<circle cx="11" cy="11" r="7"></circle><line x1="16.5" y1="16.5" x2="21" y2="21"></line></svg>';

const CLEAR_ICON_SVG =
  '<svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square" aria-hidden="true">' +
  '<line x1="6" y1="6" x2="18" y2="18"></line><line x1="18" y1="6" x2="6" y2="18"></line></svg>';

function normalizeExamKey(examKey) {
  const k = String(examKey || "").toLowerCase().replace(/[^a-z]/g, "");
  if (k === "mhtcet") return "mhtcet";
  if (k === "neet") return "neet";
  return "jee";
}

function formatClassBadge(rawKey) {
  const s = String(rawKey || "").toLowerCase();
  if (s.includes("11")) return "CLASS 11";
  if (s.includes("12")) return "CLASS 12";
  return "";
}

function getExplicitWeightageTier(examKey, subject, topic) {
  return CHAPTER_WEIGHTAGE?.[examKey]?.[subject]?.[topic] || null;
}

/**
 * Resolve ordered class labels for each occurrence of a chapter in the selected class scope.
 */
function buildChapterClassOccurrences(examKey, subject, activeClassVal) {
  const tree = SYLLABUS?.[examKey];
  if (!tree) return [];
  const meta = EXAM_META[examKey];
  const mappedClass = meta?.classKeyMap?.[activeClassVal] || "both";
  const keys =
    mappedClass === "both"
      ? Object.keys(tree)
      : tree[mappedClass]
      ? [mappedClass]
      : Object.keys(tree);

  const labels = [];
  for (const k of keys) {
    const list = tree[k]?.[subject] || [];
    const badge = formatClassBadge(k);
    for (let i = 0; i < list.length; i += 1) {
      labels.push(badge);
    }
  }
  return labels;
}

function getActiveClassValue() {
  const btn = document.querySelector("#classButtons .class-btn.bg-ink");
  return btn?.dataset?.value || "";
}

function getActiveGroupValue(examKey) {
  if (examKey !== "mhtcet") return EXAM_META[examKey]?.defaultGroupLabel || "";
  const btn = document.querySelector("#groupButtons .group-btn.bg-ink");
  return btn?.dataset?.value || "";
}

function makeWeakKey(subject, topic) {
  return `${String(subject || "").trim().toLowerCase()}::${String(topic || "").trim().toLowerCase()}`;
}

/**
 * Compute real weak-topic keys (`subject::topic`) from the student's Firestore topicAnalytics.
 * Returns an empty Set when signed out or when the student has no history.
 */
export function buildWeakTopicKeySet(topicAnalytics, examKey) {
  const set = new Set();
  if (!topicAnalytics || typeof topicAnalytics !== "object") return set;
  const ranked = scoreWeakTopics(topicAnalytics, {
    exam: examKey,
    syllabus: SYLLABUS?.[examKey] || null,
    minAttempted: 1,
    maxAccuracy: 64,
  });
  for (const item of ranked) {
    if (!item.needsWork) continue;
    if (item.syllabusTopic) set.add(makeWeakKey(item.subject, item.syllabusTopic));
    if (item.topic) set.add(makeWeakKey(item.subject, item.topic));
  }
  return set;
}

export function initChapterPicker({ examKey = "jee" } = {}) {
  if (typeof document === "undefined") return null;

  const normalizedExam = normalizeExamKey(examKey);
  const meta = EXAM_META[normalizedExam];
  const topicsContainer = document.getElementById("topicsContainer");
  if (!topicsContainer) return null;
  if (topicsContainer.dataset.cpInitialized === "1") return null;
  topicsContainer.dataset.cpInitialized = "1";

  const stepCard = topicsContainer.closest(".step-card");
  if (!stepCard) return null;

  const adaptiveModeBtn = document.getElementById("adaptiveModeBtn");
  const topicCountEl = document.getElementById("topicCount");
  const adaptiveBannerBox = document.getElementById("adaptiveBannerBox");
  const generateBtnText = document.getElementById("generateBtnText");

  const baseGenerateLabel = (generateBtnText?.textContent || "GENERATE PAPER").trim();
  let activeSubjectTab = "all";
  let searchQuery = "";
  let weakTopicKeys = new Set();
  let isEnhancing = false;
  let isSyncingDuplicates = false;

  // Locate original header row so we replace only the tiny header inside the syllabus step card
  const origHeaderRow = stepCard.firstElementChild;
  if (origHeaderRow && origHeaderRow !== topicsContainer && origHeaderRow !== adaptiveBannerBox) {
    origHeaderRow.classList.add("hidden");
  }

  // Build enhanced header + toolbar DOM (CSP-safe)
  const shell = document.createElement("div");
  shell.className = "cp-shell";
  shell.innerHTML = `
    <div class="cp-header">
      <div class="space-y-xs min-w-0">
        <p id="cpKicker" class="cp-kicker font-label text-label-md uppercase tracking-widest">${escapeHtml(meta.stepLabel)}</p>
        <h2 class="font-display text-2xl sm:text-3xl font-bold text-ink">Select chapters</h2>
        <p id="cpSubtitle" class="font-body text-body-md text-graphite"></p>
      </div>
      <div class="cp-header-actions">
        <div id="cpTotalBadge" class="cp-total-badge font-label text-label-md uppercase tabular-nums" aria-live="polite">
          <span id="cpTotalBadgeNum">0</span> CHAPTERS SELECTED
        </div>
        <div class="cp-action-buttons" id="cpActionButtonsHost">
          <button type="button" id="cpSelectAllVisibleBtn" class="cp-util-btn font-label text-[11px] uppercase">Select All</button>
          <button type="button" id="cpClearVisibleBtn" class="cp-util-btn font-label text-[11px] uppercase">Clear</button>
        </div>
      </div>
    </div>
    <div id="cpControls" class="cp-controls hidden">
      <div class="cp-search-wrap">
        ${SEARCH_ICON_SVG}
        <input
          id="cpSearchInput"
          type="search"
          class="cp-search font-body text-body-md"
          placeholder="Search ${escapeHtml(meta.label)} chapters..."
          aria-label="Search ${escapeHtml(meta.label)} chapters"
          autocomplete="off"
        />
        <button type="button" id="cpSearchClearBtn" class="cp-search-clear hidden" aria-label="Clear search">
          ${CLEAR_ICON_SVG}
        </button>
      </div>
      <div id="cpSubjectTabs" class="flex flex-wrap gap-xs" role="tablist" aria-label="Filter chapters by subject"></div>
    </div>
  `;

  // Move original #adaptiveModeBtn so its existing click listener remains attached
  const actionHost = shell.querySelector("#cpActionButtonsHost");
  if (adaptiveModeBtn && actionHost) {
    adaptiveModeBtn.className = "cp-adaptive-btn font-label text-[11px] uppercase";
    actionHost.prepend(adaptiveModeBtn);
  }

  // Insert shell before adaptiveBannerBox (or topicsContainer)
  const insertAnchor = adaptiveBannerBox || topicsContainer;
  stepCard.insertBefore(shell, insertAnchor);

  const kickerEl = shell.querySelector("#cpKicker");
  const subtitleEl = shell.querySelector("#cpSubtitle");
  const totalBadgeEl = shell.querySelector("#cpTotalBadge");
  const controlsEl = shell.querySelector("#cpControls");
  const searchInput = shell.querySelector("#cpSearchInput");
  const searchClearBtn = shell.querySelector("#cpSearchClearBtn");
  const tabsEl = shell.querySelector("#cpSubjectTabs");
  const selectAllVisibleBtn = shell.querySelector("#cpSelectAllVisibleBtn");
  const clearVisibleBtn = shell.querySelector("#cpClearVisibleBtn");

  // Keep empty search state outside subject cards
  const emptySearchEl = document.createElement("div");
  emptySearchEl.id = "cpEmptySearch";
  emptySearchEl.className = "cp-empty-search hidden";
  emptySearchEl.setAttribute("role", "status");
  emptySearchEl.setAttribute("aria-live", "polite");
  emptySearchEl.innerHTML = `
    <p id="cpEmptySearchText" class="font-body text-sm text-graphite"></p>
    <button type="button" id="cpEmptyClearBtn" class="cp-util-btn font-label text-[11px] uppercase">Clear search</button>
  `;
  topicsContainer.insertAdjacentElement("afterend", emptySearchEl);

  const emptySearchText = emptySearchEl.querySelector("#cpEmptySearchText");
  const emptyClearBtn = emptySearchEl.querySelector("#cpEmptyClearBtn");

  function updateHeaderCopy() {
    const grp = getActiveGroupValue(normalizedExam);
    if (kickerEl) {
      kickerEl.textContent = grp ? `${meta.stepLabel} · ${grp}` : meta.stepLabel;
    }
    if (subtitleEl) {
      if (normalizedExam === "mhtcet") {
        subtitleEl.textContent =
          grp === "PCM"
            ? meta.subtitlePCM
            : grp === "PCB"
            ? meta.subtitlePCB
            : meta.subtitleDefault;
      } else {
        subtitleEl.textContent = meta.subtitle;
      }
    }
  }

  function getCardGroups() {
    return [...topicsContainer.querySelectorAll(".cp-subject-card")];
  }

  function getUniqueSelectedCountForBoxes(boxes) {
    const seen = new Set();
    for (const cb of boxes) {
      if (cb.checked) seen.add(`${cb.dataset.subject}::${cb.dataset.topic}`);
    }
    return seen.size;
  }

  function updateCountsAndCta() {
    const cards = getCardGroups();
    const allBoxes = [...topicsContainer.querySelectorAll(".topic-check")];
    const totalUnique = getUniqueSelectedCountForBoxes(allBoxes);

    if (totalBadgeEl) {
      totalBadgeEl.textContent = `${totalUnique} ${totalUnique === 1 ? "CHAPTER" : "CHAPTERS"} SELECTED`;
    }
    if (topicCountEl && topicCountEl.textContent !== String(totalUnique)) {
      topicCountEl.textContent = String(totalUnique);
    }

    cards.forEach((card) => {
      const subj = card.dataset.subjectGroup || "";
      const boxes = [...card.querySelectorAll(".topic-check")];
      const count = getUniqueSelectedCountForBoxes(boxes);
      const countEl = card.querySelector(".cp-subject-count");
      if (countEl) countEl.textContent = `${count} SELECTED`;
      const btn = card.querySelector(".select-all-btn");
      if (btn) {
        const allChecked = boxes.length > 0 && boxes.every((b) => b.checked);
        btn.textContent = allChecked ? "clear" : "select all";
      }
    });

    // Reflect live chapter count on the existing Generate Paper button (no overlapping fixed CTA bar)
    if (generateBtnText) {
      const rawCurrent = generateBtnText.textContent || "";
      const currentClean = rawCurrent.replace(/\s*·\s*\d+\s+CHAPTERS?$/i, "").trim();
      const stem = currentClean || baseGenerateLabel;
      const isIdleLabel = !/generating|loading|preparing|verifying/i.test(stem);
      if (isIdleLabel) {
        generateBtnText.textContent =
          totalUnique > 0
            ? `${stem} · ${totalUnique} ${totalUnique === 1 ? "CHAPTER" : "CHAPTERS"}`
            : stem;
      }
    }
  }

  function applyRowVisual(cb) {
    const row = cb.closest(".cp-row");
    if (!row) return;
    row.classList.toggle("cp-row-checked", cb.checked);
    row.classList.toggle("cp-row-unchecked", !cb.checked);
  }

  function applyFilters() {
    const q = searchQuery.trim().toLowerCase();
    const cards = getCardGroups();
    if (cards.length === 0) {
      emptySearchEl.classList.add("hidden");
      return;
    }

    let visibleRowCount = 0;

    cards.forEach((card) => {
      const subj = card.dataset.subjectGroup || "";
      const tabMatches = activeSubjectTab === "all" || activeSubjectTab === subj;
      if (!tabMatches) {
        card.classList.add("hidden");
        return;
      }

      const rows = [...card.querySelectorAll(".cp-row")];
      let cardVisibleRows = 0;
      rows.forEach((row) => {
        const text = (row.dataset.searchText || row.textContent || "").toLowerCase();
        const matches = !q || text.includes(q);
        row.classList.toggle("hidden", !matches);
        if (matches) cardVisibleRows += 1;
      });

      card.classList.toggle("hidden", q.length > 0 && cardVisibleRows === 0);
      visibleRowCount += cardVisibleRows;
    });

    if (q.length > 0 && visibleRowCount === 0) {
      emptySearchText.textContent = `No chapters match "${searchQuery.trim()}"`;
      emptySearchEl.classList.remove("hidden");
    } else {
      emptySearchEl.classList.add("hidden");
    }

    if (searchClearBtn) {
      searchClearBtn.classList.toggle("hidden", searchQuery.length === 0);
    }
  }

  function renderTabs(subjects) {
    if (!tabsEl) return;
    if (!subjects.length) {
      tabsEl.innerHTML = "";
      controlsEl.classList.add("hidden");
      return;
    }
    controlsEl.classList.remove("hidden");

    if (activeSubjectTab !== "all" && !subjects.includes(activeSubjectTab)) {
      activeSubjectTab = "all";
    }

    const items = [
      { key: "all", label: `All (${subjects.length})` },
      ...subjects.map((s) => ({ key: s, label: s })),
    ];

    tabsEl.innerHTML = items
      .map((it) => {
        const isActive = activeSubjectTab === it.key;
        return `<button type="button" role="tab" aria-selected="${isActive ? "true" : "false"}" data-subject-tab="${escapeHtml(it.key)}" class="cp-tab font-label text-label-md uppercase ${isActive ? "cp-tab-active" : "cp-tab-inactive"}">${escapeHtml(it.label)}</button>`;
      })
      .join("");

    tabsEl.querySelectorAll(".cp-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeSubjectTab = btn.dataset.subjectTab || "all";
        tabsEl.querySelectorAll(".cp-tab").forEach((t) => {
          const active = t === btn;
          t.setAttribute("aria-selected", active ? "true" : "false");
          t.classList.toggle("cp-tab-active", active);
          t.classList.toggle("cp-tab-inactive", !active);
        });
        applyFilters();
      });
    });
  }

  function buildMetaBadgesHtml(subject, topic, classBadge) {
    const parts = [];
    if (classBadge) {
      parts.push(`<span class="font-label text-label-sm uppercase cp-meta-class">${escapeHtml(classBadge)}</span>`);
    }
    if (weakTopicKeys.has(makeWeakKey(subject, topic))) {
      parts.push(`<span class="cp-badge cp-badge-weak font-label text-label-sm uppercase">Needs work</span>`);
    }
    const weight = getExplicitWeightageTier(normalizedExam, subject, topic);
    if (weight === "High") {
      parts.push(`<span class="cp-badge cp-badge-yield font-label text-label-sm uppercase">High yield</span>`);
    }
    return parts.join("");
  }

  function refreshBadges() {
    topicsContainer.querySelectorAll(".cp-row").forEach((row) => {
      const cb = row.querySelector(".topic-check");
      const metaHost = row.querySelector(".cp-row-meta");
      if (!cb || !metaHost) return;
      metaHost.innerHTML = buildMetaBadgesHtml(
        cb.dataset.subject || "",
        cb.dataset.topic || "",
        row.dataset.classBadge || ""
      );
      metaHost.classList.toggle("hidden", metaHost.childNodes.length === 0);
      row.dataset.searchText = [
        cb.dataset.topic || "",
        cb.dataset.subject || "",
        row.dataset.classBadge || "",
        weakTopicKeys.has(makeWeakKey(cb.dataset.subject, cb.dataset.topic)) ? "needs work" : "",
        getExplicitWeightageTier(normalizedExam, cb.dataset.subject, cb.dataset.topic) === "High"
          ? "high yield"
          : "",
      ]
        .join(" ")
        .toLowerCase();
    });
    applyFilters();
  }

  function enhanceRenderedTopics() {
    if (isEnhancing) return;
    const rawCheckboxes = topicsContainer.querySelectorAll(".topic-check");
    updateHeaderCopy();

    if (rawCheckboxes.length === 0) {
      topicsContainer.classList.remove("cp-enhanced");
      controlsEl.classList.add("hidden");
      emptySearchEl.classList.add("hidden");
      // Make placeholder message full-width and crisp
      const placeholder = topicsContainer.querySelector("p");
      if (placeholder) {
        placeholder.className = "cp-placeholder font-body text-sm text-graphite";
      }
      selectAllVisibleBtn?.setAttribute("disabled", "true");
      clearVisibleBtn?.setAttribute("disabled", "true");
      updateCountsAndCta();
      return;
    }

    selectAllVisibleBtn?.removeAttribute("disabled");
    clearVisibleBtn?.removeAttribute("disabled");

    isEnhancing = true;
    try {
      topicsContainer.classList.add("cp-enhanced");
      const activeClassVal = getActiveClassValue();
      const subjectCards = [...topicsContainer.children].filter(
        (el) => el.nodeType === 1 && el.querySelector(".topic-check")
      );
      const subjects = [];

      subjectCards.forEach((col) => {
        const selectAllBtn = col.querySelector(".select-all-btn");
        const firstCheck = col.querySelector(".topic-check");
        const subject = selectAllBtn?.dataset?.subject || firstCheck?.dataset?.subject || "";
        if (!subject) return;
        subjects.push(subject);

        col.className = "cp-subject-card";
        col.dataset.subjectGroup = subject;

        const origHeader = col.firstElementChild;
        const scrollWrap = col.querySelector(".topic-scroll");
        if (!scrollWrap) return;

        // Upgrade card header in place, preserving original .select-all-btn and its listener
        const dotCls = SUBJECT_DOT_CLASS[subject] || "bg-ink";
        const displayName = SUBJECT_DISPLAY[subject] || subject;
        const newHeader = document.createElement("header");
        newHeader.className = "cp-subject-header";

        const left = document.createElement("div");
        left.className = "flex items-center gap-sm min-w-0";
        left.innerHTML = `<span class="w-2.5 h-2.5 ${dotCls} inline-block shrink-0" aria-hidden="true"></span><h3 class="font-headline text-headline-md text-ink truncate">${escapeHtml(displayName)}</h3>`;

        const right = document.createElement("div");
        right.className = "flex items-center gap-sm shrink-0";
        const countSpan = document.createElement("span");
        countSpan.className = "cp-subject-count font-label text-label-md text-pencil uppercase tabular-nums";
        countSpan.textContent = "0 SELECTED";
        right.appendChild(countSpan);

        if (selectAllBtn) {
          selectAllBtn.className = "select-all-btn cp-card-select-btn font-label text-[11px] uppercase";
          right.appendChild(selectAllBtn);
        }

        newHeader.appendChild(left);
        newHeader.appendChild(right);

        if (origHeader && origHeader !== scrollWrap) {
          origHeader.replaceWith(newHeader);
        } else {
          col.prepend(newHeader);
        }

        // Upgrade chapter list container into spacious 1-col mobile / 2-col desktop grid
        scrollWrap.className = "cp-chapter-grid";

        const classLabels = buildChapterClassOccurrences(normalizedExam, subject, activeClassVal);
        const labels = [...scrollWrap.querySelectorAll("label")];

        labels.forEach((lbl, idx) => {
          const cb = lbl.querySelector(".topic-check");
          if (!cb) return;
          const topic = cb.dataset.topic || lbl.textContent.trim();
          const classBadge = classLabels[idx] || "";

          lbl.className = `cp-row ${cb.checked ? "cp-row-checked" : "cp-row-unchecked"}`;
          lbl.dataset.classBadge = classBadge;

          cb.className = "topic-check cp-checkbox shrink-0";

          // Build clean left cluster while moving the exact existing <input> (preserves listener!)
          const leftCluster = document.createElement("div");
          leftCluster.className = "flex items-start sm:items-center gap-md min-w-0 flex-1";
          leftCluster.appendChild(cb);

          const textWrap = document.createElement("div");
          textWrap.className = "flex flex-col gap-xs min-w-0 flex-1";

          const titleSpan = document.createElement("span");
          titleSpan.className = "cp-row-title font-title text-title-md text-ink";
          titleSpan.textContent = topic;

          const metaRow = document.createElement("div");
          metaRow.className = "cp-row-meta flex items-center gap-xs flex-wrap";
          metaRow.innerHTML = buildMetaBadgesHtml(subject, topic, classBadge);
          if (metaRow.childNodes.length === 0) metaRow.classList.add("hidden");

          textWrap.appendChild(titleSpan);
          textWrap.appendChild(metaRow);

          leftCluster.appendChild(textWrap);
          lbl.replaceChildren(leftCluster);

          lbl.dataset.searchText = [
            topic,
            subject,
            classBadge,
            weakTopicKeys.has(makeWeakKey(subject, topic)) ? "needs work" : "",
            getExplicitWeightageTier(normalizedExam, subject, topic) === "High" ? "high yield" : "",
          ]
            .join(" ")
            .toLowerCase();

          if (!cb.dataset.cpBound) {
            cb.dataset.cpBound = "1";
            cb.addEventListener("change", () => {
              applyRowVisual(cb);
              if (!isSyncingDuplicates) {
                isSyncingDuplicates = true;
                try {
                  topicsContainer
                    .querySelectorAll(".topic-check")
                    .forEach((other) => {
                      if (
                        other !== cb &&
                        other.dataset.subject === cb.dataset.subject &&
                        other.dataset.topic === cb.dataset.topic &&
                        other.checked !== cb.checked
                      ) {
                        other.checked = cb.checked;
                        applyRowVisual(other);
                        other.dispatchEvent(new Event("change"));
                      }
                    });
                } finally {
                  isSyncingDuplicates = false;
                }
              }
              updateCountsAndCta();
            });
          }
        });
      });

      renderTabs(subjects);
      applyFilters();
      updateCountsAndCta();
    } finally {
      isEnhancing = false;
    }
  }

  function getVisibleCheckboxes() {
    const out = [];
    getCardGroups().forEach((card) => {
      if (card.classList.contains("hidden")) return;
      card.querySelectorAll(".cp-row").forEach((row) => {
        if (row.classList.contains("hidden")) return;
        const cb = row.querySelector(".topic-check");
        if (cb) out.push(cb);
      });
    });
    return out;
  }

  if (searchInput) {
    searchInput.addEventListener("input", () => {
      searchQuery = searchInput.value || "";
      applyFilters();
    });
  }

  const clearSearch = () => {
    searchQuery = "";
    if (searchInput) {
      searchInput.value = "";
      searchInput.focus({ preventScroll: true });
    }
    applyFilters();
  };

  searchClearBtn?.addEventListener("click", clearSearch);
  emptyClearBtn?.addEventListener("click", clearSearch);

  selectAllVisibleBtn?.addEventListener("click", () => {
    const boxes = getVisibleCheckboxes();
    isSyncingDuplicates = true;
    try {
      boxes.forEach((cb) => {
        if (!cb.checked) {
          cb.checked = true;
          cb.dispatchEvent(new Event("change"));
        }
      });
    } finally {
      isSyncingDuplicates = false;
    }
    updateCountsAndCta();
  });

  clearVisibleBtn?.addEventListener("click", () => {
    const boxes = getVisibleCheckboxes();
    isSyncingDuplicates = true;
    try {
      boxes.forEach((cb) => {
        if (cb.checked) {
          cb.checked = false;
          cb.dispatchEvent(new Event("change"));
        }
      });
    } finally {
      isSyncingDuplicates = false;
    }
    updateCountsAndCta();
  });

  // Watch #topicsContainer for generator renderTopics() rebuilds (class/group switches)
  const observer = new MutationObserver(() => {
    if (isEnhancing) return;
    if (!topicsContainer.classList.contains("cp-enhanced") || topicsContainer.querySelector("label:not(.cp-row)")) {
      enhanceRenderedTopics();
    } else if (topicsContainer.querySelectorAll(".topic-check").length === 0) {
      enhanceRenderedTopics();
    }
  });
  observer.observe(topicsContainer, { childList: true });

  // Also keep header subtitle/kicker synced when class/group buttons change
  document.getElementById("classButtons")?.addEventListener("click", () => {
    requestAnimationFrame(() => updateHeaderCopy());
  });
  document.getElementById("groupButtons")?.addEventListener("click", () => {
    requestAnimationFrame(() => updateHeaderCopy());
  });

  // Initial pass in case renderTopics() already ran before bridge initialization
  enhanceRenderedTopics();

  // Hydrate real NEEDS WORK badges asynchronously once Firebase auth state is known
  (async () => {
    try {
      const [{ auth, onAuthStateChanged }, { fetchUserTopicAnalytics }] = await Promise.all([
        import("./firebase-init.js"),
        import("./adaptive.js"),
      ]);
      onAuthStateChanged(auth, async (user) => {
        if (!user?.uid) {
          if (weakTopicKeys.size > 0) {
            weakTopicKeys = new Set();
            refreshBadges();
          }
          return;
        }
        const topicAnalytics = await fetchUserTopicAnalytics(user.uid);
        weakTopicKeys = buildWeakTopicKeySet(topicAnalytics, normalizedExam);
        refreshBadges();
      });
    } catch {
      // Guest / offline / non-browser — simply omit NEEDS WORK badges
    }
  })();

  return {
    destroy: () => observer.disconnect(),
    refresh: () => enhanceRenderedTopics(),
  };
}

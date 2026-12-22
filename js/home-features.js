/**
 * Interactive Features Explorer & Pi Intelligence Spotlight for index.html.
 * Pure client-side module (no inline scripts, CSP-safe, zero network calls).
 */

const FEATURES = [
  {
    id: "pi-engine",
    label: "Pi Hybrid Engine",
    icon: "auto_awesome",
    accent: "jeeblue",
    eyebrow: "MULTI-MODEL HYBRID GENERATION",
    title: "70% Verified Bank + 30% Fresh AI — Verified Twice",
    description:
      "Instead of trusting a single raw LLM output, Pi pulls approved questions from the verified bank first and fills only the gap with Groq-hosted openai/gpt-oss-120b (with openai/gpt-oss-20b fast failover), then blind-verifies every fresh item with qwen/qwen3.8-27b.",
    bullets: [
      "Deterministic Stage 1: balanced LaTeX ($...$), 4 distinct MCQ options, safe mathjs numeric check, and fuzzball duplicate guard.",
      "Blind Stage 2: qwen/qwen3.8-27b receives only questionType, stem, and options — never the proposed answer or solution.",
      "Graceful bank_only fallback if the AI provider is temporarily rate-limited so your test still starts.",
    ],
    previewLabel: "LIVE COMPOSITION PREVIEW",
    previewCode: [
      { k: "Bank Target", v: "70% verified bank", cls: "text-emerald" },
      { k: "AI Deficit", v: "30% gpt-oss-120b", cls: "text-jeeblue" },
      { k: "Blind Check", v: "qwen3.8-27b (no key)", cls: "text-examred" },
      { k: "Privacy", v: "0 PII sent to LLM", cls: "text-ink" },
    ],
    ctaHref: "pi.html",
    ctaLabel: "Explore How Pi Works →",
  },
  {
    id: "strict-sim",
    label: "Strict & Simulator",
    icon: "timer",
    accent: "examred",
    eyebrow: "SERVER-CONTROLLED EXAM INTEGRITY",
    title: "Real JEE, NEET & MHT-CET Timing Without Answer Leaks",
    description:
      "Every Strict and Simulator session keeps its answerKeyMap, solutions, and expiresAt clock strictly server-side in Firestore. Answers are never sent to the browser before submission.",
    bullets: [
      "Official marking schemes: MCQ_SINGLE (+4/-1, MHT-CET Maths +2/0), JEE Advanced MCQ_MULTIPLE partial/negative, and NUMERICAL tolerance.",
      "Server-enforced single submission, violation tracking, and shuffled question order.",
      "Post-submission Report Question button routes flagged items straight into the Admin Review Queue.",
    ],
    previewLabel: "EXAM INTEGRITY SNAPSHOT",
    previewCode: [
      { k: "Answer Key", v: "Server-side only", cls: "text-emerald" },
      { k: "Submit Lock", v: "Transactional (1×)", cls: "text-jeeblue" },
      { k: "Clock", v: "Server expiresAt", cls: "text-examred" },
      { k: "Grading", v: "mathjs + marking.js", cls: "text-ink" },
    ],
    ctaHref: "practice.html",
    ctaLabel: "Open Practice & Exams →",
  },
  {
    id: "bkt-nbq",
    label: "BKT & 6 Modes",
    icon: "monitoring",
    accent: "emerald",
    eyebrow: "ADAPTIVE MASTERY ENGINE",
    title: "Bayesian Knowledge Tracing & Next Best Question Ranking",
    description:
      "Every submitted attempt updates per-concept mastery probabilities P(L) across 5 heat-map states (untouched, weak, improving, strong, mastered) and ranks candidate questions across 6 learning modes.",
    bullets: [
      "Modes: user_directed, adaptive, hybrid, revision, mistake_focused, and exam_simulation.",
      "Honors your explicit controls — if you request hard questions despite lower mastery, Pi keeps hard and offers a gentle recommendation.",
      "Natural-language prompt bar on Practice pre-fills filters via openai/gpt-oss-20b without locking your choices.",
    ],
    previewLabel: "6 LEARNING MODES",
    previewCode: [
      { k: "Adaptive", v: "Prioritises weak P(L)", cls: "text-examred" },
      { k: "Revision", v: "Due & fading concepts", cls: "text-jeeblue" },
      { k: "Mistake Focus", v: "Re-drills past misses", cls: "text-ink" },
      { k: "Exam Sim", v: "Full syllabus weight", cls: "text-emerald" },
    ],
    ctaHref: "pi.html#intelligence",
    ctaLabel: "Try the BKT Simulator →",
  },
  {
    id: "notebook",
    label: "Mistake Notebook",
    icon: "menu_book",
    accent: "jeeblue",
    eyebrow: "SPACED REPETITION & VAULT",
    title: "Turn Wrong Answers Into Long-Term Retention",
    description:
      "Incorrect attempts, saved Vault questions, and chapter summary sheets sit in one organized notebook with spaced repetition and clean LaTeX/SMILES rendering.",
    bullets: [
      "Automatic logging of missed questions with Leitner-style scheduled review intervals.",
      "Save up to 300 tricky questions into your personal Vault with notes.",
      "MathJax 3 (AMS + mhchem) equations and SmilesDrawer organic structures render crisply in light or dark mode.",
    ],
    previewLabel: "NOTEBOOK WORKFLOW",
    previewCode: [
      { k: "Auto-Log", v: "Wrong & skipped Qs", cls: "text-examred" },
      { k: "Vault Cap", v: "300 saved items", cls: "text-jeeblue" },
      { k: "Rendering", v: "LaTeX + SMILES + SVG", cls: "text-ink" },
      { k: "Print/Export", v: "Clean study sheets", cls: "text-emerald" },
    ],
    ctaHref: "notebook.html",
    ctaLabel: "Open Mistake Notebook →",
  },
  {
    id: "teacher",
    label: "Teacher Platform",
    icon: "school",
    accent: "ink",
    eyebrow: "CLASSROOM MOCK TESTS",
    title: "Create, Schedule & Share Timed Tests With One QR Code",
    description:
      "Signed-in teachers can build AI-assisted or manual papers, schedule windows, and share a link or QR code — students join with zero account creation required.",
    bullets: [
      "Server-graded guest exam runner with anti-tamper cookies and attempt recovery.",
      "Instant result cards, analytics export (formula-safe CSV), and invite management.",
      "Verified teacher bank submissions keep shared tests cleanly isolated from student data.",
    ],
    previewLabel: "CLASSROOM FLOW",
    previewCode: [
      { k: "Student Login", v: "None required", cls: "text-emerald" },
      { k: "Sharing", v: "Short link + QR code", cls: "text-jeeblue" },
      { k: "Authoring", v: "AI draft or manual", cls: "text-ink" },
      { k: "Exports", v: "CSV + printable view", cls: "text-examred" },
    ],
    ctaHref: "/teacher/",
    ctaLabel: "Open Teacher Dashboard →",
  },
  {
    id: "privacy-byok",
    label: "BYOK & Privacy",
    icon: "lock",
    accent: "emerald",
    eyebrow: "STUDENT CONTROL & SECURITY",
    title: "Zero PII to AI Providers + Bring Your Own Gemini Key",
    description:
      "Paper AI scrubs emails, UIDs, names, tokens, and account metadata before every outbound LLM request. Prefer unlimited generation on your own quota? Plug in your own Gemini API key anytime.",
    bullets: [
      "BYOK keys stay in browser storage (sessionStorage by default, localStorage opt-in) and bypass shared AI quotas.",
      "Shared Pi quota allows 5 AI-assisted tests per 6 hours; bank-only papers and BYOK never consume it.",
      "Strict CSP, verified Firebase ID tokens, and one-click full account deletion in Profile.",
    ],
    previewLabel: "TRUST CHECKLIST",
    previewCode: [
      { k: "LLM Payload", v: "Sanitised (0 PII)", cls: "text-emerald" },
      { k: "Shared Quota", v: "5 AI tests / 6 hrs", cls: "text-jeeblue" },
      { k: "BYOK Gemini", v: "100% preserved", cls: "text-ink" },
      { k: "Data Rights", v: "Self-serve deletion", cls: "text-examred" },
    ],
    ctaHref: "profile.html",
    ctaLabel: "Manage Key & Privacy →",
  },
];

const PIPELINE_STEPS = [
  {
    id: "selecting",
    label: "1. Selecting",
    title: "Bank-First Retrieval & NBQ Ranking",
    summary:
      "Queries approved, redistributable questions matching your exam, subject, chapter, and difficulty, skips recently seen IDs, and ranks candidates using your BKT mastery map.",
    badge: "0 LLM tokens",
    detail: "Example (20 Q paper): 14 retrieved from verified bank; if bank has only 10, shortfallShifted = 4 moves to AI.",
  },
  {
    id: "generating",
    label: "2. Generating",
    title: "Chunked Strict-Schema Groq Generation",
    summary:
      "Generates only the missing questions in small chunks (max 5–6 per call) using openai/gpt-oss-120b with strict JSON schema, constant cached prompt prefix, and automatic 429 failover to openai/gpt-oss-20b.",
    badge: "reasoning: low / medium",
    detail: "NUMERICAL items enforce options: []. All outbound payloads pass sanitizeForLlm() + assertNoPii().",
  },
  {
    id: "verifying",
    label: "3. Verifying",
    title: "3-Stage Funnel: Deterministic + Blind Qwen",
    summary:
      "Stage 1 checks balanced LaTeX, options, mathjs numeric eval, and fuzzball duplicates (threshold 87). Stage 2 sends stem + options only to qwen/qwen3.8-27b with zero answer/solution leak.",
    badge: "blind solver",
    detail: "PASSED → approved in question_variants · UNCERTAIN → pending_review + admin review_task · FAILED → rejected.",
  },
  {
    id: "ready",
    label: "4. Ready",
    title: "Shuffled Session & Server-Side Answer Key",
    summary:
      "Assembles the hybrid paper with a transparent composition badge (e.g. 14 Verified Bank · 6 Verified AI). Strict/Simulator modes strip answer & solution into exam_sessions_private.",
    badge: "SSE live stream",
    detail: "On submit, server grades atomically, updates BKT mastery, and syncs stats + test history.",
  },
];

function accentBorderClass(accent) {
  if (accent === "jeeblue") return "border-jeeblue text-jeeblue";
  if (accent === "examred") return "border-examred text-examred";
  if (accent === "emerald") return "border-emerald text-emerald";
  return "border-ink text-ink";
}

function initFeaturesExplorer() {
  const tabsHost = document.getElementById("homeFeatureTabs");
  const panelHost = document.getElementById("homeFeaturePanel");
  if (!tabsHost || !panelHost) return;

  let activeId = FEATURES[0].id;

  const render = () => {
    tabsHost.innerHTML = FEATURES.map((f) => {
      const isActive = f.id === activeId;
      return `
        <button
          type="button"
          role="tab"
          aria-selected="${isActive ? "true" : "false"}"
          data-feature-tab="${f.id}"
          class="px-md py-sm border-2 font-label text-[11px] uppercase tracking-wider transition-all cursor-pointer inline-flex items-center gap-xs ${
            isActive
              ? "border-ink bg-ink text-paper paper-stamp-shadow"
              : "border-gridline bg-white text-graphite hover:border-ink hover:text-ink"
          }"
        >
          <span class="material-symbols-outlined text-[16px]" aria-hidden="true">${f.icon}</span>
          <span>${f.label}</span>
        </button>
      `;
    }).join("");

    const active = FEATURES.find((f) => f.id === activeId) || FEATURES[0];
    const badgeCls = accentBorderClass(active.accent);

    panelHost.innerHTML = `
      <div class="grid lg:grid-cols-[1.25fr_.75fr] gap-xl items-start">
        <div class="space-y-md">
          <div class="flex flex-wrap items-center gap-sm">
            <span class="px-sm py-xs border ${badgeCls} bg-paper font-label text-[10px] uppercase tracking-widest inline-flex items-center gap-xs">
              <span class="material-symbols-outlined text-[14px]" aria-hidden="true">${active.icon}</span>
              <span>${active.eyebrow}</span>
            </span>
          </div>
          <h3 class="font-display font-bold text-headline-md sm:text-2xl text-ink leading-tight">${active.title}</h3>
          <p class="font-body text-body-md text-graphite leading-relaxed">${active.description}</p>
          <ul class="space-y-sm pt-xs">
            ${active.bullets
              .map(
                (b) => `
              <li class="flex items-start gap-sm text-sm font-body text-graphite">
                <span class="material-symbols-outlined text-emerald text-[18px] shrink-0 mt-0.5" aria-hidden="true">check_circle</span>
                <span>${b}</span>
              </li>`
              )
              .join("")}
          </ul>
          <div class="pt-sm">
            <a href="${active.ctaHref}" class="paper-btn-primary text-xs px-lg py-sm inline-flex items-center gap-xs">${active.ctaLabel}</a>
          </div>
        </div>

        <aside class="border-2 border-ink bg-paper p-lg space-y-md">
          <div class="flex items-center justify-between border-b border-gridline pb-xs">
            <span class="font-label text-[10px] text-pencil uppercase tracking-widest">${active.previewLabel}</span>
            <span class="w-2 h-2 rounded-full bg-emerald" aria-hidden="true"></span>
          </div>
          <dl class="divide-y divide-gridline text-xs font-label">
            ${active.previewCode
              .map(
                (row) => `
              <div class="py-sm flex items-center justify-between gap-sm">
                <dt class="text-pencil">${row.k}</dt>
                <dd class="font-semibold ${row.cls} text-right">${row.v}</dd>
              </div>`
              )
              .join("")}
          </dl>
          <p class="font-label text-[10px] text-pencil leading-relaxed border-t border-gridline pt-sm">
            All interactive previews run locally in your browser. Sign in to generate live verified papers.
          </p>
        </aside>
      </div>
    `;
  };

  tabsHost.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-feature-tab]");
    if (!btn) return;
    activeId = btn.dataset.featureTab;
    render();
  });

  render();
}

function initPiMiniSpotlight() {
  const stepperHost = document.getElementById("homePiPipelineSteps");
  const detailHost = document.getElementById("homePiPipelineDetail");
  const countSlider = document.getElementById("homePiCountSlider");
  const countLabel = document.getElementById("homePiCountLabel");
  const bankLabel = document.getElementById("homePiBankSplit");
  const aiLabel = document.getElementById("homePiAiSplit");
  const bankBar = document.getElementById("homePiBankBar");
  const aiBar = document.getElementById("homePiAiBar");

  if (stepperHost && detailHost) {
    let stepIdx = 0;
    const renderSteps = () => {
      stepperHost.innerHTML = PIPELINE_STEPS.map((s, idx) => {
        const active = idx === stepIdx;
        return `
          <button
            type="button"
            data-pi-step="${idx}"
            aria-pressed="${active ? "true" : "false"}"
            class="text-left p-sm border-2 transition-all cursor-pointer ${
              active
                ? "border-ink bg-ink text-paper paper-stamp-shadow"
                : "border-gridline bg-paper text-ink hover:border-ink"
            }"
          >
            <div class="font-label text-[11px] font-semibold uppercase tracking-wider">${s.label}</div>
            <div class="font-label text-[10px] ${active ? "text-paper/80" : "text-pencil"} mt-0.5">${s.badge}</div>
          </button>
        `;
      }).join("");

      const cur = PIPELINE_STEPS[stepIdx];
      detailHost.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-sm">
          <h4 class="font-display font-bold text-base text-ink">${cur.title}</h4>
          <span class="font-label text-[10px] border border-jeeblue text-jeeblue bg-jeeblue/5 px-2 py-0.5 uppercase">${cur.badge}</span>
        </div>
        <p class="font-body text-sm text-graphite leading-relaxed">${cur.summary}</p>
        <p class="font-label text-[11px] text-pencil border-l-2 border-ink pl-sm bg-paper py-xs">${cur.detail}</p>
      `;
    };

    stepperHost.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pi-step]");
      if (!btn) return;
      stepIdx = Number(btn.dataset.piStep) || 0;
      renderSteps();
    });

    renderSteps();
  }

  if (countSlider && countLabel && bankLabel && aiLabel) {
    const updateSplit = () => {
      const total = Math.max(10, Math.min(90, Number(countSlider.value) || 20));
      const bank = Math.round(total * 0.7);
      const ai = total - bank;
      const bankPct = Math.round((bank / total) * 100);
      const aiPct = 100 - bankPct;
      countLabel.textContent = `${total} Qs`;
      bankLabel.textContent = `${bank} Verified Bank (${bankPct}%)`;
      aiLabel.textContent = `${ai} Verified AI (${aiPct}%)`;
      if (bankBar) bankBar.style.width = `${bankPct}%`;
      if (aiBar) aiBar.style.width = `${aiPct}%`;
    };
    countSlider.addEventListener("input", updateSplit);
    updateSplit();
  }
}

initFeaturesExplorer();
initPiMiniSpotlight();

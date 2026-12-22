/**
 * Interactive logic for pi.html — dedicated Pi (Paper Intelligence) deep-dive page.
 * External ES module (CSP-safe, zero inline scripts).
 * Mirrors exact BKT defaults/thresholds from lib/pi/bkt.js and pipeline specs from lib/pi/*.
 */

import { db, signInWithGoogle, signOutUser, onAuth, doc, getDoc } from "./firebase-init.js";
import {
  renderAppHeader,
  renderAppFooter,
  renderBottomNav,
  updateHeaderGamification,
  initTheme,
  setupAvatar,
} from "./ui.js";
import { resolveWeeklyXp } from "./gamification-config.js";
import { renderMascot } from "./mascot.js";

// ── Shared chrome & auth ─────────────────────────────────────────────────────────────────────
renderAppHeader(document.getElementById("appHeader"), {
  activeTab: "practice",
  maxWidthClass: "max-w-5xl",
  backHref: "index.html",
  backLabel: "Home",
});
renderAppFooter(document.getElementById("appFooter"), { maxWidthClass: "max-w-5xl" });
renderBottomNav(document.getElementById("appBottomNavContainer"), { activeTab: "practice", hidden: true });
renderMascot(document.getElementById("piHeroMascot"), "thinking", { label: "Pi Intelligence Mascot" });
initTheme(document.getElementById("themeToggleBtn"));

const loginHeaderBtn = document.getElementById("loginHeaderBtn");
const logoutBtn = document.getElementById("logoutBtn");
const userProfileNav = document.getElementById("userProfileNav");
const userAvatar = document.getElementById("userAvatar");
const userNameNav = document.getElementById("userNameNav");
const bottomNavEl = document.getElementById("appBottomNav");

if (loginHeaderBtn) loginHeaderBtn.addEventListener("click", () => signInWithGoogle());
if (logoutBtn) logoutBtn.addEventListener("click", () => signOutUser());

onAuth(async (user) => {
  if (user) {
    const displayName = user.displayName || user.email.split("@")[0];
    if (loginHeaderBtn) loginHeaderBtn.classList.add("hidden");
    if (userProfileNav) {
      userProfileNav.classList.remove("hidden");
      userProfileNav.classList.add("flex");
    }
    if (bottomNavEl) bottomNavEl.classList.remove("hidden");
    setupAvatar(userAvatar, user.photoURL, displayName);
    if (userNameNav) userNameNav.textContent = displayName;
    try {
      const gSnap = await getDoc(doc(db, "users", user.uid, "profile", "gamification"));
      const g = gSnap.exists() ? gSnap.data() : {};
      updateHeaderGamification({
        streak: g.streak?.current || 0,
        xp: resolveWeeklyXp(g),
        quietMode: !!g.quietMode,
        visible: true,
      });
    } catch {
      updateHeaderGamification({ visible: true });
    }
  } else {
    if (loginHeaderBtn) loginHeaderBtn.classList.remove("hidden");
    if (userProfileNav) {
      userProfileNav.classList.add("hidden");
      userProfileNav.classList.remove("flex");
    }
    if (bottomNavEl) bottomNavEl.classList.add("hidden");
    updateHeaderGamification({ visible: false });
  }
});

// ── 1. Interactive 4-Stage Pipeline Walkthrough ──────────────────────────────────────────────
const STAGE_DATA = [
  {
    id: "selecting",
    step: "STAGE 1",
    label: "Selecting",
    latency: "0 LLM tokens",
    summary:
      "Retrieves approved, redistributable questions from Firestore (`questions` and approved `question_variants`) matching your exam, subject, chapter, and question type. Recently attempted IDs are skipped, then candidates are ranked via NBQ using your BKT mastery map.",
    sampleTitle: "Simulated Bank Selection Log",
    lines: [
      "> request: { examId: \"jee_main\", chapter: \"rotational_motion\", count: 20 }",
      "> targetBank: Math.round(20 * 0.70) = 14 · targetAi: 6",
      "> filter: publicationStatus == \"approved\" && rights.redistributionAllowed == true",
      "> retrieved: 12 eligible candidates -> shortfallShifted = 2 -> aiNeeded = 8",
    ],
  },
  {
    id: "generating",
    step: "STAGE 2",
    label: "Generating",
    latency: "Chunked (≤ 5–6 Qs)",
    summary:
      "Only the missing deficit is sent to Groq (`openai/gpt-oss-120b` primary, `openai/gpt-oss-20b` fast failover) using strict JSON Schema (`strict: true`, `additionalProperties: false`). A constant system prompt prefix enables prompt caching, while `reasoning_effort` scales from `low` (standard) to `medium` (hard / JEE Advanced).",
    sampleTitle: "Simulated Outbound Envelope (Zero PII)",
    lines: [
      "> model: \"openai/gpt-oss-120b\"  (fallback: \"openai/gpt-oss-20b\" -> \"qwen/qwen3.8-27b\")",
      "> reasoning_effort: \"low\"  |  response_format: json_schema (strict: true)",
      "> privacy: sanitizeForLlm() + assertNoPii() -> 0 uid, 0 email, 0 name, 0 tokens",
      "> numerical rule: options forced to [] · numericTolerance: 0.05",
    ],
  },
  {
    id: "verifying",
    step: "STAGE 3",
    label: "Verifying",
    latency: "3-Stage Funnel",
    summary:
      "Stage 1 (0 LLM tokens): checks balanced unescaped `$...$` / `$$...$$` LaTeX, 4 unique non-empty MCQ options, safe `mathjs` numeric evaluation, and `fuzzball` token-set duplicate detection (threshold 87). Stage 2: blind `qwen/qwen3.8-27b` solver receives ONLY `{ index, questionType, stem, options }` — never the answer or solution.",
    sampleTitle: "Simulated 3-Stage Decision Matrix",
    lines: [
      "> stage1: latexBalanced=true, options=4 unique, mathjs=OK, maxDupScore=41 (<87)",
      "> stage2 payload: { index: 0, questionType: \"MCQ_SINGLE\", stem, options }  [NO ANSWER]",
      "> qwen solvedAnswer: \"B\" === generator answer: \"B\" | ambiguityFlag: false",
      "> outcome: PASSED -> stored in question_variants (approved); master bank untouched",
    ],
  },
  {
    id: "ready",
    step: "STAGE 4",
    label: "Ready",
    latency: "SSE Live Stream",
    summary:
      "Assembles the hybrid paper and reports exact composition (`12 Verified Bank · 8 Verified AI`). In Strict / Simulator modes, `answerKeyMap` and `solutionsMap` are stored strictly server-side in `exam_sessions_private/{sessionId}` and stripped before returning questions to the browser.",
    sampleTitle: "Simulated Session Handshake",
    lines: [
      "> event: ready -> sessionId: \"pi_session_9f2c...\"",
      "> composition: { bankCount: 12, aiCount: 8, shortfallShifted: 2 }",
      "> stripped from browser payload: answer, solution, hint (Strict/Simulator)",
      "> on submit: transactional lock (409 on replay) + grading + BKT mastery update",
    ],
  },
];

function initPipelineWalkthrough() {
  const buttonsHost = document.getElementById("piStageButtons");
  const panelHost = document.getElementById("piStagePanel");
  if (!buttonsHost || !panelHost) return;

  let activeIdx = 0;
  const render = () => {
    buttonsHost.innerHTML = STAGE_DATA.map((st, idx) => {
      const isActive = idx === activeIdx;
      return `
        <button
          type="button"
          data-stage-idx="${idx}"
          aria-pressed="${isActive ? "true" : "false"}"
          class="p-md border-2 text-left transition-all cursor-pointer ${
            isActive
              ? "border-ink bg-ink text-paper paper-stamp-shadow"
              : "border-ink bg-white text-ink hover:bg-paper"
          }"
        >
          <div class="font-label text-[10px] uppercase tracking-widest ${isActive ? "text-paper/75" : "text-pencil"}">${st.step}</div>
          <div class="font-display font-bold text-base mt-0.5">${st.label}</div>
          <div class="font-label text-[10px] mt-1 ${isActive ? "text-emerald" : "text-jeeblue"}">${st.latency}</div>
        </button>
      `;
    }).join("");

    const cur = STAGE_DATA[activeIdx];
    panelHost.innerHTML = `
      <div class="grid lg:grid-cols-[1.1fr_.9fr] gap-lg items-start">
        <div class="space-y-sm">
          <span class="font-label text-[10px] text-jeeblue uppercase tracking-widest">${cur.step} &middot; ${cur.latency}</span>
          <h3 class="font-display font-bold text-xl text-ink">${cur.label}</h3>
          <p class="font-body text-body-md text-graphite leading-relaxed">${cur.summary}</p>
        </div>
        <div class="border-2 border-ink bg-paper p-md space-y-xs overflow-x-auto">
          <div class="font-label text-[10px] text-pencil uppercase tracking-widest border-b border-gridline pb-xs">${cur.sampleTitle}</div>
          <pre class="font-label text-[11px] text-ink whitespace-pre-wrap leading-relaxed">${cur.lines.join("\n")}</pre>
        </div>
      </div>
    `;
  };

  buttonsHost.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-stage-idx]");
    if (!btn) return;
    activeIdx = Number(btn.dataset.stageIdx) || 0;
    render();
  });

  render();
}

// ── 2. Interactive 70/30 Hybrid Bank Calculator ──────────────────────────────────────────────
function initHybridCalculator() {
  const totalInput = document.getElementById("calcTotalQs");
  const availInput = document.getElementById("calcBankAvail");
  const ratioInput = document.getElementById("calcBankRatio");
  const totalOut = document.getElementById("calcTotalVal");
  const availOut = document.getElementById("calcAvailVal");
  const ratioOut = document.getElementById("calcRatioVal");
  const resBank = document.getElementById("calcResBank");
  const resAi = document.getElementById("calcResAi");
  const resShift = document.getElementById("calcResShift");
  const barBank = document.getElementById("calcBarBank");
  const barAi = document.getElementById("calcBarAi");
  const chunksEl = document.getElementById("calcGroqChunks");

  if (!totalInput || !availInput || !ratioInput) return;

  const update = () => {
    const total = Number(totalInput.value) || 20;
    const avail = Number(availInput.value) || 0;
    const ratio = (Number(ratioInput.value) || 70) / 100;
    const targetBank = Math.round(total * ratio);
    const actualBank = Math.min(targetBank, avail);
    const shortfallShifted = Math.max(0, targetBank - actualBank);
    const actualAi = Math.max(0, total - actualBank);
    const chunks = actualAi > 0 ? Math.ceil(actualAi / 5) : 0;

    if (totalOut) totalOut.textContent = `${total} Qs`;
    if (availOut) availOut.textContent = `${avail} Qs`;
    if (ratioOut) ratioOut.textContent = `${Math.round(ratio * 100)}%`;
    if (resBank) resBank.textContent = String(actualBank);
    if (resAi) resAi.textContent = String(actualAi);
    if (resShift) resShift.textContent = String(shortfallShifted);
    if (barBank) barBank.style.width = `${Math.round((actualBank / total) * 100)}%`;
    if (barAi) aiWidth(barAi, 100 - Math.round((actualBank / total) * 100));
    if (chunksEl) {
      chunksEl.textContent =
        chunks === 0
          ? "0 Groq calls needed (100% bank — skips shared AI quota!)."
          : `${chunks} chunked Groq call${chunks === 1 ? "" : "s"} (max 5–6 Qs each) + 1 blind Qwen verification pass.`;
    }
  };

  const aiWidth = (el, pct) => {
    el.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  };

  totalInput.addEventListener("input", update);
  availInput.addEventListener("input", update);
  ratioInput.addEventListener("input", update);
  update();
}

// ── 3. Interactive BKT Mastery Simulator (exact lib/pi/bkt.js math) ──────────────────────────
const BKT = Object.freeze({ pInit: 0.25, pLearn: 0.15, pSlip: 0.12, pGuess: 0.25 });

function updateBkt(prior, isCorrect) {
  const pL = Math.max(0.001, Math.min(0.999, prior));
  const num = isCorrect ? pL * (1 - BKT.pSlip) : pL * BKT.pSlip;
  const den = isCorrect ? num + (1 - pL) * BKT.pGuess : num + (1 - pL) * (1 - BKT.pGuess);
  const posterior = den > 0 ? num / den : pL;
  return Number(Math.max(0, Math.min(1, posterior + (1 - posterior) * BKT.pLearn)).toFixed(4));
}

function bktState(p, attempts, prev) {
  if (attempts <= 0) return { label: "untouched", cls: "border-gridline bg-paper text-pencil" };
  if (p >= 0.85 && attempts >= 3) return { label: "mastered", cls: "border-emerald bg-emerald text-white" };
  if (p >= 0.68) return { label: "strong", cls: "border-emerald bg-emerald-tint text-ink" };
  if (p >= 0.45) return { label: "improving", cls: "border-jeeblue bg-jeeblue/10 text-jeeblue" };
  if (prev !== null && p - prev >= 0.08 && p >= 0.35) {
    return { label: "improving", cls: "border-jeeblue bg-jeeblue/10 text-jeeblue" };
  }
  return { label: "weak", cls: "border-examred bg-examred/10 text-examred" };
}

function initBktSimulator() {
  const btnOk = document.getElementById("bktCorrectBtn");
  const btnBad = document.getElementById("bktWrongBtn");
  const btnReset = document.getElementById("bktResetBtn");
  const probEl = document.getElementById("bktProbVal");
  const stateEl = document.getElementById("bktStateBadge");
  const barEl = document.getElementById("bktProgressBar");
  const attEl = document.getElementById("bktAttemptsVal");
  const histEl = document.getElementById("bktHistoryStrip");
  if (!btnOk || !btnBad || !btnReset) return;

  let p = BKT.pInit;
  let prev = null;
  let attempts = 0;
  let history = [];

  const render = () => {
    const pct = Math.round(p * 100);
    const st = bktState(p, attempts, prev);
    if (probEl) probEl.textContent = `${p.toFixed(3)} (${pct}%)`;
    if (attEl) attEl.textContent = `${attempts}`;
    if (barEl) barEl.style.width = `${pct}%`;
    if (stateEl) {
      stateEl.textContent = st.label.toUpperCase();
      stateEl.className = `px-sm py-xs border font-label text-[11px] font-semibold uppercase tracking-wider ${st.cls}`;
    }
    if (histEl) {
      histEl.innerHTML = history.length
        ? history
            .map(
              (ok, i) =>
                `<span class="px-2 py-0.5 border font-label text-[10px] ${
                  ok ? "border-emerald bg-emerald-tint text-ink" : "border-examred bg-examred/10 text-examred"
                }">#${i + 1} ${ok ? "✓" : "✗"}</span>`
            )
            .join("")
        : `<span class="font-label text-[11px] text-pencil">Click Correct or Wrong above to simulate live BKT mastery updates.</span>`;
    }
  };

  btnOk.addEventListener("click", () => {
    prev = p;
    p = updateBkt(p, true);
    attempts += 1;
    history = [...history.slice(-11), true];
    render();
  });
  btnBad.addEventListener("click", () => {
    prev = p;
    p = updateBkt(p, false);
    attempts += 1;
    history = [...history.slice(-11), false];
    render();
  });
  btnReset.addEventListener("click", () => {
    p = BKT.pInit;
    prev = null;
    attempts = 0;
    history = [];
    render();
  });

  render();
}

// ── 4. Interactive 6 Learning Modes (NBQ) Explorer ───────────────────────────────────────────
const MODES = [
  { id: "user_directed", label: "User Directed", focus: "Strict adherence to your chosen chapter, type, and difficulty." },
  { id: "adaptive", label: "Adaptive", focus: "Heavily weights low BKT mastery concepts so weak spots close fastest." },
  { id: "hybrid", label: "Hybrid (Default)", focus: "Balances syllabus weightage, weak concepts, and unseen bank freshness." },
  { id: "revision", label: "Revision", focus: "Targets fading or previously attempted concepts due for spaced recall." },
  { id: "mistake_focused", label: "Mistake Focused", focus: "Prioritises topics linked to your past incorrect or skipped attempts." },
  { id: "exam_simulation", label: "Exam Simulation", focus: "Matches real exam blueprint, weightage tiers, and full-length timing." },
];

function initModesExplorer() {
  const host = document.getElementById("piModesGrid");
  if (!host) return;
  let active = MODES[2].id;
  const render = () => {
    host.innerHTML = MODES.map((m) => {
      const isActive = m.id === active;
      return `
        <button
          type="button"
          data-mode-id="${m.id}"
          class="text-left p-md border-2 transition-all cursor-pointer ${
            isActive
              ? "border-ink bg-ink text-paper paper-stamp-shadow"
              : "border-gridline bg-white text-ink hover:border-ink"
          }"
        >
          <div class="font-label text-[10px] uppercase tracking-widest ${isActive ? "text-paper/75" : "text-jeeblue"}">${m.id}</div>
          <div class="font-display font-bold text-sm mt-0.5">${m.label}</div>
          <p class="font-body text-xs mt-1 leading-relaxed ${isActive ? "text-paper/90" : "text-graphite"}">${m.focus}</p>
        </button>
      `;
    }).join("");
  };
  host.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-mode-id]");
    if (!btn) return;
    active = btn.dataset.modeId;
    render();
  });
  render();
}

// ── 5. Interactive Zero-PII Scrubber Preview ─────────────────────────────────────────────────
function initPrivacyDemo() {
  const toggleBtn = document.getElementById("piPrivacyToggleBtn");
  const outEl = document.getElementById("piPrivacyOutput");
  if (!toggleBtn || !outEl) return;

  const rawSample = `{
  "uid": "AbCdEfGhIjKlMnOpQrStUvWxYz12",
  "email": "student@example.com",
  "name": "Aarav Sharma",
  "authorization": "Bearer eyJhbGciOi...",
  "examId": "jee_main",
  "subjectIds": ["physics"],
  "difficulty": "medium",
  "count": 5
}`;
  const cleanSample = `{
  "examId": "jee_main",
  "subjectIds": ["physics"],
  "difficulty": "medium",
  "count": 5
}
// Stripped before leaving Vercel: uid, email, name, authorization, token, ip`;

  let scrubbed = true;
  const render = () => {
    outEl.textContent = scrubbed ? cleanSample : rawSample;
    toggleBtn.textContent = scrubbed ? "Show Incoming App Request" : "Run sanitizeForLlm()";
  };
  toggleBtn.addEventListener("click", () => {
    scrubbed = !scrubbed;
    render();
  });
  render();
}

initPipelineWalkthrough();
initHybridCalculator();
initBktSimulator();
initModesExplorer();
initPrivacyDemo();

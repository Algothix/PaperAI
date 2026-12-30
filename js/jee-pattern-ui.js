/**
 * Dynamic JEE Main vs. JEE Advanced pattern options for Step 04 (#numQuestions)
 * in jee-generator.html. Loaded externally so the inline <script type="module">
 * CSP SHA-256 hash in vercel.json remains completely untouched.
 */
const JEE_MAIN_OPTIONS = [
  { value: "15", label: "15 Questions (35 Mins)" },
  { value: "30", label: "30 Questions (1 Hour)" },
  { value: "60", label: "60 Questions (2 Hours)" },
  { value: "75", label: "75 Questions (3 Hours - Full Paper)" },
];

const JEE_ADV_OPTIONS = [
  { value: "18", label: "18 Questions (60 Mins - Mini Adv)" },
  { value: "27", label: "27 Questions (90 Mins - Half Paper)" },
  { value: "36", label: "36 Questions (120 Mins)" },
  { value: "54", label: "54 Questions (180 Mins - Full Paper)" },
];

const PATTERN_HINTS = {
  main: "JEE Main (NTA): 4:1 MCQ_SINGLE / NUMERICAL · +4 / −1 marking",
  advanced: "JEE Advanced (IIT): Single (+3/−1), Multi (+4 partial/−2), Numerical (+4/0)",
};

function initJeePatternUi() {
  const numSelect = document.getElementById("numQuestions");
  const paperBtns = Array.from(document.querySelectorAll(".paper-btn"));
  if (!numSelect || paperBtns.length === 0) return;

  // Ensure a subtle hint sits once beneath #numQuestions
  let hintEl = document.getElementById("jeePatternHint");
  if (!hintEl) {
    hintEl = document.createElement("span");
    hintEl.id = "jeePatternHint";
    hintEl.className = "block font-mono text-[10px] text-pencil mt-1.5";
    numSelect.parentElement?.appendChild(hintEl);
  }

  let currentPattern = "";

  const applyPattern = (pattern, { preserveIfMatch = false } = {}) => {
    const mode = pattern === "advanced" ? "advanced" : "main";
    if (mode === currentPattern && numSelect.options.length > 0) return;
    currentPattern = mode;

    const opts = mode === "advanced" ? JEE_ADV_OPTIONS : JEE_MAIN_OPTIONS;
    const prevVal = numSelect.value;

    numSelect.innerHTML = "";
    opts.forEach((o) => {
      const el = document.createElement("option");
      el.value = o.value;
      el.textContent = o.label;
      numSelect.appendChild(el);
    });

    const keepPrev = preserveIfMatch && opts.some((o) => o.value === prevVal);
    numSelect.value = keepPrev ? prevVal : opts[0].value;
    hintEl.textContent = PATTERN_HINTS[mode];

    // Sync state.numQuestions inside jee-generator.html's existing change listener
    numSelect.dispatchEvent(new Event("change", { bubbles: true }));
  };

  paperBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      applyPattern(btn.dataset.value);
    });
  });

  // Apply initial state based on whichever button is already selected
  const activeBtn = paperBtns.find((b) => b.classList.contains("bg-ink"));
  if (activeBtn) {
    applyPattern(activeBtn.dataset.value, { preserveIfMatch: true });
  } else {
    hintEl.textContent = PATTERN_HINTS.main;
  }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initJeePatternUi);
  } else {
    initJeePatternUi();
  }
}

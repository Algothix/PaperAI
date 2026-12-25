/**
 * Shared 3-step onboarding & Profile Study Goals modal / bottom-sheet component.
 * Uses Paper AI tokens, square 2px ink borders, keyboard navigation, and /api/save-preferences.
 */
import { apiPost, isStaticPreviewHost } from "./api.js";
import { openAccessibleModal, bindBeforeUnloadGuard, createIdempotencyKey } from "./ui-states.js";
import { auth, db, doc, setDoc } from "./firebase-init.js";
import { renderMascot } from "./mascot.js";
import { detectBrowserTimeZone } from "./gamification-config.js";
import {
  EXAM_GOAL_META,
  LEAGUE_GROUP_LABELS,
  getAvailableLeagueGroups,
  resolveLeagueGroupForGoals,
  validatePreferencesPayload,
} from "./preferences.js";

/**
 * Saves student preferences via `/api/save-preferences` when backend is present,
 * or directly via owner-validated Firestore rules when previewing on a static dev server (:5500).
 */
export async function saveStudentPreferences(payload = {}) {
  const nowYear = new Date().getFullYear();
  const check = validatePreferencesPayload(payload, { nowYear });
  if (!check.ok) throw new Error(check.error);

  if (!isStaticPreviewHost()) {
    return apiPost("/api/save-preferences", payload);
  }

  const user = auth.currentUser;
  if (!user) throw new Error("Please sign in with Google first.");
  const uid = user.uid;
  const next = check.value;
  const nowMs = Date.now();

  const prefsDoc = {
    class: next.class,
    goals: next.goals,
    leagueGroup: next.leagueGroup,
    targetYear: next.targetYear,
    onboardingCompleted: true,
    updatedAt: nowMs,
  };

  const firstGoalLabel =
    next.goals[0] === "jee_advanced"
      ? "JEE ADVANCED"
      : next.goals[0] === "neet"
      ? "NEET UG"
      : next.goals[0] === "mht_cet"
      ? "MHT-CET"
      : "JEE MAIN";

  try {
    await Promise.all([
      setDoc(doc(db, "users", uid, "profile", "preferences"), prefsDoc),
      setDoc(
        doc(db, "users", uid, "profile", "gamification"),
        { dailyGoal: { target: next.dailyGoal }, tz: detectBrowserTimeZone() },
        { merge: true }
      ),
      setDoc(doc(db, "users", uid), { preferredExam: firstGoalLabel }, { merge: true }),
    ]);
  } catch (err) {
    if (err?.code === "permission-denied") {
      throw new Error("Missing Firestore permissions for profile/preferences. Deploy updated firestore.rules (or run vercel dev).");
    }
    throw err;
  }

  return {
    ok: true,
    preferences: prefsDoc,
    dailyGoalTarget: next.dailyGoal,
    leagueGroup: next.leagueGroup,
    pendingLeagueGroup: null,
    leagueDeferred: false,
    notice: null,
  };
}

function snapshotsEqual(a, b) {
  return (
    a.class === b.class &&
    Boolean(a.notSure) === Boolean(b.notSure) &&
    JSON.stringify([...a.goals].sort()) === JSON.stringify([...b.goals].sort()) &&
    a.leagueGroup === b.leagueGroup &&
    Number(a.targetYear || 0) === Number(b.targetYear || 0) &&
    Number(a.dailyGoal || 20) === Number(b.dailyGoal || 20)
  );
}

/**
 * Open the onboarding or study-goals editor modal/sheet.
 * mode: 'onboarding' (mandatory new user, no skip) | 'prompt' (existing user one-time skippable) | 'edit' (Profile Study Goals)
 */
export function openStudyGoalsModal({
  mode = "onboarding",
  initialPrefs = null,
  initialDailyGoal = 20,
  currentWeekLeagueGroup = null,
  onSaved = () => {},
  onSkip = () => {},
} = {}) {
  const existingOverlay = document.getElementById("paperOnboardingOverlay");
  if (existingOverlay) existingOverlay.remove();

  const isMandatory = mode === "onboarding";
  const isEdit = mode === "edit";
  const nowYear = new Date().getFullYear();

  const initialState = {
    class: initialPrefs?.class || "",
    goals: Array.isArray(initialPrefs?.goals) ? [...initialPrefs.goals] : [],
    notSure: Boolean(initialPrefs?.onboardingCompleted && (!initialPrefs?.goals || initialPrefs.goals.length === 0)),
    leagueGroup: initialPrefs?.leagueGroup || "general",
    targetYear: initialPrefs?.targetYear ? Number(initialPrefs.targetYear) : nowYear + 1,
    dailyGoal: [10, 20, 40].includes(Number(initialDailyGoal)) ? Number(initialDailyGoal) : 20,
  };

  const draft = {
    ...initialState,
    goals: [...initialState.goals],
  };

  let step = isEdit ? 1 : 1;
  let saving = false;

  const overlay = document.createElement("div");
  overlay.id = "paperOnboardingOverlay";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", "obTitle");
  overlay.className =
    "fixed inset-0 z-50 bg-ink/85 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-y-auto";

  const dialog = document.createElement("div");
  dialog.className =
    "bg-paper border-t-4 sm:border-4 border-ink w-full sm:max-w-xl p-lg sm:p-xl paper-card-shadow max-h-[92vh] overflow-y-auto space-y-lg";
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  const unbindUnload = bindBeforeUnloadGuard(() => {
    if (saving) return false;
    return JSON.stringify(draft) !== JSON.stringify(initialState);
  });

  let closeOverlay = () => {
    unbindUnload();
    overlay.remove();
  };
  const modalCloser = openAccessibleModal(overlay, {
    role: "dialog",
    ariaLabelledBy: "obTitle",
    closeOnEscape: !isMandatory,
    closeOnBackdrop: !isMandatory,
    onClose: () => {
      unbindUnload();
      overlay.remove();
    },
  });
  closeOverlay = () => modalCloser();

  function render() {
    dialog.replaceChildren();

    // Header row with mascot + progress bar
    const header = document.createElement("div");
    header.className = "flex items-start justify-between gap-md border-b-2 border-ink pb-md";

    const headLeft = document.createElement("div");
    headLeft.className = "space-y-xs";

    const stepTag = document.createElement("span");
    stepTag.className = "font-label text-label-md text-jeeblue uppercase tracking-widest block";
    stepTag.textContent = isEdit
      ? `EDIT STUDY GOALS · STEP ${step} OF 3`
      : `PERSONALISE PAPER AI · STEP ${step} OF 3`;

    const title = document.createElement("h2");
    title.id = "obTitle";
    title.className = "font-display text-headline-lg text-ink";
    title.textContent =
      step === 1
        ? "Which class are you in?"
        : step === 2
        ? "What are your exam goals?"
        : "Optional target year & daily goal";

    headLeft.append(stepTag, title);

    const headRight = document.createElement("div");
    headRight.className = "flex items-center gap-sm shrink-0";
    const mascotSlot = document.createElement("div");
    renderMascot(mascotSlot, step === 3 ? "cheering" : "happy", { size: 52 });
    headRight.appendChild(mascotSlot);

    if (!isMandatory) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "border-2 border-ink bg-white px-2.5 py-1 font-mono text-xs font-bold text-ink hover:bg-examred hover:text-white cursor-pointer";
      closeBtn.textContent = isEdit ? "CLOSE" : "SKIP FOR NOW";
      closeBtn.addEventListener("click", () => {
        closeOverlay();
        if (!isEdit) onSkip();
      });
      headRight.appendChild(closeBtn);
    }

    header.append(headLeft, headRight);
    dialog.appendChild(header);

    // 3-step progress bar
    const progressRow = document.createElement("div");
    progressRow.className = "grid grid-cols-3 gap-xs";
    for (let s = 1; s <= 3; s++) {
      const bar = document.createElement("div");
      bar.className = `h-2 border border-ink ${s <= step ? "bg-ink" : "bg-white"}`;
      progressRow.appendChild(bar);
    }
    dialog.appendChild(progressRow);

    const body = document.createElement("div");
    body.className = "space-y-md";

    if (step === 1) {
      const sub = document.createElement("p");
      sub.className = "font-body text-body-md text-graphite";
      sub.textContent = "We use this to preselect the right syllabus chapters when you open practice generators.";
      body.appendChild(sub);

      const grid = document.createElement("div");
      grid.className = "grid grid-cols-1 sm:grid-cols-3 gap-sm";
      [
        { id: "11", title: "Class 11", desc: "Starting foundation" },
        { id: "12", title: "Class 12", desc: "Boards + full prep" },
        { id: "repeater", title: "Repeater", desc: "Passed Class 12 · Both 11 & 12" },
      ].forEach((opt) => {
        const active = draft.class === opt.id;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `text-left p-md border-2 border-ink cursor-pointer transition-colors ${
          active ? "bg-ink text-paper paper-stamp-shadow" : "bg-white text-ink hover:bg-paper"
        }`;
        const t = document.createElement("span");
        t.className = "font-display font-bold text-title-md block";
        t.textContent = opt.title;
        const d = document.createElement("span");
        d.className = `font-label text-label-md block mt-1 ${active ? "text-paper/80" : "text-pencil"}`;
        d.textContent = opt.desc;
        btn.append(t, d);
        btn.addEventListener("click", () => {
          draft.class = opt.id;
          render();
        });
        grid.appendChild(btn);
      });
      body.appendChild(grid);
    }

    if (step === 2) {
      const sub = document.createElement("p");
      sub.className = "font-body text-body-md text-graphite";
      sub.textContent = "Pick one or more exams you are preparing for (you can always change this later in Profile).";
      body.appendChild(sub);

      const grid = document.createElement("div");
      grid.className = "grid grid-cols-1 sm:grid-cols-2 gap-sm";

      ["jee_main", "jee_advanced", "neet", "mht_cet"].forEach((goalId) => {
        const meta = EXAM_GOAL_META[goalId];
        const selected = !draft.notSure && draft.goals.includes(goalId);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.setAttribute("aria-pressed", String(selected));
        btn.className = `text-left p-md border-2 ${
          selected ? `${meta.borderClass} ${meta.bgTintClass} paper-card-shadow` : "border-ink bg-white hover:bg-paper"
        } flex items-start justify-between gap-sm cursor-pointer`;

        const left = document.createElement("div");
        left.className = "flex items-start gap-sm";
        const iconBox = document.createElement("span");
        iconBox.className = `material-symbols-outlined ${meta.colorClass} text-headline-md shrink-0`;
        iconBox.textContent = meta.icon;
        iconBox.setAttribute("aria-hidden", "true");

        const texts = document.createElement("div");
        const nameEl = document.createElement("span");
        nameEl.className = "font-display font-bold text-ink block";
        nameEl.textContent = meta.label;
        const subEl = document.createElement("span");
        subEl.className = "font-label text-[11px] text-pencil block";
        subEl.textContent = meta.subtitle;
        texts.append(nameEl, subEl);
        left.append(iconBox, texts);

        const chk = document.createElement("span");
        chk.className = `material-symbols-outlined ${selected ? meta.colorClass : "text-pencil"} text-title-md shrink-0`;
        chk.textContent = selected ? "check_box" : "check_box_outline_blank";
        chk.setAttribute("aria-hidden", "true");

        btn.append(left, chk);
        btn.addEventListener("click", () => {
          draft.notSure = false;
          if (draft.goals.includes(goalId)) {
            draft.goals = draft.goals.filter((g) => g !== goalId);
          } else if (draft.goals.length < 4) {
            draft.goals = [...draft.goals, goalId];
          }
          draft.leagueGroup = resolveLeagueGroupForGoals(draft.goals, draft.leagueGroup);
          render();
        });
        grid.appendChild(btn);
      });
      body.appendChild(grid);

      // Gentle suggestion when JEE Advanced is selected without JEE Main
      if (!draft.notSure && draft.goals.includes("jee_advanced") && !draft.goals.includes("jee_main")) {
        const hintBar = document.createElement("div");
        hintBar.className = "border-2 border-jeeblue bg-white px-md py-sm flex flex-wrap items-center justify-between gap-sm";
        const hintTxt = document.createElement("span");
        hintTxt.className = "font-body text-sm text-ink";
        hintTxt.textContent = "Most JEE Advanced aspirants also practise JEE Main papers. Add JEE Main too?";
        const addBtn = document.createElement("button");
        addBtn.type = "button";
        addBtn.className = "border-2 border-jeeblue bg-jeeblue text-white px-3 py-1 font-label text-xs uppercase cursor-pointer hover:bg-ink hover:border-ink";
        addBtn.textContent = "+ Add JEE Main";
        addBtn.addEventListener("click", () => {
          draft.goals = ["jee_main", ...draft.goals].slice(0, 4);
          draft.leagueGroup = resolveLeagueGroupForGoals(draft.goals, draft.leagueGroup);
          render();
        });
        hintBar.append(hintTxt, addBtn);
        body.appendChild(hintBar);
      }

      // Not sure yet option
      const notSureBtn = document.createElement("button");
      notSureBtn.type = "button";
      notSureBtn.className = `w-full text-left px-md py-sm border-2 ${
        draft.notSure ? "border-ink bg-ink text-paper" : "border-control-aa bg-white text-graphite hover:border-ink"
      } flex items-center justify-between cursor-pointer`;
      const nsTxt = document.createElement("span");
      nsTxt.className = "font-label text-label-md uppercase";
      nsTxt.textContent = "Not sure yet — keep all 3 exams visible";
      const nsIcon = document.createElement("span");
      nsIcon.className = "material-symbols-outlined text-title-md";
      nsIcon.textContent = draft.notSure ? "check_circle" : "check_box_outline_blank";
      notSureBtn.append(nsTxt, nsIcon);
      notSureBtn.addEventListener("click", () => {
        draft.notSure = !draft.notSure;
        if (draft.notSure) {
          draft.goals = [];
          draft.leagueGroup = "general";
        }
        render();
      });
      body.appendChild(notSureBtn);

      // Multi-league choice when multiple exam groups selected
      const availableGroups = getAvailableLeagueGroups(draft.goals);
      if (!draft.notSure && availableGroups.length > 1) {
        const leagueCard = document.createElement("div");
        leagueCard.className = "border-2 border-ink bg-white p-md space-y-xs";
        const lLabel = document.createElement("span");
        lLabel.className = "font-label text-label-md text-pencil uppercase block";
        lLabel.textContent = "MY WEEKLY LEAGUE GROUP";
        const lRow = document.createElement("div");
        lRow.className = "flex flex-wrap gap-xs";
        availableGroups.forEach((grp) => {
          const active = resolveLeagueGroupForGoals(draft.goals, draft.leagueGroup) === grp;
          const b = document.createElement("button");
          b.type = "button";
          b.className = `px-3 py-1.5 border-2 border-ink font-label text-xs uppercase cursor-pointer ${
            active ? "bg-ink text-paper" : "bg-paper text-ink"
          }`;
          b.textContent = LEAGUE_GROUP_LABELS[grp] || grp;
          b.addEventListener("click", () => {
            draft.leagueGroup = grp;
            render();
          });
          lRow.appendChild(b);
        });
        leagueCard.append(lLabel, lRow);
        body.appendChild(leagueCard);
      }
    }

    if (step === 3) {
      const yrBox = document.createElement("div");
      yrBox.className = "space-y-xs";
      const yrLbl = document.createElement("span");
      yrLbl.className = "font-label text-label-md text-pencil uppercase block";
      yrLbl.textContent = "TARGET EXAM YEAR";
      const yrGrid = document.createElement("div");
      yrGrid.className = "grid grid-cols-4 gap-xs";
      [nowYear, nowYear + 1, nowYear + 2, nowYear + 3].forEach((yr) => {
        const active = Number(draft.targetYear) === yr;
        const b = document.createElement("button");
        b.type = "button";
        b.className = `py-sm border-2 border-ink font-mono text-sm font-bold cursor-pointer ${
          active ? "bg-ink text-paper paper-stamp-shadow" : "bg-white text-ink hover:bg-paper"
        }`;
        b.textContent = String(yr);
        b.addEventListener("click", () => {
          draft.targetYear = yr;
          render();
        });
        yrGrid.appendChild(b);
      });
      yrBox.append(yrLbl, yrGrid);
      body.appendChild(yrBox);

      const dgBox = document.createElement("div");
      dgBox.className = "space-y-xs";
      const dgLbl = document.createElement("span");
      dgLbl.className = "font-label text-label-md text-pencil uppercase block";
      dgLbl.textContent = "DAILY PRACTICE QUESTION TARGET";
      const dgGrid = document.createElement("div");
      dgGrid.className = "grid grid-cols-3 gap-sm";
      [
        { val: 10, label: "10 Qs", desc: "Light daily check" },
        { val: 20, label: "20 Qs", desc: "Steady momentum" },
        { val: 40, label: "40 Qs", desc: "Heavy sprint" },
      ].forEach((opt) => {
        const active = Number(draft.dailyGoal) === opt.val;
        const b = document.createElement("button");
        b.type = "button";
        b.className = `p-md border-2 border-ink text-left cursor-pointer ${
          active ? "bg-ink text-paper paper-stamp-shadow" : "bg-white text-ink hover:bg-paper"
        }`;
        const t = document.createElement("span");
        t.className = "font-display font-bold block";
        t.textContent = opt.label;
        const d = document.createElement("span");
        d.className = `font-label text-[11px] block ${active ? "text-paper/80" : "text-pencil"}`;
        d.textContent = opt.desc;
        b.append(t, d);
        b.addEventListener("click", () => {
          draft.dailyGoal = opt.val;
          render();
        });
        dgGrid.appendChild(b);
      });
      dgBox.append(dgLbl, dgGrid);
      body.appendChild(dgBox);

      // Show league change deferral notice before saving when editing goals
      const nextLeagueGroup = resolveLeagueGroupForGoals(draft.goals, draft.leagueGroup);
      if (isEdit && currentWeekLeagueGroup && nextLeagueGroup !== currentWeekLeagueGroup) {
        const noticeBox = document.createElement("div");
        noticeBox.className = "border-2 border-jeeblue bg-white p-md font-body text-sm text-ink";
        noticeBox.textContent = `Your league changes to ${
          LEAGUE_GROUP_LABELS[nextLeagueGroup] || nextLeagueGroup
        } from next Monday. This week you stay in ${
          LEAGUE_GROUP_LABELS[currentWeekLeagueGroup] || currentWeekLeagueGroup
        }.`;
        body.appendChild(noticeBox);
      }
    }

    dialog.appendChild(body);

    const errBox = document.createElement("div");
    errBox.id = "obErrorBox";
    errBox.className = "hidden border-2 border-examred bg-examred/5 p-sm font-mono text-xs text-examred";
    dialog.appendChild(errBox);

    // Footer buttons
    const footer = document.createElement("div");
    footer.className = "flex items-center justify-between gap-md pt-sm border-t-2 border-ink";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = `paper-btn-secondary ${step === 1 ? "invisible" : ""}`;
    backBtn.textContent = "Back";
    backBtn.addEventListener("click", () => {
      if (step > 1) {
        step -= 1;
        render();
      }
    });

    const primaryBtn = document.createElement("button");
    primaryBtn.type = "button";
    primaryBtn.id = "obPrimaryBtn";
    const stepValid =
      step === 1
        ? Boolean(draft.class)
        : step === 2
        ? draft.notSure || draft.goals.length >= 1
        : isEdit
        ? !snapshotsEqual(initialState, draft)
        : true;

    primaryBtn.disabled = saving || !stepValid;
    primaryBtn.className = `paper-btn-primary ${
      primaryBtn.disabled ? "opacity-50 cursor-not-allowed" : ""
    }`;
    primaryBtn.textContent = saving
      ? "Saving..."
      : step < 3
      ? "Next"
      : isEdit
      ? "Save changes"
      : "Start practising";

    primaryBtn.addEventListener("click", async () => {
      errBox.classList.add("hidden");
      if (step < 3) {
        step += 1;
        render();
        return;
      }

      const payload = {
        class: draft.class,
        goals: draft.notSure ? [] : draft.goals,
        notSure: Boolean(draft.notSure),
        leagueGroup: resolveLeagueGroupForGoals(draft.goals, draft.leagueGroup),
        targetYear: draft.targetYear,
        dailyGoal: draft.dailyGoal,
        tz: detectBrowserTimeZone(),
      };

      const check = validatePreferencesPayload(payload, { nowYear });
      if (!check.ok) {
        errBox.textContent = check.error;
        errBox.classList.remove("hidden");
        return;
      }

      saving = true;
      render();
      try {
        const res = await saveStudentPreferences(payload);
        closeOverlay();
        onSaved(res);
      } catch (err) {
        saving = false;
        render();
        const box = document.getElementById("obErrorBox");
        if (box) {
          box.textContent = err?.message || "Could not save your study goals. Please try again.";
          box.classList.remove("hidden");
        }
      }
    });

    footer.append(backBtn, primaryBtn);
    dialog.appendChild(footer);
  }

  render();
}

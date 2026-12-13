/**
 * Guest Exam Client Runtime (/t/?c=<code>&i=<invite>)
 * Zero client-side scoring, zero stored keys, strict proctoring & server-synchronized wall-clock timer.
 */
import { escapeHtml, formatMathText, initTheme, renderScienceContentInContainer, showToast } from "/js/ui.js";
import { TEACHER_SYNC_INTERVAL_SEC, TEACHER_VIOLATION_MAX_STRIKES } from "/teacher/js/teacher-config.js";

const OPTION_LETTERS = ["A", "B", "C", "D", "E"];
const LOCK_DB_NAME = "paperai_teacher_locks";
const LOCK_STORE_NAME = "submitted_tests";

function openLockDb() {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    const req = indexedDB.open(LOCK_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(LOCK_STORE_NAME)) {
        db.createObjectStore(LOCK_STORE_NAME, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}

async function markLocalSubmittedLock(shareCode, meta = {}) {
  const key = `pai_tlock_${shareCode}`;
  try {
    localStorage.setItem(key, JSON.stringify({ ...meta, lockedAt: Date.now() }));
  } catch {}
  try {
    const db = await openLockDb();
    if (!db) return;
    const tx = db.transaction(LOCK_STORE_NAME, "readwrite");
    tx.objectStore(LOCK_STORE_NAME).put({ key, ...meta, lockedAt: Date.now() });
  } catch {}
}

async function readLocalSubmittedLock(shareCode) {
  const key = `pai_tlock_${shareCode}`;
  try {
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw);
  } catch {}
  try {
    const db = await openLockDb();
    if (!db) return null;
    return await new Promise((resolve) => {
      const tx = db.transaction(LOCK_STORE_NAME, "readonly");
      const r = tx.objectStore(LOCK_STORE_NAME).get(key);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export function buildIcsReminder({ title, releaseAtMs, resultUrl }) {
  const start = new Date(Number(releaseAtMs) || Date.now());
  const end = new Date(start.getTime() + 30 * 60 * 1000);
  const fmt = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Paper AI//Teacher Platform//EN",
    "BEGIN:VEVENT",
    `UID:paperai-${start.getTime()}@paperai`,
    `DTSTAMP:${fmt(new Date())}`,
    `DTSTART:${fmt(start)}`,
    `DTEND:${fmt(end)}`,
    `SUMMARY:Results Available: ${String(title || "Paper AI Test").replace(/[\r\n]/g, " ")}`,
    `DESCRIPTION:View your released result at ${resultUrl || ""}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

function formatHms(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const p = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${p(h)}:${p(m)}:${p(r)}` : `${p(m)}:${p(r)}`;
}

function fmtDateTime(ms) {
  if (!ms) return "--";
  return new Date(Number(ms)).toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

let shareCode = "";
let inviteParam = "";
let joinPayload = null;

// Active exam state (lives in memory only, never stores answer keys)
let examState = null;
let timerInterval = null;
let syncInterval = null;
let waitCountdownInterval = null;
let activeQEnterMs = Date.now();
let syncInFlight = false;
let submitInFlight = false;

function showGuestView(viewId) {
  for (const id of ["guestLoading", "guestError", "guestWaitState", "guestJoinCard", "guestExamArena", "guestSubmittedCard"]) {
    document.getElementById(id)?.classList.toggle("hidden", id !== viewId);
  }
}

function buildResultUrl(token) {
  return `${window.location.origin}/t/result/?k=${encodeURIComponent(token)}`;
}

function saveLocalPersonalReview(resultToken, sess) {
  if (!resultToken || !sess) return;
  try {
    localStorage.setItem(
      `pai_preview_ans_${resultToken.slice(0, 16)}`,
      JSON.stringify({ answers: sess.answers || {}, testId: sess.testId })
    );
  } catch {}
}

function showSubmittedScreen({ resultsReleaseAt, resultToken, title }) {
  clearInterval(timerInterval);
  clearInterval(syncInterval);
  document.body.classList.remove("strict-exam-active");
  showGuestView("guestSubmittedCard");

  document.getElementById("submittedReleaseText").textContent =
    `Submitted. Your result will be available after ${fmtDateTime(resultsReleaseAt)}.`;

  if (resultToken) {
    const rUrl = buildResultUrl(resultToken);
    document.getElementById("submittedResultLinkBox")?.classList.remove("hidden");
    document.getElementById("submittedResultUrlInput").value = rUrl;
    document.getElementById("submittedOpenResultLink").href = rUrl;

    document.getElementById("submittedCopyResultBtn")?.addEventListener("click", async () => {
      await navigator.clipboard.writeText(rUrl).catch(() => {});
      showToast("Private result link copied!", "success", 2500);
    });

    document.getElementById("submittedCalendarBtn")?.addEventListener("click", () => {
      const ics = buildIcsReminder({ title, releaseAtMs: resultsReleaseAt, resultUrl: rUrl });
      const blob = new Blob([ics], { type: "text/calendar;charset=utf-8;" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "paper-ai-result-reminder.ics";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
  }
}

function computeServerAlignedNow() {
  if (!examState) return Date.now();
  return examState.serverNowMs + (performance.now() - examState.perfEpochMs);
}

function recordCurrentQuestionTime() {
  if (!examState) return;
  const elapsedSec = Math.max(0, Math.round((Date.now() - activeQEnterMs) / 1000));
  const idxKey = String(examState.currentIndex);
  examState.perQuestionTimeSec[idxKey] = (examState.perQuestionTimeSec[idxKey] || 0) + elapsedSec;
  activeQEnterMs = Date.now();
}

function renderWatermark() {
  const layer = document.getElementById("guestWatermarkLayer");
  if (!layer || !examState?.watermark) return;
  const text = `${examState.watermark.label || "Student"} · ${examState.watermark.code || "EXAM"}`;
  const cells = Array.from({ length: 18 }, () =>
    `<div class="font-mono text-sm font-bold text-ink -rotate-30 whitespace-nowrap">${escapeHtml(text)}</div>`
  ).join("");
  layer.innerHTML = `<div class="grid grid-cols-3 gap-16 p-8 w-full h-full">${cells}</div>`;
}

function renderExamQuestion() {
  if (!examState) return;
  const q = examState.questions[examState.currentIndex];
  if (!q) return;
  const idxKey = String(examState.currentIndex);

  document.getElementById("arenaProgressLabel").textContent = `Q${examState.currentIndex + 1} / ${examState.questions.length}`;
  document.getElementById("arenaViolationChip").textContent = `Strikes: ${examState.violationsCount}/${TEACHER_VIOLATION_MAX_STRIKES}`;

  const meta = `${q.subject} · ${q.topic}${q.difficulty ? ` · ${q.difficulty}` : ""}`;
  document.getElementById("arenaQMeta").textContent = meta;

  const markBtn = document.getElementById("arenaMarkBtn");
  const isMarked = Boolean(examState.marked[idxKey]);
  markBtn.className = isMarked
    ? "border border-ink bg-ink text-paper px-2.5 py-1 font-label text-[10px] uppercase cursor-pointer"
    : "border border-ink bg-paper text-ink px-2.5 py-1 font-label text-[10px] uppercase cursor-pointer";

  const qTextEl = document.getElementById("arenaQText");
  qTextEl.innerHTML = formatMathText(q.question || "");
  renderScienceContentInContainer(qTextEl);

  const optHost = document.getElementById("arenaOptionsHost");
  const curAns = String(examState.answers[idxKey] ?? "");

  if (q.type === "NUMERICAL") {
    optHost.innerHTML = `
      <label class="flex flex-col gap-1 max-w-xs border border-ink bg-paper p-md">
        <span class="font-label text-[10px] uppercase font-semibold text-pencil">Numeric Answer</span>
        <input id="arenaNumericInput" type="text" value="${escapeHtml(curAns)}" placeholder="Enter number..." class="border border-ink bg-white px-3 py-2 font-mono text-sm text-ink" />
      </label>`;
    document.getElementById("arenaNumericInput")?.addEventListener("input", (e) => {
      const val = e.target.value.trim();
      if (val) examState.answers[idxKey] = val;
      else delete examState.answers[idxKey];
      renderPalette();
    });
  } else {
    const selectedLetters = curAns.split(",").map((s) => s.trim()).filter(Boolean);
    optHost.innerHTML = (q.options || [])
      .map((optText, oIdx) => {
        const letter = OPTION_LETTERS[oIdx] || String(oIdx + 1);
        const active = selectedLetters.includes(letter);
        return `
          <button type="button" data-pick-opt="${letter}"
            class="w-full text-left border-2 p-md flex items-start gap-3 transition-colors cursor-pointer ${
              active ? "border-ink bg-ink text-paper" : "border-ink bg-paper text-ink hover:bg-white"
            }">
            <span class="font-mono text-xs font-bold border px-1.5 py-0.5 shrink-0 ${active ? "border-paper" : "border-ink"}">${letter}</span>
            <span class="font-body text-sm flex-1 arena-opt-math">${formatMathText(optText)}</span>
          </button>`;
      })
      .join("");

    optHost.querySelectorAll(".arena-opt-math").forEach((el) => renderScienceContentInContainer(el));
    optHost.querySelectorAll("[data-pick-opt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const letter = btn.dataset.pickOpt;
        if (q.type === "MCQ_MULTIPLE") {
          const curSet = new Set(String(examState.answers[idxKey] || "").split(",").filter(Boolean));
          if (curSet.has(letter)) curSet.delete(letter);
          else curSet.add(letter);
          const next = [...curSet].sort().join(",");
          if (next) examState.answers[idxKey] = next;
          else delete examState.answers[idxKey];
        } else {
          examState.answers[idxKey] = letter;
        }
        renderExamQuestion();
        renderPalette();
      });
    });
  }

  document.getElementById("arenaPrevBtn").disabled = examState.currentIndex === 0;
  document.getElementById("arenaNextBtn").disabled = examState.currentIndex >= examState.questions.length - 1;
}

function renderPalette() {
  const pal = document.getElementById("arenaPalette");
  if (!pal || !examState) return;
  pal.innerHTML = examState.questions
    .map((_q, i) => {
      const k = String(i);
      const answered = Boolean(examState.answers[k]);
      const marked = Boolean(examState.marked[k]);
      const active = i === examState.currentIndex;
      let cls = "border border-ink bg-white text-ink";
      if (answered) cls = "border border-emerald bg-emerald text-white";
      if (marked) cls = "border border-jeeblue bg-jeeblue text-white";
      if (active) cls += " ring-2 ring-ink font-bold";
      return `<button type="button" data-pal-idx="${i}" class="py-1.5 font-mono text-xs cursor-pointer ${cls}">${i + 1}</button>`;
    })
    .join("");

  pal.querySelectorAll("[data-pal-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      recordCurrentQuestionTime();
      examState.currentIndex = Number(btn.dataset.palIdx);
      renderExamQuestion();
      renderPalette();
    });
  });
}

async function runSync({ urgent = false, pendingViolations = [] } = {}) {
  if (!examState || submitInFlight || (syncInFlight && !urgent)) return;
  syncInFlight = true;
  recordCurrentQuestionTime();
  examState.seq += 1;
  const seq = examState.seq;

  try {
    const res = await fetch("/api/teacher/teacher-exam-sync", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Teacher-Attempt-Token": examState.attemptToken,
      },
      body: JSON.stringify({
        sessionId: examState.sessionId,
        testId: examState.testId,
        seq,
        answers: examState.answers,
        marked: examState.marked,
        perQuestionTimeSec: examState.perQuestionTimeSec,
        violations: pendingViolations.length > 0 ? { events: pendingViolations } : undefined,
      }),
    });
    const data = await res.json();
    if (res.ok && data?.autoSubmitted) {
      await markLocalSubmittedLock(shareCode, {
        resultToken: data.resultToken,
        resultsReleaseAt: data.resultsReleaseAt,
      });
      saveLocalPersonalReview(data.resultToken, examState);
      showSubmittedScreen({
        resultsReleaseAt: data.resultsReleaseAt,
        resultToken: data.resultToken,
        title: examState.title,
      });
      return;
    }
    if (res.ok && data?.serverNowMs) {
      examState.serverNowMs = Number(data.serverNowMs);
      examState.perfEpochMs = performance.now();
      examState.deadlineAt = Number(data.deadlineAt || examState.deadlineAt);
      if (data.violations) examState.violationsCount = Number(data.violations.total || 0);
      renderExamQuestion();
    }
  } catch {
    // Retry next heartbeat interval cleanly
  } finally {
    syncInFlight = false;
  }
}

async function submitExamNow() {
  if (!examState || submitInFlight) return;
  submitInFlight = true;
  recordCurrentQuestionTime();
  examState.seq += 1;

  try {
    const res = await fetch("/api/teacher/teacher-exam-submit", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Teacher-Attempt-Token": examState.attemptToken,
      },
      body: JSON.stringify({
        sessionId: examState.sessionId,
        testId: examState.testId,
        seq: examState.seq,
        answers: examState.answers,
        perQuestionTimeSec: examState.perQuestionTimeSec,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error || "Submit failed. Try again.");
    }

    await markLocalSubmittedLock(shareCode, {
      resultToken: data.resultToken,
      resultsReleaseAt: data.resultsReleaseAt,
    });
    saveLocalPersonalReview(data.resultToken, examState);
    showSubmittedScreen({
      resultsReleaseAt: data.resultsReleaseAt,
      resultToken: data.resultToken,
      title: examState.title,
    });
  } catch (err) {
    submitInFlight = false;
    showToast(err?.message || "Could not submit exam. Retry now.", "error", 4000);
  }
}

function recordViolation(type) {
  if (!examState || submitInFlight) return;
  examState.violationsCount += 1;
  showToast(`Strict warning: ${type} detected (${examState.violationsCount}/${TEACHER_VIOLATION_MAX_STRIKES}).`, "error", 3200);
  document.getElementById("arenaViolationChip").textContent = `Strikes: ${examState.violationsCount}/${TEACHER_VIOLATION_MAX_STRIKES}`;
  runSync({ urgent: true, pendingViolations: [{ type, at: Date.now() }] });
}

function enterArena(sessionPayload, attemptToken) {
  examState = {
    attemptToken,
    sessionId: sessionPayload.sessionId,
    testId: sessionPayload.testId,
    title: sessionPayload.title || "Strict Assessment",
    deadlineAt: Number(sessionPayload.deadlineAt),
    serverNowMs: Number(sessionPayload.serverNowMs),
    perfEpochMs: performance.now(),
    seq: Number(sessionPayload.seq) || 0,
    questions: sessionPayload.questions || [],
    answers: sessionPayload.answers || {},
    marked: sessionPayload.marked || {},
    perQuestionTimeSec: sessionPayload.perQuestionTimeSec || {},
    violationsCount: Number(sessionPayload.violations?.total) || 0,
    watermark: sessionPayload.watermark,
    currentIndex: 0,
  };

  activeQEnterMs = Date.now();
  document.body.classList.add("strict-exam-active");
  showGuestView("guestExamArena");
  renderWatermark();
  renderExamQuestion();
  renderPalette();

  clearInterval(timerInterval);
  timerInterval = setInterval(() => {
    const remSec = Math.max(0, Math.ceil((examState.deadlineAt - computeServerAlignedNow()) / 1000));
    const timerEl = document.getElementById("arenaTimer");
    if (timerEl) timerEl.textContent = formatHms(remSec);
    if (remSec <= 0) {
      clearInterval(timerInterval);
      submitExamNow();
    }
  }, 500);

  const syncMs = Math.max(30, Number(sessionPayload.syncIntervalSec) || TEACHER_SYNC_INTERVAL_SEC) * 1000;
  clearInterval(syncInterval);
  syncInterval = setInterval(() => runSync(), syncMs);

  // Strict browser proctoring signals
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && examState && !submitInFlight) recordViolation("tabSwitch");
  });
  window.addEventListener("blur", () => {
    if (examState && !submitInFlight) recordViolation("blur");
  });
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && examState && !submitInFlight && sessionPayload.examMode === "strict") {
      recordViolation("fullscreenExit");
    }
  });
  window.addEventListener("beforeprint", (e) => {
    if (examState && !submitInFlight) {
      e.preventDefault();
      recordViolation("shortcut");
    }
  });
}

async function handleStartSubmit(ev) {
  ev?.preventDefault();
  const errEl = document.getElementById("joinFormError");
  errEl?.classList.add("hidden");
  const startBtn = document.getElementById("joinStartBtn");
  if (startBtn) startBtn.disabled = true;

  try {
    const res = await fetch("/api/teacher/teacher-exam-start", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: shareCode,
        name: document.getElementById("joinNameInput")?.value || "",
        email: document.getElementById("joinEmailInput")?.value || "",
        inviteCode: document.getElementById("joinInviteInput")?.value || inviteParam || "",
        pin: document.getElementById("joinPinInput")?.value || "",
        acceptedNotice: Boolean(document.getElementById("joinAcceptNoticeCb")?.checked),
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (data?.code === "ALREADY_ATTEMPTED") {
        await markLocalSubmittedLock(shareCode, { resultsReleaseAt: data.resultsReleaseAt });
        await loadJoinState();
        return;
      }
      throw new Error(data?.error || "Could not start test.");
    }

    document.documentElement.requestFullscreen?.().catch(() => {});
    enterArena(data.session, data.attemptToken);
  } catch (err) {
    if (errEl) {
      errEl.textContent = err?.message || "Could not start assessment.";
      errEl.classList.remove("hidden");
    }
  } finally {
    if (startBtn) startBtn.disabled = false;
  }
}

async function handleResumeActiveSession() {
  try {
    const res = await fetch("/api/teacher/teacher-exam-start", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: shareCode, acceptedNotice: true }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || "Could not resume session.");
    enterArena(data.session, data.attemptToken);
  } catch (err) {
    showToast(err?.message || "Could not resume session.", "error");
    await loadJoinState();
  }
}

async function loadJoinState() {
  clearInterval(waitCountdownInterval);
  showGuestView("guestLoading");

  const params = new URLSearchParams(window.location.search);
  shareCode = String(params.get("c") || "").trim().toUpperCase();
  inviteParam = String(params.get("i") || "").trim().toUpperCase();

  if (!shareCode) {
    showGuestView("guestError");
    document.getElementById("guestErrorMsg").textContent = "Missing share code (?c=...). Check the link sent by your teacher.";
    return;
  }

  try {
    const res = await fetch(
      `/api/teacher/test-join?code=${encodeURIComponent(shareCode)}${inviteParam ? `&i=${encodeURIComponent(inviteParam)}` : ""}`,
      { credentials: "include", cache: "no-store" }
    );
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error || "Test link not found or unavailable.");
    }

    joinPayload = data;
    const t = data.test || {};

    // Check local lock fallback if server said ready/resumable (note: server already checks HttpOnly cookie first!)
    const localLock = await readLocalSubmittedLock(shareCode);
    if (data.state === "already_submitted") {
      showGuestView("guestWaitState");
      document.getElementById("guestWaitIcon").textContent = "lock";
      document.getElementById("guestWaitBadge").textContent = "ONE ATTEMPT ONLY";
      document.getElementById("guestWaitTitle").textContent = "Already Submitted";
      document.getElementById("guestWaitDesc").textContent = `A submission from this device is already recorded for "${t.title}". Results release after ${fmtDateTime(data.resultsReleaseAt || t.resultsReleaseAt)}.`;
      const actEl = document.getElementById("guestWaitActions");
      actEl.innerHTML = localLock?.resultToken
        ? `<a href="${buildResultUrl(localLock.resultToken)}" class="paper-btn-primary text-xs">Check Result Page</a>`
        : "";
      return;
    }

    if (data.state === "resumable") {
      showGuestView("guestWaitState");
      document.getElementById("guestWaitIcon").textContent = "hourglass_top";
      document.getElementById("guestWaitBadge").textContent = "ACTIVE SESSION";
      document.getElementById("guestWaitTitle").textContent = `Resume: ${t.title}`;
      document.getElementById("guestWaitDesc").textContent = `Your active session is running (${formatHms(data.remainingSec)} remaining).`;
      document.getElementById("guestWaitActions").innerHTML =
        `<button type="button" id="resumeSessionBtn" class="paper-btn-primary text-xs">Resume Assessment</button>`;
      document.getElementById("resumeSessionBtn")?.addEventListener("click", handleResumeActiveSession);
      return;
    }

    if (data.state === "not_open_yet") {
      showGuestView("guestWaitState");
      document.getElementById("guestWaitIcon").textContent = "schedule";
      document.getElementById("guestWaitBadge").textContent = "SCHEDULED TEST";
      document.getElementById("guestWaitTitle").textContent = t.title || "Upcoming Test";
      document.getElementById("guestWaitDesc").textContent = `This test opens on ${fmtDateTime(t.opensAt)}.`;
      const cdEl = document.getElementById("guestWaitCountdown");
      cdEl.classList.remove("hidden");
      const offsetMs = Number(data.serverNowMs || Date.now()) - Date.now();
      waitCountdownInterval = setInterval(() => {
        const rem = Math.max(0, Math.ceil((t.opensAt - (Date.now() + offsetMs)) / 1000));
        cdEl.textContent = formatHms(rem);
        if (rem <= 0) {
          clearInterval(waitCountdownInterval);
          loadJoinState();
        }
      }, 1000);
      return;
    }

    if (data.state === "closed" || data.state === "full") {
      showGuestView("guestWaitState");
      document.getElementById("guestWaitIcon").textContent = "lock";
      document.getElementById("guestWaitBadge").textContent = data.state === "full" ? "CAPACITY REACHED" : "TEST CLOSED";
      document.getElementById("guestWaitTitle").textContent = t.title || "Test Closed";
      document.getElementById("guestWaitDesc").textContent =
        data.state === "full"
          ? "Maximum student attempts reached for this test."
          : `Submission window closed at ${fmtDateTime(t.closesAt)}.`;
      document.getElementById("guestWaitActions").innerHTML = localLock?.resultToken
        ? `<a href="${buildResultUrl(localLock.resultToken)}" class="paper-btn-primary text-xs">Open Your Result Link</a>`
        : "";
      return;
    }

    // Ready state -> populate join form
    showGuestView("guestJoinCard");
    document.getElementById("joinExamBadge").textContent = String(t.exam || "EXAM").toUpperCase();
    document.getElementById("joinTeacherMeta").textContent = `${t.teacherName || "Educator"}${t.teacherInstitute ? ` · ${t.teacherInstitute}` : ""}`;
    document.getElementById("joinTitle").textContent = t.title || "Classroom Assessment";
    document.getElementById("joinMetrics").textContent = `${t.questionCount} Questions · ${t.maxMarks} Marks · ${t.durationMin} Minutes · Closes ${fmtDateTime(t.closesAt)}`;

    const instrBox = document.getElementById("joinInstructionsBox");
    if (t.instructions) {
      instrBox.classList.remove("hidden");
      document.getElementById("joinInstructionsText").textContent = t.instructions;
    } else {
      instrBox.classList.add("hidden");
    }

    const access = data.access || {};
    const nameIn = document.getElementById("joinNameInput");
    const emailIn = document.getElementById("joinEmailInput");
    if (access.prefilledName) {
      nameIn.value = access.prefilledName;
      nameIn.readOnly = true;
    }
    if (access.requiresInvite) {
      emailIn.required = false;
      emailIn.placeholder = "Optional (invite already linked)";
    } else {
      emailIn.required = true;
    }

    const extras = document.getElementById("joinAccessExtras");
    const invGrp = document.getElementById("joinInviteGroup");
    const pinGrp = document.getElementById("joinPinGroup");
    extras.classList.toggle("hidden", !access.requiresInvite && !access.requiresPin);
    invGrp.classList.toggle("hidden", !access.requiresInvite);
    pinGrp.classList.toggle("hidden", !access.requiresPin);
    if (access.requiresInvite && inviteParam) {
      document.getElementById("joinInviteInput").value = inviteParam;
    }
  } catch (err) {
    showGuestView("guestError");
    document.getElementById("guestErrorMsg").textContent = err?.message || "Could not load test details.";
  }
}

function initGuestExamPage() {
  initTheme("guestThemeBtn");
  document.getElementById("guestRetryBtn")?.addEventListener("click", loadJoinState);
  document.getElementById("guestStartForm")?.addEventListener("submit", handleStartSubmit);

  document.getElementById("arenaPrevBtn")?.addEventListener("click", () => {
    if (!examState || examState.currentIndex <= 0) return;
    recordCurrentQuestionTime();
    examState.currentIndex -= 1;
    renderExamQuestion();
    renderPalette();
  });
  document.getElementById("arenaNextBtn")?.addEventListener("click", () => {
    if (!examState || examState.currentIndex >= examState.questions.length - 1) return;
    recordCurrentQuestionTime();
    examState.currentIndex += 1;
    renderExamQuestion();
    renderPalette();
  });
  document.getElementById("arenaClearBtn")?.addEventListener("click", () => {
    if (!examState) return;
    delete examState.answers[String(examState.currentIndex)];
    renderExamQuestion();
    renderPalette();
  });
  document.getElementById("arenaMarkBtn")?.addEventListener("click", () => {
    if (!examState) return;
    const k = String(examState.currentIndex);
    if (examState.marked[k]) delete examState.marked[k];
    else examState.marked[k] = true;
    renderExamQuestion();
    renderPalette();
  });
  document.getElementById("arenaFsBtn")?.addEventListener("click", () => {
    document.documentElement.requestFullscreen?.().catch(() => {});
  });
  document.getElementById("arenaFinishBtn")?.addEventListener("click", () => {
    submitExamNow();
  });

  loadJoinState();
}

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", initGuestExamPage);
}

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { UX_STRINGS } from "../js/ux-strings.js";
import {
  openAccessibleModal,
  createDraftBackupStore,
  renderEmptyState,
  renderNoResultsState,
  renderLoadingSkeleton,
  renderErrorState,
  renderPermissionDeniedState,
  renderStaleDataBar,
  retryWithBackoff,
} from "../js/ui-states.js";
import { renderStepper } from "../js/ui.js";
import { safeBuildQrSvgString } from "../teacher/js/teacher-qr.js";
import { parseQuestionsCsv } from "../teacher/js/teacher-csv.js";

function createFakeEl() {
  const attrs = new Map();
  const listeners = new Map();
  let html = "";
  const classes = new Set();
  const fakeChild = {
    addEventListener(evt, fn) {
      listeners.set(evt, fn);
    },
    click() {
      const fn = listeners.get("click");
      if (fn) fn();
    },
  };
  return {
    attrs,
    classList: {
      add(...items) { items.forEach((x) => classes.add(x)); },
      remove(...items) { items.forEach((x) => classes.delete(x)); },
      contains(x) { return classes.has(x); },
    },
    set className(val) {
      classes.clear();
      String(val || "").split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    get className() {
      return [...classes].join(" ");
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    replaceChildren() { html = ""; },
    set innerHTML(v) { html = String(v); },
    get innerHTML() { return html; },
    querySelector(_sel) { return fakeChild; },
    triggerClick() { fakeChild.click(); },
  };
}

test("UX_STRINGS.p1 defines complete non-empty microcopy with no leaked API keys", () => {
  assert.ok(UX_STRINGS.p1.empty.defaultTitle);
  assert.ok(UX_STRINGS.p1.noResults.clearLabel === "Clear filters");
  assert.ok(UX_STRINGS.p1.permissionDenied.ownerTitle);
  assert.match(UX_STRINGS.p1.partialSuccess.genTitle(18, 30), /18 of 30/);
  assert.match(UX_STRINGS.p1.partialSuccess.csvSummary(4, 2), /Imported 4/);
  assert.match(UX_STRINGS.p1.cancelled.bodyQuotaUsed, /quota/i);
  assert.match(UX_STRINGS.p1.background.keepOpen, /Keep this tab open/i);
  assert.match(UX_STRINGS.p1.download.qrTooLarge, /QR code/i);

  const root = process.cwd();
  for (const rel of ["js/ux-strings.js", "js/ui-states.js", "js/api.js", "js/ui.js"]) {
    const raw = fs.readFileSync(path.join(root, rel), "utf8");
    assert.equal(raw.includes("AIza"), false, `${rel} must not contain AIza literal`);
  }
});

test("openAccessibleModal safe null handle exposes both close() function and .close method", () => {
  const handle = openAccessibleModal(null);
  assert.equal(typeof handle, "function");
  assert.equal(typeof handle.close, "function");
  assert.doesNotThrow(() => handle());
  assert.doesNotThrow(() => handle.close());
});

test("createDraftBackupStore exposes load() alias and strips secrets", () => {
  const mem = new Map();
  const prevWindow = globalThis.window;
  globalThis.window = {
    sessionStorage: {
      setItem(k, v) { mem.set(k, String(v)); },
      getItem(k) { return mem.get(k) ?? null; },
      removeItem(k) { mem.delete(k); },
    },
  };
  try {
    const store = createDraftBackupStore("p1_test");
    store.save({ title: "Physics Mock", apiKey: "secret-key", token: "tok", nested: { password: "pw", count: 5 } });
    const loaded = store.load();
    assert.equal(loaded.title, "Physics Mock");
    assert.equal(loaded.count, undefined);
    assert.equal(loaded.nested.count, 5);
    assert.equal("apiKey" in loaded, false);
    assert.equal("token" in loaded, false);
    assert.equal("password" in loaded.nested, false);
    store.clear();
    assert.equal(store.load(), null);
  } finally {
    globalThis.window = prevWindow;
  }
});

test("renderEmptyState vs renderNoResultsState render distinct UX states and invoke Clear filters", () => {
  const emptyEl = createFakeEl();
  renderEmptyState(emptyEl, {
    title: "Nothing here yet",
    body: "Start a mock test.",
    actionLabel: "Take test",
    actionHref: "/practice.html",
    withMascot: true,
  });
  assert.match(emptyEl.innerHTML, /Nothing here yet/);
  assert.match(emptyEl.innerHTML, /<svg/);
  assert.equal(emptyEl.attrs.has("aria-busy"), false);

  const noResEl = createFakeEl();
  let cleared = false;
  renderNoResultsState(noResEl, {
    query: "Optics",
    filters: ["Exam: JEE"],
    onClear: () => { cleared = true; },
  });
  assert.match(noResEl.innerHTML, /Optics/);
  assert.match(noResEl.innerHTML, /Exam: JEE/);
  assert.match(noResEl.innerHTML, /Clear filters/);
  noResEl.triggerClick();
  assert.equal(cleared, true);
});

test("renderLoadingSkeleton sets aria-busy and sr-only status; renderErrorState sets role=alert", () => {
  const el = createFakeEl();
  renderLoadingSkeleton(el, { label: "Loading results...", rows: 2, variant: "table" });
  assert.equal(el.getAttribute("aria-busy"), "true");
  assert.match(el.innerHTML, /Loading results\.\.\./);
  assert.match(el.innerHTML, /motion-safe:animate-pulse/);

  let retried = false;
  renderErrorState(el, {
    title: "Load failed",
    body: "Please retry.",
    onRetry: () => { retried = true; },
  });
  assert.equal(el.attrs.has("aria-busy"), false);
  assert.match(el.innerHTML, /role="alert"/);
  assert.match(el.innerHTML, /Load failed/);
  el.triggerClick();
  assert.equal(retried, true);
});

test("renderPermissionDeniedState adapts to 401 vs 403 ownership vs suspension", () => {
  const el = createFakeEl();
  renderPermissionDeniedState(el, { err: { status: 401 } });
  assert.match(el.innerHTML, /Sign in to continue/);

  renderPermissionDeniedState(el, { err: { status: 403, message: "Only owner can open this test." } });
  assert.match(el.innerHTML, /Restricted to test owner/);

  renderPermissionDeniedState(el, { err: { status: 403, message: "Account suspended by admin" } });
  assert.match(el.innerHTML, /Teacher access paused/);
});

test("renderStaleDataBar formats timestamp cleanly and wires manual refresh", () => {
  const el = createFakeEl();
  let refreshed = false;
  renderStaleDataBar(el, {
    fetchedAt: Date.now() - 8 * 60 * 1000,
    onRefresh: () => { refreshed = true; },
  });
  assert.match(el.innerHTML, /Updated 8 min ago/);
  assert.match(el.innerHTML, /Cached view/);
  assert.match(el.innerHTML, /Refresh/);
  el.triggerClick();
  assert.equal(refreshed, true);
});

test("retryWithBackoff retries transient 503 failures and stops on AbortSignal", async () => {
  let attempts = 0;
  const val = await retryWithBackoff(
    async () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error("busy");
        err.status = 503;
        throw err;
      }
      return "ok";
    },
    { maxAttempts: 4, baseDelayMs: 5 }
  );
  assert.equal(val, "ok");
  assert.equal(attempts, 3);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    retryWithBackoff(async () => "never", { maxAttempts: 3, baseDelayMs: 5, signal: ac.signal }),
    (err) => err.name === "AbortError"
  );
});

test("renderStepper renders responsive grids, measured progress bar, and Stop generation callback", () => {
  const el = createFakeEl();
  let cancelled = false;
  renderStepper(el, 1, {
    steps: ["Selecting", "Generating", "Verifying", "Ready"],
    progressPct: 45,
    progressText: "9 of 20 ready",
    noteText: UX_STRINGS.p1.background.keepOpen,
    onCancel: () => { cancelled = true; },
    cancelLabel: "Stop generation",
  });
  assert.match(el.innerHTML, /role="progressbar"/);
  assert.match(el.innerHTML, /aria-valuenow="45"/);
  assert.match(el.innerHTML, /9 of 20 ready/);
  assert.match(el.innerHTML, /Keep this tab open/);
  assert.match(el.innerHTML, /Stop generation/);
  assert.match(el.innerHTML, /sm:grid-cols-4/);
});

test("safeBuildQrSvgString handles normal URLs and rejects >106-byte payloads without throwing", () => {
  const okRes = safeBuildQrSvgString("https://paper.ai/t/?c=ABC123DEF45");
  assert.equal(okRes.ok, true);
  assert.match(okRes.svg, /^<svg/);

  const longRes = safeBuildQrSvgString("https://paperaitestgenerator.vercel.app/t/?c=" + "X".repeat(120));
  assert.equal(longRes.ok, false);
  assert.match(longRes.error, /exceeds|QR/i);
});

test("parseQuestionsCsv separates imported valid questions from skipped row warnings", () => {
  const csv = [
    "question,optionA,optionB,optionC,optionD,correctAnswer,type,subject,topic",
    '"Find derivative of x^2","x","2x","x^2","2",B,MCQ_SINGLE,Maths,Derivatives',
    '"","only one opt","","","",A,MCQ_SINGLE,Physics,Kinematics',
  ].join("\n");
  const { questions, warnings } = parseQuestionsCsv(csv);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].topic, "Derivatives");
  assert.ok(warnings.length >= 1);
});

test("All three generator pages wire AbortController cancel + partial success retention", () => {
  const root = process.cwd();
  for (const rel of ["jee-generator.html", "neet-generator.html", "mht-cet-generator.html"]) {
    const raw = fs.readFileSync(path.join(root, rel), "utf8");
    assert.match(raw, /new AbortController\(\)/, `${rel} must create AbortController`);
    assert.match(raw, /usePartialReadyBtn/, `${rel} must offer Use X ready questions on partial failure`);
    assert.match(raw, /resetCancelledGenBtn/, `${rel} must offer clean reset after cancellation`);
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { renderMascot } from "../js/mascot.js";
import { initTheme } from "../js/ui.js";

const ALL_HTML_PAGES = [
  "index.html",
  "practice.html",
  "jee-generator.html",
  "neet-generator.html",
  "mht-cet-generator.html",
  "notebook.html",
  "progress.html",
  "league.html",
  "profile.html",
  "about.html",
  "feedback.html",
  "admin.html",
  "privacy.html",
  "terms.html",
  "history.html",
  "top-questions.html",
];

test("Phase 10 CSS covers dark mode variables, SMILES contrast, focus rings, reduced motion, and 1024px sidebar", () => {
  const css = fs.readFileSync("css/paper.css", "utf8");
  for (const required of [
    "body.dark",
    "--paper-bg: #0B131E",
    "--paper-surface: #121E2D",
    "--paper-text: #E2E8F0",
    ".bg-paper\\/95",
    ".bg-gray-100",
    ".bg-ink\\/80",
    ".smiles-container",
    ":focus-visible",
    ".option-label:focus-within",
    "@media (prefers-reduced-motion: reduce)",
    "@media (min-width: 1024px)",
    "body.has-desktop-sidebar",
    "overflow-x: hidden",
  ]) {
    assert.ok(css.includes(required), `css/paper.css missing ${required}`);
  }
});

test("Exam runtime UI provides accessible Palette modal, Escape/P shortcuts, and desktop sidebar", () => {
  const ui = fs.readFileSync("js/ui.js", "utf8");
  for (const required of [
    '"role", "dialog"',
    '"aria-modal", "true"',
    '"aria-labelledby", "examPaletteTitle"',
    'e.key === "Escape"',
    'e.key === "p"',
    "appDesktopSidebar",
    "paperOfflineBanner",
    "paletteSubmitBtn",
  ]) {
    assert.ok(ui.includes(required), `js/ui.js missing ${required}`);
  }
});

test("Section 9 final acceptance sweep across all 14 HTML and JS files", () => {
  for (const h of ALL_HTML_PAGES) {
    const html = fs.readFileSync(h, "utf8");
    assert.ok(!html.includes("AIza"), `${h} must not contain hardcoded Google API keys`);
    assert.ok(!html.includes("generativelanguage.googleapis.com"), `${h} must not call Gemini directly from browser`);
    assert.ok(!html.includes("data-design-text-token"), `${h} must strip Stitch export attributes`);
    assert.ok(!html.includes("tailwind.config ="), `${h} must use shared js/tailwind-config.js`);
    if (h !== "history.html") {
      assert.ok(html.includes('name="viewport"'), `${h} must declare viewport meta`);
      assert.ok(html.includes("css/paper.css"), `${h} must load css/paper.css`);
      assert.ok(html.includes("js/tailwind-config.js"), `${h} must load js/tailwind-config.js`);
      assert.ok(html.includes("initTheme"), `${h} must initialize shared dark mode toggle`);
    }
  }

  function walkJs(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkJs(p));
      else if (entry.isFile() && entry.name.endsWith(".js")) out.push(p);
    }
    return out;
  }

  for (const filePath of walkJs("js")) {
    const src = fs.readFileSync(filePath, "utf8");
    assert.ok(!src.includes("generativelanguage.googleapis.com"), `${filePath} must not contain direct Gemini API URLs`);
    assert.ok(!src.includes("GEMINI_API_KEY"), `${filePath} must not reference GEMINI_API_KEY`);
    if (path.basename(filePath) !== "firebase-init.js") {
      assert.ok(!src.includes("AIza"), `${filePath} must not contain hardcoded Google API keys`);
    }
  }
});

test("renderMascot supports both string state+opts calls and container+state calls", () => {
  const svgIdle = renderMascot("idle", { size: 76 });
  assert.ok(svgIdle.startsWith("<svg") && svgIdle.includes('width="76"'));
  const svgCeleb = renderMascot("celebrate", { size: 96 });
  assert.ok(svgCeleb.includes('viewBox="0 0 96 96"'));
  const box = { innerHTML: "" };
  renderMascot(box, "waving");
  assert.ok(box.innerHTML.startsWith("<svg"));
});

test("initTheme safely resolves string element IDs and generator pages pass the DOM button", () => {
  const prevDoc = globalThis.document;
  const prevStorage = globalThis.localStorage;
  try {
    const classSet = new Set();
    let clicked = null;
    const fakeBtn = {
      textContent: "",
      dataset: {},
      addEventListener(evt, fn) {
        if (evt === "click") clicked = fn;
      },
    };
    const makeClassList = () => ({
      toggle(cls, force) {
        if (force === undefined) {
          if (classSet.has(cls)) classSet.delete(cls);
          else classSet.add(cls);
        } else if (force) {
          classSet.add(cls);
        } else {
          classSet.delete(cls);
        }
      },
      contains(cls) {
        return classSet.has(cls);
      },
    });
    const fakeStore = new Map();
    globalThis.localStorage = {
      getItem: (k) => fakeStore.get(k) ?? null,
      setItem: (k, v) => fakeStore.set(k, String(v)),
    };
    globalThis.document = {
      body: { classList: makeClassList() },
      documentElement: { classList: makeClassList() },
      getElementById: (id) => (id === "themeToggleBtn" ? fakeBtn : null),
    };

    assert.doesNotThrow(() => initTheme("themeToggleBtn"));
    assert.equal(fakeBtn.textContent, "🌙 DARK");
    clicked();
    assert.equal(classSet.has("dark"), true);
    assert.equal(fakeBtn.textContent, "☀️ LIGHT");
  } finally {
    globalThis.document = prevDoc;
    globalThis.localStorage = prevStorage;
  }

  for (const gen of ["jee-generator.html", "neet-generator.html", "mht-cet-generator.html"]) {
    const html = fs.readFileSync(gen, "utf8");
    assert.ok(
      html.includes('initTheme(document.getElementById("themeToggleBtn"))'),
      `${gen} must pass DOM element to initTheme`
    );
  }
});

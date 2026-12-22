import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  sanitizeSmiles,
  repairCondensedSmiles,
  buildSmilesCandidates,
  formatMathText,
} from "../js/ui.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("sanitizeSmiles preserves closing atom brackets and normalizes unicode bonds", () => {
  assert.equal(sanitizeSmiles("c1ccc([N+](=O)[O-])cc1"), "c1ccc([N+](=O)[O-])cc1");
  assert.equal(sanitizeSmiles("[SMILES: CC(=O)[O-]]"), "CC(=O)[O-]");
  assert.equal(sanitizeSmiles("CH3−CH═CH2"), "CH3-CH=CH2");
  assert.equal(sanitizeSmiles("CH≡CH"), "CH#CH");
});

test("repairCondensedSmiles fixes LLM condensed hydrogens without corrupting halogens or brackets", () => {
  assert.equal(repairCondensedSmiles("CH#CCH(C=C)CC"), "C#CC(C=C)CC");
  assert.equal(repairCondensedSmiles("CH3-CH=CH-CH3"), "C-C=C-C");
  assert.equal(repairCondensedSmiles("CH3-COOH"), "C-C(=O)O");
  assert.equal(repairCondensedSmiles("CH3-CH2-CHO"), "C-C-C=O");
  assert.equal(repairCondensedSmiles("C6H5-NO2"), "c1ccccc1-[N+](=O)[O-]");
  assert.equal(repairCondensedSmiles("CH3-CH(Cl)-Br"), "C-C(Cl)-Br");
  assert.equal(repairCondensedSmiles("[NH4+].[CH3]C(=O)[O-]"), "[NH4+].[CH3]C(=O)[O-]");

  const cands = buildSmilesCandidates("CH#CCH(C=C)CC");
  assert.deepEqual(cands, ["CH#CCH(C=C)CC", "C#CC(C=C)CC"]);
});

test("formatMathText extracts nested bracketed SMILES without truncation and avoids invalid block divs", () => {
  const nitro = formatMathText("Identify [SMILES: c1ccc([N+](=O)[O-])cc1] product");
  assert.ok(nitro.includes('data-smiles="c1ccc([N+](=O)[O-])cc1"'), `Unexpected output: ${nitro}`);
  assert.ok(!nitro.includes("(=O)[O-])cc1]"), "Nested bracketed SMILES leaked past tag");
  assert.ok(nitro.includes('<span class="smiles-container'), "Expected inline-valid .smiles-container span");

  const wrappedLatex = formatMathText(String.raw`\text{[SMILES: C#CC(C=C)CC]}`);
  assert.ok(wrappedLatex.includes('data-smiles="C#CC(C=C)CC"'));
  assert.ok(!wrappedLatex.includes("}"), `Leftover brace in: ${wrappedLatex}`);
});

test("All chemistry-capable student pages load SmilesDrawer 2.4.1 and valid question containers", () => {
  for (const page of [
    "jee-generator.html",
    "neet-generator.html",
    "mht-cet-generator.html",
    "notebook.html",
    "top-questions.html",
  ]) {
    const html = fs.readFileSync(path.join(ROOT, page), "utf8");
    assert.ok(
      html.includes("smiles-drawer@2.4.1/dist/smiles-drawer.min.js"),
      `${page} should load smiles-drawer@2.4.1`
    );
  }

  for (const genPage of ["jee-generator.html", "neet-generator.html", "mht-cet-generator.html"]) {
    const html = fs.readFileSync(path.join(ROOT, genPage), "utf8");
    assert.ok(
      !/<p[^>]*>\s*<span[^>]*>Q\$\{String\(displayNum\)/.test(html),
      `${genPage} should wrap question text in <div> instead of <p> so block diagrams/SMILES stay valid`
    );
  }
});

test("prompts.js specifies implicit-H Daylight SMILES rules across all exams", () => {
  const prompts = fs.readFileSync(path.join(ROOT, "api/_lib/prompts.js"), "utf8");
  const matches = prompts.match(/ORGANIC CHEMISTRY SMILES:/g) || [];
  assert.equal(matches.length, 3, "Expected explicit SMILES rule in JEE, NEET, and MHT-CET system prompts");
});

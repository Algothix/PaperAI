#!/usr/bin/env node
/**
 * Standalone off-peak Question Bank pre-warming CLI for Paper AI.
 * NEVER imported by Vercel API routes or browser js/ modules.
 *
 * Defaults to --dry-run (zero live AI calls, zero Firestore writes).
 *
 * Usage:
 *   node scripts/prewarm-bank.mjs --dry-run
 *   node scripts/prewarm-bank.mjs --target 30 --batch 5 --delay-ms 12000 --chapters ./chapters.json --live
 *
 * Environment variables required only with --live:
 *   FIREBASE_SERVICE_ACCOUNT_B64, GROQ_API_KEY (and/or GEMINI_API_KEY)
 */
import fs from "node:fs";
import path from "node:path";
import { callGemini } from "../api/_lib/gemini.js";

import { resolveBankKey, buildScopedChapterKey } from "../api/_lib/exam-patterns.js";

function localBuildChapterKey(examOrCfg, classStd, subject, topic, paper = null) {
  const bk = typeof examOrCfg === "object" ? resolveBankKey(examOrCfg) : resolveBankKey({ exam: examOrCfg, paper });
  return buildScopedChapterKey(bk, classStd, subject, topic);
}
import {
  getSystemPrompt,
  getResponseSchema,
  getDefaultTemperature,
  buildGenerationPrompt,
  normalizeQuestions,
  VERIFY_RESPONSE_SCHEMA,
  getVerifySystemPrompt,
  buildVerificationPrompt,
  answersMatch,
} from "../api/_lib/prompts.js";

const DEFAULT_CHAPTERS = [
  { exam: "jee", classStd: "12", subject: "Physics", topic: "Electric Charges & Fields", difficulty: "Standard JEE level" },
  { exam: "jee", classStd: "12", subject: "Chemistry", topic: "Solutions", difficulty: "Standard JEE level" },
  { exam: "jee", classStd: "12", subject: "Maths", topic: "Matrices", difficulty: "Standard JEE level" },
  { exam: "neet", classStd: "Class 12th", subject: "Botany", topic: "Molecular Basis of Inheritance", difficulty: "Standard NTA NEET Level (NCERT Based)" },
  { exam: "mhtcet", classStd: "Class 12th", subject: "Physics", topic: "Rotational Dynamics", difficulty: "Standard MHT-CET Level" },
];

function parseArgs(argv) {
  const opts = {
    dryRun: true,
    target: 30,
    batchSize: 5,
    delayMs: 12000,
    chaptersPath: "",
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--live") opts.dryRun = false;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--target" && argv[i + 1]) opts.target = Math.max(1, Math.min(200, Number(argv[++i]) || 30));
    else if (a === "--batch" && argv[i + 1]) opts.batchSize = Math.max(1, Math.min(10, Number(argv[++i]) || 5));
    else if (a === "--delay-ms" && argv[i + 1]) opts.delayMs = Math.max(1000, Number(argv[++i]) || 12000);
    else if (a === "--chapters" && argv[i + 1]) opts.chaptersPath = argv[++i];
  }
  return opts;
}

function loadChapters(chaptersPath) {
  if (!chaptersPath) return DEFAULT_CHAPTERS;
  const raw = fs.readFileSync(path.resolve(chaptersPath), "utf8");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("--chapters JSON file must contain an array of { exam, classStd, subject, topic }.");
  return parsed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function countVerifiedForChapter(db, chapterKey) {
  const snap = await db
    .collection("questionBank")
    .where("chapterKey", "==", chapterKey)
    .where("verified", "==", true)
    .limit(500)
    .get();
  return snap.size || snap.docs.length || 0;
}

async function main() {
  const opts = parseArgs(process.argv);
  const chapters = loadChapters(opts.chaptersPath);
  console.log(`[prewarm] mode=${opts.dryRun ? "DRY-RUN" : "LIVE"} chapters=${chapters.length} target=${opts.target} batch=${opts.batchSize} delayMs=${opts.delayMs}`);

  if (opts.dryRun) {
    for (const ch of chapters) {
      const ck = localBuildChapterKey(ch.exam, ch.classStd, ch.subject, ch.topic, ch.paper || (ch.exam === "jee" ? "main" : null));
      console.log(`  [dry-run] would check chapterKey="${ck}" and top up to ${opts.target} verified Qs (batch ${opts.batchSize})`);
    }
    console.log("[prewarm] Dry-run complete. Zero API calls or Firestore writes performed.");
    return;
  }

  const [{ getFirebaseAdmin }, { buildChapterKey, saveVerifiedQuestions }] = await Promise.all([
    import("../api/_lib/auth.js"),
    import("../api/_lib/bank.js"),
  ]);
  const { db } = getFirebaseAdmin();

  for (const ch of chapters) {
    const paperVal = ch.exam === "jee" ? (ch.paper === "advanced" ? "advanced" : "main") : null;
    const bankKey = resolveBankKey({ exam: ch.exam, paper: paperVal });
    const ck = buildChapterKey({ exam: ch.exam, paper: paperVal, bankKey }, ch.classStd, ch.subject, ch.topic);
    let current = await countVerifiedForChapter(db, ck);
    console.log(`[prewarm] ${ck}: ${current}/${opts.target} verified`);

    while (current < opts.target) {
      const need = Math.min(opts.batchSize, opts.target - current);
      const config = {
        exam: ch.exam,
        paper: paperVal,
        bankKey,
        classStd: ch.classStd,
        group: ch.group || (ch.exam === "mhtcet" ? "PCM" : null),
        subjects: { [ch.subject]: [ch.topic] },
        numQuestions: need,
        difficulty: ch.difficulty || "Moderate",
        mode: "normal",
      };
      const genPrompt = buildGenerationPrompt(config, {
        batchIndex: 0,
        totalBatches: 1,
        count: need,
        subjectCounts: { [ch.subject]: need },
      });
      const parsed = await callGemini(genPrompt, getResponseSchema(ch.exam), {
        keyMode: "shared",
        systemInstruction: getSystemPrompt(ch.exam),
        temperature: getDefaultTemperature(ch.exam),
        timeoutMs: 25000,
        maxRetries: 1,
        deadlineMs: 55000,
      });
      const candidates = normalizeQuestions(ch.exam, parsed?.questions || [], config);
      if (candidates.length === 0) {
        console.warn(`  [prewarm] ${ck}: empty normalized batch; stopping chapter.`);
        break;
      }

      await sleep(opts.delayMs);

      const verRes = await callGemini(buildVerificationPrompt(config, candidates), VERIFY_RESPONSE_SCHEMA, {
        keyMode: "shared",
        systemInstruction: getVerifySystemPrompt(ch.exam),
        temperature: 0.1,
        timeoutMs: 25000,
        maxRetries: 1,
        deadlineMs: 52000,
      });
      const results = Array.isArray(verRes?.results) ? verRes.results : [];
      const accepted = candidates.filter((q, idx) => {
        const v = results.find((r) => Number(r?.index) === idx);
        return v && String(v.verdict).toLowerCase() === "accept" && answersMatch(q, v.solvedAnswer);
      });

      if (accepted.length > 0) {
        await saveVerifiedQuestions(db, accepted, config);
        current += accepted.length;
        console.log(`  [prewarm] ${ck}: saved ${accepted.length}/${candidates.length} verified (now ${current}/${opts.target})`);
      } else {
        console.warn(`  [prewarm] ${ck}: 0/${candidates.length} passed verification.`);
      }

      await sleep(opts.delayMs);
    }
  }

  console.log("[prewarm] Complete.");
}

main().catch((err) => {
  console.error("[prewarm] Failed:", err?.message || err);
  process.exit(1);
});

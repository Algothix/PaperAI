#!/usr/bin/env node
/**
 * CLI importer for QBP JSON/JSONL question bank exports into Firestore.
 *
 * Usage:
 *   node scripts/import-qbp.mjs --file path/to/export.jsonl [--dry-run] [--target=question_variants|questions] [--exam jee_main] [--status pending_review]
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getFirebaseAdmin } from "../lib/pi/auth.js";
import { fromQbpRecord } from "../lib/pi/schemas.js";
import { batchImportQuestions, KB_COLLECTIONS } from "../lib/pi/kb.js";

function loadEnvLocal() {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [resolve(scriptDir, "..", ".env.local"), resolve(process.cwd(), ".env.local")];
  const envPath = candidates.find((p) => existsSync(p));
  if (!envPath) return;

  const raw = readFileSync(envPath, "utf8");
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const clean = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = clean.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = clean.slice(0, eqIdx).trim();
    if (!key || Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let val = clean.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1).replace(/\\n/g, "\n");
    } else {
      const commentIdx = val.indexOf(" #");
      if (commentIdx !== -1) val = val.slice(0, commentIdx).trim();
    }
    process.env[key] = val;
  }
}

function parseArgs(argv) {
  const args = {
    file: "",
    dryRun: false,
    examId: "jee_main",
    status: "pending_review",
    sourceName: "qbp_cli",
    target: KB_COLLECTIONS.QUESTION_VARIANTS,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--file" && argv[i + 1]) args.file = argv[++i];
    else if (k.startsWith("--file=")) args.file = k.slice("--file=".length);
    else if (k === "--dry-run") args.dryRun = true;
    else if (k === "--exam" && argv[i + 1]) args.examId = argv[++i];
    else if (k.startsWith("--exam=")) args.examId = k.slice("--exam=".length);
    else if (k === "--status" && argv[i + 1]) args.status = argv[++i];
    else if (k.startsWith("--status=")) args.status = k.slice("--status=".length);
    else if (k === "--source" && argv[i + 1]) args.sourceName = argv[++i];
    else if (k.startsWith("--source=")) args.sourceName = k.slice("--source=".length);
    else if (k === "--target" && argv[i + 1]) args.target = argv[++i];
    else if (k.startsWith("--target=")) args.target = k.slice("--target=".length);
  }
  args.target = args.target === KB_COLLECTIONS.QUESTIONS ? KB_COLLECTIONS.QUESTIONS : KB_COLLECTIONS.QUESTION_VARIANTS;
  return args;
}

function parseJsonOrJsonl(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed.questions)) return parsed.questions;
      if (Array.isArray(parsed.records)) return parsed.records;
      return [parsed];
    } catch {
      // Fall through to JSONL parsing
    }
  }

  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Invalid JSONL at line ${idx + 1}: ${err.message}`);
      }
    });
}

async function main() {
  loadEnvLocal();
  const args = parseArgs(process.argv);
  if (!args.file) {
    console.error("Usage: node scripts/import-qbp.mjs --file <path.json|path.jsonl> [--dry-run] [--target=question_variants|questions] [--exam jee_main] [--status pending_review]");
    process.exit(1);
  }

  const fullPath = resolve(args.file);
  const raw = await readFile(fullPath, "utf8");
  const rawRecords = parseJsonOrJsonl(raw);
  const normalized = rawRecords.map((rec) =>
    fromQbpRecord(rec, {
      examId: args.examId,
      publicationStatus: args.status,
      sourceName: args.sourceName,
      createdBy: "qbp_cli",
      updatedBy: "qbp_cli",
    })
  );

  console.log(`Parsed ${normalized.length} QBP record(s) from ${fullPath} (target=${args.target})`);

  if (args.dryRun) {
    const preview = await batchImportQuestions(null, normalized, {
      dryRun: true,
      target: args.target,
      defaultExamId: args.examId,
      defaultBankType: "qbp_import",
      defaultStatus: args.status,
      sourceName: args.sourceName,
      actorUid: "qbp_cli",
    });
    console.log(
      `Dry-run summary: importable=${preview.count}, skipped=${preview.skipped.length}, rejectedRights=${preview.rejectedRights.length}`
    );
    const sample = preview.items[0] || normalized[0] || null;
    console.log("Dry-run enabled: skipping Firestore writes. Sample normalized record:");
    console.log(JSON.stringify(sample, null, 2));
    return;
  }

  const { db } = getFirebaseAdmin();
  const res = await batchImportQuestions(db, normalized, {
    dryRun: false,
    target: args.target,
    defaultExamId: args.examId,
    defaultBankType: "qbp_import",
    defaultStatus: args.status,
    sourceName: args.sourceName,
    actorUid: "qbp_cli",
  });

  console.log(
    `Imported ${res.committed} / ${res.count} record(s) into ${res.target} ` +
      `(skipped=${res.skipped.length}, rejectedRights=${res.rejectedRights.length}).`
  );
}

main().catch((err) => {
  console.error("import-qbp failed:", err?.message || err);
  process.exit(1);
});

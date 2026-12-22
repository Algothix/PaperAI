#!/usr/bin/env node
/**
 * Idempotent seed script for Paper AI Pi taxonomy collections:
 *   exams, subjects, chapters, syllabus_versions
 *
 * Usage:
 *   node scripts/seed-taxonomy.mjs [--dry-run] [--version 2026.1]
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTaxonomySeedPayload } from "../lib/shared/syllabus.js";
import { getFirebaseAdmin } from "../lib/pi/auth.js";

const MAX_BATCH = 400;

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
  const args = { dryRun: false, version: "2026.1" };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--dry-run") args.dryRun = true;
    else if (k === "--version" && argv[i + 1]) args.version = argv[++i];
    else if (k.startsWith("--version=")) args.version = k.slice("--version=".length);
  }
  return args;
}

async function commitDocs(db, collectionName, docs) {
  let written = 0;
  for (let i = 0; i < docs.length; i += MAX_BATCH) {
    const slice = docs.slice(i, i + MAX_BATCH);
    const batch = db.batch();
    for (const doc of slice) {
      batch.set(db.collection(collectionName).doc(doc.id), doc, { merge: true });
    }
    await batch.commit();
    written += slice.length;
  }
  return written;
}

async function main() {
  loadEnvLocal();
  const args = parseArgs(process.argv);
  const payload = buildTaxonomySeedPayload({ version: args.version });

  console.log(
    `Prepared taxonomy seed (v${args.version}): ` +
      `${payload.exams.length} exams, ${payload.subjects.length} subjects, ` +
      `${payload.chapters.length} chapters, ${payload.syllabusVersions.length} syllabus_versions`
  );

  if (args.dryRun) {
    console.log("Dry-run mode enabled: no Firestore writes performed.");
    return;
  }

  const { db } = getFirebaseAdmin();
  const counts = {
    exams: await commitDocs(db, "exams", payload.exams),
    subjects: await commitDocs(db, "subjects", payload.subjects),
    chapters: await commitDocs(db, "chapters", payload.chapters),
    syllabus_versions: await commitDocs(db, "syllabus_versions", payload.syllabusVersions),
  };

  console.log("Taxonomy seed complete:", JSON.stringify(counts));
}

main().catch((err) => {
  console.error("seed-taxonomy failed:", err?.message || err);
  process.exit(1);
});

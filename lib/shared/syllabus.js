/**
 * Canonical syllabus wrapper for the Paper AI Pi engine.
 * Reuses js/syllabus.js as the single source of truth for chapters and weightage tiers
 * across JEE Main, JEE Advanced, NEET UG, and MHT-CET.
 */

import {
  SYLLABUS,
  CHAPTER_WEIGHTAGE,
  getExamSyllabus as getLegacyExamSyllabus,
  getChapterWeightageLevel as getLegacyChapterWeightageLevel,
  listAllChaptersForExam as listLegacyChaptersForExam,
} from "../../js/syllabus.js";

export { SYLLABUS, CHAPTER_WEIGHTAGE };

export const CANONICAL_EXAM_IDS = Object.freeze([
  "jee_main",
  "jee_advanced",
  "neet_ug",
  "mht_cet",
]);

export const EXAM_METADATA = Object.freeze({
  jee_main: Object.freeze({
    id: "jee_main",
    legacyKey: "jee",
    paper: "main",
    name: "JEE Main",
    shortName: "JEE Main",
    body: "NTA",
    subjects: ["Physics", "Chemistry", "Maths"],
    questionTypes: ["MCQ_SINGLE", "NUMERICAL"],
    defaultDurationMin: 180,
    fullQuestionCount: 75,
    maxMarks: 300,
    syllabusVersion: "2026.1",
  }),
  jee_advanced: Object.freeze({
    id: "jee_advanced",
    legacyKey: "jee",
    paper: "advanced",
    name: "JEE Advanced",
    shortName: "JEE Adv",
    body: "IIT",
    subjects: ["Physics", "Chemistry", "Maths"],
    questionTypes: ["MCQ_SINGLE", "MCQ_MULTIPLE", "NUMERICAL"],
    defaultDurationMin: 180,
    fullQuestionCount: 54,
    maxMarks: 180,
    syllabusVersion: "2026.1",
  }),
  neet_ug: Object.freeze({
    id: "neet_ug",
    legacyKey: "neet",
    paper: "default",
    name: "NEET UG",
    shortName: "NEET",
    body: "NTA",
    subjects: ["Physics", "Chemistry", "Botany", "Zoology"],
    questionTypes: ["MCQ_SINGLE"],
    defaultDurationMin: 180,
    fullQuestionCount: 180,
    maxMarks: 720,
    syllabusVersion: "2026.1",
  }),
  mht_cet: Object.freeze({
    id: "mht_cet",
    legacyKey: "mhtcet",
    paper: "default",
    name: "MHT-CET",
    shortName: "MHT-CET",
    body: "State CET Cell",
    subjects: ["Physics", "Chemistry", "Maths", "Biology"],
    subjectsByGroup: Object.freeze({
      PCM: ["Physics", "Chemistry", "Maths"],
      PCB: ["Physics", "Chemistry", "Biology"],
    }),
    questionTypes: ["MCQ_SINGLE"],
    defaultDurationMin: 180,
    fullQuestionCount: 150,
    fullQuestionCountByGroup: Object.freeze({ PCM: 150, PCB: 200 }),
    maxMarks: 200,
    syllabusVersion: "2026.1",
  }),
});

export function slugifyTaxonomy(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 96);
}

export function normalizeExamId(raw, { paper = "" } = {}) {
  const s = String(raw || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  const p = String(paper || "").trim().toLowerCase();
  if (s === "jee_main" || s === "jeemain") return "jee_main";
  if (s === "jee_advanced" || s === "jee_adv" || s === "jeeadv" || s === "jeeadvanced") {
    return "jee_advanced";
  }
  if (s === "jee") {
    return p === "advanced" || p === "adv" ? "jee_advanced" : "jee_main";
  }
  if (s === "neet_ug" || s === "neetug" || s === "neet") return "neet_ug";
  if (s === "mht_cet" || s === "mhtcet" || s === "cet") return "mht_cet";
  return "";
}

export const canonicalizeExamId = normalizeExamId;

export function toLegacyExamKey(examId) {
  const canonical = normalizeExamId(examId);
  if (!canonical) return "jee";
  return EXAM_METADATA[canonical]?.legacyKey || "jee";
}

export function normalizeSubjectId(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (s === "math" || s === "maths" || s === "mathematics" || s.startsWith("math")) return "maths";
  if (s === "phy" || s === "physics" || s.startsWith("phys")) return "physics";
  if (s === "chem" || s === "chemistry" || s.startsWith("chem")) return "chemistry";
  if (s === "bot" || s === "botany" || s.startsWith("bot")) return "botany";
  if (s === "zoo" || s === "zoology" || s.startsWith("zoo")) return "zoology";
  if (s === "bio" || s === "biology" || s.startsWith("biol")) return "biology";
  return slugifyTaxonomy(raw);
}

export function subjectDisplayName(subjectIdOrName) {
  const id = normalizeSubjectId(subjectIdOrName);
  const map = {
    physics: "Physics",
    chemistry: "Chemistry",
    maths: "Maths",
    botany: "Botany",
    zoology: "Zoology",
    biology: "Biology",
  };
  return map[id] || String(subjectIdOrName || "").trim();
}

export const normalizeSubjectName = subjectDisplayName;

export function normalizeClassLevel(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "11" || s.includes("11")) return 11;
  if (s === "12" || s.includes("12")) return 12;
  return 12;
}

export function buildChapterId(examId, subjectId, chapterName) {
  const e = normalizeExamId(examId) || "jee_main";
  const s = normalizeSubjectId(subjectId) || "physics";
  const c = slugifyTaxonomy(chapterName);
  return `${e}__${s}__${c}`.slice(0, 120);
}

export function weightageTierToScore(tier) {
  const t = String(tier || "").trim().toLowerCase();
  if (t === "high") return 1.0;
  if (t === "low") return 0.3;
  return 0.6;
}

export function getExamMetadata(examId) {
  const canonical = normalizeExamId(examId);
  return canonical ? EXAM_METADATA[canonical] : null;
}

export function getExamSyllabus(examId) {
  const canonical = normalizeExamId(examId);
  if (!canonical) return null;
  return getLegacyExamSyllabus(toLegacyExamKey(canonical));
}

export function getChapterWeightage(examId, subject, chapter) {
  const canonical = normalizeExamId(examId);
  const legacyKey = toLegacyExamKey(canonical || examId);
  const tier = getLegacyChapterWeightageLevel(legacyKey, subjectDisplayName(subject), chapter);
  return {
    tier,
    score: weightageTierToScore(tier),
  };
}

export function getSubjectsForExam(examId, { group = "" } = {}) {
  const meta = getExamMetadata(examId);
  if (!meta) return [];
  if (meta.id === "mht_cet" && group) {
    const g = String(group).toUpperCase();
    if (meta.subjectsByGroup?.[g]) return [...meta.subjectsByGroup[g]];
  }
  return [...meta.subjects];
}

export function listChaptersForExam(examId, { subject = "", classLevel = null } = {}) {
  const canonical = normalizeExamId(examId);
  if (!canonical) return [];
  const legacyKey = toLegacyExamKey(canonical);
  const targetSubjId = subject ? normalizeSubjectId(subject) : "";
  const targetClass = classLevel !== null && classLevel !== undefined && classLevel !== ""
    ? normalizeClassLevel(classLevel)
    : null;

  return listLegacyChaptersForExam(legacyKey)
    .map((entry) => {
      const subjectId = normalizeSubjectId(entry.subject);
      const cls = normalizeClassLevel(entry.classLabel);
      const chapterId = buildChapterId(canonical, subjectId, entry.topic);
      return {
        id: chapterId,
        examId: canonical,
        legacyExamKey: legacyKey,
        subjectId,
        subjectName: entry.subject,
        chapterName: entry.topic,
        slug: slugifyTaxonomy(entry.topic),
        classLevel: cls,
        classLabel: entry.classLabel,
        weightageTier: entry.weightage,
        weightageScore: weightageTierToScore(entry.weightage),
      };
    })
    .filter((ch) => {
      if (targetSubjId && ch.subjectId !== targetSubjId) return false;
      if (targetClass !== null && ch.classLevel !== targetClass) return false;
      return true;
    });
}

export function findChapterByNameOrId(examId, subject, chapterQuery) {
  const q = String(chapterQuery || "").trim();
  if (!q) return null;
  const qSlug = slugifyTaxonomy(q);
  const chapters = listChaptersForExam(examId, { subject });
  return (
    chapters.find((c) => c.id === q) ||
    chapters.find((c) => c.chapterName.toLowerCase() === q.toLowerCase()) ||
    chapters.find((c) => c.slug === qSlug) ||
    null
  );
}

export function resolveCanonicalChapter(examId, subjectOrQuery, maybeQuery) {
  if (maybeQuery !== undefined) {
    return findChapterByNameOrId(examId, subjectOrQuery, maybeQuery);
  }
  return findChapterByNameOrId(examId, "", subjectOrQuery);
}

export function buildTaxonomySeedPayload({ version = "2026.1", nowIso = new Date().toISOString() } = {}) {
  const exams = [];
  const subjects = [];
  const chapters = [];
  const syllabusVersions = [];
  const subjectSeen = new Set();

  for (const examId of CANONICAL_EXAM_IDS) {
    const meta = EXAM_METADATA[examId];
    exams.push({
      id: examId,
      ...meta,
      active: true,
      syllabusVersion: version,
      updatedAt: nowIso,
    });

    for (const subjectName of meta.subjects) {
      const subjectId = normalizeSubjectId(subjectName);
      const scopedId = `${examId}__${subjectId}`;
      if (!subjectSeen.has(scopedId)) {
        subjectSeen.add(scopedId);
        subjects.push({
          id: scopedId,
          examId,
          subjectId,
          name: subjectName,
          slug: slugifyTaxonomy(subjectName),
          active: true,
          updatedAt: nowIso,
        });
      }
    }

    const examChapters = listChaptersForExam(examId);
    for (const ch of examChapters) {
      chapters.push({
        id: ch.id,
        examId: ch.examId,
        subjectId: ch.subjectId,
        subjectName: ch.subjectName,
        name: ch.chapterName,
        slug: ch.slug,
        classLevel: ch.classLevel,
        weightageTier: ch.weightageTier,
        weightageScore: ch.weightageScore,
        active: true,
        syllabusVersion: version,
        updatedAt: nowIso,
      });
    }

    syllabusVersions.push({
      id: `${examId}__${slugifyTaxonomy(version)}`,
      examId,
      version,
      chapterCount: examChapters.length,
      subjectCount: meta.subjects.length,
      status: "active",
      effectiveFrom: nowIso,
      updatedAt: nowIso,
    });
  }

  return { exams, subjects, chapters, syllabusVersions };
}

export const buildTaxonomySeedDocs = buildTaxonomySeedPayload;

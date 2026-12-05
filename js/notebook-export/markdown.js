/**
 * Pure Markdown builder converting an ExportModel into Gemini Notebook sources.
 * Splits cleanly under Gemini Notebook's 500k-word / 1MB-byte inline source caps.
 */

export const DOC_WORD_LIMIT = 500_000;
export const SAFE_WORD_LIMIT = 450_000; // 10% safety margin
export const DOC_BYTE_LIMIT = 1_000_000;
export const SAFE_BYTE_LIMIT = 900_000; // 10% safety margin
export const MAX_DISPLAY_NAME_LEN = 500;

export function stripControlChars(str = "") {
  return String(str ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

export function countWords(str = "") {
  const clean = String(str || "").trim();
  if (!clean) return 0;
  return clean.split(/\s+/).length;
}

export function byteLengthUtf8(str = "") {
  return new TextEncoder().encode(String(str || "")).length;
}

export function formatTimeSec(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return "";
  const total = Math.round(n);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function clampDisplayName(name = "") {
  const clean = stripControlChars(name).replace(/\s+/g, " ").trim();
  return clean.length > MAX_DISPLAY_NAME_LEN ? clean.slice(0, MAX_DISPLAY_NAME_LEN - 3) + "..." : clean;
}

/**
 * Normalize question/explanation text for safe UTF-8 Markdown while preserving LaTeX ($...$ / $$...$$),
 * converting [SMILES: ...] into fenced text blocks, and converting inline SVGs to [Diagram: see Paper AI].
 */
export function sanitizeScienceMarkdown(rawText = "") {
  let text = stripControlChars(rawText);
  if (!text) return "";

  const placeholders = [];
  const hold = (val) => {
    const idx = placeholders.length;
    placeholders.push(val);
    return `@@MDPH_${idx}@@`;
  };

  // Preserve SMILES inside labeled code blocks
  text = text.replace(/\[SMILES:\s*([^\]]+)\]/gi, (_m, smiles) => {
    const cleanSmiles = stripControlChars(smiles).replace(/```/g, "").trim();
    return hold(`\n\n\`\`\`text\nSMILES: ${cleanSmiles}\n\`\`\`\n\n`);
  });

  // Replace embedded Physics SVG diagrams (no raw SVG images uploaded)
  text = text.replace(/\[SVG:\s*<svg[\s\S]*?<\/svg>\s*\]/gi, "\n\n[Diagram: see Paper AI]\n\n");
  text = text.replace(/<svg[\s\S]*?<\/svg>/gi, "[Diagram: see Paper AI]");

  // Normalize line breaks from simple HTML tags and drop stray markup
  text = text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(div|p|section|article|blockquote|pre|code|span|strong|em|b|i|u|table|thead|tbody|tr|td|th|ul|ol|li|script|style)[^>]*>/gi, " ");

  // Normalize delimiter forms \[...\] -> $$...$$ and \(...\) -> $...$ if present
  text = text
    .replace(/\\\[/g, " $$")
    .replace(/\\\]/g, "$$ ")
    .replace(/\\\(/g, " $")
    .replace(/\\\)/g, "$ ");

  // Escape unbalanced triple-backticks from user text so code fences never leak
  text = text.replace(/```/g, "\\`\\`\\`");

  // Restore SMILES fenced blocks cleanly
  for (let i = 0; i < placeholders.length; i++) {
    text = text.split(`@@MDPH_${i}@@`).join(placeholders[i]);
  }

  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function formatSolutionSteps(rawExplanation = "") {
  const clean = sanitizeScienceMarkdown(rawExplanation);
  if (!clean) return "Solution: not available.";

  // Split explicit numbered lines if present, else present cleanly under Step-by-step solution
  const lines = clean
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 1) {
    return `Step-by-step solution:\n1. ${lines[0].replace(/^\d+[\.\)]\s*/, "")}`;
  }
  const numbered = lines.map((line, i) => {
    const stripped = line.replace(/^\d+[\.\)]\s*/, "");
    return `${i + 1}. ${stripped}`;
  });
  return `Step-by-step solution:\n${numbered.join("\n")}`;
}

export function formatQuestionMarkdown(q, index = 1) {
  const letters = ["A", "B", "C", "D", "E", "F"];
  const chapter = stripControlChars(q.chapter || "General");
  const difficulty = stripControlChars(q.difficulty || "Moderate");
  const typeLabel = stripControlChars(q.typeLabel || "MCQ");

  const header = `#### Q${index}. ${chapter} (${difficulty}, ${typeLabel})`;
  const body = sanitizeScienceMarkdown(q.question || "");

  const opts = Array.isArray(q.options) ? q.options.filter((o) => String(o ?? "").trim() !== "") : [];
  const optionsLine =
    opts.length > 0
      ? `Options: ${opts.map((opt, idx) => `${letters[idx] || idx + 1}) ${sanitizeScienceMarkdown(opt)}`).join("  ")}`
      : "";

  const metaParts = [];
  metaParts.push(`Your answer: ${stripControlChars(q.givenAnswer || "Not attempted")}`);
  metaParts.push(`Correct answer: ${stripControlChars(q.correctAnswer || "—")}`);
  metaParts.push(`Mistake type: ${stripControlChars(q.mistakeTagLabel || "Concept error")}`);
  const timeFmt = formatTimeSec(q.timeSec);
  if (timeFmt) {
    metaParts.push(`Time spent: ${timeFmt}`);
  }
  const metaLine = `${metaParts.join(". ")}.`;

  const solutionBlock = formatSolutionSteps(q.explanation);
  const whyMissClean = sanitizeScienceMarkdown(q.whyMiss || "");
  const whyLine = whyMissClean ? `Why students miss this: ${whyMissClean}` : "";

  return [header, body, optionsLine, metaLine, solutionBlock, whyLine]
    .filter(Boolean)
    .join("\n\n");
}

function buildOverviewSource(exportModel) {
  const {
    title,
    examLabel,
    dateLabel,
    totalExported,
    subjectStats = [],
    weakChapters = [],
    mistakeTypeCounts = {},
  } = exportModel;

  const lines = [
    `# ${stripControlChars(title || "Paper AI Study Notebook")}`,
    "",
    `- **Exam:** ${stripControlChars(examLabel || "Mock Practice")}`,
    `- **Export date:** ${stripControlChars(dateLabel || "")}`,
    `- **Mistakes included:** ${Number(totalExported) || 0}`,
    "",
    "## Overall Accuracy by Subject",
    "",
    "| Subject | Accuracy | Unresolved Wrong |",
    "| --- | --- | --- |",
  ];

  if (subjectStats.length === 0) {
    lines.push("| General | — | 0 |");
  } else {
    for (const s of subjectStats) {
      const accStr = s.accuracy != null ? `${s.accuracy}% (${s.correct}/${s.attempted})` : "No timed test data yet";
      lines.push(`| ${stripControlChars(s.subject)} | ${accStr} | ${s.wrongCount || 0} |`);
    }
  }

  lines.push(
    "",
    "## Ranked Weak Chapters",
    "",
    "| Rank | Chapter | Subject | Accuracy | Wrong Count |",
    "| --- | --- | --- | --- | --- |"
  );

  if (weakChapters.length === 0) {
    lines.push("| 1 | Mixed Weak Topics | — | — | 0 |");
  } else {
    weakChapters.forEach((c, idx) => {
      const acc = c.accuracy != null ? `${c.accuracy}%` : "—";
      lines.push(`| ${idx + 1} | ${stripControlChars(c.chapter)} | ${stripControlChars(c.subject)} | ${acc} | ${c.wrongCount || 0} |`);
    });
  }

  lines.push(
    "",
    "## Mistake-Type Breakdown",
    "",
    `- **Concept error:** ${mistakeTypeCounts.concept || 0}`,
    `- **Calculation error:** ${mistakeTypeCounts.calculation || 0}`,
    `- **Silly mistake:** ${mistakeTypeCounts.silly || 0}`,
    `- **Not attempted:** ${mistakeTypeCounts.unattempted || 0}`,
    "",
    "## How to Study with This Notebook",
    "",
    "- Generate an **Audio Overview** from all sources for quick revision during commutes.",
    "- Ask Gemini Notebook to build a **Mind Map** connecting formulas and concepts across your weakest chapters.",
    "- Create a **Study Guide** or custom quiz focusing first on Concept errors and Calculation errors before re-testing in Paper AI."
  );

  return {
    displayName: clampDisplayName("00 Overview and weak chapters"),
    mimeType: "text/markdown",
    content: lines.join("\n"),
  };
}

function fitsLimits(text, maxWords, maxBytes) {
  return countWords(text) <= maxWords && byteLengthUtf8(text) <= maxBytes;
}

function formatChapterHeader(chap, summaryBullets = null) {
  const parts = [`## ${stripControlChars(chap.chapter)}`];
  if (chap.accuracy != null) {
    parts.push(`*Recorded accuracy: ${chap.accuracy}% · Wrong count: ${chap.wrongCount || chap.questions.length}*`);
  }
  if (Array.isArray(summaryBullets) && summaryBullets.length > 0) {
    parts.push(
      "**AI-generated summary: check with your textbook.**\n" +
        summaryBullets.map((b) => `- ${sanitizeScienceMarkdown(b)}`).join("\n")
    );
  }
  return parts.join("\n\n");
}

/**
 * Build the complete list of Gemini Notebook / .md download sources cleanly bounded under word/byte caps.
 */
export function buildNotebookSources(
  exportModel,
  chapterSummaries = {},
  limits = { maxWords: SAFE_WORD_LIMIT, maxBytes: SAFE_BYTE_LIMIT }
) {
  if (!exportModel || !Array.isArray(exportModel.subjects) || exportModel.subjects.length === 0) {
    return [];
  }

  const maxWords = Math.max(50, Number(limits?.maxWords) || SAFE_WORD_LIMIT);
  const maxBytes = Math.max(500, Number(limits?.maxBytes) || SAFE_BYTE_LIMIT);
  const sources = [buildOverviewSource(exportModel)];

  for (const subj of exportModel.subjects) {
    const baseName = `${stripControlChars(subj.subject)}: weak areas`;
    const subjHeader = `# ${baseName}\n`;
    const parts = [];
    let current = subjHeader;
    let qNumber = 1;

    const flushPart = () => {
      if (current.trim().length > subjHeader.trim().length) {
        parts.push(current.trimEnd());
      }
      current = subjHeader;
    };

    for (const chap of subj.chapters || []) {
      const bullets = chapterSummaries[chap.summaryKey]?.bullets || null;
      const chapHead = `\n${formatChapterHeader(chap, bullets)}\n\n`;

      if (!fitsLimits(`${current}${chapHead}`, maxWords, maxBytes)) {
        flushPart();
      }
      current += chapHead;

      for (const q of chap.questions || []) {
        const qBlock = `${formatQuestionMarkdown(q, qNumber++)}\n\n`;
        const candidate = `${current}${qBlock}`;
        if (!fitsLimits(candidate, maxWords, maxBytes) && current.trim().length > subjHeader.trim().length) {
          flushPart();
          current += `\n## ${stripControlChars(chap.chapter)} (continued)\n\n${qBlock}`;
        } else {
          current = candidate;
        }
      }
    }
    flushPart();

    parts.forEach((content, idx) => {
      const suffix = parts.length > 1 ? ` (Part ${idx + 1})` : "";
      sources.push({
        displayName: clampDisplayName(`${baseName}${suffix}`),
        mimeType: "text/markdown",
        content,
      });
    });
  }

  return sources;
}

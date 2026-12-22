/**
 * Pure CSV question importer for Teacher Platform Create/Editor (P2).
 * Handles RFC-4180 quoted fields, escaped quotes (""), strips HTML/[SVG:] tags, and skips invalid rows.
 */

const VALID_TYPES = new Set(["MCQ_SINGLE", "MCQ_MULTIPLE", "NUMERICAL"]);
const VALID_DIFFS = new Set(["Easy", "Moderate", "Hard"]);

export function csvEscapeCell(raw) {
  const s = String(raw ?? "");
  const safe = /^[ \t]*[=+\-@\t\r]/.test(s) || /\n[ \t]*[=+\-@]/.test(s) ? `'${s.replace(/\r?\n/g, " ")}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

function stripMarkup(raw) {
  return String(raw ?? "")
    .slice(0, 12000)
    .replace(/\[SVG:\s*<svg[^]*?<\/svg>\]/gi, "")
    .replace(/<[^<>]{0,256}>/g, "")
    .trim();
}

export function parseCsvRows(csvText = "") {
  const src = String(csvText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((c) => c.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  row.push(cell);
  if (row.some((c) => c.trim().length > 0)) {
    rows.push(row);
  }
  return rows;
}

export function parseQuestionsCsv(
  csvText,
  { defaultSubject = "Physics", defaultTopic = "General" } = {}
) {
  const rows = parseCsvRows(csvText);
  if (rows.length === 0) {
    return { questions: [], warnings: ["CSV is empty."] };
  }

  const headerCells = rows[0].map((c) => c.trim().toLowerCase().replace(/[\s_-]+/g, ""));
  const hasHeader =
    headerCells.includes("question") ||
    headerCells.includes("optiona") ||
    headerCells.includes("correctanswer");

  const startIdx = hasHeader ? 1 : 0;
  const colIndex = (aliases, fallbackIdx) => {
    if (!hasHeader) return fallbackIdx;
    for (const a of aliases) {
      const idx = headerCells.indexOf(a);
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const idxQuestion = colIndex(["question", "prompt", "q"], 0);
  const idxA = colIndex(["optiona", "a", "opta"], 1);
  const idxB = colIndex(["optionb", "b", "optb"], 2);
  const idxC = colIndex(["optionc", "c", "optc"], 3);
  const idxD = colIndex(["optiond", "d", "optd"], 4);
  const idxE = colIndex(["optione", "e", "opte"], -1);
  const idxAns = colIndex(["correctanswer", "answer", "ans", "key"], 5);
  const idxType = colIndex(["type", "qtype"], 6);
  const idxSubject = colIndex(["subject", "subj"], 7);
  const idxTopic = colIndex(["topic", "chapter"], 8);
  const idxDiff = colIndex(["difficulty", "diff"], 9);
  const idxExp = colIndex(["explanation", "solution", "sol"], 10);
  const idxMarks = colIndex(["marks", "marksoverride"], 11);

  const questions = [];
  const warnings = [];

  for (let r = startIdx; r < rows.length; r++) {
    const lineNum = r + 1;
    const cols = rows[r];
    const getCol = (i) => (i >= 0 && i < cols.length ? stripMarkup(cols[i]) : "");

    const question = getCol(idxQuestion).slice(0, 8000);
    if (question.length < 3) {
      warnings.push(`Row ${lineNum}: Skipped (question text too short or empty).`);
      continue;
    }

    const rawType = getCol(idxType).toUpperCase();
    const type = VALID_TYPES.has(rawType) ? rawType : "MCQ_SINGLE";

    const rawOpts = [getCol(idxA), getCol(idxB), getCol(idxC), getCol(idxD)];
    const optE = getCol(idxE);
    if (optE) rawOpts.push(optE);

    const options =
      type === "NUMERICAL"
        ? []
        : rawOpts.filter((o, idx) => idx < 2 || o.length > 0).map((o) => o.slice(0, 1000));

    let correctAnswer = getCol(idxAns).slice(0, 64);
    if (type === "MCQ_SINGLE") {
      const m = correctAnswer.toUpperCase().match(/[A-E]/);
      correctAnswer = m ? m[0] : "A";
    } else if (type === "MCQ_MULTIPLE") {
      const letters = [...new Set(correctAnswer.toUpperCase().match(/[A-E]/g) || [])].sort();
      correctAnswer = letters.join(",") || "A";
    }

    const rawSubject = getCol(idxSubject);
    const subject = rawSubject || defaultSubject || "Physics";
    const topic = getCol(idxTopic) || defaultTopic || "General";
    const rawDiff = getCol(idxDiff);
    const diffMatch = [...VALID_DIFFS].find((d) => d.toLowerCase() === rawDiff.toLowerCase());
    const difficulty = diffMatch || "Moderate";
    const explanation = getCol(idxExp).slice(0, 4000);

    let marksOverride = null;
    const rawMarks = Number(getCol(idxMarks));
    if (Number.isFinite(rawMarks) && rawMarks >= 0.5 && rawMarks <= 50) {
      marksOverride = Number(rawMarks.toFixed(2));
    }

    questions.push({
      id: `tq_csv_${Date.now().toString(36)}_${questions.length}`,
      subject,
      topic,
      type,
      difficulty,
      question,
      options: type === "NUMERICAL" ? [] : options.length >= 2 ? options : ["", ""],
      correctAnswer,
      explanation,
      marksOverride,
      origin: "manual",
      verified: false,
    });

    if (questions.length >= 180) {
      warnings.push("CSV truncated at maximum 180 questions per test.");
      break;
    }
  }

  return { questions, warnings };
}

import crypto from "node:crypto";
import { hashQuestion } from "../../_lib/bank.js";
import { normalizeSubjectName, normalizeDifficulty } from "../../../js/scoring.js";
import { cleanPlainText } from "./teacher-validators.js";
import { TEACHER_MAX_QUESTIONS_PER_TEST } from "./teacher-config.js";

const VALID_TYPES = new Set(["MCQ_SINGLE", "MCQ_MULTIPLE", "NUMERICAL"]);
const VALID_ORIGINS = new Set(["ai_verified", "edited", "manual"]);
const OPTION_LETTERS = ["A", "B", "C", "D", "E"];
const ALLOWED_SVG_TAGS = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "text", "tspan", "defs", "marker", "pattern", "clippath", "lineargradient", "radialgradient",
  "stop", "title", "desc",
]);

/**
 * Strip unsafe elements & event attributes from AI-generated [SVG: ...] fragments server-side.
 */
export function sanitizeTeacherSvgText(rawStr) {
  const s = String(rawStr ?? "");
  return s.replace(/\[SVG:\s*(<svg[\s\S]*?<\/svg>)\]/gi, (_m, rawSvg) => {
    let svg = String(rawSvg || "")
      .replace(/<(script|foreignObject|iframe|object|embed|applet|style)[\s\S]*?<\/\1>/gi, "")
      .replace(/<(script|foreignObject|iframe|object|embed|applet|style)[^>]*\/?>/gi, "");
    svg = svg.replace(/<(\/?)([a-zA-Z0-9:-]+)([^>]*)>/g, (_full, slash, rawTag, rawAttrs) => {
      if (!ALLOWED_SVG_TAGS.has(rawTag.toLowerCase())) return "";
      if (slash) return `</${rawTag}>`;
      const attrs = String(rawAttrs || "")
        .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
        .replace(/\s+(?:xlink:)?(?:href|src|formaction)\s*=\s*(?:"\s*(?:javascript|vbscript|data):[^"]*"|'\s*(?:javascript|vbscript|data):[^']*'|[^\s>]+)/gi, "")
        .replace(/\s+style\s*=\s*(?:"[^"]*(?:expression|javascript:|url\s*\()[^"]*"|'[^']*(?:expression|javascript:|url\s*\()[^']*')/gi, "");
      const selfClose = /\/\s*$/.test(attrs);
      return `<${rawTag}${attrs.replace(/\/\s*$/, "")}${selfClose ? " /" : ""}>`;
    });
    if (!/<svg[\s>]/i.test(svg) || !/<\/svg>/i.test(svg)) return "";
    return `[SVG: ${svg}]`;
  });
}

function stripDangerousHtml(raw) {
  let s = String(raw ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  // Keep clean AI [SVG: ...] tags if already valid, strip all other HTML tags
  const preservedSvgs = [];
  s = sanitizeTeacherSvgText(s).replace(/\[SVG:\s*<svg[\s\S]*?<\/svg>\]/gi, (m) => {
    const token = `@@TSVG${preservedSvgs.length}@@`;
    preservedSvgs.push(m);
    return token;
  });
  s = s.replace(/<[^>]*>/g, "");
  for (let i = 0; i < preservedSvgs.length; i++) {
    s = s.split(`@@TSVG${i}@@`).join(preservedSvgs[i]);
  }
  return s.trim();
}

export function sanitizeDraftQuestion(rawQ = {}, idx = 0, existingQ = null) {
  const rawId = cleanPlainText(rawQ?.id || "", { maxLen: 64 });
  const id = /^[a-zA-Z0-9_-]{3,64}$/.test(rawId)
    ? rawId
    : `tq_${Date.now().toString(36)}_${idx}_${crypto.randomBytes(3).toString("hex")}`;

  const rawType = String(rawQ?.type || "MCQ_SINGLE").trim().toUpperCase();
  const type = VALID_TYPES.has(rawType) ? rawType : "MCQ_SINGLE";
  const subject = normalizeSubjectName(cleanPlainText(rawQ?.subject || "Physics", { maxLen: 40 }));
  const topic = cleanPlainText(rawQ?.topic || "", { maxLen: 100 });
  const difficulty = normalizeDifficulty(rawQ?.difficulty || "Moderate");

  // Manual questions do not allow SVG tags
  let question = stripDangerousHtml(rawQ?.question || "").slice(0, 8000);
  const rawOrigin = String(rawQ?.origin || "manual").trim().toLowerCase();
  let origin = VALID_ORIGINS.has(rawOrigin) ? rawOrigin : "manual";
  if (origin === "manual") {
    question = question.replace(/\[SVG:\s*[\s\S]*?\]/gi, "").trim();
  }

  let options = [];
  if (type !== "NUMERICAL") {
    const rawOpts = Array.isArray(rawQ?.options) ? rawQ.options : ["", "", "", ""];
    options = rawOpts
      .slice(0, 5)
      .map((o) => stripDangerousHtml(o).replace(/\[SVG:\s*[\s\S]*?\]/gi, "").slice(0, 1000));
  }

  let correctAnswer = cleanPlainText(rawQ?.correctAnswer ?? "", { maxLen: 64 });
  if (type === "MCQ_SINGLE") {
    const up = correctAnswer.toUpperCase().match(/[A-E]/);
    correctAnswer = up ? up[0] : "";
  } else if (type === "MCQ_MULTIPLE") {
    const letters = [...new Set(correctAnswer.toUpperCase().match(/[A-E]/g) || [])].sort();
    correctAnswer = letters.join(",");
  }

  const explanation = stripDangerousHtml(rawQ?.explanation || "")
    .replace(/\[SVG:\s*[\s\S]*?\]/gi, "")
    .slice(0, 4000);

  let marksOverride = null;
  if (rawQ?.marksOverride !== null && rawQ?.marksOverride !== undefined && rawQ?.marksOverride !== "") {
    const n = Number(rawQ.marksOverride);
    if (Number.isFinite(n) && n >= 0.5 && n <= 50) {
      marksOverride = Number(n.toFixed(2));
    }
  }

  let verified = Boolean(rawQ?.verified && origin === "ai_verified");
  // Editing an AI-verified question clears its verified badge automatically
  if (existingQ && existingQ.verified) {
    const changed =
      existingQ.question !== question ||
      existingQ.type !== type ||
      existingQ.correctAnswer !== correctAnswer ||
      existingQ.explanation !== explanation ||
      JSON.stringify(existingQ.options || []) !== JSON.stringify(options);
    if (changed) {
      verified = false;
      origin = "edited";
    }
  }
  if (!verified && origin === "ai_verified") {
    origin = "edited";
  }

  return {
    id,
    order: idx,
    subject,
    topic,
    type,
    difficulty,
    question,
    options,
    correctAnswer,
    explanation,
    marksOverride,
    origin,
    verified,
  };
}

export function validateQuestionsForPublish(questions = []) {
  const list = Array.isArray(questions) ? questions : [];
  if (list.length === 0) {
    return { ok: false, error: "Add at least 1 question before publishing." };
  }
  if (list.length > TEACHER_MAX_QUESTIONS_PER_TEST) {
    return { ok: false, error: `Maximum ${TEACHER_MAX_QUESTIONS_PER_TEST} questions per test.` };
  }

  const seenHashes = new Set();
  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    const num = i + 1;
    if (!q?.question || String(q.question).trim().length < 3) {
      return { ok: false, error: `Q${num}: Question text is required.` };
    }
    if (!q.subject) {
      return { ok: false, error: `Q${num}: Subject is required.` };
    }
    if (!q.topic || String(q.topic).trim().length < 2) {
      return { ok: false, error: `Q${num}: Topic is required.` };
    }

    const qHash = hashQuestion(q.question);
    if (seenHashes.has(qHash)) {
      return { ok: false, error: `Q${num}: Duplicate question text detected in this test.` };
    }
    seenHashes.add(qHash);

    const type = String(q.type || "MCQ_SINGLE").toUpperCase();
    if (type === "NUMERICAL") {
      const val = Number.parseFloat(String(q.correctAnswer ?? "").trim());
      if (!Number.isFinite(val)) {
        return { ok: false, error: `Q${num}: Numerical question requires a valid numeric correctAnswer.` };
      }
    } else {
      const opts = Array.isArray(q.options) ? q.options.filter((o) => String(o || "").trim().length > 0) : [];
      if (opts.length < 2 || q.options.length < 2) {
        return { ok: false, error: `Q${num}: Multiple-choice questions require at least 2 non-empty options.` };
      }
      const allowedLetters = OPTION_LETTERS.slice(0, q.options.length);
      const ansLetters = String(q.correctAnswer || "")
        .toUpperCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (ansLetters.length === 0) {
        return { ok: false, error: `Q${num}: Mark at least one correct option.` };
      }
      if (type === "MCQ_SINGLE" && ansLetters.length !== 1) {
        return { ok: false, error: `Q${num}: Single-correct MCQ must have exactly 1 correct option.` };
      }
      if (ansLetters.some((l) => !allowedLetters.includes(l))) {
        return { ok: false, error: `Q${num}: Correct option letter does not match available options.` };
      }
    }
  }

  return { ok: true };
}

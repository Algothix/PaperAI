/**
 * Pure ES validation, privacy formatting, stats aggregation math, and CSV builders
 * shared across feedback.html, Vercel API functions, admin.html, and unit tests.
 */

export const VALID_FEEDBACK_CATEGORIES = ["bug", "question_quality", "suggestion", "design", "other"];
export const VALID_FEEDBACK_EXAMS = ["", "jee_main", "jee_advanced", "neet", "mht_cet", "other"];
export const VALID_FEEDBACK_STATUSES = ["new", "read", "archived"];
export const VALID_TESTIMONIAL_ROLES = [
  "Topper",
  "High Scorer",
  "JEE Aspirant",
  "NEET Qualifier",
  "MHT-CET Qualifier",
  "Repeater",
  "Teacher",
  "Parent",
];

export const RATING_LABELS = {
  1: "Poor",
  2: "Okay",
  3: "Good",
  4: "Great",
  5: "Excellent",
};

export const CATEGORY_LABELS = {
  bug: "Bug",
  question_quality: "Question quality",
  suggestion: "Suggestion",
  design: "Design",
  other: "Other",
};

export const EXAM_LABELS = {
  jee_main: "JEE Main",
  jee_advanced: "JEE Advanced",
  neet: "NEET UG",
  mht_cet: "MHT-CET",
  other: "Other",
  "": "General",
};

export function stripControlChars(str = "") {
  return String(str ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "");
}

/**
 * Reject URLs, bare links, HTML tags, or script injection attributes inside user feedback text (ReDoS-safe).
 */
export function containsLinkOrHtml(str = "") {
  const s = String(str || "").slice(0, 4096);
  if (/https?:\/\/|www\.|mailto:|javascript:|data:/i.test(s)) return true;
  if (/\b[a-z0-9-]{2,}\.(?:com|in|org|net|io|co|edu|gov|app|dev|me|xyz|info)\b/i.test(s)) return true;
  if (/<[!/]?[a-z!][^<>]{0,256}>/i.test(s) || /<[a-z]/i.test(s)) return true;
  return false;
}

/**
 * Format display name as "First L." cleanly from Firebase Auth token (under-18 privacy: never email or UID).
 */
export function formatStudentDisplayName(rawName = "") {
  const withoutEmailDomain = String(rawName ?? "").replace(/@[^\s]+/g, "");
  const clean = stripControlChars(withoutEmailDomain)
    .replace(/[^a-zA-Z\s'-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "Student";
  const parts = clean.split(" ").filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 24);
  const first = parts[0].slice(0, 20);
  const lastInitial = parts[parts.length - 1][0]?.toUpperCase() || "";
  return lastInitial ? `${first} ${lastInitial}.` : first;
}

export function normalizeExamTag(raw = "") {
  const s = String(raw || "").toLowerCase().trim().replace(/[\s-]+/g, "_");
  if (!s) return "";
  if (s === "jee" || s === "jeemain" || s === "jee_main") return "jee_main";
  if (s === "jeeadvanced" || s === "jee_adv" || s === "jee_advanced") return "jee_advanced";
  if (s === "neet" || s === "neet_ug") return "neet";
  if (s === "mhtcet" || s === "mht_cet" || s === "cet") return "mht_cet";
  if (s === "other") return "other";
  return "";
}

export function validateFeedbackSubmission(payload = {}) {
  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "Invalid request payload." };
  }

  const rating = Number(payload.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return { ok: false, error: "Please choose a rating between 1 and 5 stars." };
  }

  const category = String(payload.category || "").trim().toLowerCase();
  if (!VALID_FEEDBACK_CATEGORIES.includes(category)) {
    return { ok: false, error: "Please select a valid feedback category." };
  }

  const rawExam = payload.exam == null ? "" : String(payload.exam).trim().toLowerCase();
  const exam = VALID_FEEDBACK_EXAMS.includes(rawExam) ? rawExam : normalizeExamTag(rawExam);
  if (!VALID_FEEDBACK_EXAMS.includes(exam)) {
    return { ok: false, error: "Invalid exam selection." };
  }

  const rawMsg = stripControlChars(payload.message).replace(/\r\n/g, "\n").trim();
  if (rawMsg.length < 10 || rawMsg.length > 1000) {
    return { ok: false, error: "Feedback message must be between 10 and 1000 characters." };
  }
  if (containsLinkOrHtml(rawMsg)) {
    return { ok: false, error: "Links and HTML markup are not allowed inside feedback messages." };
  }

  const allowPublic = Boolean(payload.allowPublic);
  const allowContact = Boolean(payload.allowContact);
  const page = stripControlChars(payload.page || "feedback.html").trim().slice(0, 120) || "feedback.html";
  const appVersion = stripControlChars(payload.appVersion || "v2").trim().slice(0, 40) || "v2";

  return {
    ok: true,
    value: {
      rating,
      category,
      exam,
      message: rawMsg,
      allowPublic,
      allowContact,
      page,
      appVersion,
    },
  };
}

export function validateTestimonialInput(payload = {}) {
  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "Invalid testimonial payload." };
  }

  if (payload.consentConfirmed !== true) {
    return {
      ok: false,
      error: "You must confirm consent and authenticity before saving a testimonial.",
    };
  }

  const name = stripControlChars(payload.name).replace(/\s+/g, " ").trim();
  if (name.length < 2 || name.length > 60 || containsLinkOrHtml(name)) {
    return { ok: false, error: "Display name must be 2–60 plain characters." };
  }

  const role = stripControlChars(payload.role).replace(/\s+/g, " ").trim();
  if (role.length < 2 || role.length > 50 || containsLinkOrHtml(role)) {
    return { ok: false, error: "Position / role must be 2–50 plain characters." };
  }

  const rawExam = payload.exam == null ? "" : String(payload.exam).trim().toLowerCase();
  const exam = VALID_FEEDBACK_EXAMS.includes(rawExam) ? rawExam : normalizeExamTag(rawExam);
  if (!VALID_FEEDBACK_EXAMS.includes(exam)) {
    return { ok: false, error: "Invalid exam value." };
  }

  const achievement = stripControlChars(payload.achievement || "").replace(/\s+/g, " ").trim();
  if (achievement.length > 80 || containsLinkOrHtml(achievement)) {
    return { ok: false, error: "Achievement must be 0–80 plain characters without links." };
  }

  const message = stripControlChars(payload.message).replace(/\r\n/g, "\n").trim();
  if (message.length < 10 || message.length > 400) {
    return { ok: false, error: "Testimonial message must be 10–400 characters." };
  }
  if (containsLinkOrHtml(message)) {
    return { ok: false, error: "Links and HTML tags are not allowed in testimonials." };
  }

  let rating = null;
  if (payload.rating !== undefined && payload.rating !== null && payload.rating !== "") {
    const r = Number(payload.rating);
    if (!Number.isInteger(r) || r < 1 || r > 5) {
      return { ok: false, error: "Optional testimonial rating must be an integer 1–5." };
    }
    rating = r;
  }

  const order = Number.isFinite(Number(payload.order)) ? Math.max(0, Math.round(Number(payload.order))) : 0;
  const visible = Boolean(payload.visible);
  const sourceFeedbackId = payload.sourceFeedbackId ? stripControlChars(payload.sourceFeedbackId).slice(0, 120) : null;

  return {
    ok: true,
    value: {
      name,
      role,
      exam,
      achievement,
      message,
      rating,
      visible,
      order,
      consentConfirmed: true,
      ...(sourceFeedbackId ? { sourceFeedbackId } : {}),
    },
  };
}

/**
 * Compute updated `stats/feedback` aggregate safely on add (+1) or delete (-1).
 */
export function applyRatingStatsDelta(prev = {}, { rating, delta = 1, nowMs = Date.now() } = {}) {
  const r = Math.max(1, Math.min(5, Math.round(Number(rating) || 0)));
  const step = delta >= 0 ? 1 : -1;

  const prevCount = Math.max(0, Number(prev?.count) || 0);
  const prevSum = Math.max(0, Number(prev?.ratingSum) || 0);
  const prevBy = prev?.byRating || {};

  const byRating = {
    1: Math.max(0, (Number(prevBy[1] ?? prevBy["1"]) || 0) + (r === 1 ? step : 0)),
    2: Math.max(0, (Number(prevBy[2] ?? prevBy["2"]) || 0) + (r === 2 ? step : 0)),
    3: Math.max(0, (Number(prevBy[3] ?? prevBy["3"]) || 0) + (r === 3 ? step : 0)),
    4: Math.max(0, (Number(prevBy[4] ?? prevBy["4"]) || 0) + (r === 4 ? step : 0)),
    5: Math.max(0, (Number(prevBy[5] ?? prevBy["5"]) || 0) + (r === 5 ? step : 0)),
  };

  const count = Math.max(0, prevCount + step);
  const ratingSum = count === 0 ? 0 : Math.max(0, prevSum + step * r);

  return {
    count,
    ratingSum,
    byRating,
    updatedAt: nowMs,
  };
}

export function calculateAverageRating(stats = {}) {
  const count = Math.max(0, Number(stats?.count) || 0);
  const sum = Math.max(0, Number(stats?.ratingSum) || 0);
  if (count === 0) return 0;
  return Number((sum / count).toFixed(1));
}

function escapeCsvCell(val) {
  let s = String(val ?? "").replace(/\r?\n/g, " ");
  // Defuse spreadsheet formula injection including leading-whitespace bypasses
  if (/^[ \t]*[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function buildFeedbackCsv(items = [], { includeContactEmail = false } = {}) {
  const headers = [
    "Date",
    "Name",
    "Rating",
    "Category",
    "Exam",
    "Status",
    "Public Consent",
    ...(includeContactEmail ? ["Contact Email"] : []),
    "Message",
  ];

  const rows = (Array.isArray(items) ? items : []).map((it) => {
    const dt = it.createdAt ? new Date(it.createdAt).toISOString().slice(0, 10) : "";
    const cols = [
      dt,
      it.displayName || it.name || "Student",
      it.rating || "",
      CATEGORY_LABELS[it.category] || it.category || "",
      EXAM_LABELS[it.exam] || it.exam || "General",
      it.status || "new",
      it.allowPublic ? "Yes" : "No",
      ...(includeContactEmail ? [it.contactEmail || ""] : []),
      it.message || "",
    ];
    return cols.map(escapeCsvCell).join(",");
  });

  return [headers.join(","), ...rows].join("\n");
}

/**
 * Strict server-side input validation & sanitization helpers for Teacher Platform endpoints.
 * Treats every teacher, guest, and AI field as untrusted.
 */
import { TEACHER_ALLOWED_EXAMS } from "./teacher-config.js";

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const HTML_TAG_RE = /<[^>]*>/;
const URL_RE = /(?:https?:\/\/|www\.)/i;
const EMAIL_RE = /^[^\s@/\\]{1,64}@[^\s@/\\]{1,190}\.[A-Za-z]{2,24}$/;
export const SAFE_DOC_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function isValidSafeDocId(id) {
  const s = String(id || "").trim();
  return Boolean(s && SAFE_DOC_ID_RE.test(s) && !s.includes(".."));
}

export function cleanPlainText(raw, { maxLen = 120, singleLine = true } = {}) {
  let s = String(raw ?? "").replace(CONTROL_CHARS_RE, "");
  if (singleLine) {
    s = s.replace(/[\r\n\t]+/g, " ");
  } else {
    s = s.replace(/\r\n/g, "\n");
  }
  return s.replace(/ {2,}/g, " ").trim().slice(0, maxLen);
}

export function normalizeEmail(raw) {
  return cleanPlainText(raw, { maxLen: 254, singleLine: true }).toLowerCase();
}

export function isValidEmail(email) {
  const norm = normalizeEmail(email);
  return Boolean(norm && norm.length <= 254 && EMAIL_RE.test(norm));
}

export function hasRejectedMarkupOrUrl(raw) {
  const s = String(raw ?? "");
  return HTML_TAG_RE.test(s) || URL_RE.test(s);
}

export function validateTeacherApplicationPayload(body = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Invalid request payload." };
  }

  const allowedKeys = new Set(["name", "institute", "exams", "subjects", "note"]);
  for (const k of Object.keys(body)) {
    if (!allowedKeys.has(k)) {
      return { ok: false, error: `Unknown field: ${k}` };
    }
  }

  const name = cleanPlainText(body.name, { maxLen: 80 });
  if (name.length < 2 || hasRejectedMarkupOrUrl(name)) {
    return { ok: false, error: "Enter a valid teacher name (2-80 plain-text characters)." };
  }

  const institute = cleanPlainText(body.institute, { maxLen: 120 });
  if (institute.length < 2 || hasRejectedMarkupOrUrl(institute)) {
    return { ok: false, error: "Enter your school, coaching, or independent educator name (2-120 chars)." };
  }

  const rawExams = Array.isArray(body.exams) ? body.exams : [];
  const examSet = new Set(TEACHER_ALLOWED_EXAMS);
  const exams = [...new Set(rawExams.map((e) => String(e || "").toLowerCase().trim()).filter((e) => examSet.has(e)))];
  if (exams.length === 0) {
    return { ok: false, error: "Select at least one target exam (JEE, NEET, or MHT-CET)." };
  }

  const ALLOWED_SUBJECTS = new Set(["Physics", "Chemistry", "Maths", "Botany", "Zoology", "Biology"]);
  const rawSubjects = Array.isArray(body.subjects) ? body.subjects : [];
  const subjects = [...new Set(rawSubjects.map((s) => cleanPlainText(s, { maxLen: 32 })).filter((s) => ALLOWED_SUBJECTS.has(s)))];
  if (subjects.length === 0) {
    return { ok: false, error: "Select at least one subject you teach." };
  }

  const note = cleanPlainText(body.note, { maxLen: 500, singleLine: false });
  if (note.length < 10) {
    return { ok: false, error: "Write a short verification note (at least 10 characters) describing what you teach." };
  }
  if (hasRejectedMarkupOrUrl(note)) {
    return { ok: false, error: "Links and HTML tags are not permitted in the application note." };
  }

  return {
    ok: true,
    data: {
      name,
      institute,
      exams,
      subjects,
      note,
    },
  };
}

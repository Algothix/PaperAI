/**
 * Privacy & PII scrubbing boundary for all outbound LLM requests.
 * Ensures zero student identity metadata, tokens, emails, phones, IPs, or UIDs
 * are ever sent to Groq or any external LLM provider.
 */

const BLOCKED_KEY_SET = new Set([
  "uid",
  "userid",
  "studentid",
  "owneruid",
  "reporteruid",
  "email",
  "useremail",
  "reporteremail",
  "name",
  "displayname",
  "fullname",
  "firstname",
  "lastname",
  "photourl",
  "picture",
  "avatar",
  "avatarurl",
  "phone",
  "phonenumber",
  "mobile",
  "token",
  "idtoken",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "bearer",
  "ip",
  "ipaddress",
  "iphash",
  "clientip",
  "authorization",
  "auth",
  "authheader",
  "cookie",
  "setcookie",
  "password",
  "secret",
  "apikey",
  "account",
  "metadata",
  "accountmetadata",
  "providerdata",
  "firebase",
  "customclaims",
  "createdby",
  "updatedby",
  "reviewedby",
  "reviewer",
  "adminnotes",
  "tenantid",
  "stats",
  "reporttext",
  "studentreport",
  "details",
  "comment",
  "reporternotes",
  "headers",
  "req",
  "user",
  "student",
]);

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._\-~+/]+=*\b/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const API_KEY_RE = /\b(?:gsk|sk|AIza|pk_live|sk_live)[A-Za-z0-9._-]{16,}\b/g;
const PHONE_RE = /(?<!\d)(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{4}(?!\d)/g;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
// Firebase Auth UIDs are typically 28-char mixed-case alphanumeric strings with digits & letters
const FIREBASE_UID_RE = /\b(?=[A-Za-z0-9]{26,32}\b)(?=.*[A-Z])(?=.*[a-z])(?=.*\d)[A-Za-z0-9]{26,32}\b/g;

function normalizeKeyForPrivacy(key) {
  return String(key || "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, "");
}

function isBlockedKey(key) {
  const k = normalizeKeyForPrivacy(key);
  if (!k) return false;
  if (BLOCKED_KEY_SET.has(k)) return true;
  if (
    k.endsWith("email") ||
    k.endsWith("token") ||
    k.endsWith("secret") ||
    k.endsWith("apikey") ||
    k.endsWith("password") ||
    k.endsWith("phone") ||
    k.endsWith("photourl") ||
    k.endsWith("uid")
  ) {
    return true;
  }
  return false;
}

function scrubString(text) {
  return String(text)
    .replace(EMAIL_RE, "[REDACTED_EMAIL]")
    .replace(BEARER_RE, "Bearer [REDACTED_TOKEN]")
    .replace(JWT_RE, "[REDACTED_JWT]")
    .replace(API_KEY_RE, "[REDACTED_KEY]")
    .replace(IPV4_RE, "[REDACTED_IP]")
    .replace(FIREBASE_UID_RE, "[REDACTED_UID]")
    .replace(PHONE_RE, (m) => {
      const digits = m.replace(/\D/g, "");
      // Avoid redacting legitimate physics constants / long numbers unless phone-length (10-13 digits)
      if (digits.length >= 10 && digits.length <= 13 && (m.includes("+") || m.includes("-") || m.includes(" ") || digits.length === 10)) {
        return "[REDACTED_PHONE]";
      }
      return m;
    });
}

const SAFE_SCHEMA_NAME_RE = /^[a-z0-9_-]{1,64}$/i;

function isAllowedProtocolName(path, key, value) {
  return (
    path === "$.response_format.json_schema.name" &&
    key === "name" &&
    typeof value === "string" &&
    SAFE_SCHEMA_NAME_RE.test(value)
  );
}

function sanitizeInternal(value, seen, depth, path = "$") {
  if (depth > 12) return null;
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === "boolean" || t === "number") return value;
  if (t === "string") return scrubString(value);
  if (t === "function" || t === "symbol" || t === "bigint") return undefined;

  if (Array.isArray(value)) {
    return value
      .map((item, idx) => sanitizeInternal(item, seen, depth + 1, `${path}[${idx}]`))
      .filter((item) => item !== undefined);
  }

  if (t === "object") {
    if (seen.has(value)) return undefined;
    seen.add(value);
    if (value instanceof Date) return value.toISOString();

    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const nextPath = path ? `${path}.${k}` : k;
      if (isBlockedKey(k) && !isAllowedProtocolName(nextPath, k, v)) continue;
      const cleaned = sanitizeInternal(v, seen, depth + 1, nextPath);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    seen.delete(value);
    return out;
  }

  return undefined;
}

export function sanitizeForLlm(payload) {
  return sanitizeInternal(payload, new WeakSet(), 0);
}

export const stripPiiForLlm = sanitizeForLlm;

export function buildBlindVerificationItem(question = {}, index = 0) {
  const q = question && typeof question === "object" ? question : {};
  const rawOptions = Array.isArray(q.options) ? q.options : [];
  const options = rawOptions.map((opt) =>
    typeof opt === "object" && opt !== null
      ? String(opt.text ?? opt.label ?? opt.value ?? "")
      : String(opt ?? "")
  );
  const clean = sanitizeForLlm({
    index: typeof q.index === "number" ? q.index : Number.isFinite(Number(index)) ? Number(index) : 0,
    questionType: String(q.questionType || q.type || "MCQ_SINGLE").toUpperCase(),
    stem: String(q.stem ?? q.question ?? ""),
    options,
  });
  return {
    index: clean.index,
    questionType: clean.questionType,
    stem: clean.stem,
    options: clean.options,
  };
}

function scanForPii(value, path, findings, seen, depth) {
  if (depth > 12 || value === null || value === undefined) return;
  const t = typeof value;

  if (t === "string") {
    EMAIL_RE.lastIndex = 0;
    BEARER_RE.lastIndex = 0;
    JWT_RE.lastIndex = 0;
    API_KEY_RE.lastIndex = 0;
    IPV4_RE.lastIndex = 0;
    FIREBASE_UID_RE.lastIndex = 0;

    if (EMAIL_RE.test(value)) findings.push(`email pattern at ${path}`);
    if (BEARER_RE.test(value)) findings.push(`bearer token at ${path}`);
    if (JWT_RE.test(value)) findings.push(`jwt token at ${path}`);
    if (API_KEY_RE.test(value)) findings.push(`api key at ${path}`);
    if (IPV4_RE.test(value)) findings.push(`ip address at ${path}`);
    if (FIREBASE_UID_RE.test(value)) findings.push(`uid-like token at ${path}`);
    return;
  }

  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanForPii(item, `${path}[${idx}]`, findings, seen, depth + 1));
    return;
  }

  if (t === "object") {
    if (seen.has(value)) return;
    seen.add(value);
    for (const [k, v] of Object.entries(value)) {
      const nextPath = path ? `${path}.${k}` : k;
      if (isBlockedKey(k) && v !== undefined && v !== null && v !== "" && !isAllowedProtocolName(nextPath, k, v)) {
        findings.push(`blocked key "${k}" at ${nextPath}`);
        continue;
      }
      scanForPii(v, nextPath, findings, seen, depth + 1);
    }
    seen.delete(value);
  }
}

export function assertNoPii(textOrObj) {
  const findings = [];
  scanForPii(textOrObj, "$", findings, new WeakSet(), 0);
  if (findings.length > 0) {
    const err = new Error(`PII guard blocked outbound LLM payload: ${findings.slice(0, 5).join("; ")}`);
    err.code = "PII_DETECTED";
    err.findings = findings;
    throw err;
  }
  return true;
}

# Paper AI — Security Map & Attack Surface Inventory (Updated Post–Phase 4)

**Initial recon date:** 2026-12-15 (Phases 1–3, read-only)  
**Phase 4 security update:** 2026-12-15 (Commits `a8911c2` through `0eaf321`)  
**Scope:** Static client HTML/ES modules, Firebase Auth & Firestore rules/indexes, Vercel Serverless Functions (`api/`, `api/teacher/`), and legacy Netlify Functions (`netlify/functions/`, excluded from Vercel via `.vercelignore`).

---

## 1. Serverless Routes & Functions Inventory

### 1.1 Vercel Core Functions (10 of 12 Hobby limit deployed via `api/`)

| Deployed Function File | Routed Slugs / Endpoints | Auth Model | Request Body Cap | Primary File(s) |
|---|---|---|---|---|
| `api/byok-validate.js` | `POST /api/byok-validate` | Firebase ID Token (`Bearer`) | 256 KB | `api/byok-validate.js` |
| `api/chapter-summary.js` | `POST /api/chapter-summary` | Firebase ID Token (`Bearer`) | 256 KB | `api/chapter-summary.js` |
| `api/classify-mistakes.js` | `POST /api/classify-mistakes` | Firebase ID Token (`Bearer`) | 256 KB | `api/classify-mistakes.js` |
| `api/delete-account.js` | `POST /api/delete-account` | Firebase ID Token + `auth_time` <= 300s | 256 KB | `api/delete-account.js` |
| `api/exam-submit.js` | `POST /api/exam-submit` | Firebase ID Token (`Bearer`) | 256 KB | `api/exam-submit.js` |
| `api/generate-batch.js` | `POST /api/generate-batch` | Firebase ID Token (`Bearer`) | 256 KB | `api/generate-batch.js` |
| `api/public-testimonials.js` | `GET /api/public-testimonials` | Public (None, CDN cached) | N/A | `api/public-testimonials.js` |
| `api/verify-batch.js` | `POST /api/verify-batch` | Firebase ID Token (`Bearer`) | 256 KB | `api/verify-batch.js` |
| `api/[route].js` | Consolidated core router (14 slugs below) | Per-handler | Per-handler | `api/[route].js` |
| `api/teacher/[route].js` | Consolidated teacher/guest router (20 slugs below) | Per-handler | Per-handler | `api/teacher/[route].js` |

**Slugs inside `api/[route].js` (`ROUTES` map at `api/[route].js:17-32`):**
- `admin-feedback`, `admin-metrics`, `admin-testimonials` -> `authenticateRequest` + `isAdminIdentity` (`api/_lib/auth.js:48-53`)
- `exam-start`, `exam-sync`, `notebook-proxy`, `save-preferences`, `session-start`, `submit-attempt`, `submit-feedback`, `submit-revision`, `sync-gamification`, `top-question-submit`, `top-questions` -> `authenticateRequest`

**Slugs inside `api/teacher/[route].js` (`TEACHER_ROUTES` map at `api/teacher/[route].js:27-48`):**
- Teacher-authenticated (`authenticateTeacher`, auto-verifies any signed-in user in `teachers/{uid}` at `api/teacher/_lib/teacher-auth.js:77-133`):
  `teacher-apply` (uses `authenticateRequest` + `ensureAutoVerifiedTeacher`), `teacher-tests-list`, `teacher-test-update`, `teacher-test-delete`, `teacher-draft-save`, `teacher-draft-load`, `teacher-generate`, `teacher-test-publish`, `teacher-invites`, `teacher-results`, `teacher-reset-attempt`, `teacher-bank-submit`, `teacher-export-data`, `teacher-delete-account-data`
- Mixed Teacher / Owner (`authenticateTeacher` or `authenticateRequest` + `isAdminIdentity`): `teacher-purge-expired`
- Public / Guest / Token-authenticated (`checkMethodAndCors` only, no Firebase ID token):
  - `test-join` (`GET` public preview or `POST` PIN/invite precheck)
  - `teacher-exam-start` (`POST` guest join + cookie/token issue)
  - `teacher-exam-sync` (`POST` attempt-token authenticated)
  - `teacher-exam-submit` (`POST` attempt-token authenticated)
  - `result-view` (`GET` or `POST` result-token authenticated)

### 1.2 Legacy Netlify Functions (`netlify/functions/`)

`netlify/functions/` contains 20 historical student/admin/public files (`admin-*`, `chapter-summary.js`, `classify-mistakes.js`, `delete-account.js`, `exam-*`, `generate-batch.js`, `notebook-proxy.js`, `public-testimonials.js`, `save-preferences.js`, `session-start.js`, `submit-*`, `sync-gamification.js`, `top-question*`, `verify-batch.js`). None of the `/api/teacher/*` endpoints exist under `netlify/functions/`. Per Owner Decision #4, Paper AI deploys to Vercel only: `.vercelignore` excludes `netlify/` and `netlify.toml` while keeping them in git for rollback, and Phase 4 security fixes were intentionally **not** ported to `netlify/functions/` (legacy Netlify site decommissioning tracked in `docs/INFRASTRUCTURE_CHECKLIST.md`).

---

## 2. User Input Entry Points

| Channel | Entry Points | Validation / Sanitization Location |
|---|---|---|
| JSON Body (`req.body` / stream) | All `POST` handlers via `readJsonBody` (`api/_lib/http.js:118-165`, default 256 KB; teacher endpoints override to `16 KB`–`256 KB`) | Handler-specific schema checks; `teacher-validators.js`, `feedback-validation.js`, `prompts.js` |
| URL Query Params | `resolveApiRouteSlug` / `resolveTeacherRouteSlug` (`req.query.route`), `top-questions`, `admin-*`, `teacher-tests-list`, `teacher-draft-load`, `teacher-results`, `teacher-invites`, `test-join` (`code`, `invite`), `result-view` (`k`), `teacher-export-data` | `getQueryParams(req)` (`api/_lib/http.js:17-30`), `SAFE_TEST_ID_RE`, regexes |
| Request Headers | `Authorization: Bearer <idToken>`, `X-User-Gemini-Key`, `X-User-Gemini-Model`, `X-Notebook-Token`, `Idempotency-Key` / `X-Idempotency-Key`, `X-Teacher-Attempt-Token`, `Origin`, `X-Forwarded-For`, `X-Real-IP` | `getHeader` (`api/_lib/http.js:3-15`), `extractByokHeaders` (`api/_lib/byok.js:30-45`), `extractAttemptToken` (`api/teacher/_lib/teacher-attempts.js:66-72`) |
| Cookies | `Cookie` header parsed into `pai_tatt_<sha256(cookie:testId).slice(0,16)>` (`parseCookies` in `teacher-auth.js:41-59`) | `attemptTokenHash` + `timingSafeHashEqual` (`teacher-auth.js:10-19`) |
| URL Path | `/api/:route`, `/api/teacher/:route`, `/t/?c=<code>&i=<invite>`, `/t/result/?k=<token>` | `ROUTES[slug]` / `TEACHER_ROUTES[slug]` object lookup |

---

## 3. Secrets, Credentials, Tokens & Role Checks Inventory

| Asset / Token | Sensitivity | Where Generated / Read / Stored | Comparison / Transmission / Auth Check |
|---|---|---|---|
| `GEMINI_API_KEY` | Secret (Env) | Server `process.env.GEMINI_API_KEY` (`api/_lib/gemini.js:88-115`) | Sent only in `x-goog-api-key` header to `generativelanguage.googleapis.com`; redacted via `.split(secret).join("[REDACTED]")` in error messages (`gemini.js:21-25`) |
| `FIREBASE_SERVICE_ACCOUNT_B64` | Secret (Env) | Server `process.env.FIREBASE_SERVICE_ACCOUNT_B64` (`api/_lib/auth.js:14-27`) | Base64 JSON -> Firebase Admin SDK `cert()` |
| `TURNSTILE_SECRET_KEY` | Secret (Env) | Server `process.env.TURNSTILE_SECRET_KEY` (`teacher-attempts.js:84`); disabled unless `TEACHER_TURNSTILE_ENABLED=true` (`teacher-config.js:61-65`) | Form-encoded `POST` to `https://challenges.cloudflare.com/turnstile/v0/siteverify` (`teacher-attempts.js:89-99`) |
| `TEACHER_IP_HASH_SALT` | Secret / Pseudorandom Salt (Env) | Server `process.env.TEACHER_IP_HASH_SALT` falling back to `ALLOWED_ORIGIN` or `"paper-ai-teacher"` (`teacher-auth.js:37`) | SHA-256 `${salt}|${ip}` |
| `ALLOWED_ORIGIN` | Config (Env) | Server `process.env.ALLOWED_ORIGIN` (`.env.example:14`, `api/_lib/http.js:41-45`) | CORS origin allowlist; `getCorsHeaders` fails closed with HTTP 500 only in prod (`VERCEL_ENV === "production"` / `CONTEXT === "production"`) when missing (`http.js:190-194`) |
| `ADMIN_EMAILS` | Access Control (Env + Hardcoded Fallback) | `api/_lib/auth.js:34-46` & `firestore.rules:13-22` | Defaults to `['adityagawande2709@gmail.com', 'paperaitestgenerator@gmail.com']` when `ADMIN_EMAILS` unset; checked with `email_verified` |
| Firebase ID Token | Auth Bearer Token | Client Firebase Auth SDK (`sessionStorage`/IndexedDB/localStorage by SDK); server `admin.auth.verifyIdToken(token)` (`api/_lib/auth.js:90`) | Verified without `checkRevoked: true` in `auth.js:90`; `auth_time` checked only in `delete-account.js:49-60` |
| Teacher Role (`teachers/{uid}`) | RBAC Source of Truth | `ensureAutoVerifiedTeacher` (`teacher-auth.js:77-111`) | **Any signed-in Firebase user is auto-approved**, overwriting prior `rejected`/`suspended` status! |
| BYOK Gemini Key (`X-User-Gemini-Key`) | Student Secret | Client `sessionStorage` or `localStorage` if `paper_byok_remember=1` (`js/byok.js:3-8`); sent in `X-User-Gemini-Key` | Validated by `BYOK_KEY_RE`; sent to Google `generativelanguage.googleapis.com` (`gemini.js:88-100`, `byok-validate.js:55`); accepted by `teacher-bank-submit.js:145-156` as fallback arg |
| Notebook OAuth Token (`X-Notebook-Token`) | Student OAuth Token | Client module memory (`js/notebook-export/auth.js:15-16`) | Forwarded in `Authorization: Bearer` to `https://notebook.googleapis.com/v1/${endpointPath}` (`api/_handlers/notebook-proxy.js:36-44`) |
| Guest Attempt Token | Guest Cookie Token | `generateOpaqueToken(24)` (192-bit CSPRNG, `teacher-auth.js:21-23`) | **HttpOnly Cookie only** (`pai_tatt_<hash>`; omitted from JSON body; SHA-256 stored; `timingSafeHashEqual` + `X-Requested-With: PaperAI` CSRF header + Origin check) |
| Share Code | Public Test Identifier | `generateShareCode(10)` (`crypto.randomInt`, `teacher-invites.js:16-23`, default 10 chars) | Stored plaintext as lookup doc ID in `shareCodes/{code}` (`[A-Z0-9]{10,24}`) |
| Single-Use Invite Code | Guest Access Secret | `generateInviteCode(12)` (`crypto.randomInt`, `teacher-invites.js:43-50`) | Keyed `hmacSha256Hex("invite:" + norm)` (`TEACHER_HMAC_SECRET`); consumed in Firestore transaction (`teacher-exam-start.js`) |
| Live PIN | Low-Entropy Access Secret | Teacher-supplied `[A-Z0-9]{4,8}` | Keyed `hmacSha256Hex("pin:" + clean)` (`TEACHER_HMAC_SECRET`), backward-compatible verify helper, progressive per-test backoff |
| Result Token (`#k=<token>`) | Guest Result Secret | `generateOpaqueToken(24)` (`teacher-attempts.js`) | Sent in `#k=` URL fragment + fetched via `POST /api/teacher/result-view`; SHA-256 hashed (`resptr_<hash>`); never persisted in `localStorage`/`IndexedDB` |
| Exam Shuffle Seed | Integrity / Anti-Cheat Seed | Core & Teacher: `crypto.randomBytes(16).toString("hex")` (`exam-start.js`, `teacher-attempts.js`) | Server-only CSPRNG shuffle seed (never leaks `sessionId` as PRNG seed) |
| Firebase Web `apiKey` | Public Client Identifier | `js/firebase-init.js:32` (`AIza...REDACTED`) | Public by Firebase design; requires HTTP referrer + API restrictions in Google Cloud Console |

---

## 4. Regular Expressions & ReDoS Audit

Benchmark run via Node v24.22.0 (`performance.now()` on adversarial inputs):

| Location | Pattern Purpose | Regex | Risk / Measured Worst-Case Timing |
|---|---|---|---|
| `js/feedback-validation.js:56` | HTML open-tag detection in feedback (`containsLinkOrHtml`) | `/<\s*\/?\s*[a-z!][^>]*>/i` | **Vulnerable (O(n^2) ReDoS)**: `'< !'.repeat(n)` -> `11.43ms` (n=1k), `271.63ms` (n=5k), `4608.91ms` (n=20k) — uncapped input before `.slice` if `validateFeedbackSubmission` called cleanly, safe only up to body cap |
| `api/teacher/_lib/teacher-questions.js:21,44` & `teacher/js/teacher-editor.js:13` | Match `[SVG: <svg>...</svg>]` blocks | `/\[SVG:\s*<svg[\s\S]*?<\/svg>\]/gi` | **Vulnerable (O(n^2) ReDoS)**: `'[SVG: <svg>'.repeat(n)` -> `12.43ms` (n=1k), `292.28ms` (n=5k), `5202.67ms` (n=20k) — runs on un-truncated strings per question |
| `js/ui.js:111` & `teacher-questions.js:25` | Parse SVG tags & strip dangerous blocks (`107-108`) | `/<(\/?)([a-zA-Z0-9:-]+)([^>]*)>/g` | **Parser Breakage / Bypass** (`[^>]` breaks on `>` in quoted attrs); linear ~0.37ms at 10KB |
| `api/teacher/_lib/teacher-validators.js:10` | Server email validation | `/^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,24}$/` | Linear `0.23ms` at 10KB; **permits `/` and `..` path traversal characters** in local part |
| `api/_lib/exam-engine.js:26` | Option cross-reference detection | `/(?:both\s*(?:\(?[a-d]\)?\|...)...)/i` | Linear `1.13ms` at `5000x` |
| `js/config.js:102-103` | BYOK model & key validation | `/^gemini-[a-z0-9.\-]+$/`, `/^[A-Za-z0-9._\-]{16,256}$/` | Linear `0.54ms` at 10KB |
| `api/_handlers/session-start.js:22` & `teacher-generate.js:32` | Prompt injection filter | `/(?:ignore\s+...\|system\s+prompt\|...)/i` | Easily bypassed by synonyms/Unicode/newlines; applied before prompt interpolation |
| `js/ui.js:198` | Aldehyde SMILES repair lookbehind | `/(?<=^\|[A-Za-z0-9()=\-#])CHO(?=$ \|[)\]])/g` | Linear `0.33ms` at 10KB |

---

## 5. JSON Parsing, Dynamic Keys, Spreads & Prototype Pollution Sinks

- **JSON parsing:** All API requests go through `readJsonBody` (`api/_lib/http.js:118-165`), parsing body text via `JSON.parse` without reviver (`__proto__` stripped only at top level when JSON.parse creates plain objects, wait: `JSON.parse('{"__proto__": ...}')` creates an own enumerable `"__proto__"` property in V8/Node!).
- **Route dispatch on plain objects without `Object.hasOwn`:**
  - `api/[route].js:50`: `const fn = ROUTES[slug];` (hitting `constructor`, `toString`, `valueOf` returns native `Function` prototypes -> throws `TypeError` or 500 instead of 404!).
  - `api/teacher/[route].js:66`: `const fn = TEACHER_ROUTES[slug];` (same prototype lookup).
- **Dynamic User/Document Key Assignments on Plain `{}` Objects (Prototype Key Pollution Vectors):**
  - `api/teacher/_handlers/teacher-generate.js:64`: `cleanTopicsBySubject[subj] = items;`
  - `api/teacher/_handlers/teacher-draft-save.js:52`: `out[subj] = cleaned;`
  - `api/teacher/_lib/teacher-scoring.js:210-220`: `subjectBreakdown[subj] = ...`
  - `api/teacher/_lib/teacher-attempts.js:443,468,472`: `qStats[cqId] = cur;` and `cur.optionCounts[canonicalLetter]`
  - `api/_lib/exam-engine.js:409-440`: `nextDoc[examKey][subj][topic] = ...` (Firestore writes fail/behave unexpectedly if key is `__proto__`).

---

## 6. Randomness Inventory (`Math.random()` vs CSPRNG)

| File & Line | Purpose | Primitive Used | Security Impact |
|---|---|---|---|
| `api/teacher/_lib/teacher-auth.js:22` | Attempt tokens, result tokens | `crypto.randomBytes(bytes).toString("base64url")` | **Strong** (192-bit CSPRNG) |
| `api/teacher/_lib/teacher-invites.js:20,47` | Share codes, invite codes | `crypto.randomInt(ALPHABET.length)` | **Strong** (CSPRNG, zero modulo bias) |
| `api/_handlers/exam-start.js:88` | Student exam shuffle seed | `crypto.randomBytes(16).toString("hex")` | **Strong** |
| `js/strict-exam.js:47-48` | Browser tab `deviceId` | `crypto.randomUUID()` with **`Math.random()` fallback** | Fallback predictable if `crypto.randomUUID` missing |
| `js/ui-states.js:376-377` | `createIdempotencyKey` | `crypto.randomUUID()` with **`Math.random()` fallback** | Predictable fallback |
| `js/api.js:239` | `startIdemKey` | **`Math.random().toString(36)`** | Should use `crypto.randomUUID()` / `crypto.getRandomValues` |
| `notebook.html:853` | Vault practice shuffle | **`Math.random() - 0.5`** | Biased non-crypto UI shuffle (low security impact) |
| `jee-generator.html:823`, `mht-cet-generator.html:761`, `neet-generator.html:807` | UI watermark suffix fallback | **`Math.random()`** | Visual watermark only |
| `teacher/js/teacher-editor.js:17,588`, `teacher/js/teacher-create.js:165` | Local draft question ID / `tabClientId` | **`Math.random()`** | Local UI IDs (low risk, recommend `crypto.randomUUID()`) |

---

## 7. Parsers & Export Builders (HTML, SVG, CSV, Markdown, ICS)

| Format / Feature | File & Line | Mechanism | Vulnerability / Gap |
|---|---|---|---|
| **SVG Sanitizer (Client)** | `js/ui.js` | Linear quote-aware tokenizer (`replaceSvgTagBlocksLinear` + DOMPurify SVG profile when loaded) | **Fixed (`26e3c1f`, `0eaf321`):** Linear O(n) pass; DOMPurify SVG profile (`admin.html`, `*-generator.html`, `teacher/create.html`, `t/`) |
| **SVG Sanitizer (Server)** | `api/teacher/_lib/teacher-questions.js` | Bounded `indexOf` SVG block scan + quote-aware tokenizer (`sanitizeTeacherSvgText`) | **Fixed (`26e3c1f`, `fcce330`):** Zero ReDoS; `<svg/onload>` stripped cleanly |
| **Admin Portal DOM** | `admin.html` | `escapeHtml` across all user/attempt/history/breakdown DOM sinks; auth verified via `/api/admin-metrics` | **Fixed (`26e3c1f`)** |
| **Student Score Box DOM** | `jee-generator.html`, `mht-cet-generator.html`, `neet-generator.html` | `escapeHtml` on `estimateDisclaimer` / `submissionNote` | **Fixed (`26e3c1f`)** |
| **Status Link Banner** | `js/ui-states.js:1365-1366` | `^https?:\/\/` protocol filter on `statusPageUrl` + `escapeHtml` | **Fixed (`26e3c1f`)** |
| **Markdown Export** | `js/notebook-export/markdown.js:44-89` | Regex strips `<svg>` & HTML tags, exports `.md` Blob | Not rendered as HTML in Paper AI; regex strip on Markdown text only |
| **Teacher CSV Export** | `teacher/js/teacher-csv.js` | Prefixes `'` if `/^[ \t]*[=+\-@\t\r]/` + newline cell escapes | **Fixed (`fcce330`)** |
| **Feedback CSV Export** | `js/feedback-validation.js` | Prefixes `'` if `/^[ \t]*[=+\-@\t\r]/` + newline cell escapes | **Fixed (`fcce330`)** |
| **Guest `.ics` Calendar** | `t/js/guest-ics.js` | Escapes backslashes `\`, `\;`, `\,`, newlines | **Fixed (`fcce330`)** |

---

## 8. Cache-Control, Vary & Forwarding Headers / Client IP

| Endpoint / Static Route | `Cache-Control` / `Vary` | Client IP / Host Handling |
|---|---|---|
| `GET /api/public-testimonials` | `public, s-maxage=600, stale-while-revalidate=60`, `Vary: Origin` (`public-testimonials.js:84`) | Never reflects `Host` or `X-Forwarded-Host`; queries Firestore public docs only |
| All authenticated / teacher / guest API routes (`api/_lib/http.js:69,108`, `api/teacher/`) | `Cache-Control: no-store`, `Vary: Origin` | Never reads `Host` / `X-Forwarded-Host` for URL construction; strict CORS omits `Allow-Origin` on foreign origins & returns `403` on foreign `OPTIONS` (`026bab1`) |
| `getClientIpAddress(req)` (`api/teacher/_lib/teacher-auth.js`) | Reads `x-vercel-forwarded-for`, `cf-connecting-ip`, `x-real-ip`, `req.socket.remoteAddress`; ignores spoofable `x-forwarded-for` | **Fixed (`5b65170`)** |
| Core API rate limits | `consumeUidRateLimit` + in-memory fallback (`quotas.js`) covering `byok-validate`, `delete-account`, `save-preferences`, `admin-*` | **Fixed (`5b65170`)** |
| Static assets (`vercel.json`) & `.vercelignore` | Strict CSP (`no 'unsafe-inline'` in `script-src`, 37 SHA-256 hashes); `.vercelignore` excludes `tests/`, `teacher/tests/`, `docs/`, `scripts/`, `audit/`, `netlify/`, `*.md`, `*.pdf`, `stitch_*` | **Fixed (`bce64c7`, `d645c23`)** |

---

## 9. Cookie Inventory

| Cookie Name | Attributes | Scope | Purpose | Status |
|---|---|---|---|---|
| `pai_tatt_<16-hex>` | `HttpOnly; SameSite=Lax; Secure; Max-Age=31536000` | `Path=/api/teacher` | Guest attempt lock & cookie-only session token (`extractAttemptToken` accepts cookies only; omitted from JSON body; CSRF verified via `X-Requested-With: PaperAI` + `Origin`) | **Fixed (`026bab1`)** |

---

## 10. Text Sinks Reaching Prompts, DOM, CSV & Exports

- **Prompts (`api/_lib/prompts.js`, `api/chapter-summary.js`, `teacher-generate.js`):** Prompt injections guarded via sanitized topic inputs, delimited `<UNTRUSTED_QUESTIONS_JSON>` data wrappers, and stripped quotes/control characters (`fcce330`).
- **DOM (`innerHTML`):** All identified XSS sinks escaped (`admin.html`, generator score boxes, `ui-states.js` protocol check) + DOMPurify (`@3.2.4` + SRI) + linear SVG serializer + strict script CSP without `'unsafe-inline'`.
- **Logs (`console.*`):** Verified clean of tokens, BYOK keys, answer keys, and student PII across `api/_lib/` and `api/teacher/`; automated log-scrubbing regression tests added in `tests/security/check19-logs-byok-ssrf.test.js` (`0eaf321`).

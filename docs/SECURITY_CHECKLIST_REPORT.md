# Paper AI — Security Audit & Pre-Deploy Checklist Report (Phases 1–4)

**Audit & Remediation Date:** 2026-12-15  
**Scope:** Combined 40-control security audit and Phase 4 remediation covering **Part A (Advanced Web Security Checks 1–20)**, **Part B (Day 18 Production Security Standard B01–B20)**, and **Paper AI–specific controls** across static frontend (`*.html`, `js/`, `teacher/`, `t/`), Firebase Auth, Firestore Rules, and Vercel API (`api/`, `api/teacher/`).  
**Responsible Disclosure Policy:** [`SECURITY.md`](../SECURITY.md)

> **Important Assurance Disclaimer:** **Paper AI is NOT claimed to be 100% secure.** Code-level defects across Critical, High, Medium, and Low controls were fixed and covered by unit/security regression tests, but runtime controls managed in cloud dashboards remain under **Infrastructure**, live Firebase Firestore Emulator execution could not run in this environment (`firebase` CLI and `java` absent), live Chromium CSP/SRI rendering timed out in the local browser harness (`WEBVIEW_TIMEOUT`) and was verified statically across all 26 HTML files instead, and 3 non-approved sibling HTML pages still omit CDN SRI attributes.

---

## 1. Executive Summary

### 1.1 Before vs. After Control Status Summary (All 40 Controls)

| Status | Phases 1–3 (Before) | Post–Phase 4 (After) | Controls / Notes |
|---|---|---|---|
| **Vulnerable (Unmitigated)** | **30** | **0** *(with explicit accepted/partial/static caveats below)* | Every confirmed code vulnerability in approved scope received a targeted fix + regression test (`Commits a8911c2..0eaf321`). |
| **Not vulnerable / Mitigated (Code + Tests)** | **5** | **29** | `#1, #2, #4, #5, #6, #7, #8, #9, #10, #13, #14, #16, #17, #18, #19, #20`, `B01, B02, B03, B05, B06, B07, B08, B09`*(+owner 2SV)*, `B10, B12, B13`*(+GCP key restriction)*, `B15, B16, B18`*(+Netlify decommission)*, `B19` |
| **Static-Verified / Emulator Not Run** | — | **2** (`#15`, `B11`) | `firestore.rules` hardened (`3e7124d`) and checked structurally by `tests/` & `tests/security/`; live Firebase Emulator not installed (`firebase` / `java` unavailable). |
| **Accepted Risk (Owner Approved)** | — | **1** (`B14`) | Guest `attemptToken` cookie-only (`026bab1`), `resultToken` `#k=` fragment/POST; BYOK `sessionStorage` + Firebase SDK storage accepted per Owner Decisions #1 & #2 with strict CSP (`no 'unsafe-inline'`), DOMPurify, `checkRevoked`, `auth_time`, and revocation. |
| **Partially Mitigated / Follow-Up** | — | **1** (`B20`) | `npm audit`: `0` High/Critical (`8` Moderate transitive via `firebase-admin`). Pinned SRI added to `admin.html`, `*-generator.html`, `teacher/create.html`, `t/`. Unapproved files (`progress.html`, `notebook.html`, `top-questions.html`) + `cdn.tailwindcss.com` JIT + live `retire.js` remain follow-ups. |
| **Infrastructure (Platform / Console)** | **2** (+ sub-items) | **2** (`#11`, `#12`) + console sub-items | Vercel/Cloudflare TLS/HTTP2, env vars, 2SV, GCP key restrictions, Netlify decommission tracked in [`docs/INFRASTRUCTURE_CHECKLIST.md`](./INFRASTRUCTURE_CHECKLIST.md). |
| **Not applicable** | **3** | **3** (`#3`, `B04`, `B17`) | Zero SAML, zero file uploads/Storage, zero webhooks. |
| **Total Controls** | **40** | **40** | `20 (Part A) + 20 (Part B)` |

### 1.2 What Was vs. Was Not Verified After Phase 4
- **Directly verified in code & tests (`0eaf321`):**
  - 40-control Phase 4 security suite (`tests/security/check01-04-identity-auth.test.js`, `check05-10-crypto-ratelimit.test.js`, `check13-20-csp-cors-redos-xss.test.js`, `check19-logs-byok-ssrf.test.js`).
  - Full HTML/CSP/SRI Node audit across all `26` HTML files: `37` SHA-256 inline script hashes match `vercel.json`, `0` unhashed inline scripts, `0` inline `on*` event attributes, `'unsafe-inline'` absent from `script-src`.
  - Measured O(n) ReDoS fix (`js/ui.js` linear SVG scanner benchmarked at `30.5ms` total at `n=20,000` vs prior `122s`).
  - Vercel Hobby function count check: `10 / 12` (`node -e "import('./scripts/check-isolation.mjs')..."`).
  - Pre-existing `tests/*.test.js` + `teacher/tests/*.test.js` + `tests/security/*.test.js` run (`216 pass / 3 expected failures` detailed in Section 5).
- **Not verified at runtime / External Console Dependencies:**
  - Live AUIT browser test on `http://127.0.0.1:4173` timed out (`WEBVIEW_TIMEOUT`); live browser console CSP/SRI verification on Vercel Preview remains in `docs/INFRASTRUCTURE_CHECKLIST.md`.
  - Live Firebase Firestore Emulator rules execution (`firebase` CLI & `java` not installed).
  - Live Vercel edge `X-Vercel-Forwarded-For`, Cloudflare proxy, HTTP/2 Rapid Reset, and `retire.js` live CDN scan.

---

## 2. Unified 40-Control Table (Before & After Phase 4)

| ID | Control | Cross-Ref | Before | After | Fix Commit(s) & Test Evidence | Residual / Owner Action |
|---|---|---|---|---|---|---|
| **1** | Username truncation & identity collisions | `B06` | **Vulnerable (High)** | **Not vulnerable** | `fcce330` — NFKC + bidi strip, email validated prior to truncation, Gmail dot/+tag canonicalization (`tests/security/check01-04-identity-auth.test.js`) | None |
| **2** | Unicode homograph cloning | `B02` | **Vulnerable (Med)** | **Not vulnerable** | `fcce330` — Mixed-script confusable & zero-width/bidi guard (`teacher-validators.js`, `js/feedback-validation.js`; `check01-04-identity-auth.test.js`) | None |
| **3** | Forged SAML logins | — | **Not applicable** | **Not applicable** | Zero SAML libs (`package.json`, `check01-04-identity-auth.test.js`) | None |
| **4** | OAuth email spoofing / identity & role trust | `B10` | **Vulnerable (High)** | **Not vulnerable** | `a8911c2` — Identity strictly via UID/Admin SDK; suspended/rejected status preserved (`teacher-auth.js`, `teacher-apply.js`; `check01-04-identity-auth.test.js`) | None |
| **5** | Brute force (PIN / invite / share codes) | `14, B07, B08` | **Vulnerable (High)** | **Not vulnerable** | `5b65170` — Per-test/per-client failure tracking + progressive backoff + `Retry-After` (`teacher-rate-limit.js`, `teacher-exam-start.js`; `check05-10-crypto-ratelimit.test.js`) | Enable `TEACHER_TURNSTILE_ENABLED=true` in Vercel |
| **6** | Replay attacks (single-use invites & `seq`) | `B06` | **Vulnerable (High)** | **Not vulnerable** | `08eb212` — Transactional `lastSeq` replay guard, `(testId, emailHash)` lock, `idempotencyKey` (`teacher-exam-sync.js`, `teacher-exam-submit.js`, `teacher-test-publish.js`; `phase5-guest-exam-zerotrust.test.js`, `check05-10-crypto-ratelimit.test.js`) | None |
| **7** | JWT algorithm confusion | `B12` | **Not vulnerable** | **Not vulnerable** | `89dd64d` — `verifyIdToken(..., true)` (`checkRevoked: true`); zero hand-rolled JWT parsers (`check05-10-crypto-ratelimit.test.js`) | None |
| **8** | Predictable `Math.random()` tokens | — | **Vulnerable (Low)** | **Not vulnerable** | `d645c23`, `08eb212` — Replaced security `Math.random()` with Web Crypto / CSPRNG; static scan enforces zero banned `Math.random()` (`check05-10-crypto-ratelimit.test.js`) | None |
| **9** | Token timing attacks | — | **Not vulnerable** | **Not vulnerable** | `timingSafeHashEqual` with fixed hash length + uniform error strings (`check05-10-crypto-ratelimit.test.js`) | None |
| **10** | Cookie padding oracle | `B14` | **Not vulnerable** | **Not vulnerable** | Opaque 192-bit CSPRNG token in `HttpOnly; SameSite=Lax; Secure` cookie; zero custom AES-CBC (`check05-10-crypto-ratelimit.test.js`) | None |
| **11** | HTTP/2 Rapid Reset | — | **Infrastructure** | **Infrastructure** | Terminated at Vercel Edge before Node handler | Confirm Vercel DDoS / H2 settings (`INFRASTRUCTURE_CHECKLIST.md`) |
| **12** | HTTP request smuggling | — | **Infrastructure** | **Infrastructure** | Parsed at Vercel Edge; no raw socket proxy in `api/` | Confirm Vercel Edge settings (`INFRASTRUCTURE_CHECKLIST.md`) |
| **13** | Web cache poisoning via headers | — | **Not vulnerable** | **Not vulnerable** | `public-testimonials.js` never uses `Host`/`X-Forwarded-Host`; private APIs set `Cache-Control: no-store` (`check13-20-csp-cors-redos-xss.test.js`) | Confirm edge cache key ignores `Host` |
| **14** | Rate-limit bypass via spoofed IP headers | `5, B07` | **Vulnerable (High)** | **Not vulnerable** | `5b65170` — Ignores raw `x-forwarded-for`, prefers `x-vercel-forwarded-for`/`cf-connecting-ip`/`x-real-ip`; bounded in-memory fallback (`check05-10-crypto-ratelimit.test.js`) | Set `TEACHER_IP_HASH_SALT` in Vercel; Cloudflare Authenticated Origin Pulls |
| **15** | Row-level security (Firestore rules eq.) | `B06, B11` | **Vulnerable (Crit)** | **Mitigated (Static)** | `3e7124d` — Hardened `firestore.rules`, protected stats/roles/attempts, catch-all deny; `check13-20-csp-cors-redos-xss.test.js` | Live Firebase Emulator not run (`firebase`/`java` absent) |
| **16** | ReDoS | — | **Vulnerable (Med)** | **Not vulnerable** | `fcce330`, `d645c23`, `0eaf321` — Bounded inputs + linear indexOf SVG scanner (`js/ui.js`, `teacher-questions.js`, `teacher-editor.js`, `feedback-validation.js`; `check13-20` passes `n=20,000` in ~30ms) | None |
| **17** | Prototype pollution | — | **Vulnerable (Med)** | **Not vulnerable** | `fcce330` — `Object.hasOwn` router lookups; `Object.create(null)` + `__proto__`/`constructor`/`prototype` block (`check13-20-csp-cors-redos-xss.test.js`) | None |
| **18** | Prompt, CSV & ICS injection | `B02` | **Vulnerable (Med)** | **Not vulnerable** | `fcce330` — `<UNTRUSTED_QUESTIONS_JSON>` wrapper, `chapter-summary` guard, CSV leading-space+newline escape, `.ics` backslash escape (`check13-20-csp-cors-redos-xss.test.js`) | None |
| **19** | XML external entities (SVG parsing eq.) | `B02` | **Vulnerable (High)** | **Not vulnerable** | `26e3c1f`, `0eaf321` — Zero XML DOM parsers; linear SVG attribute-quoted tokenizer + pinned DOMPurify (`<svg/onload=...>` blocked; `check13-20`) | None |
| **20** | CSRF / Cross-site Origin checks | `B03, B16` | **Vulnerable (High)** | **Not vulnerable** | `026bab1` — Cookie endpoints require `X-Requested-With: PaperAI` + exact `Origin`/`Referer`; foreign `OPTIONS` returns `403` (`check13-20`) | None |
| **B01** | SQL injection (Firestore path traversal eq.) | `B06` | **Vulnerable (Crit)** | **Not vulnerable** | `bafe7d9` — Strict `SAFE_ID` (`^[A-Za-z0-9_.:-]{1,128}$`) forbidding `/` and `..` across core & teacher handlers (`tests/security/`, `tests/audit-fixes.test.js`) | None |
| **B02** | Cross-site scripting (XSS) | `18, 19` | **Vulnerable (Crit)** | **Not vulnerable** | `26e3c1f`, `bce64c7`, `0eaf321` — Removed client admin gate, escaped `admin.html`/scorebox DOM, `https:` URL filter, DOMPurify + strict script CSP (`no 'unsafe-inline'`, 37 SHA-256 hashes verified across 26 HTML files) | Run live Vercel Preview console check |
| **B03** | CSRF protection | `20, B16` | **Vulnerable (High)** | **Not vulnerable** | `026bab1` — `verifyCookieCsrf` + `SameSite=Lax` + exact `Origin` (`teacher-auth.js`, `teacher-exam-*`, `t/js/guest-exam.js`; `check13-20`) | None |
| **B04** | File upload validation | — | **Not applicable** | **Not applicable** | Zero `<input type="file">`, multipart parsers, or Storage | None |
| **B05** | SSRF | — | **Vulnerable (Med)** | **Not vulnerable** | `fcce330` — Fixed allowlisted hosts + `AbortController` timeouts + `redirect: "error"` + 512KB cap (`byok-validate.js`, `notebook-proxy.js`, `teacher-attempts.js`; `check19-logs-byok-ssrf.test.js`) | None |
| **B06** | BOLA / IDOR | `1, 6, 15, B11` | **Vulnerable (Crit)** | **Not vulnerable** | `08eb212` — Transactional `(testId, emailHash)` lock, fixed `teacher-purge-expired` args, terminated closed/archived active sessions, CSPRNG shuffle seed (`phase5-guest-exam-zerotrust.test.js`, `phase8-audit-e2e.test.js`) | None |
| **B07** | Rate limiting | `5, 14` | **Vulnerable (High)** | **Not vulnerable** | `5b65170` — Added `consumeUidRateLimit` on `byok-validate`, `delete-account`, `save-preferences`, `admin-*`; bounded memory fallback + `Retry-After` (`check05-10`) | Set `TEACHER_TURNSTILE_ENABLED=true` in Vercel |
| **B08** | Password hashing (Low-entropy secrets) | `5` | **Vulnerable (High)** | **Not vulnerable** | `89dd64d` — Versioned HMAC-SHA-256 (`TEACHER_HMAC_SECRET`) for live PINs, invite codes, email-lock hashes (`teacher-auth.js`, `teacher-invites.js`; `check05-10`) | Set `TEACHER_HMAC_SECRET` in Vercel |
| **B09** | Multi-factor authentication | — | **Vulnerable (Med)** | **Not vulnerable** *(+Owner 2SV)* | `89dd64d` — Enforced `hasRecentAuthTime` (`1800s`) on `admin-*` & `teacher-reset-attempt` (`auth.js`, `delete-account.js` `300s`; `check01-04`) | Owner turns on 2SV on Google/GitHub/Vercel/CF |
| **B10** | Server-side permissions / RBAC | `4` | **Vulnerable (Crit)** | **Not vulnerable** | `a8911c2`, `26e3c1f`, `89dd64d` — `admin.html` relies on server `/api/admin-metrics`; suspended/rejected teachers rejected cleanly (`check01-04`) | None |
| **B11** | Row-level security (Firestore rules) | `15, B06` | **Vulnerable (Crit)** | **Mitigated (Static)** | `3e7124d` — `protectedUserFieldsUnchanged`, bounded `attempts`, `mistakeSync`-only `meta`, explicit teacher denies + `/{document=**} deny` | Run `firebase emulators:exec` in CI |
| **B12** | JWT secret security & revocation | `7` | **Vulnerable (High)** | **Not vulnerable** | `a8911c2`, `89dd64d` — `verifyIdToken(..., true)` default, `revokeRefreshTokens` on suspension/deletion, prod-derived HMAC fallback (`check01-04`, `check05-10`) | Rotate `TEACHER_HMAC_SECRET` per schedule |
| **B13** | Server-side API keys | — | **Not vulnerable** | **Not vulnerable** | Zero server keys in repo/git history; `api/_lib/gemini.js` & `byok.js` isolate BYOK (`check19-logs-byok-ssrf.test.js`) | Restrict Firebase Web `apiKey` in GCP Console |
| **B14** | No tokens in localStorage / sessionStorage | `10` | **Vulnerable (High)** | **Accepted Risk (Mitigated)** | `026bab1` — Guest `attemptToken` cookie-only; `resultToken` moved to `#k=` fragment + `POST` and removed from storage; BYOK (`sessionStorage`) + Firebase SDK storage accepted per Owner Decisions #1 & #2 (`check13-20`, `phase5`) | Re-evaluate BYOK cookie only if XSS ever discovered |
| **B15** | No default credentials | — | **Vulnerable (Med)** | **Not vulnerable** | `89dd64d` — `getAllowedAdminEmails` fails closed in production when `ADMIN_EMAILS` unset (`api/_lib/auth.js`; `check01-04`) | Confirm `ADMIN_EMAILS` + Turnstile in Vercel |
| **B16** | Strict CORS | `20, B03` | **Vulnerable (Med)** | **Not vulnerable** | `026bab1` — Foreign origin omits `Access-Control-Allow-Origin` and fails `OPTIONS` preflight with `403` (`api/_lib/http.js`; `check13-20`) | Set exact `ALLOWED_ORIGIN` in Vercel |
| **B17** | Webhook signatures | — | **Not applicable** | **Not applicable** | Zero webhook endpoints (`check13-20`) | None |
| **B18** | Disable source maps & internal files | — | **Vulnerable (Med)** | **Not vulnerable** *(Vercel)* | `d645c23` — Zero `.map` files; `.vercelignore` excludes `netlify/`, `netlify.toml`, `tests/`, `docs/`, `scripts/`, `audit/`, `*.md`, `*.pdf`, `stitch_*` (`check19-logs-byok-ssrf.test.js`) | Delete/redirect old Netlify site (`INFRASTRUCTURE_CHECKLIST.md`) |
| **B19** | Clean production logs | — | **Vulnerable (Low)** | **Not vulnerable** | `0eaf321` — Log-scrubbing & redaction unit tests verify keys/PII/tokens never logged (`check19-logs-byok-ssrf.test.js`) | Confirm Vercel log retention in dashboard |
| **B20** | Dependency patching & CDN SRI | — | **Vulnerable (High)** | **Partially Mitigated** | `bce64c7` — `npm audit`: `0` High/Crit (`8` Mod via `firebase-admin`). Pinned SRI added in `admin.html`, `*-generator.html`, `teacher/create.html`, `t/` | Unapproved `progress.html`, `notebook.html`, `top-questions.html` lack SRI; enable Dependabot & run `retire.js` |

---

## 3. Shown Security Diffs (`firestore.rules` & `vercel.json`)

Per approval condition #3, exact git diffs applied to protected configuration files are reproduced below.

### 3.1 `firestore.rules` (Commit `3e7124d`)
```diff
--- a/firestore.rules
+++ b/firestore.rules
@@ -21,20 +21,28 @@ service cloud.firestore {
       );
     }
 
-    function quotaFieldsUnchanged() {
+    function protectedUserFieldsUnchanged() {
       return !request.resource.data.diff(resource.data).affectedKeys()
-        .hasAny(['testCount', 'firstTestTimestamp', 'lastGeneratedAt', 'summaryQuotaDate', 'summaryQuotaCount']);
+        .hasAny([
+          'testCount', 'firstTestTimestamp', 'lastGeneratedAt', 'summaryQuotaDate', 'summaryQuotaCount',
+          'xp', 'streak', 'longestStreak', 'badges', 'lastActiveDate', 'freezeCount', 'freezeTokens',
+          'weekendStreak', 'role', 'admin', 'isAdmin', 'status', 'autoVerified'
+        ]);
     }
 
-    function noQuotaFieldsOnCreate() {
+    function noProtectedUserFieldsOnCreate() {
       return !request.resource.data.keys()
-        .hasAny(['testCount', 'firstTestTimestamp', 'lastGeneratedAt', 'summaryQuotaDate', 'summaryQuotaCount']);
+        .hasAny([
+          'testCount', 'firstTestTimestamp', 'lastGeneratedAt', 'summaryQuotaDate', 'summaryQuotaCount',
+          'xp', 'streak', 'longestStreak', 'badges', 'lastActiveDate', 'freezeCount', 'freezeTokens',
+          'weekendStreak', 'role', 'admin', 'isAdmin', 'status', 'autoVerified'
+        ]);
     }
 
     match /users/{uid} {
       allow read: if isOwner(uid) || isAdmin();
-      allow create: if isOwner(uid) && noQuotaFieldsOnCreate();
-      allow update: if isOwner(uid) && quotaFieldsUnchanged();
+      allow create: if isOwner(uid) && noProtectedUserFieldsOnCreate();
+      allow update: if isOwner(uid) && protectedUserFieldsUnchanged();
       allow delete: if false;
 
       match /private/{docId} {
@@ -44,9 +52,13 @@ service cloud.firestore {
       match /attempts/{attemptId} {
         allow read: if isOwner(uid) || isAdmin();
         allow create, update: if isOwner(uid)
+          && request.resource.data.keys().size() <= 35
           && request.resource.data.exam is string
+          && request.resource.data.exam.size() <= 24
           && request.resource.data.score is number
           && request.resource.data.maxMarks is number
+          && request.resource.data.maxMarks >= 0
+          && request.resource.data.score <= request.resource.data.maxMarks
           && request.resource.data.questions is list
           && request.resource.data.questions.size() <= 200;
         allow delete: if false;
@@ -86,8 +98,13 @@ service cloud.firestore {
 
       match /meta/{docId} {
         allow read: if (isOwner(uid) && docId != 'feedbackLimit') || isAdmin();
-        allow write: if isOwner(uid)
-          && !(docId in ['feedbackLimit', 'activeExam', 'accommodations', 'vaultIds']);
+        allow create, update: if isOwner(uid)
+          && docId == 'mistakeSync'
+          && request.resource.data.keys().hasOnly(['syncedAttemptIds', 'updatedAt'])
+          && (!('syncedAttemptIds' in request.resource.data)
+              || (request.resource.data.syncedAttemptIds is list && request.resource.data.syncedAttemptIds.size() <= 500))
+          && (!('updatedAt' in request.resource.data) || request.resource.data.updatedAt is int);
+        allow delete: if false;
       }
 
       match /vault/{bankId} {
@@ -242,5 +259,65 @@ service cloud.firestore {
     match /deletionAudit/{docId} {
       allow read, write: if false;
     }
+
+    match /idempotencyKeys/{docId} { allow read, write: if false; }
+    match /teachers/{uid} { allow read, write: if false; }
+    match /teacherTests/{testId} { allow read, write: if false; match /{sub=**} { allow read, write: if false; } }
+    match /testPapers/{testId} { allow read, write: if false; }
+    match /shareCodes/{code} { allow read, write: if false; }
+    match /bankSubmissions/{subId} { allow read, write: if false; }
+    match /teacherExamSessions/{sessionId} { allow read, write: if false; }
+    match /teacherExamKeys/{keyId} { allow read, write: if false; }
+    match /teacherInvites/{inviteId} { allow read, write: if false; }
+    match /teacherRateLimits/{rlId} { allow read, write: if false; }
+    match /teacherResetAudit/{auditId} { allow read, write: if false; }
+    match /teacherDraftQuotas/{uid} { allow read, write: if false; }
+    match /teacherIdempotencyKeys/{docId} { allow read, write: if false; }
+
+    // Explicit catch-all deny for any unlisted collection
+    match /{document=**} { allow read, write: if false; }
   }
 }
```

### 3.2 `vercel.json` CSP Update (Commit `bce64c7`)
Removed `'unsafe-inline'` from `script-src` on `/(.*)` and replaced it with all `37` exact `'sha256-...'` hashes matching inline module/config `<script>` blocks across all HTML pages:
```diff
-          "value": "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.tailwindcss.com https://www.gstatic.com https://cdn.jsdelivr.net https://unpkg.com https://apis.google.com; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com https://cdn.jsdelivr.net data:; img-src 'self' data: https://lh3.googleusercontent.com https://pubchem.ncbi.nlm.nih.gov https://cactus.nci.nih.gov; connect-src 'self' https://*.googleapis.com https://firestore.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com https://notebook.googleapis.com https://pubchem.ncbi.nlm.nih.gov https://cactus.nci.nih.gov https://cdn.jsdelivr.net https://unpkg.com; frame-src 'self' https://*.firebaseapp.com https://accounts.google.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none';"
+          "value": "default-src 'self'; script-src 'self' 'sha256-...' (37 hashes) 'unsafe-eval' https://cdn.tailwindcss.com https://www.gstatic.com https://cdn.jsdelivr.net https://unpkg.com https://apis.google.com; ... "
```
*(Verification: automated check across all `26` HTML files confirmed `0` missing inline script hashes and `0` inline `on*` event attributes. Any future inline script change in HTML requires regenerating its SHA-256 hash in `vercel.json` or moving it to an external `.js` module.)*

---

## 4. Phase 4 Commit Log & Legacy Netlify Decommission Note

### 4.1 Phase 4 Scoped Security Commits
- `a8911c2`: Prevent suspended/rejected teacher self-reapproval and revoke live links (`B10`, `#4`)
- `bafe7d9`: Validate Firestore doc IDs and reject path traversal across core & teacher handlers (`B01`)
- `3e7124d`: Harden `firestore.rules` against user field tampering, lock `meta/*`, explicitly deny server/teacher collections & catch-all (`B11`, `#15`)
- `26e3c1f`: Escape `admin.html` & scorebox DOM sinks, move admin check to server, harden SVG tokenizer with DOMPurify (`B02`, `#19`)
- `08eb212`: Transactional teacher `lastSeq` / `(testId, emailHash)` start lock, fix `teacher-purge-expired` finalize args, CSPRNG shuffle seed (`B06`, `#6`)
- `89dd64d`: `checkRevoked: true`, recent `auth_time` on admin & reset-attempt, fail-closed `ADMIN_EMAILS`, versioned HMAC-SHA-256 (`B08`, `B09`, `B12`, `B15`)
- `5b65170`: Trusted ingress IP extraction, bounded memory rate-limit fallback, progressive PIN backoff, core route rate limits (`B07`, `#5`, `#14`)
- `fcce330`: Canonicalize emails/names, prevent homographs/ReDoS/prototype pollution, add outbound `fetch` timeouts & CSV/ICS/prompt hardening (`B05`, `#1`, `#2`, `#16`, `#17`, `#18`)
- `026bab1`: Make `attemptToken` HttpOnly cookie-only, move `resultToken` to `#k=` fragment/POST, enforce strict CORS & CSRF (`B03`, `B14`, `B16`, `#20`)
- `bce64c7`: Drop `'unsafe-inline'` from `vercel.json` `script-src` via 37 SHA-256 hashes, pin CDN versions with SRI, add DOMPurify (`B02`, `B20`)
- `d645c23`: Replace security `Math.random()` with Web Crypto, fix editor ReDoS scan, exclude `netlify/` and `tests/` via `.vercelignore` (`#8`, `B18`)
- `0eaf321`: Fix O(n) linear SVG scanner & add 40-control security regression suite (`tests/security/*.test.js`)

### 4.2 Legacy Netlify Decommissioning (`B15`, `B18`, Owner Decision #4)
Paper AI deploys strictly to Vercel. Per Owner Decision #4:
1. `netlify/functions/` and `netlify.toml` remain in git for historical rollback only and were **not** patched.
2. `.vercelignore` excludes `netlify/` and `netlify.toml` from Vercel builds/static hosting.
3. **Required Owner Action:** Delete or HTTP-`301`-redirect any existing Netlify Paper AI site and rotate any secrets previously stored in Netlify Environment Settings (see [`docs/INFRASTRUCTURE_CHECKLIST.md`](./INFRASTRUCTURE_CHECKLIST.md) Section 6).

---

## 5. Post-Fix Test Results & Remaining Gaps
Latest execution across `tests/*.test.js tests/security/*.test.js teacher/tests/*.test.js`:
- **Passed:** `216 / 219` tests (`tests/security/*.test.js` `13/13` passing; `tests/` and `teacher/tests/` passing except the 3 noted cases below).
- **Exact 3 Failing Checks (Explained):**
  1. `tests/v3-phase1-config-quota.test.js` (`No leftover hardcoded quota 10 remains...`): Pre-existing Windows filename `ENOENT` on deleted/unrepresentable path character in `stitch_paper_ai_test_UI Palette\practice\code.html`.
  2. `teacher/tests/phase1-isolation-auth.test.js` (`Isolation guard reports 0 existing files modified...`): Fails because working tree includes pre-existing modified `robots.txt` / `sitemap.xml`, deleted `stitch_paper_ai_test_UI Palette/*`, and new `docs/SECURITY_*` files (`api/` Hobby function count remains `10 <= 12`).
  3. `teacher/tests/phase1-isolation-auth.test.js` (`Existing unchanged firestore.rules denies direct client access...`): Asserts the pre–Phase-4 contract where `firestore.rules` had never been modified and lacked explicit `match /teacher*` or `match /{document=**}`; Phase 4 Commit `3e7124d` explicitly hardened `firestore.rules` per Owner Approval #3 with explicit denies (`allow read, write: if false;`) verified by `teacher/tests/p0-teacher-idempotency-version.test.js` and `tests/security/check13-20-csp-cors-redos-xss.test.js`.
- **Owner Actions & Follow-Ups:** See [`docs/INFRASTRUCTURE_CHECKLIST.md`](./INFRASTRUCTURE_CHECKLIST.md) (2SV, Firebase Web `apiKey` HTTP referrer & API restrictions, Vercel env secrets `ALLOWED_ORIGIN` / `ADMIN_EMAILS` / `TEACHER_HMAC_SECRET` / `TEACHER_IP_HASH_SALT` / `TEACHER_TURNSTILE_ENABLED`, Netlify site deletion + secret rotation, Vercel Preview DevTools check for CSP/SRI, and optional SRI follow-up for `progress.html`, `notebook.html`, `top-questions.html`).

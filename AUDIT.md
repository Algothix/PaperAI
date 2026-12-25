# Paper AI — Comprehensive Security, Quality & Production Readiness Audit

**Audit Date:** 2026-12-05  
**Scope:** Static HTML/Tailwind/ES module frontend, Firebase Auth & Firestore rules/indexes, Netlify serverless functions (Gemini & Notebook export), UI/Accessibility, and Production Readiness.  
**Audit Mode:** Strictly read-only inspection + existing `node --test` suite (`59/59` passing) + `npm audit` + WCAG luminance calculation. Zero code modifications were applied during this audit.

---

## Executive Summary & Release Recommendation

- **Overall Risk:** **HIGH**
- **Recommendation:** **NO-GO for unrestricted public production** until the Critical and High findings below are remediated (specifically: AI SVG/HTML sanitization for DOM XSS, server-side validation/anti-abuse on XP/attempt/revision/classify endpoints, CSP & security headers, admin XSS escaping, and protecting `summaryQuota*` fields on `users/{uid}`). For closed beta testing with trusted accounts, risk is manageable once the Critical XSS and CORS/header gaps are patched.

| Severity | Count | Key Themes |
|---|---:|---|
| **Critical** | 2 | Unsanitized AI `[SVG: ...]` / inline HTML injection into `.innerHTML`; client-trusted XP/badges & fake-ID revision farming |
| **High** | 6 | Missing CSP & security headers; stored Admin XSS in `admin.html`; uncapped prompt-injectable `subjects`/`difficulty` + missing daily Gemini circuit breaker / `classify-mistakes` rate limit; `users/{uid}` Firestore tampering on `summaryQuota*`; `setInterval` exam timer drift & no mid-test autosave; Light-mode contrast failures on `emerald`/`amber` buttons & text |
| **Medium** | 6 | Unpinned/mismatched MathJax & SmilesDrawer CDN versions with no SRI; `sw.js` stale cache-first strategy; 8 moderate transitive vulnerabilities in `firebase-admin@^12.7.0`; missing privacy deletion/retention clause & About Gemini data note; missing `rel="noopener noreferrer"` on `privacy.html`; Stitch modal shadow/rounding drift |
| **Low / Info** | 5 | Client-side `correctAnswer` visibility before submission (trade-off documented); 20 macOS `._*` junk files in root; missing `404.html` / `RUNBOOK.md` / `SECURITY.md`; single Firebase project without staging split; SEO/sitemap gaps on subpages |

---

## Phase A: Architecture & Data-Flow Recon

### Inventory
- **Public / Auth Pages (14 HTML + verification):** `index.html`, `practice.html`, `jee-generator.html`, `neet-generator.html`, `mht-cet-generator.html`, `notebook.html`, `progress.html`, `league.html`, `profile.html`, `admin.html`, `about.html`, `privacy.html`, `terms.html`, `history.html` (redirect shim), plus `googleae41eb8ef6635a82.html` (Google Search Console verification) and `20` macOS AppleDouble `._*` files in root.
- **Shared Frontend Modules (`js/`):** `firebase-init.js`, `api.js`, `ui.js`, `tailwind-config.js`, `exam-config.js`, `scoring.js`, `timetrack.js`, `attempts.js`, `srs.js`, `analytics.js`, `adaptive.js`, `fx.js`, `mascot.js`, `gamification-config.js`, plus `js/notebook-export/{auth,model,markdown,client,exporter,ui}.js` and `css/paper.css`.
- **Netlify Functions (`netlify/functions/`, bundled with `esbuild` via `netlify.toml`):**
  - `session-start.js`, `generate-batch.js`, `verify-batch.js`, `submit-attempt.js`, `classify-mistakes.js`, `submit-revision.js`, `chapter-summary.js`, `notebook-proxy.js`, `admin-metrics.js`.
  - Shared backend helpers (`netlify/functions/_lib/`): `auth.js`, `gemini.js`, `prompts.js`, `bank.js`, `rewards.js`.
- **Routing & Storage:** `netlify.toml` rewrites `/api/*` → `/.netlify/functions/:splat` (`200`). `firestore.rules` & `firestore.indexes.json` manage Firestore paths and composite indexes (`questionBank`: `exam+verified+rand`; `mistakes`: `resolved+nextReviewAt`). `sw.js` caches `/` and `/index.html`.
- **Server Environment Variables Expected:** `GEMINI_API_KEY`, `GEMINI_MODEL` (optional, default `gemini-3.5-flash-lite`), `FIREBASE_SERVICE_ACCOUNT_B64`, `ALLOWED_ORIGIN`.
- **Third-Party Scripts/Fonts:** Tailwind CDN (`cdn.tailwindcss.com`), Firebase JS SDK `10.12.0` (`gstatic.com`), Chart.js `4.4.3`, MathJax (`mathjax@4/tex-chtml.js` and `mathjax@3/es5/tex-svg.js`), SmilesDrawer (`@2.4.1` and `@2.0.1`), Google AdSense (`pagead2.googlesyndication.com` on `index.html` only), Google Fonts (`Space Grotesk`, `Source Serif 4`, `IBM Plex Mono`, `Material Symbols Outlined` with `icon_names` subset).

### System Architecture & Trust Boundaries

```text
+-----------------------------------------------------------------------------+
| TRUST BOUNDARY 1: Student Browser (Untrusted Environment)                   |
| - Static HTML + Tailwind CDN + ES Modules                                   |
| - Firebase Auth SDK (public firebaseConfig) + in-memory OAuth token (Export)|
| - Renders untrusted AI text, LaTeX (MathJax), SMILES (Canvas), SVG -> DOM   |
+------+-------------------------------+-----------------------------+--------+
       | HTTPS + Firebase ID Token     | Firebase Rules              | Google OAuth 2.0
       v                               v                             | (personal account)
+------------------------------+  +-----------------------------+    |
| TRUST BOUNDARY 2:            |  | TRUST BOUNDARY 3:           |    |
| Netlify Functions (/api/*)   |  | Cloud Firestore             |    |
| - Verifies ID token          |  | - users/{uid}/... (owner)   |    |
| - Holds GEMINI_API_KEY &     |  | - stats/{e}, leagues (ro)   |    |
|   FIREBASE_SERVICE_ACCOUNT   |  | - questionBank, sessions,   |    |
| - CORS via ALLOWED_ORIGIN    |  |   topicSummaries (no client)|    |
+------+-----------------------+  +-----------------------------+    |
       |                                                             |
       v                                                             v
+--------------------------------------+   +----------------------------------+
| TRUST BOUNDARY 4: Google AI / Gemini |   | External: Gemini Notebook API    |
| - generate-batch / verify-batch      |   | - notebook.googleapis.com/v1     |
| - classify-mistakes / chapter-summary|   | - Called directly or via zero-log|
+--------------------------------------+   |   notebook-proxy.js on CORS block|
                                           +----------------------------------+
```

---

## Findings Table

| ID | Sev | Area | File:Line | What is wrong | Proof | Recommended fix | Effort |
|---|---|---|---|---|---|---|---|
| **SEC-01** | **Critical** | XSS / Browser | `js/ui.js:158-166` | Unsanitized AI `[SVG: ...]` & inline `<svg>/<div>/<img>/<span>` HTML passthrough + unescaped raw HTML outside placeholders injected into `.innerHTML` | `[SVG: <svg onload=alert(1)>]` passes verbatim via `pushPH` (`ui.js:158-165`) and renders in `jee-generator.html:1191` & `notebook.html:597` | Escape HTML entities *before* math formatting, strip/reject `<script>`, `on*`, `<foreignObject>`, `javascript:` inside SVGs using DOMPurify (pinned SRI SVG profile) or strict DOM parser allowlist | Medium |
| **SEC-02** | **Critical** | AuthZ / Integrity | `netlify/functions/submit-attempt.js:106-114`, `submit-revision.js:46-91` | XP, accuracy badges, league scores, and SRS revision rewards trust client-supplied numbers & arbitrary/non-existent card IDs | Client can POST `attempted:100, correct:100, accuracy:100, mode:"daily"` to `submit-attempt`, or fake IDs (`fake_0001`) repeatedly to `submit-revision` to farm `+20 XP` forever (`prev = existingById.get(id) \|\| {}`) | Require valid `items[]`/`sessionId` verification for test XP/badges; in `submit-revision.js`, require `existingById.has(id)` & `!prev.resolved` and cap XP awards per day/session | Medium |
| **SEC-03** | **High** | Headers / CSP | `netlify.toml`, missing `_headers` | No `Content-Security-Policy`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `frame-ancestors`, or `Strict-Transport-Security` | Repo root has no `_headers` file and `netlify.toml:1-11` defines zero `[[headers]]` blocks | Add `_headers` (or `[[headers]]` in `netlify.toml`) with strict security headers and scoped CSP (listing Firebase, Google Fonts, jsdelivr, unpkg, Notebook API) | Quick |
| **SEC-04** | **High** | Stored XSS | `admin.html:1019-1020`, `admin.html:1205-1206`, `jee-generator.html:1104` | Unescaped student-writable Firestore fields (`topicAnalytics[].topic`, `testHistory[].submissionNote`, `paperType`, `difficulty`) rendered with `.innerHTML` | Student owns `users/{uid}` (`firestore.rules:37`); writing `<img src=x onerror=...>` to `testHistory[0].submissionNote` executes JS when an admin opens their dossier in `admin.html:1206` | Wrap `item.topic`, `item.subject`, `h.paperType`, `h.classStd`, `h.difficulty`, `h.submissionNote`, and `data.difficulty` in `escapeHtml(...)` | Quick |
| **SEC-05** | **High** | Abuse / Prompt Injection | `netlify/functions/session-start.js:140-173`, `classify-mistakes.js:53-68`, `_lib/prompts.js:173-199` | Arbitrary topic strings & `difficulty` passed into AI prompts without syllabus allowlist/length cap; `/api/classify-mistakes` has zero rate limit; no request body size cap; no global Gemini daily circuit breaker | `subjects` topic arrays and `difficulty` flow straight into `buildGenerationPrompt` (`prompts.js:175,218`); `classify-mistakes.js` calls Gemini freely on every POST | Validate topic names & difficulty lengths/allowlists; reject oversized `event.body` (>100KB); add per-user daily cap on `classify-mistakes` & global daily circuit breaker in `system/geminiUsage` | Medium |
| **SEC-06** | **High** | Firestore Rules | `firestore.rules:24-37,51-55` | `users/{uid}` client update only protects 3 quota keys (`testCount`, `firstTestTimestamp`, `lastGeneratedAt`), leaving `summaryQuotaDate`/`summaryQuotaCount` writable by the user; `mistakes` lacks field/size bounds | Student can reset `summaryQuotaCount: 0` from browser console on `users/{uid}` to bypass the 5/day limit in `chapter-summary.js:65-75` | Move `summaryQuota*` into server-only `users/{uid}/private/quotas` (blocked by `allow read, write: if false`) or add to `quotaFieldsUnchanged()`; add size/type checks on `mistakes` | Quick |
| **SEC-07** | **High** | Auth / CORS Config | `netlify/functions/_lib/auth.js:37-67,96` | If `ALLOWED_ORIGIN` env var is unset/empty, origin validation (`allowedList.length > 0`) is skipped; unauthenticated/misconfigured state allows non-CORS invocations | `_lib/auth.js:96`: `if (allowedList.length > 0 && reqOrigin && !allowedList.includes(reqOrigin))` | Require `ALLOWED_ORIGIN` in production (fail closed HTTP 500 if unset when `CONTEXT === "production"`), keeping `localhost` convenience only in local dev | Quick |
| **BUG-01** | **High** | Exam Runtime | `jee-generator.html` (`startTimer`), `neet-generator.html`, `mht-cet-generator.html` | Exam timer decrements `timeRemaining--` via `setInterval(1000)` instead of deadline delta, causing drift during tab throttling/sleep; zero `localStorage` autosave so refresh wipes active test; `evaluateTest` lacks submit lock against network failures | `GEN` scan showed `hasAutosave: false, passesFullTimeDelta: false`; closing or refreshing tab mid-exam loses all answers while quota remains spent | Anchor timer to `endAtMs = Date.now() + remaining * 1000`, autosave answers+timer to `sessionStorage` keyed by session, and guard submission retries cleanly | Medium |
| **UI-01** | **High** | Accessibility / Contrast | `css/paper.css`, `notebook.html:241`, `js/ui.js` | Light-mode `emerald #059669` text/bg fails WCAG AA normal contrast (**3.58:1** on `#ECFDF5`, **3.77:1** on white & `bg-emerald` buttons); `amber #F59E0B` text on white is **2.15:1** | Computed relative luminance ratios (see Phase D table below) | Darken emerald text & button fill to `#047857` (`emerald-700`, **5.48:1**) and restrict `amber` strictly to filled icons (`aria-hidden`) + `#0B1D33` ink-on-amber pills (**7.9:1**) | Quick |
| **SEC-08** | **Medium** | Supply Chain / CDN | Generator & Notebook HTML | Floating major CDN tags (`mathjax@4`, `mathjax@3`), mismatched SmilesDrawer versions (`2.4.1` JEE vs `2.0.1` Notebook, absent in NEET), zero SRI `integrity` attributes | `CDN` scan output (Phase B) | Pin exact versions across all pages (`chart.js@4.4.3`, `mathjax@3.2.2`, `smiles-drawer@2.1.7`) with SRI `integrity` + `crossorigin="anonymous"` | Quick |
| **BUG-02** | **Medium** | Caching / PWA | `sw.js:1-32` | Service worker registered on 4 main pages uses immutable Cache-First (`paper-ai-cache-v1`) on `/` & `index.html`, trapping returning users on stale HTML | `sw.js:27-31`: `caches.match(req).then(res => res \|\| fetch(req))` | Switch navigation HTML to Network-First (falling back to cache offline) and bump cache version cleanly per deploy | Quick |
| **SEC-09** | **Medium** | Dependencies | `package.json:11` | `npm audit` reports **8 moderate** transitive vulnerabilities under `firebase-admin@^12.7.0` (`@google-cloud/firestore`, `gaxios`, `uuid`, etc.) | `npm audit --json` exited 1 (`moderate: 8, high: 0, critical: 0`) | Test & upgrade `firebase-admin` to `^14.5.1` (`npm audit fix --force` on staging) when Node/Admin compatibility is verified | Medium |
| **SEC-10** | **Medium** | Links & XSS Hygiene | `js/ui.js:267`, `privacy.html:61` | `js/ui.js:267` embeds `onerror="... '${escapeHtml(rawSmiles)}'"` inline JS attribute; `privacy.html:61` `target="_blank"` lacks `rel="noopener noreferrer"` | `privacy.html:61` missing `rel`; `ui.js:267` uses inline event string | Replace inline `onerror=` attribute in `ui.js:267` with DOM `addEventListener("error", ...)`; add `rel="noopener noreferrer"` in `privacy.html:61` | Quick |
| **PRV-01** | **Medium** | Privacy / Policy | `privacy.html`, `about.html` | `privacy.html` states data collected & Notebook export, but omits data retention/account-deletion path on request; `about.html` omits Gemini free-tier data-handling note | Keyword check on `privacy.html` & `about.html` | Add a **Data Retention & Deletion** section in `privacy.html` (contact email + clear deletion SLA) and note Google Gemini free-tier processing in `about.html` | Quick |
| **UI-02** | **Medium** | Design Consistency | `admin.html`, `index.html`, `jee/neet/mht-cet-generator.html` | Legacy modals retain soft shadows (`shadow-2xl`, `shadow-lg`), `rounded-sm` on `jee-generator.html:1196`, and Chart.js uses non-palette hex codes (`#EF4444`, `#84CC16`, `#10B981`) | Automated CSS/HTML scan (Phase D) | Replace `shadow-*`/`rounded*` on cards/modals with square `2px border-ink` + `paper-card-shadow`, and swap Chart.js colors to `#059669`, `#1E4C8A`, `#B23327`, `#5B6472` | Quick |
| **INF-01** | **Low** | Exam Integrity | `generate-batch.js:124`, `verify-batch.js` | `correctAnswer` & `explanation` are delivered to the browser before submission (`questionMeta`) | Network response & DOM JS heap hold answers during active tests | Documented design trade-off (see Phase B Exam Integrity note); pair with optional `/api/grade-attempt` verification if high-stakes integrity is desired | Large |
| **INF-02** | **Low** | Hygiene / Deploy | Repo root (`._*` files), `.git` absent | 20 macOS AppleDouble `._*` metadata files sit in root alongside live HTML/PNG/PDF files; no `.git` history exists in workspace | `ls` / Phase A file tree (`._index.html`, etc.) | Remove all `._*` files before deploy and initialize a proper Git repository with branch protections | Quick |
| **INF-03** | **Low** | Docs / Reliability | Missing `404.html`, `RUNBOOK.md`, `SECURITY.md` | No branded `404.html` error page, no operational `RUNBOOK.md` (key/SA rotation, rollback), and no `SECURITY.md` vulnerability disclosure policy | `fs.existsSync` checks (Phase E) | Add `404.html` matching Paper UI, plus `RUNBOOK.md` & `SECURITY.md` | Quick |
| **INF-04** | **Low** | SEO / Analytics | Subpages & `sitemap.xml` | Secondary public pages (`about.html`, `practice.html`, generators) lack `og:title` / `canonical`; `sitemap.xml` lacks `practice.html`/`notebook.html` | Phase E SEO scan (`og=false canonical=false` on 13 HTML files) | Add `<link rel="canonical">` + Open Graph meta tags on public landing/practice pages and update `sitemap.xml` | Quick |
| **INF-05** | **Info** | Staging / Env Split | `js/firebase-init.js:28-36` | Single hardcoded Firebase project (`paper-ai-1a2c9`) used for both local testing and production | `firebase-init.js` lines 28–36 | Provision a staging Firebase project + Netlify Deploy Previews with separate API key & service account | Medium |

---

## Phase B: Security Audit Details

### 1. Secrets & Configuration — **PASS (Working Tree) / NOT VERIFIED (Git History)**
- **Working Tree:** Zero Gemini API keys (`GEMINI_API_KEY`) or private keys appear in HTML or `js/` files. The only `AIza` string in client code is the public Firebase Web SDK `apiKey` in `js/firebase-init.js:29` (public by design in Firebase).
- `.gitignore:1-8` ignores `.env`, `.env.*` (except `!.env.example`), `.netlify/`, and `._*`. `.env.example` contains placeholders only.
- **Not Verified:** Full `git` commit history could not be scanned because this directory is not a `.git` repository (`fatal: not a git repository`). If historical commits existed on GitHub before this export where a key was exposed, **rotate all keys (`GEMINI_API_KEY`, `FIREBASE_SERVICE_ACCOUNT_B64`) before public launch**.

### 2. Authentication & Authorization — **MIXED (Server Auth PASS; Score/Revision Integrity FAIL)**
- **Server ID Token Verification (`_lib/auth.js:86-147`): PASS.** Every Netlify Function calls `authenticateRequest(event)`, rejects missing/invalid/expired Bearer tokens with `401`, and reads `uid` solely from `admin.auth.verifyIdToken(...)`.
- **Admin Enforcement (`admin-metrics.js:9-14`, `firestore.rules:13-22`): PASS.** Admin checks enforce `token.admin === true` or verified allowlisted emails (`email_verified === true`) server-side and in Firestore rules (not client-only).
- **IDOR Check (`firestore.rules:34-74`, `verify-batch.js:52`): PASS.** All `users/{uid}` paths enforce `isOwner(uid)` or `isAdmin()`, and `generate-batch.js:47` / `verify-batch.js:52` verify `session.uid === uid`.
- **Gemini Notebook OAuth (`js/notebook-export/auth.js`): PASS.** Uses `reauthenticateWithPopup(auth.currentUser, scopedProvider)` with `login_hint`, keeping the access token strictly in module memory (verified absent from storage, Firestore, URLs, and proxy logs).
- **Reward/XP Tampering (`submit-attempt.js`, `submit-revision.js`): FAIL (`SEC-02`).** Client supplies unverified counts/accuracy/fake card IDs used directly by `awardTestRewards` and `awardRevisionRewards`.

### 3. Firestore Rules & Emulator Tests — **PARTIAL FAIL / EMULATOR NOT VERIFIED**
- `questionBank`, `sessions`, `topicSummaries`, `stats`, and `leagues` properly block client writes (`if false`).
- `users/{uid}/profile/gamification` uses `hasOnly(['dailyGoal', 'quietMode', 'reminders', 'theme', 'hideIdentity'])` cleanly (`firestore.rules:65-69`).
- **Gap (`SEC-06`):** `users/{uid}` update allows modifying `summaryQuotaDate`/`summaryQuotaCount` and lacks document size caps on `users/{uid}` and `mistakes/{bankId}`.
- **Not Verified:** `@firebase/rules-unit-testing` live emulator execution did not run because `firebase` CLI and `java` are not installed in this environment.

### 4. Netlify Functions, Prompt Injection & Cost Control — **FAIL (`SEC-05`, `SEC-07`)**
- Per-user 10/6h test quota (`session-start.js:180-229`) and 5/day chapter summaries (`chapter-summary.js:65-80`) run inside Firestore transactions (`fail closed`).
- `generate-batch.js` and `verify-batch.js` cache results per `sessionId/batchIndex` to prevent replay spam (`generate-batch.js:62-78`). `gemini.js:72-97` handles `429`/`503` retries with exponential backoff + jitter and clean user messages (`statusCode` + error JSON, no stack traces). `firebase-admin` initializes once cleanly (`_lib/auth.js:11-31`).
- **Gaps:**
  - User-supplied `subjects` topic labels & `difficulty` are not syllabus-validated before prompt injection (`_lib/prompts.js:175,218`).
  - `/api/classify-mistakes` has zero per-user or daily rate limiting.
  - No global daily Gemini request/token circuit breaker exists to degrade gracefully to bank-only mode under heavy load.
  - `event.body` size is not checked before `JSON.parse`.

### 5. Browser XSS, SVG Sanitization & CSP — **FAIL (`SEC-01`, `SEC-03`, `SEC-04`, `SEC-08`)**
- **SVG/HTML XSS (`SEC-01`):** `js/ui.js:158-166` embeds AI `[SVG: ...]` and raw `<svg>/<img>/<div>` tags without DOMPurify or event/script stripping.
- **Admin XSS (`SEC-04`):** `admin.html:1019,1205-1206` renders student-writable strings unescaped.
- **Markdown Export (`js/notebook-export/markdown.js:46-88`): PASS.** Properly strips `[SVG: ...]`, HTML tags, control chars, and unbalanced triple backticks.
- **Browser Storage (`js/ui.js:25-30`, `js/notebook-export/ui.js:321`): PASS.** Stores only `paper_theme` (`"dark"|"light"`) and consent boolean (`"1"`).

### 6. Exam Integrity (Trade-Off Note)
Because `generate-batch.js` and `verify-batch.js` return `{ correctAnswer, explanation }` in the HTTP response to render instant offline-capable evaluation in `jee-generator.html:1210`, a student inspecting browser network responses or JS memory before clicking Submit can view answer keys.
- **Options:**
  1. *Accept for free self-practice* (best offline resilience; zero extra server latency), **while validating answers server-side in `/api/submit-attempt` before awarding Weekly League XP**.
  2. *Strip `correctAnswer`/`explanation` until submit* and introduce `/api/grade-attempt` (breaks offline completion if student drops connection mid-test).
  3. *Salted SHA-256 answer verification* client-side + post-submit explanation fetch (breaks client partial scoring complexity on JEE Advanced multi-correct without custom logic).
- **Recommendation:** Keep instant offline client grading for self-practice **and verify `items[]` answers against `questionBank` / `sessions` inside `submit-attempt.js` before awarding League/Profile XP** (fixes `SEC-02` without hurting offline exam UX).

---

## Phase C: Bugs, Data Integrity & Free-Tier Budgeting

- **Existing Automated Tests:** All **59 / 59** tests across 13 suites (`tests/phase1.test.js`–`phase10-final-audit.test.js` + `tests/notebook-export.test.js`) pass (`scoring.js`, `srs.js`, `analytics.js`, `percentile`, `gamification`, `model.js`, `markdown.js`, `exporter.js`, `admin-metrics`).
- **Scoring & Timezone Parity:** JEE Main (`+4/-1` numerical), JEE Advanced (partial `+4/+3/+2/+1/-2`), NEET (`+4/-1`, `180 min`), and MHT-CET (`+2/+1/0`) match `js/exam-config.js` (note 2 informational `TODO` comments on lines 10 & 17 of `exam-config.js` for yearly JEE Adv Brochure verification). Rewards, streaks, and weekly cohorts consistently use IST (`+05:30`); minor discrepancy in `index.html:1146` fallback using local browser `setHours(0,0,0,0)`.
- **Exam Runtime Bug (`BUG-01`):** `setInterval(1000)` ticks pause/slow when mobile tabs background or sleep; refreshing mid-test loses all progress and timer state.
- **Stale SW Cache (`BUG-02`):** `sw.js` uses cache-first for `index.html`, preventing automatic HTML updates cleanly unless bumped.
- **Firestore Spark Free-Tier Estimate (20k writes / 50k reads/day):**
  - Per typical active student day (Dashboard + Progress + Notebook + 1 Test gen/submit + 1 Revision): ~**25–30 reads** + ~**10–12 writes**.
  - At **1,000 DAU**: ~**25k–30k reads/day** (60% of free tier) and ~**10k–12k writes/day** (55% of free tier).
  - **Scaling risk:** Above ~1,600 DAU, opening `progress.html` + `notebook.html` (`limit(100)` mistakes + `limit(20)` attempts) will cross the 50k free daily read threshold. Adding a single denormalized summary or tighter `limit(30)` + `sessionStorage` cache on unchanging attempts cuts reads by ~60%.

---

## Phase D: UI Consistency & WCAG Contrast Ratios

### WCAG 2.1 Contrast Audit (Exact Luminance Calculations)
- **Light Mode Passes:** `ink #0B1D33` on paper (`15.44:1`), `graphite #2B2B2B` on paper (`12.88:1`), `pencil #5B6472` on paper (`5.44:1`), `pencil` on white (`5.98:1`), `examred #B23327` on paper/white (`5.63:1` / `6.18:1`), `jeeblue #1E4C8A` on paper (`7.78:1`), `ink` on amber (`7.90:1`).
- **Light Mode Fails:**
  - `emerald #059669` text on `#ECFDF5` (**3.58:1**) and on `#FFFFFF` (**3.77:1**) fails AA `4.5:1` for normal body text (`notebook.html:241` white text on `bg-emerald` button = **3.77:1**). Use `emerald-700 #047857` (**5.48:1**) for text/solid buttons.
  - `amber #F59E0B` on white (`2.15:1`) fails all AA thresholds for text/borders if relied on alone — pair with `#0B1D33` ink or non-text star icons.
- **Dark Mode Passes All Checked Pairs:** `#F1F5F9` on `#121E2D` (`15.34:1`), `#CBD5E1` (`11.32:1`), `#94A3B8` (`6.56:1`), `#FCA5A5` (`8.86:1`), `#6EE7B7` (`11.03:1`), `#93C5FD` (`9.32:1`).
- **Sample Mockup Data:** Clean — **0** occurrences of `Aditya`, `1,240`, `Mock #14`, or `Riya` anywhere in UI/JS (verified `admin.html:531` matches only the admin allowlist email).
- **Material Symbols Subset & Motion:** All 11 UI pages subset Google Fonts `&icon_names=...` cleanly; `prefers-reduced-motion` pauses all animations cleanly in `css/paper.css:276-299`; exam runtime has zero celebratory animations and supports keyboard Palette (`P` / `Escape`) & numerical keypad.

---

## Phase E: Performance & Production Readiness

- **Assets & CDNs:** Material Symbols is properly subset (`45` icons). Tailwind CDN (`cdn.tailwindcss.com`) stays render-blocking in `<head>` intentionally per no-build requirement (~300–400ms parse cost on slow mobile 3G). Duplicate Chart.js/MathJax versions across generators should be aligned (`mathjax@3.2.2`, `smiles-drawer@2.1.7`).
- **Operational Docs & Fallback Pages:** `SETUP.md` is thorough and covers env vars, indexes, OAuth consent verification, and manual pre-deploy checks. Missing `404.html`, `RUNBOOK.md` (incident/rollback/key-rotation playbook), `SECURITY.md`, and Netlify `_headers`.
- **Observability:** Error JSON responses never leak stack traces; however there is no lightweight admin error counter (e.g., logging aggregated Gemini 429/5xx counts in `stats/system`) to surface failures inside `admin.html` without checking Netlify Function logs.

---

## Not Verified (Explicit Environment Limitations)

| Item | Reason Not Verified | How to Verify Locally |
|---|---|---|
| **Git Commit History Secret Scan** | Workspace has no `.git` folder (`fatal: not a git repository`) | Run `git log -p -S "AIza"` / `trufflehog` on the upstream Git repo if hosted externally; rotate keys if ever exposed |
| **Firebase Emulator Security Rules Tests** | Neither `firebase` CLI nor `java` JRE is installed in this Windows environment | Install JDK 17+ & `firebase-tools`, add `@firebase/rules-unit-testing` devDep, run `firebase emulators:exec "node --test tests/rules.test.js"` |
| **Playwright Screenshots (`360/390/768/1440`)** | `playwright` is not installed and direct `msedge.exe` subprocess execution timed out (`ETIMEDOUT`) in this shell | Install Playwright locally (`npx playwright test`) against `npx netlify dev` to save & inspect `audit/screens/` |
| **Mobile Lighthouse Audit** | Requires Chromium headless runtime unavailable cleanly in this sandbox shell | Run Chrome DevTools Lighthouse (Mobile) against a deployed Netlify Preview URL |
| **Live End-to-End Gemini & Gemini Notebook OAuth Flow** | Live GCP/Firebase project requires real credentials & enabled `notebook.googleapis.com` API | Run `netlify dev`, authorize `localhost` & test user email, and verify end-to-end manually |

---

## Quick Wins (< 30 Minutes Each)

1. Escape `admin.html:1019,1205-1206` and `jee/neet/mht-cet-generator.html` difficulty interpolation with `escapeHtml(...)` (`SEC-04`).
2. Create `_headers` with strict `X-Content-Type-Options`, `Referrer-Policy`, `frame-ancestors`, CSP, and `sw.js: no-cache` (`SEC-03`).
3. Darken `#059669` solid/text button fills to `#047857` (`emerald-700`) for 5.48:1 WCAG AA contrast (`UI-01`).
4. Add `summaryQuotaDate`/`summaryQuotaCount` to `quotaFieldsUnchanged()` in `firestore.rules` (`SEC-06`).
5. Add `rel="noopener noreferrer"` to `privacy.html:61` and remove inline `onerror=` string attribute in `js/ui.js:267` (`SEC-10`).
6. Switch `sw.js` navigation requests to Network-First + bump version (`BUG-02`).
7. Delete all `20` macOS `._*` AppleDouble files from root (`INF-02`).
8. Add Data Deletion/Retention section to `privacy.html` & Gemini data note to `about.html` (`PRV-01`).
9. Pin exact versions & SRI hashes on MathJax, Chart.js, and SmilesDrawer CDN tags (`SEC-08`).

---

## Things Needed From You (Before Production Cutover / Phase G)

1. **Approval to start Phase G fixes** cleanly in priority order (**Critical → High → Medium → Low**), plus confirmation on two product choices:
   - *Choice 1 (`SEC-02` / `INF-01` Exam Integrity vs Offline):* Keep offline-capable answers in client `questionMeta` while verifying `items[]` answers server-side in `submit-attempt.js` before awarding League/Profile XP, **or** strip `correctAnswer` completely before submit (`POST /api/grade-attempt`, requiring internet to score)? *(Recommended: keep client scoring + verify `items[]` against `questionBank`/`sessions` in `submit-attempt.js` for XP/league!)*
   - *Choice 2 (`SEC-09` Dependencies):* Whether to upgrade `firebase-admin` from `^12.7.0` to `^14.5.1` to clear the 8 moderate transitive `npm audit` advisories.
2. **External Actions on Your Accounts:**
   - Verify Git history upstream if a git repo exists elsewhere; rotate `GEMINI_API_KEY` & `FIREBASE_SERVICE_ACCOUNT_B64` if ever committed.
   - Enable `notebook.googleapis.com` and configure the Google OAuth Consent Screen + test users + sensitive-scope verification in GCP (`paper-ai-1a2c9`).
   - Provision a separate staging Firebase project (`paper-ai-staging`) if desired, and set Firebase/GCP Spark billing/quota alerts.

---

## Phase G Remediation Status

| ID | Status | Changes Applied / Disposition | Regression Verification |
|---|---|---|---|
| **SEC-01** | **Fixed** | Added strict tag/attr `sanitizeSvgMarkup`, `escapeHtml` before restoring placeholders in `formatMathText`, and DOM listener image fallback in `renderSmilesInContainer` (`js/ui.js`) | `tests/audit-fixes.test.js` (`SEC-01`) |
| **SEC-02** | **Fixed (Partial Accepted Risk on offline scoring)** | Recomputed `attempted`/`correct`/`accuracy`/`avgSecPerQ` from `items[]` + 128KB payload check in `submit-attempt.js`; rejected non-existent card IDs in `submit-revision.js` and capped revision XP at 5/IST-day (`rewards.js`) | `tests/audit-fixes.test.js` (`SEC-02`) |
| **SEC-03** | **Fixed** | Created `_headers` with Content-Security-Policy, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, HSTS, and `sw.js: no-cache` | `tests/audit-fixes.test.js` (`_headers` assertions) |
| **SEC-04** | **Fixed** | Added `escapeHtml(...)` on student-writable `topicAnalytics`, `testHistory` metadata/notes in `admin.html` and generator paper metadata (`jee/neet/mht-cet-generator.html`) | Verified HTML syntax & `admin.html` audit |
| **SEC-05** | **Fixed** | Added `sanitizeTopicLabel`/`sanitizeSubjectsForExam` prompt-injection filtering (`session-start.js`), 256KB body limit (`_lib/auth.js`), `classify-mistakes` 10/day quota, and global daily Gemini circuit breaker (`_lib/quotas.js`, `generate-batch.js`, `chapter-summary.js`, `classify-mistakes.js`) | `tests/audit-fixes.test.js` (`SEC-05`) |
| **SEC-06** | **Fixed (Rules)** | Protected `summaryQuotaDate`/`summaryQuotaCount` in `firestore.rules`, locked `users/{uid}/private/{docId}` & `system/{docId}` (`if false`), and bounded `mistakes` fields/lengths *(Live emulator run deferred until local JDK + Firebase CLI)* | `tests/audit-fixes.test.js` (`SEC-06` rules assertions) |
| **SEC-07** | **Fixed** | Updated `_lib/auth.js` to fail closed (`500`) if `CONTEXT === "production"` and `ALLOWED_ORIGIN` is unset | `_lib/auth.js:90-95` |
| **BUG-01** | **Partially Fixed** | Replaced `setInterval` ticks with wall-clock `createWallClockTimer` (`js/ui.js`) across all 3 generators so sleep/tab-throttling no longer skews countdowns; reload recovery wiring deferred (`saveExamDraft`/`clearExamDraft` helpers added in `js/ui.js`) | `tests/audit-fixes.test.js` (`BUG-01`) |
| **UI-01** | **Fixed** | Hardened light-mode contrast in `css/paper.css` (`.text-emerald` & `.bg-emerald` → `#047857` 5.48:1 AA; `.text-amber-600` → `#B45309` 5.02:1 AA) | `css/paper.css:158-169` |
| **BUG-02** | **Fixed** | Updated `sw.js` (`paper-ai-cache-v2`) to Network-First for HTML navigations so deploys take effect immediately | `sw.js:1-51` |
| **SEC-10** | **Fixed** | Removed inline `onerror` attribute in `js/ui.js` and added `rel="noopener noreferrer"` in `privacy.html:61` | `tests/phase8` + `privacy.html:61` |
| **PRV-01** | **Fixed** | Added Data Retention & Account Deletion section (`privacy.html`) and Gemini free-tier data disclosure (`about.html`) | `privacy.html`, `about.html` |
| **INF-02 / 03 / 04** | **Fixed** | Deleted all 20 macOS `._*` root clutter files; added branded `404.html`, `RUNBOOK.md`, `SECURITY.md`, and updated `sitemap.xml` *(per-subpage `og:title`/`canonical` deferred)* | `tests/audit-fixes.test.js` |
| **SEC-08 / SEC-09 / UI-02 / INF-01 / INF-05** | **Deferred / Accepted Risk** | CDN SRI pinning (`SEC-08`), `firebase-admin` semver-major upgrade (`SEC-09`), legacy modal shadows (`UI-02`), pre-submit client answer visibility (`INF-01` accepted for offline self-practice), and separate Firebase staging project (`INF-05` external) | Documented in `RELEASE_CHECKLIST.md` |


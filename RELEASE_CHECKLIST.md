# Paper AI — Final Release Gate Checklist (Phase H)

**Date:** 2026-12-05  
**Automated Verification Status:** `63 / 63` unit & integration tests passing (`node --test`), `35` JS files + `15` HTML pages syntax verified.  
**Release Gate Verdict:** **CONDITIONAL GO FOR STAGING / CLOSED BETA — NO-GO FOR UNRESTRICTED PUBLIC LAUNCH UNTIL EXTERNAL GATES BELOW ARE COMPLETED.**

| # | Gate Item | Status | Evidence / Notes |
|---|---|---|---|
| 1 | No secrets in tree or git history; exposed keys rotated | **PARTIAL PASS** | Working tree scanned clean (`AIza` only in public `js/firebase-init.js`). No `.git` folder present in workspace — verify/rotate any upstream Git keys externally. |
| 2 | Firestore rules tests pass; no client path mutates quota/XP/streak/badges/league/bank | **STATIC PASS (EMULATOR NOT VERIFIED)** | `firestore.rules` updated & checked by `tests/audit-fixes.test.js` (`summaryQuota*`, `private/`, `system/`, `mistakes` size bounds). Live emulator run requires local JDK 17+ & Firebase CLI. |
| 3 | Every function authenticates, validates input, limits rates & fails closed | **PASS** | `authenticateRequest` (ID token, 256 KB cap, prod `ALLOWED_ORIGIN`), syllabus/prompt-injection filter, `classify-mistakes` 10/day cap, `chapter-summary` 5/day cap, global daily Gemini breaker (`system/geminiUsage`), `submit-revision` existing-ID & 5/day XP cap. |
| 4 | AI output sanitized everywhere it reaches the DOM | **PASS** | `sanitizeSvgMarkup` + `escapeHtml` before math rendering (`js/ui.js`), `escapeHtml` across `admin.html` & generators, safe Markdown escaping (`markdown.js`). |
| 5 | CSP and security headers deployed and tested; CDN scripts pinned | **PARTIAL PASS** | `_headers` created with CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `HSTS`, `sw.js: no-cache`. CDN exact pinning + SRI hashes deferred (`SEC-08`). |
| 6 | Scoring, SRS, streak, XP, percentile & time-zone tests pass | **PASS** | `node --test` suites `phase1`–`phase10`, `notebook-export`, and `audit-fixes` (**63/63 passed**); wall-clock `createWallClockTimer` added across all 3 generators. |
| 7 | No console errors; no mockup sample data; all flags work on & off | **PASS (STATIC)** | Zero `Aditya`/`1,240`/`Mock #14`/`Riya` sample strings; `renderMascot` fixed across all pages; feature flags `league` & `notebookExport` verified. Live Playwright sweep not run locally. |
| 8 | Palette tokens, one Tailwind config, one `paper.css`, one `ui.js`; multi-width visual review | **PARTIAL PASS (SCREENSHOTS NOT VERIFIED)** | Shared config/CSS/UI enforced by tests. Legacy `shadow-*` & `rounded` cleanup deferred (`UI-02`). Multi-viewport screenshots (`360/390/768/1440`) require local Playwright run. |
| 9 | WCAG contrast AA; keyboard/screen-reader basics; reduced motion | **PASS** | Light-mode emerald (`#047857`, `5.48:1`) & amber (`#B45309`, `5.02:1`) fixed in `css/paper.css`; focus rings, Escape/P palette shortcuts, and `prefers-reduced-motion` verified. |
| 10 | Lighthouse mobile scores recorded | **NOT VERIFIED** | Requires Chromium headless runtime outside this restricted shell (`netlify dev` / Netlify Preview URL). |
| 11 | Privacy policy, terms, disclaimer & Notebook permission accurate; deletion path exists | **PASS** | `privacy.html` updated with Data Retention & Deletion section, Notebook export scope details, and `rel="noopener noreferrer"`; `about.html` includes Gemini note & exam disclaimer. |
| 12 | Staging and production separated; rollback & key-rotation docs ready | **PARTIAL PASS** | `RUNBOOK.md`, `SECURITY.md`, and `404.html` added. Separate `paper-ai-staging` Firebase project remains an external Console action. |
| 13 | Free-tier usage estimate documented, with alerts set | **PASS (DOCS)** | Spark budget (~25–30 reads / 10–12 writes per active student/day) + global daily Gemini breaker documented in `AUDIT.md` & `RUNBOOK.md`. Set billing/quota alerts in Firebase Console. |
| 14 | No paid service introduced anywhere | **PASS** | Uses strictly Spark Firestore, free Netlify tier, free-tier Gemini Flash-Lite, and user-billed Gemini Notebook preview OAuth. |

## Required External Steps Before Switching Verdict to Full Public **GO**
1. Run `firebase deploy --only firestore:rules` and `firebase deploy --only firestore:indexes` on Firebase project `paper-ai-1a2c9`.
2. Deploy `_headers`, `404.html`, and updated functions/pages to a Netlify Preview URL (and set `ALLOWED_ORIGIN` in Netlify env vars), then verify HTTP response headers (`curl -I`), Mobile Lighthouse, and Playwright/browser screenshots across `360px` & `1440px` (Light + Dark).
3. Upgrade/verify `firebase-admin` (`npm audit` moderate advisories) in staging if desired.
4. Enable `notebook.googleapis.com` & configure OAuth Consent Screen + test users + sensitive-scope verification (`SETUP.md` Section 7).

# Paper AI — Local Setup & Deployment Guide

## Prerequisites
- Node.js 18+ (tested with Node 24)
- Netlify CLI (`npm install -g netlify-cli`)
- A Firebase project (Spark plan) with Authentication (Google provider) and Firestore enabled
- A Google Gemini API key (free tier via Google AI Studio)

## 1. Environment Variables
Copy `.env.example` to `.env` for local development (never commit `.env`):

```bash
cp .env.example .env
```

Set these four variables in `.env` (for local `netlify dev`) and in **Netlify Site Settings -> Environment Variables** (for production):

| Variable | Description |
|---|---|
| `GEMINI_API_KEY` | Your Gemini API key (server-side only; never placed in HTML/JS). |
| `GEMINI_MODEL` | Optional model override. Defaults to `gemini-3.5-flash-lite`. |
| `FIREBASE_SERVICE_ACCOUNT_B64` | Base64-encoded Firebase Admin SDK service-account JSON. |
| `ALLOWED_ORIGIN` | Exact allowed origin for CORS (e.g. `http://localhost:8888` locally, `https://paperaitestgenerator.netlify.app` in production). Comma-separate multiple exact origins if needed. |
| `ADMIN_EMAILS` | Optional comma-separated list of admin email addresses allowed into `/api/admin-metrics`, `/api/admin-feedback`, and `/api/admin-testimonials` (requires `email_verified: true`, or set custom claim `admin: true`). |

### Generating `FIREBASE_SERVICE_ACCOUNT_B64`
1. In Firebase Console -> **Project Settings -> Service Accounts**, click **Generate new private key** and download the JSON file. Keep it outside the repo.
2. Encode it as a single-line base64 string:
   - **PowerShell (Windows):**
     ```powershell
     [Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\service-account.json"))
     ```
   - **macOS / Linux:**
     ```bash
     base64 -w 0 /path/to/service-account.json
     ```
3. Paste the output into `FIREBASE_SERVICE_ACCOUNT_B64` in `.env` and Netlify.

## 2. Install Dependencies & Run Locally
```bash
npm install
netlify dev
```
`netlify dev` serves the static site and maps `/api/*` to `/.netlify/functions/:splat` via `netlify.toml`.

## 3. Firestore Security Rules & Indexes
Deploy `firestore.rules` and `firestore.indexes.json` to your Firebase project (`firebase deploy --only firestore:rules,firestore:indexes`, or configure them via Firebase Console):
- Clients cannot modify quota fields (`testCount`, `firstTestTimestamp`, `lastGeneratedAt`).
- `questionBank`, `sessions`, `examSessions`, `examKeys`, `integrityAudit`, `feedback`, `testimonials`, `stats/feedback`, `users/{uid}/meta/feedbackLimit`, `users/{uid}/meta/activeExam`, and `users/{uid}/meta/accommodations` are server-only (blocked from all direct browser reads and writes).
- `users/{uid}/profile/gamification` allows client edits only for `dailyGoal.target`, `quietMode`, `reminders`, `theme`, and `hideIdentity`.
- `users/{uid}/profile/coverage` and `users/{uid}/topq` are owner-readable and server-written only; `users/{uid}/vault` and `users/{uid}/meta/vaultIds` allow owner writes validated by rules.
- `firestore.indexes.json` defines composite indexes for `questionBank` (`exam + verified + rand`, plus Most Missed queries `exam + verified + missScore` and `exam + subject + verified + missScore`), `mistakes` (`resolved + nextReviewAt`), and `testimonials` (`visible + order`).
- Admin read access in `admin.html` and `/api/admin-metrics` requires a verified admin email (`email_verified == true`) or an `admin: true` custom claim.

## 4. Feature Flags & v3 Constants
Toggle gamification flags globally in `js/gamification-config.js`:
- `FEATURES.league` — Weekly cohort leaderboards
- `FEATURES.dailyChallenge` — 5-question Daily Challenge mode
- `FEATURES.quietMode` — Solo non-competitive mode
- `FEATURES.notebookExport` — **Open in Gemini Notebook** button on `notebook.html` (set to `false` immediately if Google changes or withdraws the Preview API)

Core v3 tuning constants live in `js/config.js` (mirrored on Netlify Functions):
- `QUOTA_LIMIT = 5` tests per `6`-hour window (`QUOTA_WINDOW_HOURS = 6`)
- `BANK_FIRST_SHARE = 0.7` (70% verified bank + 30% fresh Gemini AI)
- `EXAM_SYNC_INTERVAL_MS = 90000` (90s autosave/heartbeat), `EXAM_GRACE_SEC = 20`, `MAX_VIOLATIONS = 3`

## 5. Free-Tier Usage Budget (Netlify + Firebase Spark)
Estimated resource consumption with `EXAM_SYNC_INTERVAL_MS = 90000` (90s) and `BANK_FIRST_SHARE = 0.7`:

| Action / Scale | Netlify Functions Calls | Firestore Writes | Notes |
| --- | --- | --- | --- |
| **1 Strict Exam (30 min, 30 Qs)** | `~24` (`1` `session-start` + `1–2` batch gen/verify + `1` `exam-start` + `20` `exam-sync` + `1` `exam-submit`) | `~26–45` | `exam-sync` is throttled at `90s`; bank stats & coverage updates are batched on submit |
| **1 Strict Exam (60 min, 30 Qs)** | `~44` (`40` `exam-sync` heartbeats) | `~46–65` | Adjusting `EXAM_SYNC_INTERVAL_MS` to `180000` (3 min) halves sync calls (`~24` calls) |
| **1,000 Students / Month (5 exams avg, 30 min)** | `~120,000 / mo` | `~8,000–15,000 / day` | Fits inside Netlify Free (`125k / mo`) and Firestore Spark (`20k writes / day`) |

## 6. Deploying to Netlify
1. Connect the repository to Netlify (build publish directory `.`, functions directory `netlify/functions`).
2. Add the 4 environment variables in Netlify's dashboard.
3. Deploy. Verify `/api/session-start` returns HTTP `401` when called without a Firebase ID token.

## 7. Manual Pre-Deploy Test Checklist
Run `node --test tests/*.test.js` first, then walk through the live flow in `netlify dev`:
- [ ] **Security & Quota (Limit 5):** Unauthenticated POST to `/api/session-start` returns `401`; 6th fresh generation within 6 hours returns `429` with reset countdown and friendly links to **Revise** and **Most Missed**.
- [ ] **Bank-First (70/30) & Blind Pre-Submit:** Generate a paper; confirm `/api/exam-start` strips all `correctAnswer`, `solution`, and `explanation` fields, applies watermark + per-student shuffle, and renders MathJax/SMILES/SVG cleanly.
- [ ] **Unified Strict & Simulator Mode:** Switch between `Strict Exam` and `Exam Simulator` on [practice.html](practice.html); confirm Rules modal + checkbox, single active session lock, offline autosave queue, 3-strike violation auto-submit, and server grading via `/api/exam-submit`.
- [ ] **Revise (Mistakes, Sheets & Vault):** On [notebook.html](notebook.html), test **Revision Queue**, **Chapter Sheets** (cached AI summary sheet), and **Vault** (`Save to Vault` star post-submit + zero-quota Vault practice set).
- [ ] **Most Missed & Coverage Heat Map:** Visit [top-questions.html](top-questions.html) (`+10 XP` once/question, `100 XP/day` cap) and verify the **Syllabus Coverage Heat Map** updates on [index.html](index.html).
- [ ] **Scorecard, Progress & Profile Export:** Confirm scorecard, `verification_pending` hold on flagged attempts, [progress.html](progress.html), and JSON export on [profile.html](profile.html) (includes `coverage`, `vault`, `mostMissedAttempts`).
- [ ] **Admin Integrity Queue & Accommodations:** Check [admin.html](admin.html) **Integrity Queue** (`Approve & Unlock XP` vs `Invalidate`), set student extra-time accommodations in the User Dossier modal, and verify Dark Mode + `360px` responsiveness.

## 8. Gemini Notebook Export (External Google Cloud & OAuth Setup)
The **Open in Gemini Notebook** feature uses `https://notebook.googleapis.com/v1` with the student's own OAuth 2.0 access token and `x-goog-user-project: paper-ai-1a2c9`. Before students outside your test-user list can use it, complete these steps in Google Cloud Console (`paper-ai-1a2c9`):
- [ ] **Enable API:** In Google Cloud Console -> *APIs & Services -> Library*, enable the **Gemini Notebook API** (`notebook.googleapis.com`).
- [ ] **Configure OAuth Consent Screen:** Add app name (`Paper AI`), support email (`paperaitestgenerator@gmail.com`), authorized domain (`paperaitest.netlify.app` or your live domain), and public Privacy Policy link (`/privacy.html`).
- [ ] **Add Scope & Test Users:** Register `https://www.googleapis.com/auth/notebook` as a scope. While in *Testing* status, add tester emails under *Test users* and verify the export flow (students must have visited `notebooklm.google.com` once with a personal Google account).
- [ ] **OAuth App Verification (Sensitive Scope):** Before publishing to all users, submit Google OAuth verification with:
  1. Written scope justification explaining incremental consent creates a single study notebook of missed JEE/NEET/MHT-CET questions inside the user's own account without retaining tokens or reading back notebooks.
  2. Short unlisted YouTube demo video showing clicking *Open in Gemini Notebook* -> consent modal -> Google OAuth popup -> created notebook + uploaded sources.
- [ ] **Under-18 / Workspace Account Eligibility:** Personal Google accounts meeting Google's regional age/eligibility requirements for Gemini Notebook can use direct cloud export; school/Workspace accounts or ineligible students can always use the **Download Markdown (.md)** fallback on every modal and error card.

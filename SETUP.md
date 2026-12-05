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
- `questionBank`, `sessions`, `feedback`, `testimonials`, `stats/feedback`, and `users/{uid}/meta/feedbackLimit` are server-only (blocked from all direct browser reads and writes).
- `users/{uid}/profile/gamification` allows client edits only for `dailyGoal.target`, `quietMode`, `reminders`, `theme`, and `hideIdentity`.
- `firestore.indexes.json` defines composite indexes for `questionBank` (`exam + verified + rand`), `mistakes` (`resolved + nextReviewAt`), and `testimonials` (`visible + order`).
- Admin read access in `admin.html` and `/api/admin-metrics` requires a verified admin email (`email_verified == true`) or an `admin: true` custom claim.

## 4. Feature Flags
Toggle features globally in `js/gamification-config.js`:
- `FEATURES.league` — Weekly cohort leaderboards
- `FEATURES.dailyChallenge` — 5-question Daily Challenge mode
- `FEATURES.quietMode` — Solo non-competitive mode
- `FEATURES.notebookExport` — **Open in Gemini Notebook** button on `notebook.html` (set to `false` immediately if Google changes or withdraws the Preview API)

## 5. Deploying to Netlify
1. Connect the repository to Netlify (build publish directory `.`, functions directory `netlify/functions`).
2. Add the 4 environment variables in Netlify's dashboard.
3. Deploy. Verify `/api/session-start` returns HTTP `401` when called without a Firebase ID token.

## 6. Manual Pre-Deploy Test Checklist
Run `node --test tests/*.test.js` first, then walk through the live flow in `netlify dev`:
- [ ] **Security & Quota:** Unauthenticated POST to `/api/session-start` returns `401`; 11th generation within 6 hours returns `429` with reset countdown.
- [ ] **Bank & Dual-Pass Verify:** Generate a JEE, NEET, and MHT-CET paper; verify step progress updates cleanly, generated questions receive the green **Verified** badge, and MathJax/SMILES/SVG diagrams render cleanly.
- [ ] **Exam Runtime & Scoring:** Check JEE `MCQ_SINGLE`, `MCQ_MULTIPLE`, and `NUMERICAL` keypad; test **PALETTE** sheet + Jump + **LAST 5 MINUTES** urgency banner; confirm pause behavior on caution modal excludes paused seconds from Time Analysis.
- [ ] **Scorecard, Time Analysis & Progress:** Submit a test and confirm scorecard marks/percentiles, Chart.js Time Analysis chart, Insights, and Rewards panel render; check [progress.html](progress.html) Overview/Topics/History tabs and `/history.html?exam=jee` redirect.
- [ ] **Mistake Notebook & SRS:** Open [notebook.html](notebook.html), click **AI Auto-Tag Mistakes**, edit a tag & note, complete a **Revision Queue** card session, and confirm Box promotion/reset + summary card + XP/streak update.
- [ ] **Adaptive Weak Topics:** Launch **Practise weak topics** from Dashboard or [practice.html](practice.html) (`?weak=1`) and confirm the 70/30 weak-topic banner preselects weak chapters.
- [ ] **Gamification, Privacy & Quiet Mode:** Check [profile.html](profile.html) badges/settings, verify **Quiet mode** hides XP/streak chips and [league.html](league.html), and verify **Hide name** masks display identity cleanly.
- [ ] **Admin & Responsive Theme Check:** Check [admin.html](admin.html) bank verification metrics and **Prune Expired Sessions** button; inspect Dark Mode and `>=1024px` sidebar + `360px` mobile width across pages (no horizontal overflow).

## 7. Gemini Notebook Export (External Google Cloud & OAuth Setup)
The **Open in Gemini Notebook** feature uses `https://notebook.googleapis.com/v1` with the student's own OAuth 2.0 access token and `x-goog-user-project: paper-ai-1a2c9`. Before students outside your test-user list can use it, complete these steps in Google Cloud Console (`paper-ai-1a2c9`):
- [ ] **Enable API:** In Google Cloud Console -> *APIs & Services -> Library*, enable the **Gemini Notebook API** (`notebook.googleapis.com`).
- [ ] **Configure OAuth Consent Screen:** Add app name (`Paper AI`), support email (`paperaitestgenerator@gmail.com`), authorized domain (`paperaitest.netlify.app` or your live domain), and public Privacy Policy link (`/privacy.html`).
- [ ] **Add Scope & Test Users:** Register `https://www.googleapis.com/auth/notebook` as a scope. While in *Testing* status, add tester emails under *Test users* and verify the export flow (students must have visited `notebooklm.google.com` once with a personal Google account).
- [ ] **OAuth App Verification (Sensitive Scope):** Before publishing to all users, submit Google OAuth verification with:
  1. Written scope justification explaining incremental consent creates a single study notebook of missed JEE/NEET/MHT-CET questions inside the user's own account without retaining tokens or reading back notebooks.
  2. Short unlisted YouTube demo video showing clicking *Open in Gemini Notebook* -> consent modal -> Google OAuth popup -> created notebook + uploaded sources.
- [ ] **Under-18 / Workspace Account Eligibility:** Personal Google accounts meeting Google's regional age/eligibility requirements for Gemini Notebook can use direct cloud export; school/Workspace accounts or ineligible students can always use the **Download Markdown (.md)** fallback on every modal and error card.
